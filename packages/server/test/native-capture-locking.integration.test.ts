import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PrismaClient } from "@prisma/client";

const databaseUrl = process.env.RETAINDB_TEST_DATABASE_URL;
const run = databaseUrl ? test : test.skip;

/**
 * A capture whose embedding is still running must not hold a database
 * transaction or a row lock. The provider can take minutes on a small host, and
 * while it worked the old code kept `messages` locked FOR UPDATE inside an
 * `idle in transaction` session, so an unrelated write to the same row — a
 * retry stamp, a project delete, a manual fix — waited until the model answered.
 */
run("a capture keeps no transaction while its embedding runs", { timeout: 60_000 }, async () => {
  const admin = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const databaseName = `native_lock_${randomUUID().replaceAll("-", "")}`;
  const isolatedUrl = new URL(databaseUrl!);
  isolatedUrl.pathname = `/${databaseName}`;
  await admin.$executeRawUnsafe(`CREATE DATABASE "${databaseName}"`);
  try {
    await promisify(execFile)(process.execPath, [
      fileURLToPath(new URL("../node_modules/prisma/build/index.js", import.meta.url)),
      "migrate", "deploy", "--schema", fileURLToPath(new URL("../prisma/schema.prisma", import.meta.url)),
    ], { env: { ...process.env, DATABASE_URL: isolatedUrl.toString() }, timeout: 15_000 });
    await exerciseLockFreeCapture(isolatedUrl.toString());
  } finally {
    await admin.$executeRawUnsafe(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
    await admin.$disconnect();
  }
});

async function exerciseLockFreeCapture(isolatedDatabaseUrl: string): Promise<void> {
  const keys = ["DATABASE_URL", "ENCRYPTION_KEY", "EMBEDDING_MODE", "REMOTE_INFERENCE_REQUIRED", "INFERENCE_TIMEOUT_MS", "INFERENCE_BASE_URL", "EMBEDDING_INFERENCE_BASE_URL", "NATIVE_CAPTURE_EMBEDDING_TIMEOUT_MS"];
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  let calls = 0;
  let embeddingStarted: () => void = () => {};
  const started = new Promise<void>(resolve => { embeddingStarted = resolve; });
  let releaseEmbedding: () => void = () => {};
  const released = new Promise<void>(resolve => { releaseEmbedding = resolve; });
  const inference = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    calls++;
    embeddingStarted();
    await released;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ embeddings: [Array.from({ length: 1024 }, (_, index) => index === 0 ? 1 : 0)] }));
  });
  await new Promise<void>(resolve => inference.listen(0, "127.0.0.1", resolve));
  const address = inference.address();
  assert.ok(address && typeof address !== "string");
  Object.assign(process.env, {
    DATABASE_URL: isolatedDatabaseUrl, ENCRYPTION_KEY: randomBytes(32).toString("hex"),
    EMBEDDING_MODE: "remote", REMOTE_INFERENCE_REQUIRED: "true", INFERENCE_TIMEOUT_MS: "30000",
    INFERENCE_BASE_URL: `http://127.0.0.1:${address.port}`, EMBEDDING_INFERENCE_BASE_URL: `http://127.0.0.1:${address.port}`,
    NATIVE_CAPTURE_EMBEDDING_TIMEOUT_MS: "30000",
  });
  const { db } = await import("../src/db/index.js");
  const capturePath = "../src/engine/native-capture.js";
  const capture = await import(capturePath);
  const project = await db.project.create({ data: { orgId: "default", name: randomUUID(), slug: randomUUID() } });
  try {
    const receipt = await capture.acceptNativeCapture({
      orgId: "default", projectId: project.id, sessionId: "locking", agentId: "test", hookType: "prompt",
      data: { prompt: "This receipt stalls in the embedding provider while others write." },
    });
    await Promise.race([started, delay(20_000).then(() => assert.fail("Capture never reached the embedding provider"))]);
    assert.equal(calls, 1);

    // Nothing may hold the message row or an open transaction while the model works:
    // the probe write has its own 1.5 s statement budget and must land regardless.
    const probe = new PrismaClient({ datasources: { db: { url: isolatedDatabaseUrl } } });
    try {
      await probe.$executeRawUnsafe(`SET statement_timeout = '1500ms'`);
      await probe.$executeRawUnsafe(
        `UPDATE messages SET metadata = metadata || '{"probe":"during-embed"}'::jsonb WHERE id = $1`,
        receipt.id,
      );
      const [openTransactions] = await probe.$queryRawUnsafe<Array<{ count: bigint }>>(
        `SELECT COUNT(*)::bigint AS count FROM pg_stat_activity
         WHERE datname = current_database() AND state = 'idle in transaction'`,
      );
      assert.equal(Number(openTransactions.count), 0, "The capture path must not sit idle inside a transaction");
    } finally {
      await probe.$disconnect();
    }

    // The claim is a lease, so another worker skips the row instead of racing it.
    const stalled = await db.message.findUniqueOrThrow({ where: { id: receipt.id } });
    const stalledMetadata = stalled.metadata as Record<string, unknown>;
    assert.equal(stalledMetadata.native_capture_state, "processing");
    assert.ok(stalledMetadata.retry_at, "A claimed capture must carry a lease");
    // A second drain returns the in-flight run, so the receipt is not picked up twice.
    void capture.drainNativeCaptures();
    await delay(150);
    assert.equal(calls, 1, "A leased capture must not be handed to another drain");

    releaseEmbedding();
    let state: unknown = null;
    for (let attempt = 0; attempt < 300; attempt++) {
      const message = await db.message.findUniqueOrThrow({ where: { id: receipt.id } });
      state = (message.metadata as Record<string, unknown>).native_capture_state;
      if (state === "indexed") break;
      await delay(20);
    }
    assert.equal(state, "indexed", "The released capture must finish indexing");
    const indexed = await db.message.findUniqueOrThrow({ where: { id: receipt.id } });
    assert.equal((indexed.metadata as Record<string, unknown>).probe, "during-embed", "The probe write must survive the capture's own update");
    const chunks = await db.chunk.count({ where: { document: { projectId: project.id } } });
    assert.ok(chunks > 0, "An indexed capture must store searchable chunks");
  } finally {
    releaseEmbedding();
    const embeddingsPath = "../src/engine/native-embeddings.js";
    const embeddings = await import(embeddingsPath);
    await capture.drainNativeCaptures();
    await embeddings.stopNativeEmbeddingProcess();
    await db.project.delete({ where: { id: project.id } });
    await db.$disconnect();
    inference.closeAllConnections();
    await new Promise<void>(resolve => inference.close(() => resolve()));
    for (const key of keys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  }
}
