import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const databaseUrl = process.env.RETAINDB_TEST_DATABASE_URL ?? "";
const run = databaseUrl ? test : test.skip;

/**
 * Readiness is probed every few seconds by the platform, and the corpus count it
 * reports is a GROUP BY over every chunk in the table. Recomputed on every probe,
 * that count becomes a standing scan of the largest table in the database, which is
 * the opposite of what a health check should cost.
 *
 * The count changes slowly, so it is cached for a minute. This test asks twice in a
 * row and requires the second answer to be the same computed object: a fresh object
 * means the aggregate ran twice.
 */
run("readiness reports the corpus count from a cache, not a scan per probe", { timeout: 120_000 }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.EMBEDDING_MODE = process.env.EMBEDDING_MODE || "local";
  const { db } = await import("../src/db/index.js");
  const { readReadiness } = await import("../src/health.js");

  const name = `health-cache-${randomUUID()}`;
  const project = await db.project.create({ data: { name, slug: name, orgId: "default" } });
  const source = await db.source.create({
    data: { projectId: project.id, name, type: "FILE", config: {} },
  });
  const document = await db.document.create({
    data: { projectId: project.id, sourceId: source.id, title: "readiness fixture", status: "READY" },
  });
  await db.$executeRawUnsafe(
    `INSERT INTO chunks (id, "documentId", "projectId", content, "chunkType", "chunkIndex", metadata, embedding, "createdAt", "updatedAt")
     VALUES (gen_random_uuid(), '${document.id}', '${project.id}', 'readiness fixture chunk', 'text', 0, '{"embedding_model":"fixture"}'::jsonb, '[${Array.from({ length: 1024 }, (_, index) => (index === 0 ? 1 : 0)).join(",")}]'::vector, NOW(), NOW())`
  );

  const first = await readReadiness();
  const second = await readReadiness();
  assert.ok(first.checks.embeddings.coverage, "a configured model must report coverage");
  assert.equal(
    second.checks.embeddings.coverage,
    first.checks.embeddings.coverage,
    "the second probe must reuse the computed coverage"
  );
});
