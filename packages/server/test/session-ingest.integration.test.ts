import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const databaseUrl = process.env.RETAINDB_TEST_DATABASE_URL ?? "";
const run = databaseUrl ? test : test.skip;

/**
 * A captured session must store its messages.
 *
 * The session writer builds message rows with a `conversationId`, and the
 * Message model declares no such field, so Prisma rejects the whole createMany.
 * ingestSession catches that rejection, the route answers success with zero
 * memories, and the user's conversation is gone while every surface says the
 * capture worked.
 *
 * This test asks the two questions a user would ask: are my messages there, and
 * did the call report an error it hid behind a 200.
 */
run("a captured session stores its messages and reports no hidden error", { timeout: 240_000 }, async () => {
  process.env.DISABLE_AUTO_EXTRACTION = "true";
  process.env.DATABASE_URL = databaseUrl;
  const { db } = await import("../src/db/index.js");
  const { ingestSession } = await import("../src/engine/memory/ingest.js");

  const name = `session-${randomUUID()}`;
  const project = await db.project.create({ data: { name, slug: name, orgId: "default" } });
  const sessionId = randomUUID();
  const startedAt = new Date("2026-12-02T09:00:00Z");

  const result = await ingestSession({
    sessionId,
    projectId: project.id,
    orgId: "default",
    messages: [
      { role: "user", content: "RetainDB must keep the messages of a captured session.", timestamp: startedAt },
      { role: "assistant", content: "The capture writes them before it extracts memories.", timestamp: new Date(startedAt.getTime() + 1000) },
    ],
  });

  // The session row carries the caller's id, while message rows point at the
  // session's own row id: count through the relation, not by reusing the id.
  const stored = await db.message.count({ where: { session: { sessionId } } });
  assert.equal(stored, 2, "both messages of the captured session must be stored");
  assert.deepEqual(result.errors, [], `a successful capture must not carry an error: ${result.errors.join("; ")}`);
});
