import PQueue from 'p-queue';
import { workerThreads } from './embedding-batching.js';

/**
 * Local embeddings using Transformers.js.
 * Fast, free, and high-quality embeddings without API calls
 */

let pipeline: any = null;
let env: any = null;
let transformersLoadPromise: Promise<void> | null = null;

async function ensureTransformersLoaded() {
  if (pipeline && env) return;
  if (!transformersLoadPromise) {
    transformersLoadPromise = (async () => {
      try {
        const transformers = await import('@xenova/transformers');
        pipeline = transformers.pipeline;
        env = transformers.env;

        // Configure transformers.js
        env.allowLocalModels = false; // Use CDN models for easier deployment
        env.useBrowserCache = false; // Use disk cache in Node.js
        // A container with a two-core quota on a four-core host reports four
        // cores; trusting that oversubscribes the quota and slows wall time.
        env.backends.onnx.wasm.numThreads = workerThreads(process.env.EMBEDDING_THREADS);
      } catch {
        console.warn('[LocalEmbeddings] @xenova/transformers not installed, local embeddings disabled');
        console.warn('[LocalEmbeddings] Install with: npm install @xenova/transformers');
      }
    })();
  }
  await transformersLoadPromise;
}

let embedder: Promise<any> | undefined;
const localInference = new PQueue({ concurrency: 1 });
let crossEncoder: any = null;

/** One multilingual model is the default: it embeds every language into the same space. */
export const LOCAL_EMBEDDING_MODEL = process.env.EMBEDDING_MODEL || 'Xenova/multilingual-e5-large';

/**
 * The API process never loads the model: inference blocks the thread that runs
 * it, so it lives in the embedding process and the API sends work there. Only
 * that child sets this flag.
 */
const IN_EMBEDDING_WORKER = process.env.RETAINDB_EMBEDDING_WORKER === '1';

function initEmbedder() {
  return embedder ??= loadEmbedder().catch(error => {
    embedder = undefined;
    throw error;
  });
}

async function loadEmbedder() {
  await ensureTransformersLoaded();
  if (!pipeline) {
    throw new Error('@xenova/transformers not installed. Run: npm install @xenova/transformers');
  }

  console.log(`[LocalEmbeddings] Loading ${LOCAL_EMBEDDING_MODEL} (first time may take 1-2 min)...`);
  const startTime = Date.now();
  const model = await pipeline('feature-extraction', LOCAL_EMBEDDING_MODEL, { quantized: true });
  console.log(`[LocalEmbeddings] Model loaded in ${Date.now() - startTime}ms`);
  return model;
}

/**
 * Initialize cross-encoder re-ranker
 * Model: BAAI/bge-reranker-large (via Xenova) — quantized
 * ~4% NDCG improvement over bge-reranker-base on BEIR benchmarks.
 * Outputs sigmoid-normalised relevance score directly.
 * Falls back to bge-reranker-base if the large model is unavailable.
 */
async function initCrossEncoder() {
  await ensureTransformersLoaded();
  if (!pipeline) {
    throw new Error('@xenova/transformers not installed. Run: npm install @xenova/transformers');
  }

  if (!crossEncoder) {
    const startTime = Date.now();
    const models = ['Xenova/bge-reranker-large', 'Xenova/bge-reranker-base'];
    let lastError: any;
    for (const modelName of models) {
      try {
        console.log(`[CrossEncoder] Loading ${modelName}...`);
        crossEncoder = await pipeline('text-classification', modelName, { quantized: true });
        console.log(`[CrossEncoder] ${modelName} loaded in ${Date.now() - startTime}ms`);
        break;
      } catch (err) {
        lastError = err;
        console.warn(`[CrossEncoder] Could not load ${modelName}, trying next...`);
      }
    }
    if (!crossEncoder) throw lastError;
  }
  return crossEncoder;
}

/**
 * Inject a model so a test can count inferences without loading one. Only the
 * embedding process loads models, and only tests replace it.
 */
export function setLocalModelForTests(model: unknown): void {
  embedder = Promise.resolve(model);
}

/** Inject a reranker for the same reason. */
export function setCrossEncoderForTests(model: unknown): void {
  crossEncoder = model;
}

/**
 * Generate embeddings for multiple texts.
 *
 * One text per inference, deliberately. A batch pads every row to the longest
 * member and the mean pooling that follows is not invariant to that padding:
 * the same sentence measured 0.011 (cosine 0.994) away from its own solo vector
 * when it shared a call with two others. A corpus must never mix vectors that
 * depend on which neighbours happened to be present, so this stays exact.
 */
export async function embedLocal(texts: string[], signal?: AbortSignal): Promise<number[][]> {
  if (!IN_EMBEDDING_WORKER) {
    const { requestEmbeddings } = await import('./embedding-process.js');
    return requestEmbeddings(texts, { signal });
  }
  const results: number[][] = [];
  for (const text of texts) {
    results.push(await localInference.add(() => embedText(text, signal), { throwOnTimeout: true }));
  }
  return results;
}

async function embedText(text: string, signal?: AbortSignal): Promise<number[]> {
  signal?.throwIfAborted();
  const model = await initEmbedder();
  signal?.throwIfAborted();
  const output = await model(text, { pooling: 'mean', normalize: true });
  signal?.throwIfAborted();
  return Array.from(output.data as Float32Array) as number[];
}

/**
 * Generate embedding for a single text
 */
export async function embedSingleLocal(text: string): Promise<number[]> {
  const [embedding] = await embedLocal([text]);
  return embedding;
}

/**
 * Cross-encoder re-ranking
 * Returns scores for each (query, passage) pair
 *
 * One pair per call, in order. Batching pairs pads them to a common length and
 * the score comes from the same attention stack that already proved padding-
 * sensitive for mean pooling; a score that moves with its neighbours would
 * reorder results depending on what else was retrieved. Sequential calls also
 * keep the arena from holding every pair at once.
 */
export async function crossEncoderScore(
  query: string,
  passages: string[]
): Promise<number[]> {
  if (!IN_EMBEDDING_WORKER) {
    const { scoreInProcess } = await import('./embedding-process.js');
    return scoreInProcess(query, passages);
  }
  const model = await initCrossEncoder();
  const scores: number[] = [];
  for (const passage of passages) {
    // BGE reranker expects (text, text_pair) — do not concatenate with [SEP]
    const output = await model(query, { text_pair: passage });
    // output[0].score is already the sigmoid-normalised relevance score
    scores.push((output[0]?.score ?? 0) as number);
  }
  return scores;
}

/**
 * Re-rank results using cross-encoder
 * Much faster than LLM re-ranking (50ms vs 500ms)
 */
export async function rerankWithCrossEncoder<T extends { content: string; score: number }>(
  query: string,
  results: T[],
  topK?: number
): Promise<Array<T & { crossEncoderScore: number; combinedScore: number }>> {
  if (results.length === 0) return [];

  const passages = results.map(r => r.content.slice(0, 1024)); // 1024 chars for better context coverage
  const scores = await crossEncoderScore(query, passages);

  // Combine original score with cross-encoder score
  const reranked = results.map((result, i) => ({
    ...result,
    crossEncoderScore: scores[i],
    // Weighted combination: 40% original score, 60% cross-encoder
    combinedScore: result.score * 0.4 + scores[i] * 0.6,
  }));

  // Sort by combined score
  reranked.sort((a, b) => b.combinedScore - a.combinedScore);

  // Return top K if specified
  return topK ? reranked.slice(0, topK) : reranked;
}

/**
 * Check confidence of top result
 * Returns true if we should use LLM fallback
 */
export function shouldUseLLMFallback(
  rerankedResults: Array<{ crossEncoderScore: number }>
): boolean {
  if (rerankedResults.length === 0) return false;

  const topScore = rerankedResults[0].crossEncoderScore;

  // Use LLM fallback if:
  // 1. Top score is low (< 0.85)
  // 2. OR scores are very close (top 2 within 0.1)
  const shouldFallback = topScore < 0.85 ||
    (rerankedResults.length > 1 &&
     Math.abs(topScore - rerankedResults[1].crossEncoderScore) < 0.1);

  return shouldFallback;
}
