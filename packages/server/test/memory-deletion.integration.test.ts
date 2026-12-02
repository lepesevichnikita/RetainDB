import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const databaseUrl = process.env.RETAINDB_TEST_DATABASE_URL ?? "";
const run = databaseUrl ? test : test.skip;

/**
 * A deleted memory must stop answering.
 *
 * DELETE /v1/memory/:id is a soft delete: it sets expiresAt to now. Search filters
 * validUntil and isActive but never expiresAt, so the memory keeps coming back as a
 * confident answer after the user deleted it. A memory store that cannot forget is
 * not a memory store, so this test writes two memories, deletes one the way the route
 * does, and asks the same question again.
 */
run("a memory deleted through the API stops appearing in search", { timeout: 240_000 }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.EMBEDDING_MODE = "local";
  const { db } = await import("../src/db/index.js");
  const { searchMemories } = await import("../src/engine/memory/search.js");

  const name = `memory-delete-${randomUUID()}`;
  const project = await db.project.create({ data: { name, slug: name, orgId: "default" } });
  const keptContent = "The deploy checklist requires a database backup checksum before release.";
  const deletedContent = "The deploy checklist requires a database backup password rotation before release.";
  const kept = await db.memory.create({
    data: {
      projectId: project.id,
      orgId: "default",
      scope: "PROJECT",
      memoryType: "constraint",
      content: keptContent,
      importance: 0.8,
      confidence: 0.9,
      isActive: true,
    },
  });
  const deleted = await db.memory.create({
    data: {
      projectId: project.id,
      orgId: "default",
      scope: "PROJECT",
      memoryType: "constraint",
      content: deletedContent,
      importance: 0.8,
      confidence: 0.9,
      isActive: true,
    },
  });
  // A deterministic vector so the test exercises the SQL policy, not a model's opinion.
  const vector = `[${Array.from({ length: 1024 }, (_, index) => (index === 0 ? 1 : 0)).join(",")}]`;
  await db.$executeRawUnsafe(`UPDATE memories SET embedding = '${vector}'::vector WHERE id IN ('${kept.id}', '${deleted.id}')`);
  // The route's own delete: expiresAt set to now, row still isActive.
  await db.memory.update({ where: { id: deleted.id }, data: { expiresAt: new Date() } });

  const results = await searchMemories({
    query: "deploy checklist backup",
    projectId: project.id,
    orgId: "default",
    topK: 10,
    questionDate: new Date(),
  });
  const ids = results.map((memory) => memory.memory.id);
  assert.ok(ids.includes(kept.id), "the live memory must be found");
  assert.ok(!ids.includes(deleted.id), "a deleted memory must not be returned as an answer");
});
