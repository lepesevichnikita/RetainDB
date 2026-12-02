import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const fixture = pathToFileURL(fileURLToPath(new URL("./fixtures/embedding-worker.ts", import.meta.url))).toString();
process.env.RETAINDB_EMBEDDING_WORKER_ENTRY = fixture;
delete process.env.RETAINDB_EMBEDDING_WORKER;
// Every test here exercises the local worker, so pin the mode: an ambient
// OPENAI_API_KEY would otherwise switch the default to remote and leave the
// worker cold.
process.env.EMBEDDING_MODE = "local";

test("embeddings are produced by a separate process and mark the worker ready", async (t) => {
  const { requestEmbeddings, embeddingWorkerState, stopEmbeddingWorker } = await import("../src/engine/embedding-process.js");
  t.after(() => stopEmbeddingWorker());

  assert.equal(embeddingWorkerState(), "cold");
  const vectors = await requestEmbeddings(["alpha", "beta"]);

  assert.deepEqual(vectors, [[5, 1], [4, 1]]);
  assert.equal(embeddingWorkerState(), "ready");
});

test("concurrent callers share one worker without receiving each other's vectors", async (t) => {
  const { requestEmbeddings, stopEmbeddingWorker } = await import("../src/engine/embedding-process.js");
  t.after(() => stopEmbeddingWorker());

  const [slow, fast, secondSlow] = await Promise.all([
    requestEmbeddings(["slow"]),
    requestEmbeddings(["fast"]),
    requestEmbeddings(["slow"]),
  ]);

  assert.deepEqual(slow, [[4, 1]]);
  assert.deepEqual(fast, [[4, 1]]);
  assert.deepEqual(secondSlow, [[4, 1]]);
});

test("one failed request rejects only that caller and the next success restores readiness", async (t) => {
  const { requestEmbeddings, embeddingWorkerState, stopEmbeddingWorker } = await import("../src/engine/embedding-process.js");
  t.after(() => stopEmbeddingWorker());

  await assert.rejects(requestEmbeddings(["explode"]), /fixture inference failed/);
  assert.equal(embeddingWorkerState(), "failed");
  assert.deepEqual(await requestEmbeddings(["fine"]), [[4, 1]]);
  assert.equal(embeddingWorkerState(), "ready");
});

test("a timed-out request reports failure and the same worker serves the next call", async (t) => {
  // A timeout used to mark the supervisor failed and kill the child. That kill
  // cannot be delivered here (AppArmor answers EACCES), so the state machine is
  // now: reject the caller, leave the single child running, keep serving.
  const { requestEmbeddings, embeddingWorkerState, stopEmbeddingWorker } = await import("../src/engine/embedding-process.js");
  t.after(() => stopEmbeddingWorker());

  await assert.rejects(requestEmbeddings(["hang"], { timeoutMs: 200 }), /timed out/i);
  assert.equal(embeddingWorkerState(), "warming", "a timed-out cold start leaves the worker warming, not dead");
  assert.deepEqual(await requestEmbeddings(["after"]), [[5, 1]]);
  assert.equal(embeddingWorkerState(), "ready");
});

test("an aborted caller does not block later work", async (t) => {
  const { requestEmbeddings, stopEmbeddingWorker } = await import("../src/engine/embedding-process.js");
  t.after(() => stopEmbeddingWorker());

  const controller = new AbortController();
  const pending = requestEmbeddings(["slow"], { signal: controller.signal });
  controller.abort(new Error("caller went away"));

  await assert.rejects(pending, /caller went away/);
  assert.deepEqual(await requestEmbeddings(["next"]), [[4, 1]]);
});

test("warming the worker reports ready", async (t) => {
  const { warmEmbeddings, embeddingWorkerState, stopEmbeddingWorker } = await import("../src/engine/embedding-process.js");
  t.after(() => stopEmbeddingWorker());

  await warmEmbeddings();
  assert.equal(embeddingWorkerState(), "ready");
});

test("reranking runs in the same worker instead of blocking the API process", async (t) => {
  const { scoreInProcess, stopEmbeddingWorker } = await import("../src/engine/embedding-process.js");
  t.after(() => stopEmbeddingWorker());

  const scores = await scoreInProcess("query", ["short", "a much longer passage"]);
  assert.equal(scores.length, 2);
  assert.ok(Math.abs(scores[1] - scores[0]) > 0);
});

test("a dying embedding process is reported without taking the caller down", async (t) => {
  const { requestEmbeddings, embeddingWorkerState, stopEmbeddingWorker } = await import("../src/engine/embedding-process.js");
  t.after(async () => {
    delete process.env.RETAINDB_FIXTURE_EXIT_IMMEDIATELY;
    await stopEmbeddingWorker();
  });

  process.env.RETAINDB_FIXTURE_EXIT_IMMEDIATELY = "1";
  await assert.rejects(requestEmbeddings(["boom"]), /exited|restarted|channel|closed/i);
  assert.equal(embeddingWorkerState(), "failed");

  delete process.env.RETAINDB_FIXTURE_EXIT_IMMEDIATELY;
  assert.deepEqual(await requestEmbeddings(["ok"]), [[2, 1]]);
  assert.equal(embeddingWorkerState(), "ready");
});

test("a capture embeds with the model name the worker loaded", async (t) => {
  // This is the label the dashboard groups by. A vector without it is stored but
  // invisible: 111 embedded chunks and "No labelled embeddings in this project".
  const { requestEmbeddingsWithModel, requestEmbeddings, stopEmbeddingWorker } = await import("../src/engine/embedding-process.js");
  t.after(() => stopEmbeddingWorker());

  const reply = await requestEmbeddingsWithModel(["labelled"]);
  assert.deepEqual(reply.vectors, [[8, 1]]);
  assert.equal(reply.model, "fixture/model", "the worker names the model it produced the vectors with");
  assert.deepEqual(await requestEmbeddings(["plain"]), [[5, 1]], "the plain call still returns bare vectors");
});

test("a timed-out request leaves its child alive instead of stacking a second model", async (t) => {
  // The supervisor used to kill the child on a timeout and fork a replacement.
  // In this cluster AppArmor denies signal delivery between peers (kill answers
  // EACCES, dmesg records operation="signal" denied_mask="send"), so the kill
  // never landed: the old child stayed alive, every later spawn refused, and the
  // API served 503s until a pod restart. The contract now is that a timeout
  // rejects the caller and leaves the single child in place.
  const { requestEmbeddings, stopEmbeddingWorker } = await import("../src/engine/embedding-process.js");
  const dir = mkdtempSync(path.join(tmpdir(), "retaindb-embedding-"));
  const pidFile = path.join(dir, "pids");
  process.env.RETAINDB_FIXTURE_PID_FILE = pidFile;
  t.after(async () => {
    delete process.env.RETAINDB_FIXTURE_PID_FILE;
    await stopEmbeddingWorker();
    rmSync(dir, { recursive: true, force: true });
  });

  // Warm the first child before the timeout: on a slow runner the fixture may
  // not have recorded its pid yet when a 200 ms deadline fires.
  assert.deepEqual(await requestEmbeddings(["warm"]), [[4, 1]]);
  await assert.rejects(requestEmbeddings(["hang"], { timeoutMs: 200 }), /timed out/i);
  assert.deepEqual(await requestEmbeddings(["after"]), [[5, 1]], "the same child must answer the next request");

  const pids = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
  assert.equal(pids.length, 1, "a timeout must not fork a replacement child");
  assert.doesNotThrow(() => process.kill(pids[0], 0), "the timed-out child must still be alive");
});

test("the embedding deadline comes from EMBEDDING_TIMEOUT_MS", async () => {
  // The node has no AVX2 and a shared CPU, so the built-in 120 s deadline is
  // shorter than one multilingual-e5 batch takes there. Without this override
  // every request times out, the supervisor replaces the child, and readiness
  // never comes back.
  const moduleUrl = pathToFileURL(fileURLToPath(new URL("../src/engine/embedding-process.ts", import.meta.url))).toString();
  const script = `import { requestEmbeddings } from ${JSON.stringify(moduleUrl)};
try {
  await requestEmbeddings(["hang"]);
  console.log("NO_TIMEOUT");
} catch (error) {
  console.log("ERR " + error.message);
}
process.exit(0);`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, RETAINDB_EMBEDDING_WORKER_ENTRY: fixture, EMBEDDING_TIMEOUT_MS: "250" },
    timeout: 30_000,
  });

  assert.match(stdout, /timed out after 250ms/);
});

test("a child that cannot be signalled restarts the process instead of wedging it", async () => {
  // AppArmor in the cluster denies signal delivery between peers, so the
  // supervisor can never remove a child by killing it. Serving on with a child
  // it cannot replace kept /health at 503 for ninety minutes; the contract now is
  // that the process exits and lets kubelet restart it with a clean process tree.
  const moduleUrl = pathToFileURL(fileURLToPath(new URL("../src/engine/embedding-process.ts", import.meta.url))).toString();
  const script = `import { requestEmbeddings } from ${JSON.stringify(moduleUrl)};
await requestEmbeddings(["warm"]);
// Ref'd on purpose: the worker is unref'd while idle, so without this the
// script would exit 0 before the recycle path could prove itself.
setTimeout(() => { console.log("STILL_SERVING"); process.exit(0); }, 20000);`;
  const failure = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: {
      ...process.env,
      RETAINDB_EMBEDDING_WORKER_ENTRY: fixture,
      RETAINDB_EMBEDDING_KILL_DISABLED: "1",
      EMBEDDING_CHILD_MAX_RSS_MB: "1",
    },
    timeout: 40_000,
  }).then(() => undefined, error => error as { code?: number; stdout?: string; stderr?: string });

  assert.ok(failure, "the process must exit instead of serving with an unremovable child");
  assert.equal(failure.code, 1, "the exit code must ask kubelet for a restart");
  assert.match(String(failure.stderr), /restarts with a clean process tree/);
  assert.doesNotMatch(String(failure.stdout), /STILL_SERVING/);
});

test("a caller that awaits only the embedding stays alive until the answer arrives", async () => {
  // The worker is unref'd while idle so a CLI can exit; it has to be ref'd while
  // a request is pending, or the process exits and the pending test is cancelled
  // with "the event loop has already resolved".
  const moduleUrl = pathToFileURL(fileURLToPath(new URL("../src/engine/embedding-process.ts", import.meta.url))).toString();
  const script = `import { requestEmbeddings } from ${JSON.stringify(moduleUrl)};
const vectors = await requestEmbeddings(["keepalive-text"]);
console.log(JSON.stringify(vectors));`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, RETAINDB_EMBEDDING_WORKER_ENTRY: fixture },
    timeout: 30_000,
  });

  assert.deepEqual(JSON.parse(stdout.trim().split("\n").pop()!), [[14, 1]]);
});

test("a burst reaches the worker one inference at a time", async (t) => {
  // The child holds the only copy of the ONNX models, and every overlapping
  // inference multiplies its arena. Three concurrent callers must therefore run
  // in sequence: each reply carries the number of inferences running when it
  // started, and a serialised queue keeps that number at one.
  const { requestEmbeddings, stopEmbeddingWorker } = await import("../src/engine/embedding-process.js");
  t.after(() => stopEmbeddingWorker());

  const replies = await Promise.all([
    requestEmbeddings(["observe"]),
    requestEmbeddings(["observe"]),
    requestEmbeddings(["observe"]),
  ]);

  assert.deepEqual(replies.map(vectors => vectors[0][0]), [1, 1, 1]);
});

test("a child left behind by an earlier supervisor is killed before the first request", async (t) => {
  // The 5692aff rollout proved that tracking ChildProcess objects is not enough:
  // a 1.11 GB worker stayed alive while a second 2.23 GB worker was forked, and
  // the pair pushed the container from 4Gi into OOM. The supervisor therefore
  // reconciles with the operating system on every spawn: any process running the
  // worker entry is a stray and must be gone before the replacement starts.
  const { requestEmbeddings, stopEmbeddingWorker } = await import("../src/engine/embedding-process.js");
  await stopEmbeddingWorker();
  const dir = mkdtempSync(path.join(tmpdir(), "retaindb-stray-"));
  const pidFile = path.join(dir, "pids");
  process.env.RETAINDB_FIXTURE_PID_FILE = pidFile;
  const stray = fork(fileURLToPath(new URL("./fixtures/embedding-worker.ts", import.meta.url)), [], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: { ...process.env, RETAINDB_EMBEDDING_WORKER: "1" },
  });
  t.after(async () => {
    delete process.env.RETAINDB_FIXTURE_PID_FILE;
    stray.kill("SIGKILL");
    await stopEmbeddingWorker();
    rmSync(dir, { recursive: true, force: true });
  });

  // Wait until the stray exists as a real process, so the assertion cannot pass
  // because it never started.
  const readPids = () => {
    try {
      return readFileSync(pidFile, "utf8").trim().split("\n").filter(Boolean).map(Number);
    } catch {
      return [];
    }
  };
  for (let attempt = 0; attempt < 100 && !readPids().length; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const strayPid = readPids()[0];

  assert.deepEqual(await requestEmbeddings(["served"]), [[6, 1]]);
  const pids = readPids();

  assert.equal(pids.length, 2, "the stray must not be reused or duplicated");
  assert.equal(pids[0], strayPid);
  assert.throws(() => process.kill(strayPid, 0), /ESRCH/, "the stray child must be dead");
  assert.doesNotThrow(() => process.kill(pids[1], 0), "the serving child must be alive");
});

test("the native capture budget is the configured deadline, not a fixed two minutes", async () => {
  // native-capture stamped every receipt with a 120 s deadline and native
  // embeddings capped the value again at 120 s, so EMBEDDING_TIMEOUT_MS=600000
  // changed nothing: the production log still showed 119972 ms timeouts, each of
  // which cost a child. Both places must resolve one configured value.
  const moduleUrl = pathToFileURL(fileURLToPath(new URL("../src/engine/native-embeddings.ts", import.meta.url))).toString();
  const script = `import { embedNativeCapture } from ${JSON.stringify(moduleUrl)};
for (const budget of [10000000, 150]) {
  try {
    await embedNativeCapture(["hang"], budget);
    console.log(budget + " NO_TIMEOUT");
  } catch (error) {
    console.log(budget + " ERR " + error.message);
  }
}
process.exit(0);`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, RETAINDB_EMBEDDING_WORKER_ENTRY: fixture, EMBEDDING_TIMEOUT_MS: "250" },
    timeout: 60_000,
  });

  assert.match(stdout, /10000000 ERR .* timed out after 250ms/, "the configured deadline must cap the receipt budget");
  assert.match(stdout, /150 ERR .* timed out after 150ms/, "a tighter receipt budget must still win");
});

test("the child is recycled when its resident memory crosses the configured ceiling", async (t) => {
  // The ONNX arena grows with every batch and never returns pages on its own;
  // left alone one worker reached 2.23 GB. A ceiling turns that into a planned
  // restart of a single child instead of a container the kernel has to kill.
  const { requestEmbeddings, stopEmbeddingWorker } = await import("../src/engine/embedding-process.js");
  const dir = mkdtempSync(path.join(tmpdir(), "retaindb-rss-"));
  const pidFile = path.join(dir, "pids");
  process.env.RETAINDB_FIXTURE_PID_FILE = pidFile;
  process.env.EMBEDDING_CHILD_MAX_RSS_MB = "1";
  t.after(async () => {
    delete process.env.RETAINDB_FIXTURE_PID_FILE;
    delete process.env.EMBEDDING_CHILD_MAX_RSS_MB;
    await stopEmbeddingWorker();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.deepEqual(await requestEmbeddings(["first"]), [[5, 1]]);
  assert.deepEqual(await requestEmbeddings(["second"]), [[6, 1]]);

  const pids = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
  assert.equal(pids.length, 2, "crossing the ceiling must replace the child once");
  assert.throws(() => process.kill(pids[0], 0), /ESRCH/, "the over-budget child must be dead");
  assert.doesNotThrow(() => process.kill(pids[1], 0), "the replacement child must be alive");
});
