import assert from "node:assert/strict";
import { test } from "node:test";

import { extractionFailure, extractionModelName, extractionRetryBudget } from "../src/engine/extraction-outcome.js";

// A rebuild that dies at chunk N must say which route answered and why it stopped.
// Without both, an operator sees "did not return a complete response" and has to
// guess whether the provider truncated, refused, or was never a chat model.

test("a truncated answer names the served route and the finish reason", () => {
  const message = extractionFailure({ finish_reason: "length", message: { content: "{\"entit" } }, "groq/openai/gpt-oss-120b");
  assert.match(message, /groq\/openai\/gpt-oss-120b/);
  assert.match(message, /finish_reason=length/);
});

test("a refusal is reported as a refusal, not as a missing response", () => {
  const message = extractionFailure({ finish_reason: "stop", message: { content: null, refusal: "cannot help" } }, "retaindb extract");
  assert.match(message, /refusal=cannot help/);
});

test("an empty answer names the route instead of blaming the graph", () => {
  const message = extractionFailure({ finish_reason: "stop", message: { content: "" } }, "embeddings free");
  assert.match(message, /embeddings free/);
  assert.match(message, /empty/);
});

test("the memory path prefers its own route, then the extraction route", () => {
  assert.equal(extractionModelName({ MEMORY_EXTRACTION_MODEL: "chat free", EXTRACTION_MODEL: "retaindb extract" }), "chat free");
  assert.equal(extractionModelName({ EXTRACTION_MODEL: "retaindb extract" }), "retaindb extract");
  assert.equal(extractionModelName({}), "gpt-4o-mini");
});

test("a truncated answer is retried once with a larger budget, and only then", () => {
  assert.equal(extractionRetryBudget(2500, "length"), 5000, "a truncated answer gets double, not the same limit");
  assert.equal(extractionRetryBudget(2500, "stop"), null, "a complete answer is never retried");
  assert.equal(extractionRetryBudget(2500, "content_filter"), null, "a refusal or filter is not a token problem");
  assert.equal(extractionRetryBudget(6000, "length"), 8000, "the budget is capped, so a runaway chunk cannot burn the provider");
});
