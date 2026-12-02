import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const databaseUrl = process.env.RETAINDB_TEST_DATABASE_URL ?? "";
const run = databaseUrl ? test : test.skip;

/**
 * A memory write is several statements: the row, then one relation per link, then the
 * supersession of what it replaces. They ran outside a transaction, so a late failure
 * left a committed memory with no relations while the caller was told the write did
 * not commit. The receipt and the database disagreed, which is the one thing a memory
 * store cannot afford.
 *
 * This test makes the relation step fail on purpose — the write names a memory that
 * does not exist — and requires that no row survives the failure.
 */
run("a memory whose relation fails leaves no row behind", { timeout: 120_000 }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  const { db } = await import("../src/db/index.js");
  const { writeMemoryCanonical } = await import("../src/engine/memory/write.js");

  const name = `memory-atomic-${randomUUID()}`;
  const project = await db.project.create({ data: { name, slug: name, orgId: "default" } });
  const content = `The rollout window for ${name} is Thursday at 14:00 UTC.`;
  const missing = randomUUID();

  await assert.rejects(
    writeMemoryCanonical({
      projectId: project.id,
      orgId: "default",
      memoryType: "fact",
      content,
      writeSource: "manual",
      writeMode: "direct_write" as const,
      extractionMethod: "manual",
      confidenceRaw: 0.9,
      metadata: { supersedes_ids: [missing] },
    }),
    "the write must fail when its relation cannot be stored"
  );

  const survivors = await db.memory.count({ where: { projectId: project.id } });
  assert.equal(survivors, 0, "a failed write must not leave a memory row");
});
