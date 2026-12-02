import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const runFile = promisify(execFile);
// stdin must be closed, not an open pipe: the hook reads its payload to EOF.
function runHook(cwd, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [hookPath], { cwd, env, stdio: ["ignore", "ignore", "ignore"] });
    child.on("exit", resolve);
    child.on("error", resolve);
  });
}

const hookPath = fileURLToPath(new URL("../plugin/scripts/session-start.mjs", import.meta.url));
const recorderPath = fileURLToPath(new URL("./fixtures/index-recorder.mjs", import.meta.url));

/**
 * A session start must index the repository it works in without being asked:
 * that is what makes the graph, the symbols and the reference edges exist for a
 * project nobody manually indexed. The indexer is incremental through its
 * manifest, so this is safe to run on every session.
 */
test("a session start indexes the repository it runs in", { timeout: 60_000 }, async () => {
  const work = mkdtempSync(join(tmpdir(), "retaindb-autoindex-"));
  const repository = join(work, "repo");
  const log = join(work, "index.log");
  try {
    chmodSync(recorderPath, 0o755);
    await runFile("mkdir", ["-p", repository]);
    await runFile("git", ["-C", repository, "init", "-q"]);
    await runHook(repository, { ...process.env, RETAINDB_INDEX_COMMAND: recorderPath, RETAINDB_TEST_INDEX_LOG: log, RETAINDB_BASE_URL: "http://127.0.0.1:9", RETAINDB_EMBEDDING_MODE: "server" });
    const recorded = await waitForLines(log, 1);
    assert.equal(recorded.length, 1, "the hook must invoke the indexer once");
    assert.equal(recorded[0].argv[0], "--root");
    assert.equal(recorded[0].argv[1], realpathSync(repository));

    const quietLog = join(work, "quiet.log");
    await runHook(repository, { ...process.env, RETAINDB_AUTO_INDEX: "false", RETAINDB_INDEX_COMMAND: recorderPath, RETAINDB_TEST_INDEX_LOG: quietLog, RETAINDB_BASE_URL: "http://127.0.0.1:9", RETAINDB_EMBEDDING_MODE: "server" });
    await new Promise(resolve => setTimeout(resolve, 800));
    assert.equal(existsSync(quietLog), false, "RETAINDB_AUTO_INDEX=false must opt out");

    const outside = join(work, "plain");
    const plainLog = join(work, "plain.log");
    await runFile("mkdir", ["-p", outside]);
    await runHook(outside, { ...process.env, RETAINDB_INDEX_COMMAND: recorderPath, RETAINDB_TEST_INDEX_LOG: plainLog, RETAINDB_BASE_URL: "http://127.0.0.1:9", RETAINDB_EMBEDDING_MODE: "server" });
    await new Promise(resolve => setTimeout(resolve, 800));
    assert.equal(existsSync(plainLog), false, "a directory outside a work tree must not be indexed");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

async function waitForLines(path, count) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (existsSync(path)) {
      const lines = readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
      if (lines.length >= count) return lines;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return [];
}
