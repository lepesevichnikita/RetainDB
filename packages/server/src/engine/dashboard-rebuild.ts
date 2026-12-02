import { createHash, randomUUID } from "node:crypto";
import { prisma, Prisma, type Transaction } from "../db/index.js";
import { embedBatch } from "./embeddings.js";
import { visibleKnowledgeChunks } from "./entity-graph.js";
import { vectorLiteral, type ChunkGraph } from "./entity-graph-write.js";
import { readEntityClaims, saveExtractedGraph } from "./extractor.js";
import { evidenceDigest } from "./knowledge/claims.js";
import { EMBEDDING_DIMENSIONS } from "./repo-index/receipt.js";

export type RebuildKind = "graph" | "knowledge";
interface Job { id: string; org_id: string; project_id: string | null; kind: RebuildKind; cursor_id: string; lease_token: string; total: number | null; attempts: number }
interface Chunk {
  id: string; projectId: string; documentId: string; sourceId: string; sourceVersionId: string | null;
  content: string; chunkType: string | null;
}
type Prepared = { kind: "knowledge"; model: string; vector: number[] } | { kind: "graph"; claims: ChunkGraph };
interface Staged { chunk_id: string; input_digest: string; payload: Prepared }
const INTERVAL_MS = 2_000;
const KNOWLEDGE_TIMEOUT_MS = 60_000;
const KNOWLEDGE_TIMEOUT_MESSAGE = "Embedding provider timed out. Check the configured provider before retrying.";
class KnowledgeDeadlineExceeded extends Error {}
class RebuildInputChanged extends Error {}
const chunkFields = Prisma.sql`c.id, c."projectId", c."documentId", d."sourceId", d."sourceVersionId", c.content, c."chunkType"`;

export function graphRebuildConfigured() {
  return Boolean(process.env.EXTRACTION_MODEL?.trim() && process.env.OPENAI_API_KEY?.trim() && process.env.OPENAI_BASE_URL?.trim());
}

export async function enqueueDashboardRebuild(orgId: string, project: string | undefined, kind: RebuildKind) {
  const [job] = await prisma.$queryRaw<{ id: string }[]>`
    INSERT INTO dashboard_rebuilds (id, org_id, project_id, kind)
    VALUES (${randomUUID()}, ${orgId}, ${project ?? null}, ${kind})
    ON CONFLICT (org_id) WHERE status IN ('queued', 'running') DO NOTHING RETURNING id`;
  return job;
}

async function claimJob() {
  const [job] = await prisma.$queryRaw<Job[]>`
    UPDATE dashboard_rebuilds SET status = 'running', lease_token = ${randomUUID()}, lease_until = now() + interval '5 minutes'
    WHERE id = (SELECT id FROM dashboard_rebuilds WHERE status IN ('queued', 'running')
      AND (lease_until IS NULL OR lease_until <= now()) ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING id, org_id, project_id, kind, cursor_id, lease_token, total, attempts`;
  return job;
}

function eligible(job: Job) {
  // The job row is written by an HTTP round-trip, so a chunk created just before the request can still
  // carry a later timestamp than the job. The window tolerates that skew; anything that genuinely
  // changes while the job runs is still caught by the digest fence in lockCurrentChunk and the
  // countEligible re-check at publish.
  return Prisma.sql`${visibleKnowledgeChunks(job.project_id ?? undefined, job.org_id)}
    AND c."createdAt" <= (SELECT created_at AT TIME ZONE 'UTC' + interval '1 second' FROM dashboard_rebuilds WHERE id = ${job.id})
    ${job.kind === "knowledge" ? Prisma.sql`AND c.embedding IS NULL` : Prisma.empty}`;
}

async function countEligible(db: Pick<Transaction, "$queryRaw">, job: Job) {
  const [row] = await db.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS count ${eligible(job)}`;
  return row.count;
}

function readBatch(job: Job) {
  return prisma.$queryRaw<Chunk[]>`SELECT ${chunkFields}
    ${eligible(job)} AND c.id > ${job.cursor_id} ORDER BY c.id LIMIT ${job.kind === "graph" ? 1 : 8}`;
}

function inputDigest(chunk: Chunk) {
  const { id, projectId, documentId, sourceVersionId, chunkType, content } = chunk;
  return createHash("sha256").update(JSON.stringify([id, projectId, documentId, sourceVersionId, chunkType, content])).digest("hex");
}

async function lockCurrentChunk(tx: Transaction, job: Job, item: Staged) {
  const [chunk] = await tx.$queryRaw<Chunk[]>`SELECT ${chunkFields} ${eligible(job)} AND c.id = ${item.chunk_id}
    FOR NO KEY UPDATE OF c FOR SHARE OF d, s`;
  if (!chunk || inputDigest(chunk) !== item.input_digest) throw new RebuildInputChanged();
  return chunk;
}

async function embedKnowledgeWithinLease(texts: string[]) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new KnowledgeDeadlineExceeded(KNOWLEDGE_TIMEOUT_MESSAGE);
      reject(error);
      controller.abort(error);
    }, KNOWLEDGE_TIMEOUT_MS);
  });
  try { return await Promise.race([deadline, embedBatch(texts, undefined, controller.signal)]); }
  finally { clearTimeout(timer); }
}

async function prepareKnowledge(chunks: Chunk[]): Promise<Prepared[]> {
  const { vectors, model } = await embedKnowledgeWithinLease(chunks.map(({ content }) => content));
  if (!model || vectors.length !== chunks.length || vectors.some((vector) => !validVector(vector))) {
    throw new Error("Embedding provider returned invalid vectors or did not identify the model.");
  }
  return vectors.map(vector => ({ kind: "knowledge", model, vector }));
}

function validVector(vector: number[]) {
  return vector.length === EMBEDDING_DIMENSIONS && vector.every((n) => Number.isFinite(Math.fround(n))) && vector.some((n) => Math.fround(n) !== 0);
}

async function prepareGraph([chunk]: Chunk[]): Promise<Prepared[]> {
  if (!graphRebuildConfigured()) throw new Error("Graph extraction is not configured.");
  // Two retries absorb a single rate limit or a truncated completion; without
  // them one flaky answer abandoned a rebuild that had already staged 66 chunks.
  const claims = await readEntityClaims(chunk.content, chunk.chunkType ?? "text", { timeout: 60_000, maxRetries: 2 });
  return [{ kind: "graph", claims }];
}

function claimFilter(job: Job) {
  return Prisma.sql`WHERE id = ${job.id} AND lease_token = ${job.lease_token} AND lease_until > now()`;
}

async function lockJob(tx: Transaction, job: Job) {
  const [row] = await tx.$queryRaw<{ processed: number }[]>`SELECT processed FROM dashboard_rebuilds ${claimFilter(job)} FOR UPDATE`;
  return row;
}

async function stageBatch(job: Job, chunks: Chunk[], total: number) {
  const payloads = await (job.kind === "graph" ? prepareGraph(chunks) : prepareKnowledge(chunks));
  if (job.kind === "graph") return applyGraphBatch(job, chunks, payloads, total);
  const rows = chunks.map((chunk, index) => Prisma.sql`(${job.id}, ${chunk.id}, ${inputDigest(chunk)}, ${JSON.stringify(payloads[index])}::jsonb)`);
  await prisma.$transaction(async (tx) => {
    if (!await lockJob(tx, job)) return;
    await tx.$executeRaw`INSERT INTO dashboard_rebuild_items (job_id, chunk_id, input_digest, payload) VALUES ${Prisma.join(rows)}`;
    await tx.$executeRaw`UPDATE dashboard_rebuilds SET cursor_id = ${chunks[chunks.length - 1].id},
      processed = processed + ${chunks.length}, total = ${total}, lease_token = NULL, lease_until = NULL WHERE id = ${job.id}`;
  }, { timeout: 10_000 });
}

/**
 * A graph chunk is applied as soon as it is extracted instead of being staged
 * for one publish at the end. The old order meant a provider hiccup on chunk 120
 * threw away the entities built for the first 119, and the dashboard stayed at
 * zero while a rebuild crawled towards the finish line. Cursor, processed count
 * and the written graph move in one transaction, so a requeue resumes exactly
 * where the last committed chunk stopped.
 */
async function applyGraphBatch(job: Job, chunks: Chunk[], payloads: Prepared[], total: number) {
  const rows = chunks.map((chunk, index) => Prisma.sql`(${job.id}, ${chunk.id}, ${inputDigest(chunk)}, ${JSON.stringify(payloads[index])}::jsonb)`);
  await prisma.$transaction(async (tx) => {
    if (!await lockJob(tx, job)) return;
    for (let index = 0; index < chunks.length; index++) {
      const item: Staged = { chunk_id: chunks[index].id, input_digest: inputDigest(chunks[index]), payload: payloads[index] };
      await applyPrepared(tx, job, item);
    }
    // The graph moves as it is extracted, but the digest still has to outlive the batch:
    // publication compares it again so a chunk that changed mid-rebuild is caught
    // instead of completing a graph built from text nobody can see any more.
    await tx.$executeRaw`INSERT INTO dashboard_rebuild_items (job_id, chunk_id, input_digest, payload) VALUES ${Prisma.join(rows)}`;
    await tx.$executeRaw`UPDATE dashboard_rebuilds SET cursor_id = ${chunks[chunks.length - 1].id},
      processed = processed + ${chunks.length}, total = ${total}, lease_token = NULL, lease_until = NULL WHERE id = ${job.id}`;
  }, { timeout: 60_000 });
}

async function applyPrepared(tx: Transaction, job: Job, item: Staged) {
  const chunk = await lockCurrentChunk(tx, job, item);
  const { payload } = item;
  if (payload.kind !== job.kind) throw new Error("Staged rebuild kind mismatch.");
  if (payload.kind === "graph") return applyGraph(tx, chunk, payload.claims);
  return tx.$executeRaw`UPDATE chunks SET embedding = ${vectorLiteral(payload.vector)}::vector,
    metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('embedding_model', ${payload.model}::text),
    "updatedAt" = now() WHERE id = ${chunk.id}`;
}

/** A rebuild is an ingest path too: its graph must carry the evidence and claims that open it. */
function applyGraph(tx: Transaction, chunk: Chunk, graph: ChunkGraph) {
  return saveExtractedGraph(tx, chunk.projectId, chunk.id, graph, chunk.content, {
    sourceId: chunk.sourceId, sourceVersionId: chunk.sourceVersionId, documentId: chunk.documentId,
    contentDigest: evidenceDigest(chunk.content),
  }, "merge");
}

async function applyStaged(tx: Transaction, job: Job) {
  let cursor = "";
  let published = 0;
  for (;;) {
    const items = await tx.$queryRaw<Staged[]>`SELECT chunk_id, input_digest, payload FROM dashboard_rebuild_items
      WHERE job_id = ${job.id} AND chunk_id > ${cursor} ORDER BY chunk_id LIMIT 64`;
    if (!items.length) return published;
    for (const item of items) await applyPrepared(tx, job, item);
    cursor = items[items.length - 1].chunk_id;
    published += items.length;
  }
}

function clearStaged(tx: Transaction, job: Job) {
  return tx.$executeRaw`DELETE FROM dashboard_rebuild_items WHERE job_id = ${job.id}`;
}

/** Re-read every input the rebuild used and refuse to publish if one changed underneath it. */
async function verifyStaged(tx: Transaction, job: Job) {
  let cursor = "";
  for (;;) {
    const items = await tx.$queryRaw<Staged[]>`SELECT chunk_id, input_digest, payload FROM dashboard_rebuild_items
      WHERE job_id = ${job.id} AND chunk_id > ${cursor} ORDER BY chunk_id LIMIT 64`;
    if (!items.length) return;
    for (const item of items) await lockCurrentChunk(tx, job, item);
    cursor = items[items.length - 1].chunk_id;
  }
}

async function publishRebuild(job: Job, total: number) {
  await prisma.$transaction(async tx => {
    const locked = await lockJob(tx, job);
    if (!locked) return;
    if (locked.processed !== total || await countEligible(tx, job) !== total) throw new RebuildInputChanged();
    if (job.kind === "graph") {
      // The graph rows were applied as they were extracted; what publication adds is the
      // proof that every input still holds the content the rebuild read.
      await verifyStaged(tx, job);
      await clearStaged(tx, job);
      await tx.$executeRaw`UPDATE dashboard_rebuilds SET status = 'completed', total = ${total}, attempts = 0, error = NULL,
        lease_token = NULL, lease_until = NULL WHERE id = ${job.id}`;
      return;
    }
    if (await applyStaged(tx, job) !== total) throw new RebuildInputChanged();
    await clearStaged(tx, job);
    await tx.$executeRaw`UPDATE dashboard_rebuilds SET status = 'completed', total = ${total}, attempts = 0, error = NULL,
      lease_token = NULL, lease_until = NULL WHERE id = ${job.id}`;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000 });
}

/** A failed batch is resumed a bounded number of times; the applied work stays. */
export function rebuildFailurePlan(attempts: number): "resume" | "failed" {
  // Five attempts span roughly the length of an exhausted free-tier budget
  // window (2 + 4 + 6 + 8 minutes of backoff) without retrying forever.
  return attempts < 5 ? "resume" : "failed";
}

async function failRebuild(job: Job, error: string) {
  await prisma.$transaction(async tx => {
    if (!await lockJob(tx, job)) return;
    const attempts = job.attempts + 1;
    if (rebuildFailurePlan(attempts) === "resume") {
      // Keep the cursor and the applied graph. The pause tracks the provider's
      // own budget window: OpenRouter answers 402 "can only afford N tokens" and
      // resets after about two minutes, so a 30 second retry lands inside the
      // same exhausted window and fails for the same reason.
      await tx.$executeRaw`UPDATE dashboard_rebuilds SET status = 'running', attempts = ${attempts}, error = ${error},
        lease_token = NULL, lease_until = now() + (${attempts} * interval '2 minutes') WHERE id = ${job.id}`;
      return;
    }
    await clearStaged(tx, job);
    await tx.$executeRaw`UPDATE dashboard_rebuilds SET status = 'failed', attempts = ${attempts}, error = ${error},
      lease_token = NULL, lease_until = NULL WHERE id = ${job.id}`;
  });
}

export async function runDashboardRebuildBatch() {
  const job = await claimJob();
  if (!job) return;
  try {
    const total = job.total ?? await countEligible(prisma, job);
    const chunks = await readBatch(job);
    if (chunks.length) await stageBatch(job, chunks, total);
    else await publishRebuild(job, total);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message.slice(0, 300) : String(cause);
    // Keep the diagnostic this server authors; a provider's own message can quote the
    // request, so it is replaced by the instruction an operator can act on.
    const ours = /^Graph extraction did not return a complete response/.test(detail) ? detail : null;
    const error = cause instanceof RebuildInputChanged ? "Indexed content changed during the rebuild. Retry after ingestion settles." :
      job.kind === "graph" ? (ours
        ? `Graph extraction or storage failed: ${ours} Check the configured extraction provider before retrying.`
        : "Graph extraction or storage failed. Check the configured extraction provider before retrying.") :
      cause instanceof KnowledgeDeadlineExceeded ? KNOWLEDGE_TIMEOUT_MESSAGE :
        "Embedding or storage failed. Check the configured embedding provider before retrying.";
    await failRebuild(job, error);
  }
}

export function startDashboardRebuildWorker() {
  async function tick() {
    try { await runDashboardRebuildBatch(); }
    catch { console.warn("[dashboard] Rebuild worker could not access its queue."); }
    finally { setTimeout(tick, INTERVAL_MS).unref(); }
  }
  void tick();
}
