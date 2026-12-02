import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * The embedding worker exists to drain a Redis queue. Without Redis it has nothing
 * to drain, but it still started a loop that asked both queues for a job and slept
 * 100 ms, forever: ten wakeups a second in the API process for the lifetime of the
 * deployment, and the same in every test process.
 *
 * This test pins the rule the worker should follow: no queue, no loop.
 */
test("the embedding worker does not start a polling loop without a queue", async () => {
  const savedRedisUrl = process.env.REDIS_URL;
  const savedDatabaseUrl = process.env.DATABASE_URL;
  delete process.env.REDIS_URL;
  // The worker imports the Prisma client for its job bodies; no query runs in this test,
  // so a URL that points nowhere is enough to construct it.
  process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://idle:idle@127.0.0.1:1/idle";
  const { startEmbeddingWorker, stopEmbeddingWorker, embeddingWorkerStatus } = await import("../src/engine/workers/embedding-worker.js");

  try {
    await startEmbeddingWorker();
    const status = embeddingWorkerStatus();
    assert.equal(status.queue, "absent", "there is no queue without Redis");
    assert.equal(status.polling, false, "a worker with nothing to drain must not poll");
  } finally {
    stopEmbeddingWorker();
    if (savedRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = savedRedisUrl;
    if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedDatabaseUrl;
  }
});
