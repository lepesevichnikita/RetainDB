import { z } from "zod";
import { getOpenAIClient } from "./openai-client.js";
import { extractionFailure, extractionModelName, extractionRetryBudget } from "./extraction-outcome.js";
import { entityRelationType, saveChunkGraph, type ChunkGraph, type ChunkGraphWrite, type ChunkGraphWriteMode } from "./entity-graph-write.js";
import { prisma, type Transaction } from "../db/index.js";
import { claimInputsFromGraph, saveClaims, type ClaimInput } from "./knowledge/claims.js";
import { writeMemoryCanonical } from "./memory/write.js";

// ═══════════════════════════════════════════════════════════════
// ENTITY EXTRACTION (runs during ingestion)
// ═══════════════════════════════════════════════════════════════

/** Confidence prior for an extracted claim the model did not score (05 §1 G-C). */
const EXTRACTED_CONFIDENCE_PRIOR = 0.6;

const confidence = z.number().min(0).max(1).optional();

const entityClaims = z.object({
  entities: z.array(z.object({
    name: z.string().trim().min(1), type: z.string().trim().min(1), description: z.string().optional(), confidence,
  })),
  relations: z.array(z.object({
    from: z.string(), fromType: z.string(), to: z.string(), toType: z.string(), relation: z.string(), confidence,
  })),
});

function parseGraphClaims(value: unknown): ChunkGraph {
  const claims = entityClaims.parse(value);
  return {
    entities: claims.entities.slice(0, 20).map(({ type, confidence: score, ...entity }) => ({ ...entity, entityType: type, confidence: score })),
    relations: claims.relations.slice(0, 30).flatMap(toGraphRelation),
  };
}

function toGraphRelation({ from, fromType, to, toType, relation, confidence: score }: z.infer<typeof entityClaims>["relations"][number]) {
  const type = entityRelationType.safeParse(relation);
  if (!type.success) return [];
  return [{
    from: { name: from.trim(), entityType: fromType.trim() },
    to: { name: to.trim(), entityType: toType.trim() },
    type: type.data,
    confidence: score,
  }];
}

function entityPrompt(content: string, chunkType: string) {
  const isCode = ["code", "function", "class"].includes(chunkType);

  return isCode
    ? `Analyze this code and extract entities and relationships.

Entities: functions, classes, interfaces, types, modules, variables, constants, API endpoints, services.
Relations: imports, exports, calls, implements, extends, depends_on, references, part_of.

Code:
\`\`\`
${content.slice(0, 3000)}
\`\`\`

Respond with JSON only:
{
  "entities": [{"name": "...", "type": "function|class|interface|module|constant|api_endpoint|service", "description": "one line"}],
  "relations": [{"from": "name", "fromType": "type", "to": "name", "toType": "type", "relation": "imports|calls|extends|implements|depends_on|references|part_of", "confidence": 0.0}]
}`
    : `Analyze this text and extract key entities (concepts, people, tools, services, APIs, technologies) and their relationships.

Text:
${content.slice(0, 3000)}

Respond with JSON only:
{
  "entities": [{"name": "...", "type": "concept|tool|service|api|technology|person|organization", "description": "one line"}],
  "relations": [{"from": "name", "fromType": "type", "to": "name", "toType": "type", "relation": "references|depends_on|related_to|part_of|supersedes", "confidence": 0.0}]
}`;
}

/** Where an extracted chunk came from: what the claims it produces are evidence about. */
export interface ExtractionSource {
  sourceId: string;
  sourceVersionId: string | null;
  documentId: string;
  contentDigest: string;
}

export async function extractEntities(projectId: string, chunkId: string, content: string, chunkType: string, source: ExtractionSource) {
  const graph = await readEntityClaims(content, chunkType);
  return prisma.$transaction(async (tx) => {
    const written = await saveExtractedGraph(tx, projectId, chunkId, graph, content, source);
    return { entities: written.entities, relations: written.relations };
  });
}

/**
 * The one writer for an extracted graph inside an existing transaction. Every path that stores
 * extraction output (ingest, dashboard rebuild) goes through here, so a graph never lands without
 * the claims and evidence that make it openable.
 */
export async function saveExtractedGraph(tx: Transaction, projectId: string, chunkId: string, graph: ChunkGraph, content: string, source: ExtractionSource, mode: ChunkGraphWriteMode = "replace"): Promise<ChunkGraphWrite> {
  const written = await saveChunkGraph(projectId, chunkId, graph, "extracted", tx, mode);
  if (written.entities || written.relations) await saveClaims(tx, await claimInputs(tx, written, graph, content, source));
  return written;
}

async function claimInputs(tx: Transaction, written: ChunkGraphWrite, graph: ChunkGraph, content: string, source: ExtractionSource): Promise<ClaimInput[]> {
  const document = await tx.document.findUnique({ where: { id: source.documentId }, select: { externalId: true, path: true, webUrl: true } });
  const evidence = {
    sourceId: source.sourceId, contentDigest: source.contentDigest, text: content,
    documentExternalId: document?.externalId ?? null, path: document?.path ?? null, url: document?.webUrl ?? null,
  };
  return claimInputsFromGraph({ graph, written, evidence, prior: EXTRACTED_CONFIDENCE_PRIOR, origin: "extracted" });
}

/**
 * Enough headroom for a reasoning model to think and still answer: gpt-oss-120b
 * spends the budget on hidden tokens, and at 1000 it returned finish_reason
 * "length" with a truncated, unparseable JSON — which failed a rebuild at
 * 125/131. 2500 tokens produced a complete graph on a 3k-character chunk.
 */
const EXTRACTION_COMPLETION_LIMIT = Number(process.env.EXTRACTION_MAX_TOKENS) || 2500;

export async function readEntityClaims(content: string, chunkType: string, options?: { timeout: number; maxRetries: number }) {
  const model = process.env.EXTRACTION_MODEL || "gpt-4o-mini";
  const messages: { role: "user"; content: string }[] = [{ role: "user", content: entityPrompt(content, chunkType) }];
  let budget = EXTRACTION_COMPLETION_LIMIT;
  for (let attempt = 0; ; attempt += 1) {
    const result = await getOpenAIClient().chat.completions.create({
      model,
      messages,
      temperature: 0,
      max_tokens: budget,
      response_format: { type: "json_object" },
    }, options);
    const choice = result.choices[0];
    if (choice?.finish_reason === "stop" && !choice.message.refusal && choice.message.content) {
      return parseGraphClaims(JSON.parse(choice.message.content));
    }
    // One oversized chunk is not a reason to fail a whole rebuild: when the model was
    // still writing, ask again with room to finish. A stop that is still empty or
    // unparseable, and any refusal, is the model's answer and is reported.
    const retry = extractionRetryBudget(budget, choice?.finish_reason);
    if (retry === null || attempt > 0) throw new Error(extractionFailure(choice ?? {}, result.model ?? model));
    budget = retry;
  }
}

// ═══════════════════════════════════════════════════════════════
// MEMORY EXTRACTION (runs on conversation messages)
// ═══════════════════════════════════════════════════════════════

interface ExtractedMemory {
  content: string;
  type: "factual" | "episodic" | "semantic" | "procedural";
  importance: number;
}

/**
 * Analyzes a conversation message (or batch) and extracts facts worth remembering.
 * Call this after adding messages to a conversation.
 */
export async function extractMemories(
  projectId: string,
  messages: { role: string; content: string }[],
  opts?: { userId?: string; sessionId?: string; agentId?: string }
): Promise<{ memoriesCreated: number }> {
  if (messages.length === 0) return { memoriesCreated: 0 };

  const conversation = messages
    .map((m) => `[${m.role}]: ${m.content}`)
    .join("\n\n");

  // Skip very short conversations
  if (conversation.length < 50) return { memoriesCreated: 0 };

  const prompt = `Analyze this conversation and extract important facts, preferences, decisions, or knowledge worth remembering for future interactions.

Rules:
- Only extract truly useful information (not greetings, acknowledgments, etc.)
- Each memory should be a standalone fact
- Set importance 0-1 (1 = critical preference/decision, 0.3 = minor detail)
- Type: factual (facts/preferences), episodic (what happened), semantic (general knowledge), procedural (how to do something)
- If nothing worth remembering, return empty array

Conversation:
${conversation.slice(0, 4000)}

Respond with JSON only:
{
  "memories": [
    {"content": "standalone fact", "type": "factual|episodic|semantic|procedural", "importance": 0.5}
  ]
}`;

  try {
    const res = await getOpenAIClient().chat.completions.create({
      model: extractionModelName(),
      messages: [{ role: "user", content: prompt }],
      temperature: 0,
      max_tokens: 500,
      response_format: { type: "json_object" },
    });

    const text = res.choices[0]?.message?.content?.trim() || "{}";
    const parsed = JSON.parse(text);
    const extracted: ExtractedMemory[] = parsed.memories || [];

    let created = 0;

    for (const mem of extracted.slice(0, 10)) {
      if (!mem.content || mem.content.length < 10) continue;

      const validTypes = ["factual", "episodic", "semantic", "procedural"];
      const memType = validTypes.includes(mem.type) ? mem.type : "factual";
      const importance = Math.max(0, Math.min(1, mem.importance || 0.5));

      try {
        const writeResult = await writeMemoryCanonical({
          projectId,
          userId: opts?.userId,
          sessionId: opts?.sessionId,
          agentId: opts?.agentId,
          content: mem.content,
          memoryType: memType,
          importance,
          confidenceRaw: importance,
          metadata: { autoExtracted: true },
          writeSource: "engine.extractor.legacy",
          writeMode: "session_extract",
          extractionMethod: "legacy_llm",
          publishPendingOverlay: false,
          sessionRetentionDays: 14,
        });
        if (writeResult.outcome === "created") created++;
      } catch (err: any) {
        console.error("[Extractor] Error creating memory:", err.message);
      }
    }

    return { memoriesCreated: created };
  } catch {
    return { memoriesCreated: 0 };
  }
}
