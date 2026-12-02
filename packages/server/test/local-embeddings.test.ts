import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * Recall and native capture must share one model session, and that session must
 * live in the embedding process. These vectors arrive over IPC from the child,
 * so the test also proves the API process is not loading ONNX itself.
 */
test("local recall and native capture share one embedding process", {
  skip: process.env.RETAINDB_TEST_LOCAL_EMBEDDINGS === "false",
  timeout: 180_000,
}, async (context) => {
  const previousMode = process.env.EMBEDDING_MODE;
  process.env.EMBEDDING_MODE = "local";
  const { embedLocal } = await import("../src/engine/embeddings-local.js");
  const { embedNativeCapture } = await import("../src/engine/native-embeddings.js");
  const { embeddingWorkerState, stopEmbeddingWorker } = await import("../src/engine/embedding-process.js");
  context.after(async () => {
    if (previousMode === undefined) delete process.env.EMBEDDING_MODE;
    else process.env.EMBEDDING_MODE = previousMode;
    await stopEmbeddingWorker();
  });

  const texts = [
    "Verify PostgreSQL database backup checksums before restoring a database.",
    "Check the database backup checksum before PostgreSQL recovery.",
    "Fresh strawberries and whipped cream make a summer dessert.",
  ];
  // A queued hook can race the first query on cold start. Both must use the same model session.
  const [vectors, captured, concurrentQuery] = await Promise.all([
    embedLocal(texts), embedNativeCapture([texts[0]]), embedLocal([texts[0]]),
  ]);

  assert.equal(vectors.length, 3);
  // The capture path names the model it used, or the chunk row stores a vector
  // the dashboard can never plot.
  const { LOCAL_EMBEDDING_MODEL } = await import("../src/engine/embeddings-local.js");
  assert.equal(captured.model, LOCAL_EMBEDDING_MODEL);
  // Batching changes the last float bits of a vector: the same text embedded in
  // a different batch composition differs in rounding order, not in meaning.
  const maxDelta = (left: number[], right: number[]) => Math.max(...left.map((value, index) => Math.abs(value - right[index])));
  assert.ok(maxDelta(captured.vectors[0], vectors[0]) < 1e-4, "capture must use the same model session as recall");
  assert.ok(maxDelta(concurrentQuery[0], vectors[0]) < 1e-4, "a concurrent query must use the same model session");
  for (const vector of vectors) {
    assert.equal(vector.length, 1024);
    assert.ok(vector.every(Number.isFinite));
    assert.ok(Math.abs(Math.hypot(...vector) - 1) < 0.001);
  }
  const similarity = (left: number[], right: number[]) => left.reduce((sum, value, index) => sum + value * right[index], 0);
  assert.ok(similarity(vectors[0], vectors[1]) > similarity(vectors[0], vectors[2]));
  assert.equal(embeddingWorkerState(), "ready");
});
