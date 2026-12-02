import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

/**
 * A hook runs inside the agent's turn: every second it waits is a second the user
 * waits for their prompt to be answered. The server is a remote process that can
 * accept a connection and then stop talking, so without a deadline the hook waits
 * for undici's 300 s default and the editor appears hung.
 *
 * This server accepts and never answers, and the hook must still finish on its own
 * budget and exit cleanly.
 */
async function startSilentServer(t) {
  const server = createServer(() => {
    // Accept the request and never write a response.
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

/** Runs one prompt hook the way an editor does: stdin payload, no terminal. */
function invokePromptHook(baseUrl) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("RETAINDB_")));
  Object.assign(env, {
    RETAINDB_BASE_URL: baseUrl,
    RETAINDB_CONFIG: join(packageRoot, "test", "absent-config.json"),
    RETAINDB_PROJECT: "hook-budget",
    RETAINDB_SESSION_ID: "hook-budget-session",
    RETAINDB_AUTO_CONTEXT: "true",
    RETAINDB_TOKEN_BUDGET: "1200",
    TSX_DISABLE_CACHE: "1",
    NODE_NO_WARNINGS: "1",
  });
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ["--import", "tsx/esm", cliPath, "hook", "--kind=prompt", "--agent=native-test"], {
      cwd: packageRoot,
      env,
      timeout: 12000,
    }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout, stderr });
    });
    child.stdin.end(JSON.stringify({ prompt: "What does the retriever do?" }));
  });
}

test("a prompt hook finishes on its own budget when the server never answers", { timeout: 20000 }, async (t) => {
  const baseUrl = await startSilentServer(t);
  const startedAt = Date.now();
  const { stdout } = await invokePromptHook(baseUrl);
  const elapsed = Date.now() - startedAt;

  // The budget is the pack deadline plus process start: anything near the transport
  // default means the hook had no deadline of its own.
  assert.ok(elapsed < 8000, `the hook must not wait for the transport default, waited ${elapsed} ms`);
  assert.equal(stdout, "", "a silent server contributes no context");
});
