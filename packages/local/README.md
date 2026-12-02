# RetainDB Local

Persistent memory for coding agents. Runs on your machine.

RetainDB Local is the zero-external-database runtime for the local product. It starts one HTTP process on `:3111`, stores an atomic snapshot plus an append-only journal under `~/.retaindb/`, and exposes the memory endpoints used by the RetainDB MCP bridge.

## Quick Start

Keep the `-p` form: npm derives its command from the package name, and a bare
`local` is a shell builtin, so `npx -y @retaindb/local` fails with
`local: only used in a function` instead of starting the CLI.

```bash
npx -y -p @retaindb/local retaindb
```

In another terminal:

```bash
npx -y -p @retaindb/local retaindb demo
npx -y -p @retaindb/local retaindb connect all
RETAINDB_BASE_URL=http://localhost:3111 npx -y -p @retaindb/local retaindb mcp
```

## Commands

```bash
retaindb                 # start the local memory server
retaindb demo            # seed demo memories and prove recall
retaindb benchmark       # run local recall/latency proof and write a report
retaindb install-embeddings  # warm the local transformer model cache
retaindb connect all     # write Codex, Claude Code, OpenCode, and Antigravity snippets
retaindb connect all --install  # merge Codex, Claude Code, OpenCode, and Antigravity hooks with backups
retaindb hook            # capture a hook payload from stdin
retaindb files sync      # generate .retaindb/files for multi-agent context
retaindb files read /README.md
retaindb files write --kind=handoff --agent=planner --to=builder
retaindb import-jsonl    # import Claude-style JSONL transcripts
retaindb consolidate     # dedupe and roll up sessions into semantic/procedural memory
retaindb reembed         # refresh vectors with the configured embedding provider
retaindb doctor          # print local runtime status
```

The bundled plugin hooks and `retaindb hook` read `~/.retaindb-mcp/config.json`
(`api`, `token`, `project`), or the file selected by `RETAINDB_CONFIG`.
Nonempty `RETAINDB_BASE_URL`, `RETAINDB_API_KEY`, and `RETAINDB_PROJECT` override
the matching values. Without a configured project, hooks use the event project,
then its working directory, then `default`.

The plugin records a native session-start observation when the target does not
provide the Local session API, as on PostgreSQL Server.

For PostgreSQL Server targets that support `/v1/agent-events/workstation`, set
`RETAINDB_HOOK_EMBEDDING_MODE=workstation` or `hook_embedding_mode` in the client
config. `local` is an alias for `workstation`. `server` is the default when no
mode is set; an unrecognized value disables hook requests and reports the
configuration error. Install the optional Transformers.js runtime and cache the same
1024-dimensional model the Server uses for search. Select it via
`RETAINDB_HOOK_EMBEDDING_MODEL` or `hook_embedding_model` (default:
`Xenova/multilingual-e5-large`). The hook redacts recognized credentials and
their echoes in event content before embedding or sending it. It embeds a
short excerpt of tool output when available, otherwise a prompt or event
summary, and submits the excerpt with the vector. It skips automatic context
recall in this mode; if inference or submission fails, it reports the failure on
stderr instead of sending an event for server-side embedding.

The CLI hook preserves the caller's `session_id` and `agent_id` (or `sessionId`
and `agentId`) from stdin in either mode. Explicit flags and the corresponding
`RETAINDB_SESSION_ID` and `RETAINDB_AGENT_ID` environment overrides take precedence.

## Context Router

RetainDB Local can reduce normal coding-agent token use, not just memory tokens.

- `POST /v1/context/pack` builds a token-budgeted pack from memory, relevant file chunks, code map, and compressed tool output.
- `POST /v1/context/delta` returns only what changed since a previous `context_hash`.
- `POST /v1/context/compress-output` keeps errors, failing tests, and stack traces while dropping log noise.
- `POST /v1/context/code-map` returns relevant files and symbols without dumping the repo.
- `GET /v1/filesystem` lists or reads `.retaindb/files` entries.
- `GET /v1/context/files` is a compatibility alias for agent filesystem reads.
- `POST /v1/filesystem/sync` regenerates the local brain files.
- `POST /v1/filesystem/write` writes an agent note or handoff and promotes it into memory.

The bundled MCP bridge exposes `context_pack`, `context_delta`, `compress_output`, and `code_map`.

## Agent Filesystem

RetainDB Local can mirror memory into a repo-local `.retaindb/files/` tree so multiple agents can coordinate through files.

```bash
retaindb files sync
retaindb files read /README.md
echo "Builder should continue the auth cleanup from the failing login test." \
  | retaindb files write --kind=handoff --agent=planner --to=builder --title="Auth handoff"
```

Generated files include:

- `/README.md` — current project brain and agent instructions.
- `/memories/recent.md` — durable recent memory.
- `/memories/decisions.md` — decisions, constraints, corrections.
- `/memories/workflows.md` — reusable workflows and procedures.
- `/sessions/index.md` — session summaries.
- `/agents/index.md` — agent-scoped memory.
- `/inbox/*.md` — append-only notes and handoffs written by agents.

The bundled MCP bridge exposes `files_sync`, `files_list`, `files_read`, and `files_write`. `files_write` stores the note as both a markdown file and RetainDB memory, so file-to-file handoffs also show up in recall/search.

Optional local model embeddings:

```bash
retaindb install-embeddings
RETAINDB_EMBEDDING_PROVIDER=local-transformers retaindb reembed
```

## Runtime Shape

- `POST /v1/memory` stores one durable memory.
- `POST /v1/memory/search` searches local memories.
- `POST /v1/context/query` returns a context block for agents.
- `POST /v1/memory/ingest/session` captures prompts, tool results, file edits, failures, and summaries.
- `POST /v1/agent-events` is the hook-friendly capture endpoint.
- `GET /retaindb/replay/:sessionId` returns replayable session events.
- `GET /retaindb/graph` returns the local concept graph.

Search uses BM25, vector similarity, graph signals, RRF fusion, and a final rerank pass. The viewer runs on `:3113` with a memory browser, step-through replay timeline, and clickable concept graph.

Memory quality is not just raw capture. RetainDB Local skips low-signal events, infers semantic/procedural/correction memories, reinforces memories that get recalled, and decays stale weak raw observations during consolidation.

Benchmark reports are written to `~/.retaindb/benchmarks/`.

This is intentionally separate from RetainDB Cloud. Cloud remains the hosted API, dashboard, auth, billing, SDK, and Convex-backed product track.
