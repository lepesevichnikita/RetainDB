import { embeddingDeadlineMs, requestEmbeddingsWithModel, stopEmbeddingWorker } from "./embedding-process.js";

/**
 * Native capture uses the same embedding process as recall: one model load,
 * one ONNX session, one queue. The API process only sends text and vectors.
 *
 * The budget resolves through one deadline. `EMBEDDING_TIMEOUT_MS` is the
 * ceiling, and a receipt narrows it further: first by
 * `NATIVE_CAPTURE_EMBEDDING_TIMEOUT_MS` (a capture attempt must not hold the
 * queue for a whole search budget) and then by the time the receipt has left.
 * A fixed 120 s cap in this file used to override EMBEDDING_TIMEOUT_MS, so a
 * slow node lost a worker on every batch.
 */
export { embeddingDeadlineMs };

/** The capture attempt budget, in milliseconds. */
export function captureDeadlineMs(remainingMs?: number): number {
  const configured = Number(process.env.NATIVE_CAPTURE_EMBEDDING_TIMEOUT_MS);
  const narrowed = Number.isFinite(configured) && configured > 0
    ? Math.min(remainingMs ?? configured, configured)
    : remainingMs;
  return embeddingDeadlineMs(narrowed);
}

export function embedNativeCapture(texts: string[], remainingMs?: number): Promise<{ vectors: number[][]; model: string | null }> {
  if (!texts.length) return Promise.resolve({ vectors: [], model: null });
  return requestEmbeddingsWithModel(texts, { timeoutMs: captureDeadlineMs(remainingMs) });
}

export async function stopNativeEmbeddingProcess(): Promise<void> {
  await stopEmbeddingWorker();
}
