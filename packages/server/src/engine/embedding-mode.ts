/**
 * The one resolver for EMBEDDING_MODE. Every consumer (startup warm-up, the embedding
 * client, the child process and readiness) asks this module, so a mode can never mean two
 * things at once. An explicit value wins; otherwise a configured OpenAI key selects the
 * OpenAI route and a machine without one falls back to the local model.
 */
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
