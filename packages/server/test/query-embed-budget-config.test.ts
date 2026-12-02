import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * The operator's switch to disable the query-embedding budget.
 *
 * withBudget treats a budget of zero or less as "wait for the embedding" — the mode
 * an operator wants when the embedder is fast and they would rather have a complete
 * answer than a partial one. The retriever read the setting with `Number(value) || 2500`,
 * so "0" became 2500 and the switch did not exist: the documented unlimited mode could
 * not be selected at all.
 *
 * The setting is read at import time, so this file sets it before importing the module.
 */
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://budget:budget@127.0.0.1:1/budget";
process.env.RETAINDB_QUERY_EMBED_TIMEOUT_MS = "0";

test("a zero query-embedding budget means unlimited, not the default", async () => {
  const { QUERY_EMBED_BUDGET_MS } = await import("../src/engine/retriever.js");
  assert.equal(QUERY_EMBED_BUDGET_MS, 0, "0 must reach withBudget as unlimited");
});
