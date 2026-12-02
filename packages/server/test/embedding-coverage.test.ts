import assert from "node:assert/strict";
import { test } from "node:test";

import { summariseCoverage } from "../src/engine/embedding-coverage.js";

// A corpus mid-migration is not broken, but it silently answers less: search only compares
// vectors of one model, so chunks left in another model (or in none) drop out of results.
// Coverage is that number, stated, so an operator sees the gap instead of inferring it from
// an empty result page.

test("a corpus in one model is fully covered", () => {
  const coverage = summariseCoverage([{ model: "Xenova/multilingual-e5-large", count: 245 }], "Xenova/multilingual-e5-large");
  assert.deepEqual(coverage, { model: "Xenova/multilingual-e5-large", covered: 245, total: 245, percent: 100, unlabelled: 0, others: [] });
});

test("chunks in another model and chunks without a model are reported separately", () => {
  const coverage = summariseCoverage([
    { model: "free-embed", count: 3 },
    { model: "Xenova/multilingual-e5-large", count: 1 },
    { model: null, count: 2 },
  ], "free-embed");
  assert.equal(coverage?.covered, 3);
  assert.equal(coverage?.total, 6);
  assert.equal(coverage?.percent, 50);
  assert.equal(coverage?.unlabelled, 2, "a vector without a model name cannot be shown as covered");
  assert.deepEqual(coverage?.others, [{ model: "Xenova/multilingual-e5-large", count: 1 }]);
});

test("coverage rounds to a whole percent", () => {
  const coverage = summariseCoverage([{ model: "m", count: 2 }, { model: "n", count: 1 }], "m");
  assert.equal(coverage?.percent, 67);
});

test("no configured model or no chunks means there is no coverage to report", () => {
  assert.equal(summariseCoverage([{ model: "m", count: 5 }], null), null);
  assert.equal(summariseCoverage([], "m"), null);
  assert.equal(summariseCoverage([{ model: "m", count: 0 }], "m"), null, "an empty corpus is not 0% migrated");
});
