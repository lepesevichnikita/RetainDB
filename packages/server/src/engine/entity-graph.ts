import { prisma, Prisma } from "../db/index.js";
import { vectorLiteral } from "./entity-graph-write.js";
import { knowledgeTagFilterSql, knowledgeTagsSql, projectScopeSql as graphProject, type ProjectSearchScope as GraphScope, publishedDocumentSql, visibleSourceSql } from "./oracle-visibility.js";
import { compatibleEmbeddingModel } from "./vector-order.js";
import { activeClaimSql, claimVisibilitySql } from "./knowledge/claims.js";

interface ChunkScope {
  sourceIds?: string[];
  chunkTypes?: string[];
  metadataFilter?: Record<string, unknown>;
}

interface GraphSearch {
  scope: GraphScope;
  query?: string;
  embedding: readonly number[];
  embeddingModel: string | null;
  depth: number;
  topK: number;
  entityTypes?: string[];
  chunkScope?: ChunkScope;
}

export interface GraphRelation {
  id: string;
  fromEntityId: string;
  toEntityId: string;
  relationType: string;
  weight: number;
  /** Manual prior for a manual edge, MAX(active claim confidence) for a machine edge. */
  confidence?: number;
  /** When this dependency was first recorded, so the timeline can date an edge. */
  at?: string;
}

/** The symmetric set is exactly these two types; every other type is followed from → to only. */
const SYMMETRIC_RELATIONS = ["related_to", "contradicts"];
const HOP_DECAY = 0.7;

interface GraphEntity {
  id: string;
  name: string;
  entityType: string | null;
  description: string | null;
  metadata: Prisma.JsonValue;
}

type GraphReader = Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">;
const MAX_RELATIONS_PER_HOP = 50;
const graphDocumentJoins = Prisma.sql`documents d JOIN sources s ON s.id = d."sourceId"`;
const publishedGraphDocument = Prisma.sql`d.id = c."documentId" AND c."projectId" = s."projectId"
  AND (d."projectId" IS NULL OR d."projectId" = c."projectId")
  AND d."deletedAt" IS NULL AND s."deletedAt" IS NULL AND ${publishedDocumentSql()}`;
const searchableGraphChunk = Prisma.sql`COALESCE(c.metadata->>'content_kind', '') <> 'parent_context'`;

function graphSourceVisibility(orgId: string | undefined) {
  return Prisma.sql`${visibleSourceSql([], orgId)}
    ${orgId === undefined ? Prisma.empty : Prisma.sql`AND s."orgId" = ${orgId}`}`;
}

function activeGraphChunks(project: GraphScope, scope: ChunkScope = {}) {
  const { sourceIds, chunkTypes, metadataFilter } = scope;
  return Prisma.sql`FROM chunks c JOIN (${graphDocumentJoins}) ON ${publishedGraphDocument}
    WHERE ${graphProject(Prisma.sql`c."projectId"`, project)} AND ${searchableGraphChunk}
      ${knowledgeTagFilterSql(project)}
      ${sourceIds?.length ? Prisma.sql`AND s.id = ANY(${sourceIds}::text[])` : Prisma.empty}
      ${chunkTypes?.length ? Prisma.sql`AND c."chunkType" = ANY(${chunkTypes}::text[])` : Prisma.empty}
      ${metadataFilter ? Prisma.sql`AND c.metadata @> ${JSON.stringify(metadataFilter)}::jsonb` : Prisma.empty}`;
}

function visibleGraphChunks(project: GraphScope, scope?: ChunkScope) {
  const orgId = typeof project === "string" ? undefined : project.orgId;
  return Prisma.sql`${activeGraphChunks(project, scope)} ${graphSourceVisibility(orgId)}`;
}

/** Keep the recent-chunk scan on the outside; each chunk can match at most one published document. */
function recentGraphChunks({ projectId, orgId }: { projectId?: string; orgId: string }) {
  const project = projectId ? Prisma.sql`AND c."projectId" = ${projectId}` : Prisma.empty;
  return Prisma.sql`FROM chunks c JOIN LATERAL (
    SELECT d.id, d.title FROM ${graphDocumentJoins}
    WHERE ${publishedGraphDocument} ${graphSourceVisibility(orgId)} LIMIT 1
  ) d ON true
  WHERE ${graphProject(Prisma.sql`c."projectId"`, { orgId })} ${project} AND ${searchableGraphChunk}`;
}

function activeMention(chunkId: Prisma.Sql, chunks: Prisma.Sql) {
  return Prisma.sql`EXISTS (SELECT 1 ${chunks} AND c.id = ${chunkId})`;
}

function activeClaims(mentions: Prisma.Sql, id: Prisma.Sql, chunks: Prisma.Sql) {
  return Prisma.sql`${mentions} = ${id} AND ${activeMention(Prisma.sql`m."chunkId"`, chunks)}`;
}

function ownedGraphChunks(chunks: Prisma.Sql, alias: Prisma.Sql) {
  return Prisma.sql`${chunks} AND c."projectId" = ${alias}."projectId"`;
}

function visibleGraphRecord(alias: Prisma.Sql, anchor: Prisma.Sql, mentions: Prisma.Sql, chunks: Prisma.Sql) {
  const mentioned = Prisma.sql`EXISTS (SELECT 1 ${activeClaims(mentions, Prisma.sql`${alias}.id`, ownedGraphChunks(chunks, alias))})`;
  return Prisma.sql`(${alias}."isManual" OR ${mentioned} OR ${claimVisibilitySql(anchor, alias)})`;
}

const entityMentions = Prisma.sql`FROM entity_mentions m WHERE m."entityId"`;
const relationMentions = Prisma.sql`FROM entity_relation_mentions m WHERE m."relationId"`;
const entityAnchor = Prisma.sql`"entityId"`;
const relationAnchor = Prisma.sql`"relationId"`;

function projectEntities(project: GraphScope, chunks: Prisma.Sql) {
  return Prisma.sql`FROM entities e WHERE ${graphProject(Prisma.sql`e."projectId"`, project)} AND ${visibleGraphRecord(Prisma.sql`e`, entityAnchor, entityMentions, chunks)}`;
}

function projectRelations(project: GraphScope, chunks: Prisma.Sql) {
  return Prisma.sql`FROM entity_relations r
    JOIN entities origin ON origin.id = r."fromEntityId" AND ${graphProject(Prisma.sql`origin."projectId"`, project)}
    JOIN entities target ON target.id = r."toEntityId" AND ${graphProject(Prisma.sql`target."projectId"`, project)}
    WHERE ${graphProject(Prisma.sql`r."projectId"`, project)}
      AND ${visibleGraphRecord(Prisma.sql`origin`, entityAnchor, entityMentions, chunks)}
      AND ${visibleGraphRecord(Prisma.sql`target`, entityAnchor, entityMentions, chunks)}
      AND ${visibleGraphRecord(Prisma.sql`r`, relationAnchor, relationMentions, chunks)}`;
}

const relationColumns = Prisma.sql`r.id, r."fromEntityId", r."toEntityId", r."relationType", COALESCE(r.weight, 1) AS weight`;

async function findGraphSeeds(db: GraphReader, options: GraphSearch, chunks: Prisma.Sql) {
  const { scope, query, embedding, embeddingModel, topK, entityTypes } = options;
  const vector = vectorLiteral(embedding);
  const types = entityTypes?.length ? Prisma.sql`AND e."entityType" = ANY(${entityTypes}::text[])` : Prisma.empty;
  // Structural nodes carry no mention vector, so a name hit is a first-class seed.
  const nameSeeds = query
    ? Prisma.sql`, name_seeds AS (
      SELECT e.id, 0::float8 AS distance ${projectEntities(scope, chunks)}
      AND e.name ILIKE ${`%${query}%`} ${types}
      ORDER BY length(e.name), e.id LIMIT ${topK}
    )`
    : Prisma.empty;
  const nameUnion = query ? Prisma.sql` UNION ALL SELECT * FROM name_seeds` : Prisma.empty;
  // The manual seeds are ranked over their own distances, materialised first: an HNSW scan answers
  // from the tuples it visited in distance order, so a filtered, ordered query can return nothing
  // for entities that exist. See engine/vector-order.ts.
  return db.$queryRaw<{ id: string; similarity: number }[]>`
    WITH manual_distances AS MATERIALIZED (
      SELECT e.id, (e.embedding <=> ${vector}::vector) AS distance
      FROM entities e WHERE ${graphProject(Prisma.sql`e."projectId"`, scope)} AND e."isManual" AND e.embedding IS NOT NULL ${types}
        AND ${compatibleEmbeddingModel(Prisma.sql`e.metadata`, embeddingModel)}
        AND NOT EXISTS (SELECT 1 FROM entity_mentions m WHERE m."entityId" = e.id)
    ), manual_seeds AS (
      SELECT id, distance FROM manual_distances ORDER BY distance, id LIMIT ${topK}
    ), extracted_seeds AS (
      SELECT e.id, MIN(COALESCE(active.embedding, m.embedding) <=> ${vector}::vector) AS distance
      FROM entities e JOIN entity_mentions m ON m."entityId" = e.id
      JOIN LATERAL (SELECT c.embedding ${ownedGraphChunks(chunks, Prisma.sql`e`)} AND c.id = m."chunkId"
        AND ${compatibleEmbeddingModel(Prisma.sql`c.metadata`, embeddingModel)}) active ON true
      WHERE ${graphProject(Prisma.sql`e."projectId"`, scope)} AND COALESCE(active.embedding, m.embedding) IS NOT NULL ${types}
      GROUP BY e.id ORDER BY distance, e.id LIMIT ${topK}
    )${nameSeeds}
    SELECT id, 1 - MIN(distance) AS similarity
    FROM (SELECT * FROM manual_seeds UNION ALL SELECT * FROM extracted_seeds${nameUnion}) ranked
    GROUP BY id ORDER BY similarity DESC, id LIMIT ${topK}
  `;
}

const relationConfidence = Prisma.sql`CASE WHEN r."isManual" THEN COALESCE(r.weight, 1) ELSE COALESCE((
  SELECT MAX(k.confidence) FROM claims k JOIN evidence e ON e.id = k."evidenceId" JOIN sources src ON src.id = e."sourceId"
  WHERE k."relationId" = r.id AND ${activeClaimSql(Prisma.sql`e`)}), 0) END`;

function findGraphRelations(db: GraphReader, scope: Prisma.Sql, frontier: string[], seen: string[]) {
  return db.$queryRaw<(GraphRelation & { confidence: number })[]>`
    SELECT ${relationColumns}, ${relationConfidence} AS confidence, r."createdAt" AS at ${scope} AND r.id <> ALL(${seen}::text[])
      AND (r."fromEntityId" = ANY(${frontier}::text[])
        OR (r."relationType" = ANY(${SYMMETRIC_RELATIONS}::text[]) AND r."toEntityId" = ANY(${frontier}::text[])))
    ORDER BY confidence DESC, weight DESC, r.id LIMIT ${MAX_RELATIONS_PER_HOP}
  `;
}

function clamp01(value: number) {
  return Math.min(1, Math.max(0, value));
}

function seedScores(rows: { id: string; similarity: number }[]) {
  return new Map(rows.map(({ id, similarity }) => [id, clamp01(similarity)]));
}

/** The node an edge reaches from this frontier, and the score it would carry; null when the edge points in. */
function relaxedStep(edge: GraphRelation, best: Map<string, number>, frontier: Set<string>) {
  const fromScore = frontier.has(edge.fromEntityId) ? best.get(edge.fromEntityId) ?? 0 : null;
  if (fromScore !== null) return { id: edge.toEntityId, score: fromScore };
  if (!SYMMETRIC_RELATIONS.includes(edge.relationType)) return null;
  const toScore = frontier.has(edge.toEntityId) ? best.get(edge.toEntityId) ?? 0 : null;
  return toScore === null ? null : { id: edge.fromEntityId, score: toScore };
}

/** One relaxation step over the frontier: each node keeps only its best score, so paths never multiply. */
function relaxHop(edges: GraphRelation[], best: Map<string, number>, visited: Set<string>, frontier: Set<string>) {
  const reached = new Set<string>();
  for (const edge of edges) {
    const step = relaxedStep(edge, best, frontier);
    const score = step ? step.score * (edge.confidence ?? 0) * HOP_DECAY : 0;
    if (step && score > (best.get(step.id) ?? 0)) { best.set(step.id, score); reached.add(step.id); }
  }
  const next = [...reached].filter((id) => !visited.has(id));
  for (const id of next) visited.add(id);
  return next;
}

async function traverseGraph(db: GraphReader, options: GraphSearch, chunks: Prisma.Sql) {
  const scores = seedScores(await findGraphSeeds(db, options, chunks));
  const seeds = new Set(scores.keys());
  const visited = new Set(seeds);
  const relations: GraphRelation[] = [];
  const scope = projectRelations(options.scope, chunks);
  let frontier = [...seeds];
  for (let hop = 0; hop < options.depth && frontier.length; hop++) {
    const edges = await findGraphRelations(db, scope, frontier, relations.map(({ id }) => id));
    frontier = relaxHop(edges, scores, visited, new Set(frontier));
    relations.push(...edges);
  }
  return { ids: [...visited], seeds, scores, relations };
}

type Traversal = Awaited<ReturnType<typeof traverseGraph>>;

function graphSnapshot<T>(read: (db: GraphReader) => Promise<T>) {
  return prisma.$transaction(read, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

function entityColumns(chunks: Prisma.Sql) {
  return Prisma.sql`e.id, e.name, e."entityType",
    COALESCE(CASE WHEN e."isManual" THEN e.description END, (
      SELECT m.description ${activeClaims(entityMentions, Prisma.sql`e.id`, ownedGraphChunks(chunks, Prisma.sql`e`))} AND m.description IS NOT NULL
      ORDER BY m."chunkId" LIMIT 1
    )) AS description,
    CASE WHEN e."isManual" THEN e.metadata ELSE '{}'::jsonb END AS metadata`;
}

async function readGraphEntities(db: GraphReader, scope: GraphScope, chunks: Prisma.Sql, ids: string[]) {
  if (!ids.length) return [];
  return db.$queryRaw<(GraphEntity & { project: string })[]>`
    SELECT ${entityColumns(chunks)}, (SELECT p.name FROM projects p WHERE p.id = e."projectId") AS project
    ${projectEntities(scope, chunks)} AND e.id = ANY(${ids}::text[])
    ORDER BY array_position(${ids}::text[], e.id)
  `;
}

export const KNOWLEDGE_TAG_SELECTOR = "knowledge_tag";

export function searchEntityGraph(options: GraphSearch & { scope: { orgId: string; projectId?: string } }) {
  return graphSnapshot(async (db) => {
    const chunks = visibleKnowledgeChunks(options.scope.projectId, options.scope.orgId);
    const entityTypes = options.entityTypes?.filter(type => type !== KNOWLEDGE_TAG_SELECTOR);
    const tagGraph = options.query && options.entityTypes?.includes(KNOWLEDGE_TAG_SELECTOR)
      ? await exactTagGraph(db, options.scope, options.query, options.topK) : { nodes: [], edges: [] };
    const tags = tagGraph.nodes.map(toTagSearchResult);
    if (options.entityTypes?.length && !entityTypes?.length) return { entities: tags, relations: tagGraph.edges };
    const traversal = await traverseGraph(db, { ...options, entityTypes }, chunks);
    const nodes = await readGraphEntities(db, options.scope, chunks, traversal.ids);
    return { entities: [...tags, ...nodes.map(node => ({ ...node, similarity: traversal.scores.get(node.id) ?? 0 }))],
      relations: [...tagGraph.edges, ...traversal.relations] };
  });
}

export async function countGraphEntities(projectId: string) {
  const scope = projectEntities(projectId, activeGraphChunks(projectId));
  const [row] = await prisma.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS count ${scope}`;
  return row.count;
}

function exportEntities(db: GraphReader, projectId: string, chunks: Prisma.Sql, limit: number) {
  if (!limit) return [];
  return db.$queryRaw<(GraphEntity & { createdAt: Date })[]>`
    SELECT ${entityColumns(chunks)}, e."createdAt" ${projectEntities(projectId, chunks)}
    ORDER BY e."createdAt", e.id LIMIT ${limit}
  `;
}

function exportRelations(db: GraphReader, projectId: string, chunks: Prisma.Sql, limit: number) {
  if (!limit) return [];
  return db.$queryRaw<(GraphRelation & { metadata: Prisma.JsonValue; createdAt: Date })[]>`
    SELECT ${relationColumns}, r.metadata, r."createdAt" ${projectRelations(projectId, chunks)}
    ORDER BY r."createdAt", r.id LIMIT ${limit}
  `;
}

export function exportProjectGraph(projectId: string, limits: { entities: number; relations: number }) {
  if (!limits.entities && !limits.relations) return Promise.resolve({ entities: [], relations: [] });
  const chunks = activeGraphChunks(projectId);
  return graphSnapshot(async (db) => ({
    entities: await exportEntities(db, projectId, chunks, limits.entities),
    relations: await exportRelations(db, projectId, chunks, limits.relations),
  }));
}

const DASHBOARD_GRAPH_SEEDS = 24;
const DASHBOARD_TAG_CHUNK_SAMPLE = 384;
export interface BrowserNode { id: string; label: string; type: string | null; project: string | null; tag?: string; at?: string | null; commit?: string | null; path?: string | null }
interface TaggedDocument { tag: string; documentId: string; title: string; project: string; at?: string | null; commit?: string | null; path?: string | null }

/** When a tagged document's first chunk was captured, and the revision it came from. */
const tagEvidence = Prisma.sql`LEFT JOIN LATERAL (
  SELECT min(c."createdAt") AS "at",
    (array_agg(c.metadata->>'repo_commit' ORDER BY c."createdAt") FILTER (WHERE c.metadata ? 'repo_commit'))[1] AS commit,
    (array_agg(c.metadata->>'repo_path' ORDER BY c."createdAt") FILTER (WHERE c.metadata ? 'repo_path'))[1] AS path
  FROM chunks c WHERE c."documentId" = m.id
) evidence ON true`;

function toTagSearchResult({ label, type, tag, ...node }: BrowserNode) {
  return { ...node, name: label, entityType: type, metadata: tag === undefined ? {} : { tag }, description: null, similarity: tag ? 1 : 0 };
}

async function exactTagGraph(db: GraphReader, scope: { orgId: string; projectId?: string }, tag: string, limit: number) {
  const chunks = visibleGraphChunks({ ...scope, tags: [tag] });
  const rows = await db.$queryRaw<TaggedDocument[]>`
    SELECT ${tag}::text AS tag, m.id AS "documentId", left(m.title, 240) AS title, p.name AS project,
      evidence."at" AS at, evidence.commit AS commit, evidence.path AS path
    FROM (SELECT DISTINCT d.id, d.title, c."projectId" ${chunks} ORDER BY d.id LIMIT ${limit}) m
    JOIN projects p ON p.id = m."projectId" ${tagEvidence} ORDER BY m.id`;
  return buildTagGraph(rows);
}

function recentTagSample(scope: { projectId?: string; orgId: string }) {
  return Prisma.sql`SELECT d.id, d.title, c."projectId", c.metadata ${recentGraphChunks(scope)}
    ORDER BY c."createdAt" DESC, c.id DESC LIMIT ${DASHBOARD_TAG_CHUNK_SAMPLE}`;
}

function visibleTaggedDocuments(db: GraphReader, scope: { projectId?: string; orgId: string }, query: string, limit: number) {
  const visible = query
    ? Prisma.sql`SELECT d.id, d.title, c."projectId", c.metadata ${visibleGraphChunks(scope)}`
    : recentTagSample(scope);
  return db.$queryRaw<TaggedDocument[]>`
    WITH visible AS (${visible}), matches AS (
      SELECT DISTINCT tag, id, title, "projectId" FROM visible c CROSS JOIN LATERAL unnest(${knowledgeTagsSql()}) AS labels(tag)
      WHERE strpos(lower(tag), lower(${query})) > 0 OR ${query} = ''
    ), selected AS (
      SELECT tag FROM matches GROUP BY tag ORDER BY count(*) DESC, tag LIMIT 8
    )
    SELECT m.tag, m.id AS "documentId", left(m.title, 240) AS title, p.name AS project,
      evidence."at" AS at, evidence.commit AS commit, evidence.path AS path
    FROM selected s CROSS JOIN LATERAL (
      SELECT * FROM matches WHERE tag = s.tag ORDER BY id LIMIT ${limit}
    ) m JOIN projects p ON p.id = m."projectId" ${tagEvidence} ORDER BY m.tag, m.id`;
}

function buildTagGraph(rows: TaggedDocument[]) {
  const nodes = new Map<string, BrowserNode>();
  const edges: GraphRelation[] = [];
  for (const { tag, documentId, title, project, at, commit, path } of rows) {
    const tagId = `tag:${tag}`;
    const recordId = `document:${documentId}`;
    // A tag belongs to no single moment, so it is dated by the earliest document
    // that carries it; the document keeps its own first-seen and revision.
    const taggedAt = at ?? null;
    const existing = nodes.get(tagId);
    nodes.set(tagId, { id: tagId, label: tag, type: "tag", project: null, tag, at: earliest(existing?.at, taggedAt) });
    nodes.set(recordId, { id: recordId, label: title, type: "document", project, at: taggedAt, commit: commit ?? null, path: path ?? null });
    edges.push({ id: `${recordId}:${tagId}`, fromEntityId: tagId, toEntityId: recordId, relationType: "tags", weight: 1 });
  }
  return { nodes: [...nodes.values()], edges };
}

/** The earlier of two ISO moments, treating a missing one as "not a candidate". */
function earliest(left?: string | null, right?: string | null) {
  const a = Date.parse(left ?? ""), b = Date.parse(right ?? "");
  if (!Number.isFinite(a)) return Number.isFinite(b) ? right ?? null : null;
  if (!Number.isFinite(b)) return left ?? null;
  return a <= b ? left ?? null : right ?? null;
}

export function visibleKnowledgeChunks(projectId: string | undefined, orgId: string) {
  return visibleGraphChunks({ projectId, orgId });
}

export function recentVisibleKnowledgeChunks(projectId: string | undefined, orgId: string) {
  return recentGraphChunks({ projectId, orgId });
}

export function visibleKnowledgeStatistics(projectId: string | undefined, orgId: string) {
  const scope = graphProject(Prisma.sql`c."projectId"`, { projectId, orgId });
  return Prisma.sql`FROM dashboard_chunk_statistics c JOIN (${graphDocumentJoins}) ON ${publishedGraphDocument}
    WHERE ${scope} ${graphSourceVisibility(orgId)} AND c."sourceId" = d."sourceId"
      AND c."sourceVersionId" IS NOT DISTINCT FROM d."sourceVersionId"`;
}

export async function countVisibleGraphEntities(db: GraphReader, projectId: string | undefined, orgId: string) {
  const scope = projectEntities({ projectId, orgId }, visibleKnowledgeChunks(projectId, orgId));
  const [row] = await db.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS count ${scope}`;
  return row.count;
}

function browseSeeds(db: GraphReader, scope: Prisma.Sql, query: string) {
  const name = query ? Prisma.sql`AND strpos(lower(e.name), lower(${query})) > 0` : Prisma.empty;
  return db.$queryRaw<{ id: string }[]>`
    SELECT e.id ${scope} ${name} ORDER BY e."createdAt" DESC, e.id LIMIT ${DASHBOARD_GRAPH_SEEDS}`;
}

function browseNodes(db: GraphReader, scope: Prisma.Sql, ids: string[]) {
  // `at` is the moment the entity's first evidence was captured, which is what a
  // timeline needs; a code entity also carries the commit and path it was seen at,
  // so the same node can be pinned to a revision instead of only to a date.
  return db.$queryRaw<BrowserNode[]>`
    SELECT e.id, left(e.name, 240) AS label, e."entityType" AS type,
      (SELECT p.name FROM projects p WHERE p.id = e."projectId") AS project,
      COALESCE((
        SELECT min(c."createdAt") FROM entity_mentions m JOIN chunks c ON c.id = m."chunkId"
        WHERE m."entityId" = e.id
      ), e."createdAt") AS at,
      (SELECT c.metadata->>'repo_commit' FROM entity_mentions m JOIN chunks c ON c.id = m."chunkId"
        WHERE m."entityId" = e.id AND c.metadata ? 'repo_commit' ORDER BY c."createdAt" LIMIT 1) AS commit,
      (SELECT c.metadata->>'repo_path' FROM entity_mentions m JOIN chunks c ON c.id = m."chunkId"
        WHERE m."entityId" = e.id AND c.metadata ? 'repo_path' ORDER BY c."createdAt" LIMIT 1) AS path ${scope}
    AND e.id = ANY(${ids}::text[]) ORDER BY array_position(${ids}::text[], e.id)`;
}

/** Endpoints of freshly read edges, for the one-hop browser view. */
function nextFrontier(edges: GraphRelation[], visited: Set<string>) {
  const endpoints = new Set(edges.flatMap(({ fromEntityId, toEntityId }) => [fromEntityId, toEntityId]));
  return [...endpoints].filter((id) => !visited.has(id));
}

export function browseProjectGraph(projectId: string | undefined, orgId: string, query: string) {
  return graphSnapshot(async (db) => {
    const chunks = visibleKnowledgeChunks(projectId, orgId);
    const project = { projectId, orgId };
    const scope = projectEntities(project, chunks);
    const seeds = new Set((await browseSeeds(db, scope, query)).map(({ id }) => id));
    const tags = buildTagGraph(await visibleTaggedDocuments(db, project, query, query ? 12 : 3));
    if (seeds.size === 0) return tags;
    const edges = await findGraphRelations(db, projectRelations(project, chunks), [...seeds], []);
    const nodes = await browseNodes(db, scope, [...seeds, ...nextFrontier(edges, seeds)]);
    return { nodes: [...tags.nodes, ...nodes], edges: [...tags.edges, ...edges] };
  });
}

interface GraphChunk {
  id: string;
  content: string;
  chunkType: string | null;
  metadata: Record<string, unknown>;
  seed: boolean;
  entities: { id: string; name: string; type: string | null }[];
}

function findGraphChunks(db: GraphReader, chunks: Prisma.Sql, traversal: Traversal, primaryIds: string[], limit: number) {
  const { ids, seeds } = traversal;
  return db.$queryRaw<GraphChunk[]>`
    WITH matched AS (
      SELECT m."chunkId", BOOL_OR(m."entityId" = ANY(${[...seeds.keys()]}::text[])) AS seed,
        MIN(array_position(${ids}::text[], m."entityId")) AS rank,
        JSONB_AGG(jsonb_build_object('id', e.id, 'name', e.name, 'type', e."entityType")
          ORDER BY array_position(${ids}::text[], e.id)) AS entities
      FROM entity_mentions m JOIN entities e ON e.id = m."entityId"
      WHERE m."entityId" = ANY(${ids}::text[]) AND ${activeMention(Prisma.sql`m."chunkId"`, ownedGraphChunks(chunks, Prisma.sql`e`))}
      GROUP BY m."chunkId"
    ), ordered AS (
      SELECT *, "chunkId" = ANY(${primaryIds}::text[]) AS primary_match,
        ROW_NUMBER() OVER (PARTITION BY seed, "chunkId" = ANY(${primaryIds}::text[]) ORDER BY rank, "chunkId") AS slot
      FROM matched
    )
    SELECT c.id, c.content, c."chunkType", c.metadata, o.seed, o.entities
    FROM ordered o JOIN chunks c ON c.id = o."chunkId"
    WHERE o.primary_match OR o.slot <= ${limit}
    ORDER BY o.seed DESC, o.slot, c.id
  `;
}

function graphEvidence(entities: GraphChunk["entities"], relations: GraphRelation[]) {
  const ids = new Set(entities.map(({ id }) => id));
  return {
    entities,
    relations: relations.filter((r) => ids.has(r.fromEntityId) || ids.has(r.toEntityId)).map((r) => ({
      id: r.id, from_entity_id: r.fromEntityId, to_entity_id: r.toEntityId, type: r.relationType, weight: r.weight,
    })),
  };
}

function prioritizeGraphChunks(chunks: GraphChunk[], primaryIds: string[], limit: number) {
  const primary = new Set(primaryIds);
  const novel = chunks.filter(({ id }) => !primary.has(id));
  const neighbor = novel.find(({ seed }) => !seed);
  if (!neighbor) return novel.slice(0, limit);
  return [neighbor, ...novel.filter(({ id }) => id !== neighbor.id)].slice(0, limit);
}

function toGraphResult(chunk: GraphChunk, scores: Traversal["scores"]) {
  const [entity] = chunk.entities;
  const similarity = scores.get(entity.id);
  return {
    id: chunk.id, content: chunk.content, chunkType: chunk.chunkType || "text", source: "graph" as const,
    score: similarity === undefined ? 0.5 : similarity * 0.8,
    metadata: { ...chunk.metadata, entityName: entity.name, entityType: entity.type },
  };
}

export function searchGraphChunks(options: GraphSearch & { primaryChunkIds: string[] }) {
  return graphSnapshot(async (db) => {
    const scope = visibleGraphChunks(options.scope, options.chunkScope);
    const traversal = await traverseGraph(db, options, scope);
    const chunks = traversal.ids.length ? await findGraphChunks(db, scope, traversal, options.primaryChunkIds, options.topK) : [];
    const evidence = new Map(chunks.map(({ id, entities }) => [id, graphEvidence(entities, traversal.relations)]));
    const novel = prioritizeGraphChunks(chunks, options.primaryChunkIds, options.topK);
    const results = novel.map((chunk) => toGraphResult(chunk, traversal.scores));
    return { results, evidence };
  });
}
