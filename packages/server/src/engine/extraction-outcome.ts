/**
 * What an extraction call asked for, and what to say when its answer cannot become
 * a graph. Kept free of the database and the HTTP client so the two decisions that
 * keep failing rebuilds diagnosable are testable on their own.
 */

/**
 * Why a chat answer cannot become a graph. A rebuild that dies at chunk N must name
 * the route that answered and the reason it stopped — a bare "did not return a
 * complete response" leaves an operator guessing between a truncated answer, a
 * refusal, and a wildcard that routed the call to a model that never chats.
 */
export function extractionFailure(
  choice: { finish_reason?: string | null; message?: { content?: string | null; refusal?: string | null } },
  model: string,
): string {
  const finish = choice.finish_reason ?? "unknown";
  const reason = choice.message?.refusal
    ? `refusal=${choice.message.refusal}`
    : choice.message?.content ? "unparseable JSON" : "empty";
  return `Graph extraction did not return a complete response (model=${model}, finish_reason=${finish}, ${reason}).`;
}

/** The route a memory-extraction call asks for: its own, else the extraction route. */
export function extractionModelName(env: NodeJS.ProcessEnv = process.env): string {
  return env.MEMORY_EXTRACTION_MODEL || env.EXTRACTION_MODEL || "gpt-4o-mini";
}

/**
 * What to retry with when a chat answer stopped because it ran out of room. Only
 * `length` means the model was still writing: a stop is complete, and a refusal or a
 * content filter would answer the same way with a bigger budget. Doubling once keeps
 * a single oversized chunk from costing a whole rebuild, and the cap keeps a runaway
 * answer from burning a provider's free window.
 */
const EXTRACTION_RETRY_CEILING = 8000;

export function extractionRetryBudget(limit: number, finishReason?: string | null): number | null {
  if (finishReason !== "length") return null;
  return Math.min(limit * 2, EXTRACTION_RETRY_CEILING);
}
