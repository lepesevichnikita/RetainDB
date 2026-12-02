/**
 * How much of the corpus is embedded in the model that answers queries.
 *
 * A vector search only compares vectors of the same model (see vector-order.ts), so a corpus
 * spread across models, or one that never recorded which model produced a vector, silently
 * loses recall: the rows are there and simply never surface. This figure makes that loss a
 * number an operator reads instead of a result page they have to interpret.
 */

export interface ModelCount { model: string | null; count: number }

export interface EmbeddingCoverage {
  /** The model a query is embedded with. */
  model: string;
  /** Chunks whose stored vector names exactly that model. */
  covered: number;
  total: number;
  percent: number;
  /** Rows with a vector but no model name: readable as legacy, not attributable to the active model. */
  unlabelled: number;
  /** Every other model found in the corpus, largest first. */
  others: Array<{ model: string; count: number }>;
}

export function summariseCoverage(counts: readonly ModelCount[], activeModel: string | null | undefined): EmbeddingCoverage | null {
  const model = (activeModel || "").trim();
  if (!model) return null;
  const total = counts.reduce((sum, row) => sum + (row.count || 0), 0);
  if (total <= 0) return null;

  let covered = 0;
  let unlabelled = 0;
  const others: Array<{ model: string; count: number }> = [];
  for (const row of counts) {
    if (row.model === model) covered += row.count;
    else if (row.model === null || row.model === undefined || row.model === "") unlabelled += row.count;
    else others.push({ model: row.model, count: row.count });
  }
  others.sort((left, right) => right.count - left.count || left.model.localeCompare(right.model));
  return { model, covered, total, percent: Math.round((covered / total) * 100), unlabelled, others };
}
