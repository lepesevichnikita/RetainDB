import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

// execFile keeps the arguments out of a shell; only the CLI's own argv reaches it.
const runFile = promisify(execFile);
const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));

/**
 * npm runs the command it derives from the package name through `sh -c`. A bin
 * named `local` therefore never ran: the shell resolves the word to its own
 * builtin and answers "local: can only be used in a function", which is what
 * `npx -y @retaindb/local ...` printed for every documented command.
 */
const SHELL_RESERVED = new Set([
  "local", "export", "readonly", "declare", "typeset", "test", "exec", "eval",
  "shift", "return", "trap", "umask", "wait", "jobs", "kill", "read", "echo",
  "type", "hash", "alias", "unalias", "cd", "set", "unset", "times", "break",
  "continue", "source", ".", ":", "true", "false", "exit",
]);

test("no published bin name is a shell builtin", () => {
  for (const name of Object.keys(manifest.bin)) {
    assert.equal(SHELL_RESERVED.has(name), false, `bin name "${name}" can never run through a shell`);
  }
  assert.ok(manifest.bin.retaindb, "the package must publish an executable named retaindb");
});

test("the documented install command runs the CLI through npm", { timeout: 300_000 }, async () => {
  if (!existsSync(join(packageRoot, "dist", "cli.js"))) {
    await runFile("npm", ["run", "build"], { cwd: packageRoot, timeout: 240_000 });
  }
  const work = mkdtempSync(join(tmpdir(), "retaindb-npx-"));
  try {
    const env = { ...process.env, HOME: join(work, "home"), XDG_CONFIG_HOME: join(work, "xdg") };
    const { stdout } = await runFile("npx", ["-y", "-p", packageRoot, "retaindb", "--help"], { cwd: work, env, timeout: 240_000 });
    assert.match(stdout, /RetainDB Local/);
    assert.match(stdout, /Usage:\n  retaindb <command> \[args\]/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("connect all --install writes runnable agent configuration", { timeout: 300_000 }, async () => {
  if (!existsSync(join(packageRoot, "dist", "cli.js"))) {
    await runFile("npm", ["run", "build"], { cwd: packageRoot, timeout: 240_000 });
  }
  const work = mkdtempSync(join(tmpdir(), "retaindb-install-"));
  const home = join(work, "home");
  const xdg = join(work, "xdg");
  try {
    const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg, INIT_CWD: work };
    const { stdout } = await runFile(
      "npx", ["-y", "-p", packageRoot, "retaindb", "connect", "all", "--install"],
      { cwd: work, env, timeout: 240_000 },
    );
    assert.match(stdout, /"installed"/);
    assert.ok(existsSync(join(home, ".codex", "config.toml")), "Codex config must be written");
    assert.ok(existsSync(join(home, ".claude.json")), "Claude Code MCP config must be written");
    assert.ok(existsSync(join(home, ".claude", "settings.json")), "Claude Code hooks must be written");
    assert.ok(existsSync(join(xdg, "opencode", "opencode.json")), "OpenCode config must be written");
    const antigravityPath = join(home, ".gemini", "config", "hooks.json");
    assert.ok(existsSync(antigravityPath), "Antigravity hooks must be written to the global config");
    const antigravity = JSON.parse(readFileSync(antigravityPath, "utf8")).retaindb;
    assert.deepEqual(Object.keys(antigravity).sort(), ["PostToolUse", "PreInvocation", "PreToolUse", "SessionStart", "Stop"]);
    assert.equal(antigravity.PreToolUse[0].matcher, "run_command|edit_file|write_file|read_file|call_mcp_tool|mcp_.*");
    const antigravityCommands = [antigravity.SessionStart[0], antigravity.PreInvocation[0], antigravity.PreToolUse[0].hooks[0], antigravity.PostToolUse[0].hooks[0], antigravity.Stop[0]].map(handler => handler.command);
    for (const command of antigravityCommands) {
      assert.match(command, /npx -y -p @retaindb\/local retaindb hook --agent=antigravity/, command);
    }

    // Every hook the installer writes is spawned through a shell, so each one has
    // to name an executable that exists instead of the package's own name.
    const settings = readFileSync(join(home, ".claude", "settings.json"), "utf8");
    const hookCommands = [...settings.matchAll(/"command":\s*"([^"]+)"/g)].map(match => match[1]);
    assert.ok(hookCommands.length >= 5, "Claude Code hooks must be installed");
    for (const command of hookCommands) {
      assert.match(command, /npx -y -p @retaindb\/local retaindb hook/, `hook "${command}" must run the retaindb binary`);
    }
    const codex = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    assert.match(codex, /args = \["npx","-y","-p","@retaindb\/local","retaindb","mcp"\]/);

    // A project baked into client configuration pins every session on the machine into
    // that one graph, whatever directory it was started in. The session's repository
    // names its project instead, so no installed file may carry RETAINDB_PROJECT.
    for (const path of [join(home, ".codex", "config.toml"), join(home, ".claude.json"), join(xdg, "opencode", "opencode.json")]) {
      const contents = readFileSync(path, "utf8");
      assert.equal(contents.includes("RETAINDB_PROJECT"), false, `${path} must not pin a project`);
    }
    const plugin = readFileSync(join(work, ".retaindb", "opencode", "retaindb-capture.ts"), "utf8").replace(/undefined/g, "");
    assert.match(plugin, /repositoryName/, "the OpenCode plugin must resolve the session repository at runtime");
    assert.equal(plugin.includes('RETAINDB_PROJECT || "undefined"'), false, "the plugin must not pin a literal project");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Antigravity hooks answer the JSON contract they are installed with", { timeout: 120_000 }, async () => {
  if (!existsSync(join(packageRoot, "dist", "cli.js"))) {
    await runFile("npm", ["run", "build"], { cwd: packageRoot, timeout: 240_000 });
  }
  const requests = [];
  const recorder = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({ path: request.url, body: JSON.parse(body || "{}") });
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(request.url === "/v1/context/pack" ? { context: "Recorded project context" } : { captured: true }));
  });
  await new Promise(resolve => recorder.listen(0, "127.0.0.1", resolve));
  const address = recorder.address();
  assert.ok(address && typeof address !== "string");
  const env = { ...process.env, RETAINDB_BASE_URL: `http://127.0.0.1:${address.port}`, RETAINDB_PROJECT: "antigravity-fixture", RETAINDB_EMBEDDING_MODE: "server" };
  const hook = async payload => {
    const child = spawn(process.execPath, [join(packageRoot, "dist", "cli.js"), "hook", "--agent=antigravity", "--kind=event"], { env, stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    child.stdout.on("data", chunk => out.push(chunk));
    child.stderr.on("data", chunk => err.push(chunk));
    child.stdin.end(JSON.stringify(payload));
    const code = await new Promise(resolve => child.on("exit", resolve));
    return { code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() };
  };
  try {
    const gated = await hook({ hookEventName: "PreToolUse", conversationId: "conv-1", cwd: "/tmp/work", toolCall: { id: "t1", name: "run_command", args: { CommandLine: "ls" } } });
    assert.equal(gated.code, 0, gated.stderr);
    assert.deepEqual(JSON.parse(gated.stdout), { decision: "allow" });
    assert.ok(requests.some(entry => entry.path === "/v1/agent-events" && entry.body.event.kind === "pre_tool_use"));

    const injected = await hook({ hookEventName: "PreInvocation", conversationId: "conv-1", cwd: "/tmp/work", lastUserInput: "where is the migration" });
    assert.equal(injected.code, 0, injected.stderr);
    const injectedPayload = JSON.parse(injected.stdout);
    assert.equal(injectedPayload.injectSteps.length, 1);
    assert.match(injectedPayload.injectSteps[0].systemMessage.systemMessage, /Recorded project context/);

    const after = await hook({ hookEventName: "PostToolUse", conversationId: "conv-1", toolCall: { id: "t1", name: "run_command", args: {} }, error: "" });
    assert.equal(after.code, 0, after.stderr);
    assert.deepEqual(JSON.parse(after.stdout), {});
    assert.ok(requests.some(entry => entry.path === "/v1/agent-events" && entry.body.event.kind === "tool_result"));
  } finally {
    recorder.closeAllConnections();
    await new Promise(resolve => recorder.close(resolve));
  }
});

test("an installed binary can replace the npx launcher in every generated config", { timeout: 180_000 }, async () => {
  if (!existsSync(join(packageRoot, "dist", "cli.js"))) {
    await runFile("npm", ["run", "build"], { cwd: packageRoot, timeout: 240_000 });
  }
  const work = mkdtempSync(join(tmpdir(), "retaindb-command-"));
  const home = join(work, "home");
  const xdg = join(work, "xdg");
  try {
    const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg, INIT_CWD: work, RETAINDB_CLI_COMMAND: "/opt/retaindb/bin/retaindb --profile local" };
    await runFile("npx", ["-y", "-p", packageRoot, "retaindb", "connect", "all", "--install"], { cwd: work, env, timeout: 120_000 });
    const settings = readFileSync(join(home, ".claude", "settings.json"), "utf8");
    assert.match(settings, /"\/opt\/retaindb\/bin\/retaindb --profile local hook --kind=prompt --agent=claude-code"/);
    assert.doesNotMatch(settings, /npx -y -p/, "an override must replace the npx launcher everywhere");
    const codex = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    assert.match(codex, /args = \["\/opt\/retaindb\/bin\/retaindb","--profile","local","mcp"\]/);
    const antigravity = JSON.parse(readFileSync(join(home, ".gemini", "config", "hooks.json"), "utf8")).retaindb;
    assert.equal(antigravity.Stop[0].command, "/opt/retaindb/bin/retaindb --profile local hook --agent=antigravity --kind=session_end");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
