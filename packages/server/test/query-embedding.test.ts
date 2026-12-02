import assert from "node:assert/strict";
import { test } from "node:test";
import { embeddingDegradationReason, memoiseByQuery, withBudget } from "../src/engine/query-embedding.js";

/**
 * Memory answers even when the machine is slow, so the two behaviours the
 * retriever depends on are tested on their own: a budget that expires without
 * hanging, and one computation shared by everyone asking the same question.
 */
test("an embedding that outlives its budget expires instead of hanging", async () => {
  const never = new Promise<number>(() => {});
  const started = Date.now();
  const outcome = await withBudget(never, 50);
  const elapsed = Date.now() - started;

  assert.equal(outcome.status, "expired");
  assert.ok(elapsed < 1000, `the budget must end the wait, took ${elapsed} ms`);
});

test("an embedding inside its budget is returned as computed", async () => {
  const outcome = await withBudget(Promise.resolve({ vector: [0.1, 0.2], model: "fixture" }), 5000);

  assert.equal(outcome.status, "ready");
  assert.deepEqual(outcome.status === "ready" ? outcome.value : null, { vector: [0.1, 0.2], model: "fixture" });
});

test("a rejected embedding rejects rather than reporting a budget expiry", async () => {
  await assert.rejects(() => withBudget(Promise.reject(new Error("embedder is down")), 5000), /embedder is down/);
});

test("callers asking the same question share one computation", async () => {
  let calls = 0;
  const compute = memoiseByQuery(async (query: string) => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return `embedding for ${query}`;
  });

  const [first, second] = await Promise.all([compute("Same  Question"), compute("same question")]);
  const third = await compute("another question");

  assert.equal(calls, 2, "the repeated question must not reach the model twice");
  assert.equal(first, second);
  assert.equal(third, "embedding for another question");
});

test("a failed computation is not remembered as the answer", async () => {
  let calls = 0;
  const compute = memoiseByQuery(async () => {
    calls += 1;
    if (calls === 1) throw new Error("first attempt failed");
    return "recovered";
  });

  await assert.rejects(() => compute("question"), /first attempt failed/);
  assert.equal(await compute("question"), "recovered");
});

test("a spent budget and a broken embedder are reported as different reasons", () => {
  assert.deepEqual(embeddingDegradationReason(null), []);
  assert.deepEqual(
    embeddingDegradationReason("query embedding exceeded 2500 ms"),
    ["embedding_budget_exceeded"],
  );
  assert.deepEqual(embeddingDegradationReason("connect ECONNREFUSED"), ["embedding_unavailable"]);
});
