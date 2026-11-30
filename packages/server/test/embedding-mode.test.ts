import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveEmbeddingMode } from "../src/engine/embedding-mode.js";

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
