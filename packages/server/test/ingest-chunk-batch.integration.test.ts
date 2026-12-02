import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const databaseUrl = process.env.RETAINDB_TEST_DATABASE_URL ?? "";
const run = databaseUrl ? test : test.skip;

/**
 * A document is written chunk by chunk today: one INSERT per chunk, each through the
 * write gate. A five-hundred-chunk document therefore costs five hundred round trips
 * and five hundred slots in the gate, and the gate exists to bound resource use, not
 * to be the unit of work.
 *
 * This test counts every statement one document ingest issues and requires the count
 * to be a fraction of the document's chunk count, which only holds when the chunks
 * travel in batches.
 */
run("one document ingest writes its chunks in batches, not one statement per chunk", { timeout: 240_000 }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DISABLE_AUTO_EXTRACTION = "true";
  process.env.EMBEDDING_MODE = "local";
  const { db } = await import("../src/db/index.js");
  const { ingestDocument } = await import("../src/engine/ingest.js");
  const { ensureActiveSourceVersion } = await import("../src/engine/source-versions.js");

  const name = `chunk-batch-${randomUUID()}`;
  const project = await db.project.create({ data: { name, slug: name, orgId: "default" } });
  const source = await db.source.create({
    data: { projectId: project.id, orgId: "default", name, type: "text", status: "READY" },
  });
  const version = await ensureActiveSourceVersion(source.id);
  assert.ok(version);

  let statements = 0;
  const counting = db.$extends({
    query: {
      $allOperations({ args, query }) {
        statements += 1;
        return query(args);
      },
    },
  });

  const content = Array.from({ length: 40 }, (_, section) => `## Section ${section}\n\n${"word ".repeat(120)}`).join("\n");
  await ingestDocument(
    {
      sourceId: source.id,
      projectId: project.id,
      sourceVersionId: version.id,
      externalId: "batched.md",
      title: "Batched document",
      filePath: "batched.md",
      content,
      embedTexts: async (texts: string[]) => texts.map((text) => {
        const vector = Array<number>(1024).fill(0);
        vector[0] = 1;
        vector[1] = text.length / 1000;
        return vector;
      }),
    },
    counting as never
  );

  const document = await db.document.findFirstOrThrow({ where: { projectId: project.id, externalId: "batched.md" } });
  const chunks = await db.chunk.count({ where: { documentId: document.id } });
  assert.ok(chunks >= 20, `the fixture must produce a real document, got ${chunks} chunks`);
  const budget = Math.ceil(chunks / 5) + 15;
  assert.ok(
    statements <= budget,
    `one document must not cost one statement per chunk: ${statements} statements for ${chunks} chunks (budget ${budget})`
  );
});
