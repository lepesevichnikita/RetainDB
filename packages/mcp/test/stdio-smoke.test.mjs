import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const serverPath = fileURLToPath(new URL("../dist/server.js", import.meta.url));
const packageRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * The published package is what a client installs, so the test talks to the
 * built file over stdio exactly as a client does: one initialize frame in, one
 * JSON-RPC result out naming the server. A package whose dist is missing or
 * whose dependency list cannot be installed never reaches this answer.
 */
test("the built server answers an MCP initialize over stdio", { timeout: 60_000 }, async () => {
  if (!existsSync(serverPath)) {
    await new Promise((resolve, reject) => {
      const build = spawn("npm", ["run", "build"], { cwd: packageRoot, stdio: "inherit" });
      build.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`build exited ${code}`))));
    });
  }
  const child = spawn(process.execPath, [serverPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, RETAINDB_BASE_URL: "http://127.0.0.1:9", RETAINDB_API_KEY: "test-key" },
  });
  const answer = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error(`no initialize answer; stderr=${stderr}`)), 15_000);
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      const line = buffer.split("\n").find((candidate) => candidate.trim().startsWith("{"));
      if (!line) return;
      clearTimeout(timer);
      resolve(JSON.parse(line));
    });
    child.on("exit", (code) => reject(new Error(`server exited ${code}; stderr=${stderr}`)));
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "1" } },
    })}\n`);
  }).finally(() => child.kill());

  assert.equal(answer.jsonrpc, "2.0");
  assert.equal(answer.id, 1);
  assert.ok(answer.result?.serverInfo?.name, `initialize must name the server, saw ${JSON.stringify(answer)}`);
});
