import { embed } from "../embeddings.js";
import { crossEncoderScore, LOCAL_EMBEDDING_MODEL } from "../embeddings-local.js";

/**
 * The only process that loads the local ONNX models.
 *
 * It answers two message shapes from ../embedding-process.ts:
 *   { id, texts }            → { id, vectors, model }
 *   { id, query, passages }  → { id, scores }
 * and one instruction: { id, abort: true } cancels the request with that id.
 * A failed request rejects only itself; the process stays alive so the next
 * caller does not pay for a model reload.
 */
function isTexts(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(text => typeof text === "string");
}

/** One controller per live request: a caller that gives up must close its provider connection. */
const live = new Map<string, AbortController>();

process.on("message", async (message: unknown) => {
  if (!message || typeof message !== "object" || !("id" in message)) return;
  const { id, texts, query, passages, abort } = message as {
    id?: unknown; texts?: unknown; query?: unknown; passages?: unknown; abort?: unknown;
  };
  if (typeof id !== "string") return;
  if (abort === true) {
    live.get(id)?.abort(new Error("Embedding request aborted by the caller"));
    return;
  }
  const controller = new AbortController();
  live.set(id, controller);
  try {
    if (isTexts(passages) && typeof query === "string") {
      process.send?.({ id, scores: await crossEncoderScore(query, passages) });
      return;
    }
    if (!isTexts(texts)) return;
    // The name travels with the vectors: this process loaded the model, so it is
    // the only one that can label what it produced.
    process.send?.({ id, vectors: await embed(texts, controller.signal), model: LOCAL_EMBEDDING_MODEL });
  } catch (error) {
    process.send?.({ id, error: error instanceof Error ? error.message : "Embedding process failed" });
  } finally {
    live.delete(id);
  }
});

process.once("disconnect", () => process.exit(0));
