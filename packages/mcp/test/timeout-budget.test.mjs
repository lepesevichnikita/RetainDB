import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { test } from "node:test";

const root = new URL("..", import.meta.url).pathname;

/**
 * A semantic search waits for the embedding that answers it. On CPU-only
 * hardware that is about a minute, so a server held to the client's fifteen
 * second budget reports a timeout while the answer is still being computed.
 * The test stands a deliberately slow API behind the server and checks that
 * the budget the server uses is the one its deployment sets.
 */
test("the server answers a search slower than its own default budget when the deployment raises it", { timeout: 60_000 }, async (t) => {
  const api = createServer(async (request, response) => {
    request.on("error", () => { /* the impatient client aborts its own request */ });
    response.on("error", () => { /* the answer outlives the aborted request */ });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    if (request.url !== "/v1/context/query" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    try {
      for await (const _chunk of request) { /* drain the request body */ }
    } catch {
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      context: "Slow fixture",
      results: [{ id: "slow-hit", content: "Slow fixture", project: "chosen-project" }],
    }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => new Promise((resolve) => api.close(resolve)));

  const connect = async (timeoutMs) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "src/server.ts"],
      cwd: root,
      env: {
        ...process.env,
        RETAINDB_BASE_URL: `http://127.0.0.1:${api.address().port}`,
        RETAINDB_API_KEY: "fixture",
        RETAINDB_TIMEOUT_MS: String(timeoutMs),
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "mcp-timeout-test", version: "1.0.0" });
    await client.connect(transport);
    return client;
  };

  const impatient = await connect(200);
  const timedOut = JSON.parse((await impatient.callTool({ name: "search", arguments: { query: "Slow fixture", top_k: 1 } })).content[0].text);
  assert.equal(timedOut.success, false);
  assert.match(JSON.stringify(timedOut), /timed out/i);
  await impatient.close();
  await new Promise((resolve) => setTimeout(resolve, 300));

  const patient = await connect(10_000);
  t.after(() => patient.close());
  const answered = JSON.parse((await patient.callTool({ name: "search", arguments: { query: "Slow fixture", top_k: 1 } })).content[0].text);
  assert.equal(answered.success, true);
  assert.deepEqual(answered.results.map((hit) => hit.id), ["slow-hit"]);
});
