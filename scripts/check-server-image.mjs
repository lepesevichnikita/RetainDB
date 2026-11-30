import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const image = process.argv[2];
if (!image) throw new Error("Usage: node scripts/check-server-image.mjs <image>");

const engine = process.env.CONTAINER_ENGINE || "docker";
const timeout = 120_000;

function runCheck(args) {
  const name = `retaindb-runtime-check-${randomUUID()}`;
  try {
    const result = spawnSync(engine, [
      "run", "--name", name, "--network", "none", "--read-only", "--entrypoint", "node", image,
      ...args,
    ], { encoding: "utf8", timeout, killSignal: "SIGKILL" });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr || result.stdout);
    process.stdout.write(result.stdout);
  } finally {
    const cleanup = spawnSync(engine, ["rm", "--force", name], {
      encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL",
    });
    if (cleanup.error) throw cleanup.error;
    assert.ok(cleanup.status === 0 || /no such (container|object)/i.test(cleanup.stderr), cleanup.stderr);
  }
}

runCheck([
  "--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { createRequire } from "node:module";
    import { access } from "node:fs/promises";
    assert.equal(process.cwd(), "/app", "Preserve the runtime root for relative storage paths");
    const require = createRequire("/app/packages/server/package.json");
    const { realpath } = await import("node:fs/promises");
    const { pathToFileURL } = await import("node:url");
    // The runtime entry imports @retaindb/embedding-core as a bare specifier, so
    // the image must carry the workspace package and its built dist. Resolving the
    // link and importing the module proves it; a missing copy fails here instead of
    // reaching production as ERR_MODULE_NOT_FOUND.
    const embeddingCore = await realpath("packages/server/node_modules/@retaindb/embedding-core");
    const { EMBEDDING_DIMENSIONS } = await import(pathToFileURL(embeddingCore + "/dist/index.js"));
    assert.equal(EMBEDDING_DIMENSIONS, 1024, "The embedding authority must load without the model");
    const cli = require("prisma/package.json");
    const client = require("@prisma/client/package.json");
    const { PrismaClient } = require("@prisma/client");
    assert.equal(cli.version, client.version);
    await access("packages/server/dist/index.js");
    await access("packages/server/dist/engine/workers/native-embedding-process.js");
    await access("packages/server/prisma/schema.prisma");
    await access("packages/server/prisma/migrations");
    for (const file of ["index.html", "dashboard.css", "dashboard.js", "visuals.js"]) {
      await access("packages/server/dashboard/" + file);
    }
    const db = new PrismaClient();
    assert.equal(typeof db.project.findMany, "function");
    await db.$disconnect();
    // Importing the real entry resolves every externalized workspace dependency.
    // A missing package surfaces here as ERR_MODULE_NOT_FOUND instead of in production.
    const entry = import("file:///app/packages/server/dist/index.js").then(() => null, (error) => error);
    const outcome = await Promise.race([entry, new Promise((resolve) => setTimeout(() => resolve(null), 15_000))]);
    assert.notEqual(outcome?.code, "ERR_MODULE_NOT_FOUND", outcome?.message);
    console.log(JSON.stringify({ prisma: cli.version, client: client.version }));
    process.exit(0);
  `,
]);

runCheck([
  "--input-type=module", "--eval", `
    import { spawnSync } from "node:child_process";
    const result = spawnSync(process.execPath, ["packages/server/node_modules/prisma/build/index.js", "version"], {
      stdio: "inherit", env: { ...process.env, CHECKPOINT_DISABLE: "1" }, timeout: 90_000, killSignal: "SIGKILL",
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  `,
]);
