import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { cpuQuota, workerThreads } from "../src/engine/embedding-batching.js";

test("the cpu quota comes from the cgroup that actually limits the container", () => {
  // A two-core quota on a four-core host still reports four cores to os.cpus(),
  // and a backend that trusts that oversubscribes and slows down.
  const root = mkdtempSync(path.join(tmpdir(), "retaindb-cgroup-"));

  try {
    writeFileSync(path.join(root, "cpu.max"), "200000 100000\n");
    assert.equal(cpuQuota(root), 2);

    writeFileSync(path.join(root, "cpu.max"), "max 100000\n");
    assert.equal(cpuQuota(root), undefined);

    // cgroup v1 layout
    rmSync(path.join(root, "cpu.max"));
    mkdirSync(path.join(root, "cpu"));
    writeFileSync(path.join(root, "cpu", "cpu.cfs_quota_us"), "150000\n");
    writeFileSync(path.join(root, "cpu", "cpu.cfs_period_us"), "100000\n");
    assert.equal(cpuQuota(root), 1.5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("threads follow the quota, round up a fractional one, and never exceed the host", () => {
  const root = mkdtempSync(path.join(tmpdir(), "retaindb-threads-"));

  try {
    writeFileSync(path.join(root, "cpu.max"), "200000 100000\n");
    assert.equal(workerThreads(undefined, root), 2);
    assert.equal(workerThreads("1", root), 1);
    // An explicit override is the operator's measurement, not a guess, so only
    // the physical core count caps it.
    assert.equal(workerThreads("3", root), 3);

    writeFileSync(path.join(root, "cpu.max"), "150000 100000\n");
    assert.equal(workerThreads(undefined, root), 2, "a fractional core must still get a thread");

    writeFileSync(path.join(root, "cpu.max"), "max 100000\n");
    assert.ok(workerThreads(undefined, root) >= 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
