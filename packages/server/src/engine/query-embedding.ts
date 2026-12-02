/**
 * A query embedding is computed on the request path, and on CPU-only hardware
 * one multilingual embedding can take longer than a person will wait. Memory
 * must answer anyway, so the vector half gets a budget: when the budget runs
 * out the answer is lexical and says so, and the embedding keeps running so the
 * next identical question is answered in full.
 */
export type BudgetedEmbedding<T> =
  | { status: "ready"; value: T }
  | { status: "expired" };

export async function withBudget<T>(work: Promise<T>, budgetMs: number): Promise<BudgetedEmbedding<T>> {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) return { status: "ready", value: await work };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<BudgetedEmbedding<T>>((resolve) => {
    timer = setTimeout(() => resolve({ status: "expired" }), budgetMs);
    timer.unref?.();
  });
  try {
    const ready = work.then((value): BudgetedEmbedding<T> => ({ status: "ready", value }));
    return await Promise.race([ready, expired]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Two callers asking the same question share one embedding: the second call
 * joins the work already in flight instead of asking the model again, and the
 * promise stays available briefly so a slow answer still warms the next one.
 */
export function memoiseByQuery<T>(
  compute: (query: string) => Promise<T>,
  options: { limit?: number; retainMs?: number } = {},
): (query: string) => Promise<T> {
  const limit = options.limit ?? 512;
  const retainMs = options.retainMs ?? 5 * 60 * 1000;
  const inFlight = new Map<string, Promise<T>>();
  return (query: string) => {
    const key = query.trim().replace(/\s+/g, " ").toLowerCase();
    const existing = inFlight.get(key);
    if (existing) return existing;
    const started = compute(query);
    // A failure is not an answer: the next caller must reach the model again
    // instead of inheriting the same rejection for the retention window.
    started.catch(() => inFlight.delete(key));
    started.then(
      () => {
        const timer = setTimeout(() => inFlight.delete(key), retainMs);
        timer.unref?.();
      },
      () => { /* the deletion above already ran; nothing to retain */ },
    );
    inFlight.set(key, started);
    while (inFlight.size > limit) {
      const oldest = inFlight.keys().next().value;
      if (oldest === undefined) break;
      inFlight.delete(oldest);
    }
    return started;
  };
}

/**
 * The reason a caller is told when the vector half did not take part. An answer
 * that lost it is partial, and a client reading `degraded.reasons` must be able
 * to tell a spent budget from a broken embedder.
 */
export function embeddingDegradationReason(embeddingUnavailable: string | null): string[] {
  if (embeddingUnavailable === null) return [];
  return [embeddingUnavailable.includes("exceeded") ? "embedding_budget_exceeded" : "embedding_unavailable"];
}
