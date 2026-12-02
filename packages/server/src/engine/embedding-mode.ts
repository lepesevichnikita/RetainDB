/**
 * The one resolver for EMBEDDING_MODE. Every consumer (startup warm-up, the embedding
 * client, the child process and readiness) asks this module, so a mode can never mean two
 * things at once. An explicit value wins; otherwise a configured OpenAI key selects the
 * OpenAI route and a machine without one falls back to the local model.
 */
import { EMBEDDING_DIMENSIONS } from "@retaindb/embedding-core";

export type EmbeddingMode = "openai" | "gemini" | "local" | "hybrid" | "remote" | "workers";

const MODES: readonly string[] = ["openai", "gemini", "local", "hybrid", "remote", "workers"];

export function resolveEmbeddingMode(env: NodeJS.ProcessEnv = process.env): EmbeddingMode {
  const mode = (env.EMBEDDING_MODE || (env.OPENAI_API_KEY ? "openai" : "local")).toLowerCase();
  if (!MODES.includes(mode)) throw new Error(`Unknown EMBEDDING_MODE: ${mode}. Expected one of ${MODES.join(", ")}.`);
  return mode as EmbeddingMode;
}

export function usesLocalEmbeddings(mode: EmbeddingMode = resolveEmbeddingMode()): boolean {
  return mode === "local" || mode === "hybrid";
}

export function usesRemoteEmbeddings(mode: EmbeddingMode = resolveEmbeddingMode()): boolean {
  return mode === "remote" || mode === "workers";
}

/**
 * Readiness cannot call a remote provider inside its budget, so it validates the configuration
 * that route needs and reports `failed` when it is missing.
 */
export function isRemoteEmbeddingConfigured(mode: EmbeddingMode): boolean {
  if (mode === "openai") return Boolean(process.env.OPENAI_API_KEY);
  if (mode === "gemini") return Boolean(process.env.GOOGLE_API_KEY);
  return Boolean(process.env.EMBEDDING_INFERENCE_BASE_URL);
}

/** The OpenAI text-embedding-3 family takes a `dimensions` field; most other models do not. */
function acceptsDimensions(model: string): boolean {
  return /(^|\/)text-embedding-3/.test(model);
}

/**
 * The body of an OpenAI-shaped embeddings request. RetainDB talks to a gateway, so the model is a
 * route name — a combo such as `embeddings free` — not a provider/model pair baked into the code.
 * The `dimensions` field goes only to a family that accepts it: Mistral answered 422 when it was
 * sent, and the column is already `vector(1024)`, so a same-dimension route needs no trimming.
 */
export function remoteEmbeddingRequest(env: NodeJS.ProcessEnv = process.env): { model: string; dimensions?: number } {
  const model = env.EMBEDDING_API_MODEL || "text-embedding-3-small";
  if (!acceptsDimensions(model)) return { model };
  return { model, dimensions: Number(env.EMBEDDING_DIMENSIONS ?? EMBEDDING_DIMENSIONS) };
}

/**
 * The identifier a chunk's vector carries in this deployment: the embedding route for a remote
 * mode, the local weights otherwise. Readiness and the dashboard both compare the corpus against
 * this one answer, so a migration gap and a misconfigured route cannot be reported as two
 * different models.
 */
export function activeEmbeddingModel(mode: EmbeddingMode = resolveEmbeddingMode(), env: NodeJS.ProcessEnv = process.env): string | null {
  if (mode === "gemini") return "text-embedding-004";
  if (mode === "openai" || usesRemoteEmbeddings(mode)) return remoteEmbeddingRequest(env).model;
  return env.EMBEDDING_MODEL || "Xenova/multilingual-e5-large";
}
