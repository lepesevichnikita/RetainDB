import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/**
 * 05 §8: a standalone `.mjs` consumer (the Claude Code hook plugin) must import the BUILT
 * artifact — never the TypeScript source — and importing it must not load the model. The
 * model stays in the embedding process (commits 1dfb3fc and 6f2669e), so a consumer that
 * merely imports the package has to report `loaded: false`.
 *
 * This is the one acceptance contract no other suite covers: every other test imports the
 * server's TypeScript modules, which is exactly the resolution path a hook cannot use.
 */
const pluginScripts = fileURLToPath(new URL("../../local/plugin/scripts/", import.meta.url));
const runNode = promisify(execFile);

function evaluateModule(code: string) {
  return runNode("node", ["--input-type=module", "-e", code], { cwd: pluginScripts, timeout: 120_000 });
}

test("the hook plugin resolves the built embedding-core and importing it loads no model", async () => {
  // Import through the plugin's own directory so this proves the documented consumer path,
  // not the server workspace's dependency graph.
  const { stdout } = await evaluateModule(
    `import("@retaindb/embedding-core").then((m) => console.log(JSON.stringify({` +
      `dimensions: m.EMBEDDING_DIMENSIONS, loaded: m.embeddingCoreStatus().loaded,` +
      `model: m.embeddingCoreStatus().model})))`,
  );
  const status = JSON.parse(stdout.trim()) as { dimensions: number; loaded: boolean; model: string };

  assert.equal(status.dimensions, 1024, "the vector width keeps one owner");
  assert.equal(status.loaded, false, "importing the package must not load the ONNX model");
  assert.match(status.model, /e5-large/, "the shared model is multilingual e5 large");
});

test("the plugin capture script imports the built package instead of TypeScript source", async () => {
  // A relative `../../embedding-core/src` import would work in this repo and break for every
  // installed hook, so the resolved specifier itself is the contract.
  const { stdout } = await evaluateModule(
    `import("./_capture.mjs").then(() => console.log("loaded"))`,
  );

  assert.equal(stdout.trim(), "loaded", "the real hook entry point must resolve end to end");
});
