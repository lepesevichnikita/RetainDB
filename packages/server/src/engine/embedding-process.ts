import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { usesLocalEmbeddings } from "./embedding-mode.js";
import { pathToFileURL } from "node:url";

/**
 * Client for the one process that owns the local ONNX models.
 *
 * Loading a quantized model and running inference blocks the JavaScript thread
 * that performs it. The API process therefore never loads a model: it sends
 * work to this child, which keeps /health and every other route answering while
 * embeddings are warming up.
 *
 * One child, never two. A ChildProcess handle is not proof that a process is
 * gone, so every spawn reconciles with the operating system first: a worker the
 * supervisor lost track of is still a second copy of the model, and a pair of
 * copies is what took a 15 GiB node down.
 */

export type EmbeddingWorkerState = "cold" | "warming" | "ready" | "failed";

interface PendingRequest {
  id: string;
  expected: number;
  expectsScores: boolean;
  /** Resolve with the vectors alone, or with the reply that names the model. */
  withModel?: boolean;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** What a caller may ask of a submission; `withModel` survives the queue. */
interface SubmitOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  withModel?: boolean;
}

/** One positive number from the environment, or the fallback. */
function positive(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const REWARM_DELAYS_MS = [2_000, 10_000, 30_000, 60_000, 300_000];
/** A spawn waits this long for the previous child to disappear before refusing. */
const EXIT_TIMEOUT_MS = 5_000;

let worker: ChildProcess | undefined;
let state: EmbeddingWorkerState = "cold";
let rewarmTimer: ReturnType<typeof setTimeout> | undefined;
let rewarmAttempt = 0;
let warmInFlight: Promise<void> | undefined;
let spawnInFlight: Promise<ChildProcess> | undefined;
let stopping = false;
const pending = new Map<string, PendingRequest>();
const failedWorkers = new WeakSet<ChildProcess>();
/** Every forked child that has not closed; the container may hold only one model. */
const children = new Set<ChildProcess>();

export function embeddingWorkerState(): EmbeddingWorkerState {
  return state;
}

/**
 * The deadline every embedding caller resolves, in milliseconds.
 *
 * A caller may pass the budget it has left (a capture receipt's window, for
 * example); the configured `EMBEDDING_TIMEOUT_MS` is the ceiling. A node
 * without AVX2 needs a batch longer than the 120 s default, and a fixed cap in
 * a caller used to ignore that setting and lose the child on every slow batch.
 */
export function embeddingDeadlineMs(requested?: number): number {
  const configured = positive(process.env.EMBEDDING_TIMEOUT_MS, 120_000);
  const budget = Number.isFinite(requested) && (requested as number) > 0 ? (requested as number) : configured;
  return Math.max(1, Math.min(budget, configured));
}

/** Zero disables the ceiling; a positive value recycles the child above it. */
function rssCeilingMb(): number {
  return positive(process.env.EMBEDDING_CHILD_MAX_RSS_MB, 0);
}

function localEmbeddingRequired(): boolean {
  return usesLocalEmbeddings();
}

/** Overridable only so tests can exercise the IPC contract without a model. */
function workerEntry(): URL {
  const override = process.env.RETAINDB_EMBEDDING_WORKER_ENTRY;
  if (override) {
    return override.startsWith("file:") ? new URL(override) : pathToFileURL(resolve(override));
  }
  const source = import.meta.url.endsWith(".ts");
  return new URL(source ? "./workers/native-embedding-process.ts" : "./engine/workers/native-embedding-process.js", import.meta.url);
}

function loaderArguments(): string[] {
  const args: string[] = [];
  for (let index = 0; index < process.execArgv.length; index++) {
    if (["--require", "--import", "--loader"].includes(process.execArgv[index])) {
      args.push(process.execArgv[index], process.execArgv[++index]);
    }
  }
  return args;
}

function settle(request: PendingRequest): void {
  pending.delete(request.id);
  clearTimeout(request.timer);
  if (request.signal && request.onAbort) request.signal.removeEventListener("abort", request.onAbort);
  // An idle worker must not keep a CLI or a test process alive, but a pending
  // request must: otherwise the process can exit before the answer arrives.
  if (!pending.size) {
    worker?.unref();
    worker?.channel?.unref();
  }
}

function rejectAll(error: Error): void {
  for (const request of [...pending.values()]) {
    settle(request);
    request.reject(error);
  }
}

/** Stop a child that may still be alive; a reaped child is not an error. */
function killChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  // The cluster's AppArmor profile answers EACCES for every signal (dmesg:
  // operation="signal" requested_mask="send"), and a developer machine cannot
  // reproduce that denial. The seam exists so the rest of the contract — "a
  // child that cannot be removed restarts the process" — is testable.
  if (process.env.RETAINDB_EMBEDDING_KILL_DISABLED === "1") return;
  try {
    child.kill("SIGKILL");
  } catch {
    // The child is already gone; the caller still replaces it.
  }
}

interface WorkerProcess {
  pid: number;
  ppid: number;
}

/**
 * Processes whose command line runs the worker entry, as the operating system
 * reports them. This is the only evidence that survives a lost ChildProcess
 * handle: during the 5692aff rollout a 1.11 GB child stayed alive while a
 * replacement was forked next to it.
 */
function listWorkerProcesses(marker: string): WorkerProcess[] {
  if (process.platform === "linux") return listFromProc(marker);
  return listFromPs(marker);
}

function listFromProc(marker: string): WorkerProcess[] {
  const found: WorkerProcess[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      if (!readFileSync(`/proc/${name}/cmdline`, "utf8").includes(marker)) continue;
      const status = readFileSync(`/proc/${name}/status`, "utf8");
      found.push({ pid, ppid: Number(/^PPid:\s+(\d+)/m.exec(status)?.[1] ?? 0) });
    } catch {
      // The process exited between listing and reading it.
    }
  }
  return found;
}

function listFromPs(marker: string): WorkerProcess[] {
  try {
    const output = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" });
    return output.split("\n").flatMap(line => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!match || Number(match[1]) === process.pid || !match[3].includes(marker)) return [];
      return [{ pid: Number(match[1]), ppid: Number(match[2]) }];
    });
  } catch {
    return [];
  }
}

/** Resident memory of a process in megabytes, or undefined when unreadable. */
function residentMb(pid: number | undefined): number | undefined {
  if (!pid) return undefined;
  try {
    if (process.platform === "linux") {
      const kb = Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]);
      return Number.isFinite(kb) ? Math.round(kb / 1024) : undefined;
    }
    const kb = Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim());
    return Number.isFinite(kb) ? Math.round(kb / 1024) : undefined;
  } catch {
    return undefined;
  }
}

/** Resolves when the child is gone, or after the timeout. */
async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise(resolve => {
    // Ref'd on purpose: a spawn in progress must keep the process alive, or a
    // CLI exits in the gap between killing the old child and forking the new one.
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("close", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Ref'd pause: the caller is mid-transition and must not let the loop drain. */
function pause(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Resolves when a pid the supervisor does not own is gone, or after the timeout. */
async function waitForGone(pids: number[], timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let alive = pids.filter(isAlive);
  while (alive.length && Date.now() < deadline) {
    await pause(25);
    alive = alive.filter(isAlive);
  }
  return alive;
}

/**
 * Kill every worker this supervisor no longer holds and wait for it to leave.
 *
 * Only processes started by this API process or reparented to init are touched,
 * so a second server on the same machine keeps its own child.
 */
async function reapStrays(marker: string): Promise<void> {
  const candidates = listWorkerProcesses(marker).filter(entry => entry.ppid === process.pid || entry.ppid === 1);
  if (!candidates.length) return;
  for (const entry of candidates) {
    console.warn(`[EmbeddingProcess] killing stray worker pid ${entry.pid}`);
    try {
      process.kill(entry.pid, "SIGKILL");
    } catch {
      // Already gone; the wait below confirms it.
    }
  }
  const alive = await waitForGone(candidates.map(entry => entry.pid), EXIT_TIMEOUT_MS);
  if (alive.length) {
    // Same AppArmor denial as in spawnSlot: a stray we cannot signal is a model
    // we cannot account for, and forking next to it is the second copy this
    // supervisor exists to prevent. Restart the container instead.
    console.error(`[EmbeddingProcess] stray worker pid ${alive.join(", ")} survived SIGKILL; exiting so the container restarts with a clean process tree`);
    process.exit(1);
  }
}

/**
 * Fork a child only when the slot is empty: tracked children must be gone and no
 * stray may remain. A refusal here keeps one model in the container and lets the
 * rewarm retry, which is always better than two copies.
 */
async function spawnSlot(): Promise<ChildProcess> {
  const entry = workerEntry();
  for (const child of children) killChild(child);
  for (const child of [...children]) {
    if (!(await waitForExit(child, EXIT_TIMEOUT_MS))) {
      // AppArmor in this cluster denies signal delivery between peers (dmesg:
      // operation="signal" requested_mask="send" denied_mask="send", and kill(2)
      // answers EACCES), so killChild cannot remove a child no matter how often
      // it is called. Refusing to spawn would leave the API degraded until a
      // human intervenes — that is what turned one slow embedding into ninety
      // minutes of 503s. Exiting hands the container to kubelet, which tears
      // down the whole pid namespace and starts exactly one clean child.
      console.error(`[EmbeddingProcess] pid ${child.pid} survived SIGKILL for ${EXIT_TIMEOUT_MS}ms; exiting so the container restarts with a clean process tree`);
      process.exit(1);
    }
    children.delete(child);
  }
  await reapStrays(entry.pathname);
  if (!entry.pathname.endsWith(".ts") && !existsSync(entry)) {
    state = "failed";
    throw new Error(`Embedding process entry is missing: ${entry.pathname}`);
  }
  const source = entry.pathname.endsWith(".ts");
  const child = fork(entry, [], {
    execArgv: source ? loaderArguments() : [],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { ...process.env, RETAINDB_EMBEDDING_WORKER: "1", TSX_DISABLE_CACHE: "1" },
  });
  children.add(child);
  worker = child;
  console.info(`[EmbeddingProcess] started pid ${child.pid}`);
  child.on("message", (message: unknown) => onMessage(child, message));
  child.on("error", (error) => failWorker(child, error));
  child.on("close", (code, signal) => {
    children.delete(child);
    if (worker !== child) return;
    worker = undefined;
    console.warn(`[EmbeddingProcess] exited pid ${child.pid} (code ${code}, signal ${signal})`);
    failWorker(child, new Error(`Embedding process exited before completing the request (code ${code}, signal ${signal})`));
  });
  return child;
}

/** One spawn at a time, so two callers cannot each fork a child. */
async function ensureWorker(): Promise<ChildProcess> {
  if (worker && worker.exitCode === null && worker.signalCode === null) return worker;
  if (!spawnInFlight) {
    spawnInFlight = spawnSlot().finally(() => {
      spawnInFlight = undefined;
    });
  }
  return spawnInFlight;
}

function failWorker(child: ChildProcess, error: Error): void {
  // kill() on an already-reaped child emits "error", which lands back here.
  // Without this guard that is an infinite recursion, and the uncaught
  // RangeError kills a process that was only reporting a child failure.
  const first = !failedWorkers.has(child);
  failedWorkers.add(child);
  rejectAll(error);
  state = "failed";
  if (worker === child) worker = undefined;
  // Always attempt the kill: a child marked failed by an earlier event may still
  // be alive, and the rewarm below must not add a second model next to it.
  killChild(child);
  if (!first || stopping) return;
  scheduleRewarm();
}

function scheduleRewarm(immediate = false): void {
  if (stopping || !localEmbeddingRequired() || rewarmTimer) return;
  const delay = immediate ? 0 : REWARM_DELAYS_MS[Math.min(rewarmAttempt, REWARM_DELAYS_MS.length - 1)];
  if (!immediate) rewarmAttempt++;
  rewarmTimer = setTimeout(() => {
    rewarmTimer = undefined;
    warmEmbeddings().catch(() => {});
  }, delay);
  rewarmTimer.unref?.();
}

/**
 * A child that grew past its ceiling is replaced before it can grow into the
 * container limit. Recycling one child deliberately is cheaper than the kernel
 * killing the container, and it keeps exactly one model resident.
 */
function maybeRecycle(child: ChildProcess): void {
  const ceiling = rssCeilingMb();
  if (!ceiling) return;
  const rss = residentMb(child.pid);
  if (rss === undefined || rss <= ceiling) return;
  console.warn(`[EmbeddingProcess] recycling pid ${child.pid}: ${rss} MB above the ${ceiling} MB ceiling`);
  state = "failed";
  if (worker === child) worker = undefined;
  killChild(child);
  rewarmAttempt = 0;
  scheduleRewarm(true);
}

function onMessage(child: ChildProcess, message: unknown): void {
  if (!message || typeof message !== "object" || !("id" in message)) return;
  const { id } = message as { id: unknown };
  if (typeof id !== "string") return;
  const request = pending.get(id);
  if (!request) return;
  if ("error" in message && typeof (message as { error: unknown }).error === "string") {
    settle(request);
    state = "failed";
    request.reject(new Error((message as { error: string }).error));
    return;
  }
  if (request.expectsScores) {
    const scores = (message as { scores?: unknown }).scores;
    if (!Array.isArray(scores) || scores.length !== request.expected || !scores.every(value => typeof value === "number" && Number.isFinite(value))) {
      settle(request);
      state = "failed";
      child.kill("SIGKILL");
      request.reject(new Error("Embedding process returned invalid scores"));
      return;
    }
    settle(request);
    state = "ready";
    rewarmAttempt = 0;
    request.resolve(scores);
    maybeRecycle(child);
    return;
  }
  const vectors = (message as { vectors?: unknown }).vectors;
  if (!Array.isArray(vectors) || vectors.length !== request.expected || !vectors.every(row =>
    Array.isArray(row) && row.length > 0 && row.every(value => typeof value === "number" && Number.isFinite(value)))) {
    settle(request);
    state = "failed";
    child.kill("SIGKILL");
    request.reject(new Error("Embedding process returned invalid vectors"));
    return;
  }
  settle(request);
  state = "ready";
  rewarmAttempt = 0;
  // The child is the process that loaded the model, so it names it. Without this
  // the chunk row stores embedding_model: null and the dashboard has no model to
  // plot, which is exactly how 111 embedded chunks still showed as "no labelled
  // embeddings".
  const model = (message as { model?: unknown }).model;
  request.resolve(request.withModel
    ? { vectors, model: typeof model === "string" && model ? model : null }
    : vectors);
  maybeRecycle(child);
}

/** The reason an aborted caller sees, without repeating the fallback message. */
function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Embedding request aborted");
}

let inFlight: Promise<unknown> = Promise.resolve();

/**
 * One request at a time. The child is a single thread holding the only copy of
 * the models, so overlapping submissions buy no throughput and multiply its
 * ONNX arena until the container is OOM-killed.
 */
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = inFlight.then(task);
  inFlight = run.then(() => undefined, () => undefined);
  return run;
}

function submit(message: Record<string, unknown>, expected: number, expectsScores: boolean, options: SubmitOptions): Promise<any> {
  if (process.env.RETAINDB_EMBEDDING_WORKER === "1") {
    return Promise.reject(new Error("The embedding worker cannot call itself"));
  }
  if (options.signal?.aborted) return Promise.reject(abortReason(options.signal));
  return serialized(() => dispatch(message, expected, expectsScores, options));
}

function dispatch(message: Record<string, unknown>, expected: number, expectsScores: boolean, options: SubmitOptions): Promise<any> {
  // The caller may abort while its request waits in the queue.
  if (options.signal?.aborted) return Promise.reject(abortReason(options.signal));
  const timeoutMs = embeddingDeadlineMs(options.timeoutMs);
  return ensureWorker().then(child => startRequest(child, message, expected, expectsScores, timeoutMs, options), error => {
    state = "failed";
    scheduleRewarm();
    throw error;
  });
}

function startRequest(child: ChildProcess, message: Record<string, unknown>, expected: number, expectsScores: boolean, timeoutMs: number, options: SubmitOptions): Promise<any> {
  if (state !== "ready") state = "warming";
  child.ref();
  child.channel?.ref();
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const request: PendingRequest = {
      id, expected, expectsScores, resolve, reject, signal: options.signal, withModel: options.withModel,
      timer: setTimeout(() => {
        if (!pending.has(id)) return;
        settle(request);
        // The child is still working on this text. Killing it here would discard
        // a computation that is about to finish, and under this cluster's
        // AppArmor policy the kill cannot even be delivered (EACCES), so the
        // child is told to abandon the request instead: it aborts its provider
        // call, which closes that connection, and the caller gets the timeout.
        // The late reply is ignored because the request is no longer pending; a
        // child that never answers is caught by the RSS ceiling and by the spawn
        // path's self-exit.
        child.send?.({ id, abort: true }, () => {});
        request.reject(new Error(`Embedding attempt timed out after ${timeoutMs}ms`));
      }, timeoutMs),
    };
    request.timer.unref?.();
    if (options.signal) {
      request.onAbort = () => {
        if (!pending.has(id)) return;
        settle(request);
        child.send?.({ id, abort: true }, () => {});
        request.reject(abortReason(options.signal!));
      };
      options.signal.addEventListener("abort", request.onAbort, { once: true });
    }
    pending.set(id, request);
    child.send({ ...message, id }, error => {
      if (!error || !pending.has(id)) return;
      settle(request);
      reject(error);
      failWorker(child, error);
    });
  });
}

export function requestEmbeddings(texts: string[], options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<number[][]> {
  if (!texts.length) return Promise.resolve([]);
  return submit({ texts }, texts.length, false, options);
}

/**
 * The same queue as `requestEmbeddings`, but the reply keeps the model name the
 * worker loaded. A chunk row cannot be labelled without it, and an unlabelled
 * vector is invisible to every per-model view.
 */
export function requestEmbeddingsWithModel(texts: string[], options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<{ vectors: number[][]; model: string | null }> {
  if (!texts.length) return Promise.resolve({ vectors: [], model: null });
  return submit({ texts }, texts.length, false, { ...options, withModel: true });
}

export function scoreInProcess(query: string, passages: string[], options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<number[]> {
  if (!passages.length) return Promise.resolve([]);
  return submit({ query, passages }, passages.length, true, options);
}

/** Warm the model once at startup so the first real search is not the one paying for loading. */
export function warmEmbeddings(): Promise<void> {
  if (!localEmbeddingRequired()) return Promise.resolve();
  if (warmInFlight) return warmInFlight;
  if (state === "ready") return Promise.resolve();
  state = "warming";
  warmInFlight = (async () => {
    try {
      await requestEmbeddings(["warmup"]);
      state = "ready";
      rewarmAttempt = 0;
    } catch (error) {
      state = "failed";
      scheduleRewarm();
      throw error;
    } finally {
      warmInFlight = undefined;
    }
  })();
  return warmInFlight;
}

export async function stopEmbeddingWorker(): Promise<void> {
  stopping = true;
  if (rewarmTimer) clearTimeout(rewarmTimer);
  rewarmTimer = undefined;
  // A spawn in flight would otherwise leave a child behind after the stop.
  if (spawnInFlight) await spawnInFlight.catch(() => undefined);
  rejectAll(new Error("Embedding process stopped"));
  state = "cold";
  const tracked = [...children];
  children.clear();
  worker = undefined;
  for (const child of tracked) killChild(child);
  await Promise.all(tracked.map(child => waitForExit(child, EXIT_TIMEOUT_MS)));
}

process.once("exit", () => {
  for (const child of children) killChild(child);
  worker?.kill("SIGKILL");
});
