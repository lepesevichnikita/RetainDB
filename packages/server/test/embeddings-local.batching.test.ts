import assert from "node:assert/strict";
import { test } from "node:test";

// The worker flag switches these functions from "send to the child" to "run the
// model here", which is the code path this file measures.
process.env.RETAINDB_EMBEDDING_WORKER = "1";
process.env.EMBEDDING_RERANK_BATCH_SIZE = "4";

const { crossEncoderScore, embedLocal, setCrossEncoderForTests, setLocalModelForTests } = await import("../src/engine/embeddings-local.js");

test("every text is embedded on its own so its vector never depends on its neighbours", async () => {
  // Batching looked like a throughput win until measured with the real model: a
  // batch pads rows to the longest member, and mean pooling is not invariant to
  // that padding — the same sentence moved 0.011 (cosine 0.994) when it shared a
  // call. A corpus must not mix vectors that depend on which texts travelled
  // with them.
  const calls: number[] = [];
  const model = async (text: string) => {
    calls.push(1);
    return { data: new Float32Array([text.length, 1]), tolist: () => [[text.length, 1]] };
  };
  setLocalModelForTests(model);

  const solo = await embedLocal(["alpha"]);
  const together = await embedLocal(["alpha", "beta"]);

  assert.equal(calls.length, 3, "three texts must be three inferences, never two");
  assert.deepEqual(together[0], solo[0], "a neighbour must not move an existing vector");
  assert.equal(together.length, 2);
});

test("reranking keeps every score with the passage it was computed for", async () => {
  // A batched call returns one row per pair; pairing a row with the wrong
  // passage would look like a quality regression rather than a bug.
  const seen: string[] = [];
  const reranker = async (query: string, options: { text_pair: string }) => {
    seen.push(options.text_pair);
    return [{ label: "LABEL_1", score: options.text_pair.length / 10 }];
  };
  setCrossEncoderForTests(reranker);
  setLocalModelForTests(async () => ({ data: new Float32Array([1]), tolist: () => [[1]] }));

  const scores = await crossEncoderScore("query", ["a", "bb", "ccc"]);

  assert.deepEqual(seen, ["a", "bb", "ccc"], "one call per passage, in the caller's order");
  assert.deepEqual(scores, [0.1, 0.2, 0.3], "each score belongs to its own passage");
});
