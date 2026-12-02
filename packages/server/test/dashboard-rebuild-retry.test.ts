import assert from "node:assert/strict";
import test from "node:test";

// A rebuild that dies on one flaky extraction used to throw away every entity it
// had already written: staged and applied in a single publish at the end. The
// retry plan is the rule that keeps a bounded number of resumes instead, while
// still giving up on a provider that is genuinely broken.
test("a failed rebuild resumes before it gives up", async () => {
  // The module builds its Prisma client at import time; a placeholder URL is all
  // the rule needs, because this test never opens a connection.
  process.env.DATABASE_URL ||= "postgresql://unused:unused@127.0.0.1:5432/unused";
  const { rebuildFailurePlan } = await import("../src/engine/dashboard-rebuild.js");
  assert.equal(rebuildFailurePlan(1), "resume", "the first failure is a provider hiccup, not a verdict");
  assert.equal(rebuildFailurePlan(2), "resume", "the second chance is what absorbs a rate limit");
  assert.equal(rebuildFailurePlan(3), "resume", "an exhausted free-tier window resets minutes later, not seconds");
  assert.equal(rebuildFailurePlan(4), "resume", "the last resume before the verdict");
  assert.equal(rebuildFailurePlan(5), "failed", "five failures in a row mean the provider is not coming back");
  assert.equal(rebuildFailurePlan(9), "failed", "the plan never resumes forever");
});
