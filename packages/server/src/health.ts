import { embeddingWorkerState } from "./engine/embedding-process.js";
import { activeEmbeddingModel, isRemoteEmbeddingConfigured, resolveEmbeddingMode, usesLocalEmbeddings } from "./engine/embedding-mode.js";
import { summariseCoverage, type EmbeddingCoverage, type ModelCount } from "./engine/embedding-coverage.js";

/**
 * Readiness is what the Service and every monitor see. It must answer within a
 * fixed budget and it must fail when a dependency is unusable: a green health
 * check on a process that cannot reach PostgreSQL or cannot embed text is worse
 * than no monitor at all.
 */

export interface DatabaseCheck { status: "ok" | "down"; latencyMs: number }
export interface EmbeddingCheck { status: "ok" | "warming" | "failed"; mode: string; model: string | null; coverage?: EmbeddingCoverage }
export interface ReadinessReport {
  status: "ok" | "degraded" | "unhealthy";
  checks: { database: DatabaseCheck; embeddings: EmbeddingCheck };
  uptimeSeconds: number;
}

const DB_TIMEOUT_MS = Number(process.env.HEALTH_DB_TIMEOUT_MS || 2_000);

let inFlightDatabaseCheck: Promise<DatabaseCheck> | undefined;

async function probeDatabase(): Promise<DatabaseCheck> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>(resolve => {
    timer = setTimeout(() => resolve(false), DB_TIMEOUT_MS);
    timer.unref?.();
  });
  const query = (async () => {
    const { db } = await import("./db/index.js");
    await db.$queryRaw`SELECT 1`;
    return true;
  })().catch(() => false);
  const ok = await Promise.race([query, timeout]);
  if (timer) clearTimeout(timer);
  return { status: ok ? "ok" : "down", latencyMs: Date.now() - started };
}

/** Concurrent probes share one query so a hanging database cannot drain the pool. */
export function checkDatabase(): Promise<DatabaseCheck> {
  if (!inFlightDatabaseCheck) {
    inFlightDatabaseCheck = probeDatabase().finally(() => { inFlightDatabaseCheck = undefined; });
  }
  return inFlightDatabaseCheck;
}

function embeddingCheck(): EmbeddingCheck {
  const mode = resolveEmbeddingMode();
  // The route name is configuration, not a literal: readiness must report what the
  // deployment actually asks for, or an operator debugs the wrong model.
  const model = activeEmbeddingModel(mode);
  if (!usesLocalEmbeddings(mode)) {
    return { status: isRemoteEmbeddingConfigured(mode) ? "ok" : "failed", mode, model };
  }
  const state = embeddingWorkerState();
  const status = state === "ready" ? "ok" : state === "failed" ? "failed" : "warming";
  return { status, mode, model };
}

/** How long a computed coverage is reused. The count changes over minutes, probes arrive over seconds. */
const COVERAGE_TTL_MS = 60_000;
/** The aggregate scans every chunk, so it carries its own bound and cannot outlive the probe deadline. */
const COVERAGE_STATEMENT_TIMEOUT_MS = DB_TIMEOUT_MS - 200;
let coverageCache: { model: string; coverage: EmbeddingCoverage; computedAt: number } | null = null;

/**
 * How much of the corpus is embedded in the reporting model. The count runs beside the
 * database probe under the same deadline: an operator needs the number, but a slow aggregate
 * must never hold readiness open, so a miss omits the field rather than failing the check.
 * A computed count is reused for a minute: readiness is probed every few seconds, and a
 * GROUP BY over the whole corpus must not become a standing scan of the largest table.
 */
async function embeddingCoverage(model: string | null): Promise<EmbeddingCoverage | null> {
  if (!model) return null;
  if (coverageCache && coverageCache.model === model && Date.now() - coverageCache.computedAt < COVERAGE_TTL_MS) {
    return coverageCache.coverage;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>(resolve => {
    timer = setTimeout(() => resolve(null), DB_TIMEOUT_MS);
    timer.unref?.();
  });
  const counted = (async () => {
    const { db } = await import("./db/index.js");
    const rows = await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${COVERAGE_STATEMENT_TIMEOUT_MS}`);
      return tx.$queryRaw<ModelCount[]>`
        SELECT NULLIF(metadata->>'embedding_model', '') AS model, count(*)::int AS count
        FROM chunks WHERE embedding IS NOT NULL GROUP BY 1`;
    });
    return summariseCoverage(rows, model);
  })().catch(() => null);
  const coverage = await Promise.race([counted, deadline]);
  if (timer) clearTimeout(timer);
  if (coverage) coverageCache = { model, coverage, computedAt: Date.now() };
  return coverage;
}

export async function readReadiness(): Promise<ReadinessReport> {
  const embeddings = embeddingCheck();
  const [database, coverage] = await Promise.all([checkDatabase(), embeddingCoverage(embeddings.model)]);
  const checks = { database, embeddings: { ...embeddings, ...(coverage ? { coverage } : {}) } };
  const status = database.status === "down" ? "unhealthy" : embeddings.status === "ok" ? "ok" : "degraded";
  return { status, checks, uptimeSeconds: Math.round(process.uptime()) };
}
