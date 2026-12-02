import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

/**
 * A capture belongs to the repository the session runs in — the rule Claude-Mem uses.
 *
 * The hook already resolved the project this way, but a configured RETAINDB_PROJECT
 * outranks it and the installer used to write that value into every client config.
 * With no explicit project, a hook started inside a git repository must file under
 * that repository's name, whatever the machine's default project is.
 *
 * Two repositories, one recorder: the project on each request must be the repository
 * the hook was started in, and the configured default must not appear.
 */
async function startRecorder(t) {
  const requests = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk.toString(); });
    request.on("end", () => {
      requests.push({ path: request.url, body: body ? JSON.parse(body) : null });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ context: "", compressed: "" }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

function runPromptHook(cwd, baseUrl) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("RETAINDB_")));
  Object.assign(env, {
    RETAINDB_BASE_URL: baseUrl,
    RETAINDB_CONFIG: join(packageRoot, "test", "absent-config.json"),
    RETAINDB_SESSION_ID: "hook-project-session",
    TSX_DISABLE_CACHE: "1",
    NODE_NO_WARNINGS: "1",
  });
  return new Promise((resolve, reject) => {
    // The built file runs from any cwd; the source form would need tsx resolvable
    // from the temporary repository, which has no node_modules.
    const child = execFile(process.execPath, [cliPath, "hook", "--kind=prompt", "--agent=claude-code"], {
      cwd,
      env,
      timeout: 15_000,
    }, (error) => (error ? reject(error) : resolve()));
    child.stdin.end(JSON.stringify({ prompt: "Where does this capture belong?", cwd }));
  });
}

test("a hook files under the repository it runs in, not the machine default", { timeout: 90_000 }, async (t) => {
  if (!existsSync(cliPath)) {
    execFileSync("npm", ["run", "build"], { cwd: packageRoot, stdio: "inherit" });
  }
  const api = await startRecorder(t);
  const workspace = mkdtempSync(join(tmpdir(), "retaindb-hook-project-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  const repositories = ["gamma-repo", "delta-repo"].map((name) => {
    const path = join(workspace, name);
    mkdirSync(path, { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: path });
    return { name, path };
  });

  for (const repository of repositories) {
    await runPromptHook(repository.path, api.url);
  }

  const projects = api.requests
    .filter((request) => request.path === "/v1/context/pack")
    .map((request) => request.body?.project);
  for (const repository of repositories) {
    assert.ok(
      projects.includes(repository.name),
      `a hook in ${repository.path} must file under ${repository.name}, saw ${JSON.stringify(projects)}`
    );
  }
  assert.ok(!projects.includes("retaindb"), `the machine default must not win over the repository, saw ${JSON.stringify(projects)}`);
});
