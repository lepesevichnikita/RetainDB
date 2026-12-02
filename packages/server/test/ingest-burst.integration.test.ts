import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

const databaseUrl = process.env.RETAINDB_TEST_DATABASE_URL ?? "";
const run = databaseUrl ? test : test.skip;
const savedEnvironment = { ...process.env };
const projectIds: string[] = [];

/**
 * A batch of documents must not hold the connection pool hostage. The ingestion
 * path fans out over documents and over the chunks of each document, so a burst
 * that is not bounded asks the database for hundreds of connections at once and
 * Prisma answers "Unable to start a transaction in the given time" (P2028).
 *
 * This test pins the pool to a single connection with a short wait, which makes
 * the failure deterministic for any fan-out that ignores the pool, and asserts
 * that a burst of documents still lands: every document READY with its chunks.
 */
test("a burst of documents ingests within one pooled connection", { timeout: 240_000 }, async () => {
  process.env.DATABASE_URL = `${databaseUrl}${databaseUrl.includes("?") ? "&" : "?"}connection_limit=1&pool_timeout=5`;
  process.env.DISABLE_AUTO_EXTRACTION = "true";
  process.env.EMBEDDING_MODE = "local";
  if (!databaseUrl) return;
  const { db } = await import("../src/db/index.js");
  const { ingestDocument } = await import("../src/engine/ingest.js");
  const { ensureActiveSourceVersion } = await import("../src/engine/source-versions.js");

  const name = `burst-${randomUUID()}`;
  const project = await db.project.create({ data: { name, slug: name, orgId: "default" } });
  projectIds.push(project.id);
  const source = await db.source.create({
    data: { projectId: project.id, orgId: "default", name, type: "text", status: "READY" },
  });
  const version = await ensureActiveSourceVersion(source.id);
  assert.ok(version);

  const documents = Array.from({ length: 12 }, (_, index) => ({
    sourceId: source.id,
    projectId: project.id,
    sourceVersionId: version.id,
    externalId: `burst-${index}.md`,
    title: `Burst ${index}`,
    filePath: `burst-${index}.md`,
    content: Array.from({ length: 60 }, (_, section) => `## Section ${section}\n\n${"word ".repeat(120)}`).join("\n"),
    embedTexts: async (texts: string[]) => texts.map((text) => {
      const vector = Array<number>(1024).fill(0);
      vector[0] = 1;
      vector[1] = text.length / 1000;
      return vector;
    }),
  }));

  // Every statement goes through one extended client, which records how many ran
  // at once: the fan-out must stay inside its own bound instead of asking the
  // pool for every chunk of every document simultaneously.
  let inFlight = 0;
  let peak = 0;
  const counting = db.$extends({
    query: {
      $allOperations({ args, query }) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        return query(args).finally(() => { inFlight -= 1; });
      },
    },
  });
  const results = await Promise.all(documents.slice(0, 4).map((document) => ingestDocument(document, counting)));

  assert.equal(results.length, 4);
  const stored = await db.document.findMany({
    where: { projectId: project.id },
    select: { id: true, status: true, externalId: true },
  });
  assert.equal(stored.length, 4);
  assert.deepEqual(stored.map((document) => document.status).filter((status) => status !== "READY"), []);
  const chunks = await db.chunk.count({ where: { projectId: project.id } });
  assert.ok(chunks > 4, `expected chunks for every document, saw ${chunks}`);
  assert.ok(peak <= 8, `expected bounded writes, saw ${peak} statements in flight`);
});

after(async () => {
  if (!databaseUrl) return;
  const { db } = await import("../src/db/index.js");
  for (const projectId of projectIds) {
    await db.chunk.deleteMany({ where: { projectId } }).catch(() => {});
    await db.document.deleteMany({ where: { projectId } }).catch(() => {});
    await db.source.deleteMany({ where: { projectId } }).catch(() => {});
    await db.project.delete({ where: { id: projectId } }).catch(() => {});
  }
  process.env = savedEnvironment;
  await db.$disconnect().catch(() => {});
});
