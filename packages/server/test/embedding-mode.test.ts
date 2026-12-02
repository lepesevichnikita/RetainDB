import assert from "node:assert/strict";
import { test } from "node:test";
import { remoteEmbeddingRequest, resolveEmbeddingMode } from "../src/engine/embedding-mode.js";

test("an explicit mode wins and the key only fills an absent mode", () => {
  assert.equal(resolveEmbeddingMode({ EMBEDDING_MODE: "local", OPENAI_API_KEY: "k" }), "local");
  assert.equal(resolveEmbeddingMode({ OPENAI_API_KEY: "k" }), "openai");
  assert.equal(resolveEmbeddingMode({}), "local");
});

test("an unknown mode fails fast instead of silently embedding remotely", () => {
  assert.throws(() => resolveEmbeddingMode({ EMBEDDING_MODE: "auto" }), /Unknown EMBEDDING_MODE/);
});

test("readiness reports a remote route as failed when its configuration is missing", async () => {
  const { readReadiness } = await import("../src/health.js");
  const mode = process.env.EMBEDDING_MODE;
  const key = process.env.OPENAI_API_KEY;
  try {
    process.env.EMBEDDING_MODE = "openai";
    delete process.env.OPENAI_API_KEY;
    const missing = (await readReadiness()).checks.embeddings;
    assert.deepEqual({ status: missing.status, mode: missing.mode }, { status: "failed", mode: "openai" });

    process.env.OPENAI_API_KEY = "fixture";
    const ready = (await readReadiness()).checks.embeddings;
    assert.deepEqual({ status: ready.status, mode: ready.mode }, { status: "ok", mode: "openai" });
  } finally {
    if (mode === undefined) delete process.env.EMBEDDING_MODE; else process.env.EMBEDDING_MODE = mode;
    if (key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = key;
  }
});

test("the local route reports the worker state instead of assuming readiness", async () => {
  const { readReadiness } = await import("../src/health.js");
  const mode = process.env.EMBEDDING_MODE;
  try {
    process.env.EMBEDDING_MODE = "local";
    const embeddings = (await readReadiness()).checks.embeddings;
    assert.equal(embeddings.mode, "local");
    assert.equal(["warming", "ok", "failed"].includes(embeddings.status), true);
  } finally {
    if (mode === undefined) delete process.env.EMBEDDING_MODE; else process.env.EMBEDDING_MODE = mode;
  }
});

test("an OpenAI-shaped request sends dimensions only to a model that accepts them", () => {
  // text-embedding-3-small defaults to 1536 and the column is 1024, so the field is required.
  assert.deepEqual(remoteEmbeddingRequest({}), { model: "text-embedding-3-small", dimensions: 1024 });
  // A named combo resolves to whatever provider is free; Mistral answers 422 to `dimensions`.
  assert.deepEqual(remoteEmbeddingRequest({ EMBEDDING_API_MODEL: "embeddings free" }), { model: "embeddings free" });
  // The same family keeps the field, so a larger model is still trimmed to the column.
  assert.deepEqual(remoteEmbeddingRequest({ EMBEDDING_API_MODEL: "text-embedding-3-large" }), { model: "text-embedding-3-large", dimensions: 1024 });
  // An explicit dimension wins for a model that can honour it.
  assert.deepEqual(remoteEmbeddingRequest({ EMBEDDING_API_MODEL: "openai/text-embedding-3-small", EMBEDDING_DIMENSIONS: "1024" }),
    { model: "openai/text-embedding-3-small", dimensions: 1024 });
});
