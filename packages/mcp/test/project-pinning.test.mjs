import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const serverPath = fileURLToPath(new URL("../dist/server.js", import.meta.url));
const packageRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * A session's memory belongs to the repository the session runs in.
 *
 * The server resolved a project once, by asking for the first project the API returned,
 * and cached it for the life of the process. Every session — whatever directory it was
 * started in — therefore wrote into that one project, and a machine with a dozen
 * repositories had a single graph. This test starts the built server inside two
 * different git repositories and reads the project each one sends with a `remember`
 * call: they must differ, and each must be the repository's own name.
 */
async function startRecordingApi(t) {
  const calls = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk.toString(); });
    request.on("end", () => {
      calls.push({ path: request.url, method: request.method, body: body ? JSON.parse(body) : null });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ success: true, memory_id: "fixture-memory", projects: [] }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, calls };
}

/** One JSON-RPC exchange with the built server, started in `cwd`. */
function callRemember(cwd, baseUrl) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverPath], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, RETAINDB_BASE_URL: baseUrl, RETAINDB_API_KEY: "fixture-key", RETAINDB_PROJECT: "" },
    });
    let buffer = "";
    let stderr = "";
    const answers = [];
    const finish = (error) => {
      clearTimeout(timer);
      child.kill();
      if (error) reject(error);
      else resolve(answers);
    };
    const timer = setTimeout(() => finish(new Error(`no answer; stderr=${stderr}`)), 20_000);
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      for (const line of buffer.split("\n").filter((entry) => entry.trim().startsWith("{"))) {
        if (answers.some((answer) => answer.raw === line)) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        answers.push({ ...message, raw: line });
        if (answers.length === 1) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
          child.stdin.write(`${JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "remember", arguments: { content: "The release window is Thursday 14:00 UTC.", memory_type: "factual" } },
          })}\n`);
        }
        if (message.id === 2) finish();
      }
    });
    child.on("exit", (code) => { if (answers.length < 2) finish(new Error(`server exited ${code}; stderr=${stderr}`)); });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "project-pinning", version: "1" } },
    })}\n`);
  });
}

test("two repositories record into their own projects, not one pinned project", { timeout: 120_000 }, async (t) => {
  if (!existsSync(serverPath)) {
    execFileSync("npm", ["run", "build"], { cwd: packageRoot, stdio: "inherit" });
  }
  const api = await startRecordingApi(t);
  const workspace = mkdtempSync(join(tmpdir(), "retaindb-projects-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const repositories = ["alpha-repo", "beta-repo"].map((name) => {
    const path = join(workspace, name);
    mkdirSync(path, { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: path });
    return { name, path };
  });

  for (const repository of repositories) {
    await callRemember(repository.path, api.url);
  }

  const remembered = api.calls.filter((call) => (call.path ?? "").includes("memory") && call.body?.project);
  const projects = remembered.map((call) => call.body.project);
  for (const repository of repositories) {
    assert.ok(
      projects.includes(repository.name),
      `a session in ${repository.path} must file under ${repository.name}, saw ${JSON.stringify(projects)}`
    );
  }
  assert.notEqual(projects[0], projects[1], "two repositories must not share one project");
});
