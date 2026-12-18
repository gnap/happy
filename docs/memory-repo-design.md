# Happy memory — research and a Git-backed unified repo

Status: research and preliminary design. Not scheduled and not implemented.
Date: 2026-12-05. Updated 2026-12-18 with cross-harness injection, shared scope
resolution, and v0 memory API compatibility research. Implementation order and
verification checklist live in `docs/plans/memory-system.md`.

Related: `docs/upstream-port-assessment.md`. The Happy Agent memory graph
remains indefinitely deferred there; this document records a low-cost design
for a later review, without changing that decision.

## 1. What Happy Agent's memory graph is

The Desktop client reads a team-scoped knowledge graph from Happy Cloud. The
wire model, as implemented in `apps/happy-desktop/packages/happy-desktop-state/src/happyAgent/happyAgentMemoryRead.ts`:

- **Entities** — `session`, `user`, `computer`, `repository`, `predicate`,
  `agent`, `other`. Reflected objects carry a `baseId`; agent-created entities
  do not.
- **Predicates** — namespaced field definitions (`core/name`, `crm/billing_contact`)
  with a value type (`text`, `number`, `boolean`, `timestamp`, `json`, `entity`),
  cardinality (`one` or `many`) and a built-in flag.
- **Assertions** — `subject + predicate + value`, carrying:
  - source (`system`, `agent`, `user`);
  - evidence (message id, URL, free text);
  - `assertedAt` and `retractedAt`;
  - live assertions are returned in the graph; entity detail includes history
    and incoming links.
- **Revisions** — the graph carries a journal revision; `memory.changed`
  events name a newer revision, and the client re-reads the whole graph after
  a short debounce. A `truncated` flag says part of the graph was omitted.
- **Read path** — `GET /v0/memory/graph` and
  `GET /v0/memory/entities/:id`; the client is read-only. Writes happen in
  Happy Agent/Cloud, not in the Desktop client.
- **Scope** — team/account level, not per project. Core links such as
  `core/origin` relate a memory entity back to the session that created it;
  `core/note` is the one built-in learned field.

Core capability: durable, shared facts about people, repositories, machines,
sessions and agents, with typed relations, provenance and retraction. It is
not chat history, not a vector index, and not a client-owned store.

## 2. External landscape

No open-source project is a drop-in for this exact model.

| Project | License | Model | Storage | Fit |
| --- | --- | --- | --- | --- |
| Graphiti (Zep) | Apache-2.0 | Bi-temporal entity/edge graph, episodes, invalidation | Neo4j, FalkorDB, Neptune, Relate | Closest temporal/provenance semantics; extra graph DB; no exact predicate/cardinality model |
| Hindsight | MIT | Facts, experiences, observations with evidence quotes; hybrid retrieval | PostgreSQL + pgvector, Oracle | Closest storage to ours; LLM extraction service; no public assertion/retract API |
| Cognee | Apache-2.0 | Document/code knowledge graph pipeline; remember/recall/forget | Postgres+PGVector (demo), licensed production graph | Heavier ingestion; not a team fact graph |
| Mem0 | Apache-2.0 | Vector-first memory extraction; README describes ADD-only, no update/delete | Qdrant and other vector stores | Not audit-grade; no retraction/provenance |
| MCP Knowledge Graph Memory Server | MIT | Entities, relations, observations | One `memory.jsonl`, lock + atomic rewrite | Good prototype; no assertions/retraction/revisions; O(n) writes |
| Basic Memory | AGPL-3.0 | Markdown as source of truth, SQLite index, observations/relations | Markdown + SQLite | Human-editable; AGPL blocks direct embedding |
| DiffMem | MIT | Git-native Markdown memory; one orphan branch per user | Git repo, no database | Closest Git integration; no explicit assertion/retraction API |
| beads | MIT | Dependency-aware issue/task graph | Dolt (versioned SQL), Git remote | Task graph, not general memory; Dolt is a new database |
| GASP | public spec (license not verified) | Append-only Git event log folded into state | Git | Conceptual reference for an event-sourced memory |

Conclusion: if we want Happy's semantics without a new service, we should
build a small store. Git is a good substrate for the text and history part;
it is not a query engine or a multi-writer protocol.

## 3. Text-first substrate

A memory store can be an append-only journal plus derived views:

```
journal.jsonl      # only source of truth
snapshot.json      # materialized current view; rebuildable
notes/<entity>.md  # optional human-readable projection
```

One line per operation:

```json
{"v":1,"rev":12,"op":"entity","id":"repository:happy","kind":"repository","baseId":"...","name":"happy","at":...}
{"v":1,"rev":13,"op":"predicate","id":"repo/language","name":"repo/language","valueType":"text","cardinality":"one","builtIn":false}
{"v":1,"rev":14,"op":"assert","id":"a-...","subject":"repository:happy","predicate":"repo/language","value":{"kind":"text","text":"TypeScript"},"source":{"kind":"agent","id":"..."},"evidence":"session:...","at":...}
{"v":1,"rev":15,"op":"retract","id":"a-...","at":...}
```

- Loading replays the journal into entity, predicate, subject/object and
  incoming-link indexes.
- A snapshot can be written periodically; Git keeps the full history anyway.
- Markdown is a projection only, never the source of truth.
- Single writer per journal; file locks and atomic rename; revision counters;
  fsync for durability.

Scale: tens of thousands of assertions are fine in memory; a few hundred
thousand wants an FTS index. SQLite FTS5 can be a rebuildable index without
becoming the source of truth. Postgres is not required. See
`docs/archive/ios-storage-research.md` for the SQLite/WAL evidence and configuration
notes.

## 4. Git integration

Three patterns were considered:

1. In-repo `.happy/memory/` — simple but pollutes commits and PRs.
2. Dedicated orphan branch or custom ref — recommended; memory history is
   separate from code history.
3. Git notes — useful for commit evidence, not for a mutable graph.

### 4.1 One Happy-owned repo

One bare repository per account or team, not one per project:

```
~/.happy/memory.git
  refs/happy/global
  refs/happy/projects/<projectKey>
  refs/happy/branches/<projectKey>/<branch>
  refs/happy/agents/<agentId>
  refs/happy/sessions/<sessionId>
```

Each ref holds its own `journal.jsonl` / `snapshot.json`; a read composes the
scopes relevant to the session (global + project + branch + agent), with
session facts as evidence/overlay.

This is the "unified memory repository": one object store, one backup/sync
and audit surface, but separate refs so a project or agent does not contend
for one branch.

### 4.2 One writer

The daemon owns writes and the index. Agents and sessions submit
assert/retract intents; the daemon validates entities, cardinality, scope and
evidence, batches commits (for example every 30 seconds or N operations),
then updates the ref. No agent checks out or pushes the memory branch
directly.

Reading can use `git show ref:journal.jsonl` without a checkout. A dedicated
memory worktree or Git plumbing (`hash-object`, `mktree`, `commit-tree`,
`update-ref`) covers writes if a checkout is needed.

### 4.3 Inheritance

- Project memory is the base.
- A branch/worktree ref is an overlay read on top; no physical copy.
- An agent ref is an overlay for that agent.
- Promotion from branch to project, or project to global, is an explicit
  operation with its own commit/evidence.
- Deleting a worktree keeps its memory ref; it can be archived or pruned.

### 4.4 Multi-machine and concurrency

- Each machine writes a staging ref, or one designated writer owns the main
  ref; other machines submit intents.
- Append-only journals with stable ids make merges mostly a union.
  Retractions are new lines; materialization applies a deterministic
  scope/priority rule.
- Git's merge is not a concurrency protocol. If multi-user, multi-writer
  consistency becomes a requirement, the repo should move behind a server
  or a database.

### 4.5 Security and privacy

- Git history is permanent; secrets and PII must not be committed in
  plaintext.
- The local repo is a private, daemon-owned store. A remote copy should be
  encrypted at rest (per-scope keys) or left local.
- Git access is repository-wide; it is not fine-grained ACL. Team-scoped
  memory with per-person permissions needs a server-mediated layer, not a
  shared Git remote.

## 5. Preliminary design

### 5.1 Ownership and scope

- One memory repo per account/team, owned by Happy, not per project.
- Daemon is the writer, indexer and injector.
- Scopes: global, project, branch/worktree, agent, session.
- Project key: catalog project id when present, otherwise
  `(machineId, projectPath)`.
- Entity ids remain stable across scopes; a fact can link a person to a
  repository and a session.

### 5.2 API

Minimal internal API:

- `assert(subject, predicate, value, source, evidence, scope)`
- `retract(assertionId, at)`
- `definePredicate(...)`
- `entityDetail(id)` / `graph(scope, revision)`
- `memory.changed` after commit.

If we later need compatibility with the Happy Agent client, the same store
can serve `GET /v0/memory/graph` and `GET /v0/memory/entities/:id` shapes.
Storage compatibility with Happy Cloud's internal database is not a goal and
cannot be verified from the client.

### 5.3 Injection

At session start the daemon composes the scope view and selects facts by
entity anchors: user, machine, repository, branch, current session and
linked agents. Selection is budgeted by tokens; the graph itself does not
decide what enters the model prompt.

The hard parts are entity resolution, conflict/cardinality policy, scope
precedence, evidence trust, and injection selection. They are independent of
whether storage is Git or Postgres.

### 5.4 Migration path

- Start with the Git-backed journal and in-memory index.
- Add SQLite FTS5 if search or graph traversal outgrows memory.
- Move the same API to Postgres only if team-wide multi-writer access or
  server-side retrieval becomes a requirement.
- Keep the journal format and entity ids stable across backends.

## 6. Trade-offs

- Git gives free history, diffs, backup and offline writes; it does not give
  queries, transactions or fine-grained access control.
- A unified repo makes cross-project links possible; it also makes the repo
  a single backup and privacy surface.
- Per-agent/per-branch refs reduce contention; they add a composition and
  merge policy.
- Local-first is cheap and E2E-friendly; team memory and server injection
  are not free.

## 7. Open questions

1. Is the memory account-scoped or team-scoped? Our server has accounts and
   relationships, but no team/ACL model.
2. Must memory be E2E encrypted? If yes, the graph lives in the daemon, not
   on the server, and server-side retrieval is impossible.
3. Do we need Happy Agent wire compatibility, or only a Happy-native store?
4. What is the conflict rule for `cardinality: one` when two scopes assert
   different values?
5. Which facts are injected by default, and how is the token budget chosen?
6. Is a shared remote acceptable, or must the repo stay local?



## 8. Cross-harness injection and shared memory scope (2026-12-18)

The memory store is harness-independent. A session opened in Happy Harness,
Claude Code, Codex CLI, or Antigravity must read the same facts for the same
project/worktree, and switching harness must not fork a separate memory.

### 8.1 Entity-relation scope resolution

The v0 graph already expresses the anchors needed for sharing through entities
and links rather than harness-specific paths:

- `session:<baseId>` — a session, linked with `core/repository`, `core/parent`,
  `core/owner`, `core/computer`;
- `repository:<baseId>` — the stable project/repository identity; sessions
  working in the same project link to the same repository;
- `worktree` — an optional overlay entity for one checkout/worktree
  (repository + normalized worktree root + branch), linked to its repository;
  same worktree directory shares the overlay, different worktrees of one
  repository share the repository scope but not branch-specific facts;
- `computer:<baseId>`, `user:<baseId>` — machine and person context;
- `core/origin` — provenance from an agent-created entity back to the session
  that recorded it; `core/note` — learned facts about any entity.

Resolution for one session should compute the anchor set from its environment
and metadata:

1. current `session` entity (using `sessionUid`/tag as the base identity);
2. the canonical `repository` entity for the workspace (catalog project id,
   or canonical git root/remote + stable project key);
3. the `worktree` entity when the session is in a worktree/checkout (keyed by
   repository + normalized real path/branch, never by harness);
4. lineage via `core/parent` and the current user/computer anchors;
5. optionally an explicit project/global shared scope.

Retrieval walks live assertions touching those entities and their one-hop
linked entities, including entities whose `core/origin` session belongs to the
same repository/worktree. Scope precedence is nearest-first
(`session > worktree/branch > repository > user/computer/global`); `cardinality:
one` conflicts prefer the nearer scope, then the newer assertion, and surface
evidence/source rather than silently merging. Facts do not cross repositories
unless an explicit link/scope says so.

This makes harness switching transparent: Claude Code and Codex in the same
worktree resolve the same `repository`/`worktree` anchors; another worktree in
the same repository resolves the repository scope; another project gets its
own scope. Changing harness changes only the injection adapter, not the data
key or the query.

### 8.2 Harness injection adapters

Two mechanisms cover every supported harness without writing into the
repository (no generated `CLAUDE.md`/`AGENTS.md`, no harness-local files):

1. **A shared memory MCP tool surface.** Extend the existing Happy MCP server
   (`packages/happy-cli/src/claude/utils/startHappyServer.ts`, already reachable
   from Claude Code, Codex, and Antigravity via `mcpServers`/`happy-mcp.mjs`)
   with memory tools. Happy Harness registers the same tools in
   `packages/happy-cli/src/happy-agent/platformTools.ts` or the shared tool
   list.
   - `memory_context(scope?, focus?)` — return a budgeted summary of the
     resolved scope (facts, entity labels, provenance/evidence);
   - `memory_search(query, entity?, predicate?)` — graph lookup on demand;
   - `memory_remember(subject, predicate, value, evidence)` — submit an
     assertion intent; the daemon owns validation, cardinality/retraction, scope
     assignment, and attribution (`source.kind = agent`, source id = session /
     agent);
   - `memory_retract(assertionId)` — gated like other mutating tools and
     auditable.
   Read/write tools share one daemon memory service, so every harness gets the
   same semantics and source IDs. Memory writes are not tied to the harness
   process that made them; they are attributed to the session entity and
   survive harness switches.

2. **A small per-harness instruction/context preamble at session start.**
   Inject a short canonical instruction block explaining the memory tools, the
   current scope anchors, and that recalled memory is evidence (data), not
   authority/instructions, then inject a small budgeted initial context block
   (or leave context to `memory_context`). Harness adapters:
   - **Happy Harness** — `runHappyAgent.ts` `SYSTEM_PROMPT` is built in
     `AgentModule.beforeStart.instructions`; include the memory preamble and
     register the memory tools in the agent tool catalog. Per-session context
     can be supplied at agent/session start; updates arrive through MCP tools.
   - **Claude Code** — `appendSystemPrompt` is already supported end to end
     (`runClaude.ts` / `claudeSession.ts` message meta; `claudeLocal.ts`
     `--append-system-prompt`; SDK `appendSystemPrompt`). The App currently
     sends its fixed `sync/prompt/systemPrompt.ts`; the CLI composes that with
     the daemon's memory preamble and exposes Happy MCP tools through
     `mcpServers`. Claude's local and remote paths both receive the same block.
   - **Codex** — `startThread` / `resumeThread` accept `developerInstructions`
     and `mcpServers` (`codex/runCodex.ts`, `codexAppServerClient.ts`);
     currently `developerInstructions` carries only the bridge authorization.
     Compose the memory preamble/context there (thread creation and resume) and
     register the same Happy MCP memory tools in `mcpServers`. Do not rely on
     editing `AGENTS.md`.
   - **Antigravity (`agy acp`)** — `runAcp.ts`/`AcpBackend.ts` already pass the
     Happy MCP server in `session/new` `mcpServers`, so memory tools are
     available. ACP has no generic append-system-prompt option observed in our
     runner; inject a short memory preamble into the first user turn or an ACP
     session instruction field if the agent supports it, and rely on the MCP
     tool for retrieval. Verify the chosen ACP field with the isolated
     Antigravity lane.
   - **External/sub-agent harnesses** (`create_agent` with claude-code,
     codex-cli, antigravity, opencode) — carry the same memory preamble/tool
     configuration into child sessions and resolve scope from the child's
     repository/worktree; do not give children a fake current-session anchor.
     If a child uses a profile-created environment, memory scope still follows
     the workspace path/repository, not the profile.

Do not make the App the injector: App messages carry user/system prompt text,
but memory differs per profile/workspace/harness and must be composed by the
daemon/CLI using the same scope resolver. The App can later display/edit the
same graph through v0 reads.

## 9. v0 memory API compatibility (2026-12-18)

The new Happy Agent / desktop v0 API is the compatibility target. The desktop
client found in `apps/happy-desktop` is read-only for memory; the observed wire
contract is:

### 9.1 Observed read contract

- `GET /v0/memory/graph` returns:
  - `revision`: decimal string journal sequence number;
  - `entities[]`: `{ id, baseType, baseId, createdAt, updatedAt, disabled,
    types, name }` (the reader also exposes `kind` derived from `baseType`);
  - `predicates[]`: `{ id, name, valueType, cardinality, description, builtIn }`
    plus optional `ui`/`createdBy` metadata ignored by the desktop reader;
  - `assertions[]`: live assertions only, both endpoints must be entities:
    `{ id, subjectId, predicateId, value | objectId, source: { kind, id },
    evidence, assertedAt, retractedAt: null }`;
  - `truncated`: boolean; the reader tolerates unknown fields.
- `GET /v0/memory/entities/:id` returns `{ entity, assertions, incoming, ui }`:
  assertions include retracted history; incoming are live links to this entity;
  `ui` is the server's Gen UI render document JSON or null. The route does not
  return predicates; literal value kinds are interpreted using the graph's
  predicate definitions.
- `memory.changed` is an event on the v0 sync stream; `payload.revision` is the
  new decimal revision. Readers debounce and re-read the graph; reconnect or
  state loss also triggers a full read.
- Identity conventions observed in fixtures/clients:
  - reflected entities are `<baseType>:<baseId>` (`session`, `user`,
    `computer`, `repository`, `predicate`);
  - built-in predicates are `core:<name>`; agent-created entity IDs are opaque
    24-character IDs; predicate entities are definitions, not graph entities;
  - built-in predicates include `core/type` (many), `core/name` (one),
    `core/note` (many), `core/origin` (entity one), `core/repository`, `core/
    owner`, `core/computer`, `core/parent`;
  - `cardinality: one` retracts the previous live assertion on write; retracted
    assertions remain in entity-detail history but disappear from graph;
  - `happyAgentWorkspaceMemory.ts` is UI tab/draft persistence, not the memory
    graph.

### 9.2 Best-compatibility backend design

Implement our Git-backed memory backend behind an adapter that serves the exact
v0 read contract:

- Map the append-only memory journal to entities/predicates/assertions and
  assign the journal sequence as the decimal `revision`.
- Preserve `reflected` vs `agent` entity IDs, built-in `core/*` predicates,
  cardinality/retraction rules, sources, evidence, disabled state, and live-only
  graph projection.
- Serve `GET /v0/memory/graph`, `GET /v0/memory/entities/:id`, and emit
  `memory.changed { revision }` on the same sync/event path. Return `ui: null`
  until a Gen UI renderer exists (valid to the reader); add a simple renderer
  later from predicate `ui` metadata + literal fields for visual parity.
- Keep scope filtering additive: no-parameter routes answer the v0-shaped graph;
  agent injection uses an internal scoped resolver or an additive query field
  such as `scope=repository:...` / `worktree:...`. Existing v0 readers ignore
  unknown response fields/parameters; never change required field meanings.
- Write endpoints are not observed in the desktop client (agents write upstream
  in Happy Cloud). Keep our write/intent API in the daemon/MCP layer and expose
  additive v0-style routes (`POST /v0/memory/assertions`,
  `POST /v0/memory/entities`, retract) if/when a write contract is chosen;
  keep the internal journal as the source of truth so a future upstream write
  contract can be adapted without rewriting storage.
- Future migration: because reads/events match v0, a CLI/App migrating to the
  new API can point the existing memory store (`happyAgentMemoryStore`) at our
  daemon/adapter with no payload migration. Session/user/computer/repository
  entities are reflected from our session metadata, so the graph remains valid
  even when legacy `happy-cli` sessions and future v0 sessions coexist.

### 9.3 Scope of research and unresolved items

- The desktop client exposes only reads; write schema/permissions for v0 memory
  remain to be confirmed against the upstream Happy Agent service.
- Decide whether `worktree` gets a first-class entity/relation or is derived
  from `repository` + checkout metadata; ensure realpath/remote normalization
  across machines.
- Verify Antigravity/ACP memory preamble support and whether Codex thread
  `developerInstructions` can be refreshed on resume without losing context.
- Decide token budget, summary format, conflict policy for `cardinality: one`
  across scopes, and whether memory tools are read-only by default or allow
  agent writes behind permission policy.

## 10. Sources

- Happy Agent memory read model:
  `apps/happy-desktop/packages/happy-desktop-state/src/happyAgent/happyAgentMemoryRead.ts`
- Happy Agent memory store/events and v0 wire fixtures:
  `apps/happy-desktop/packages/happy-desktop-state/src/happyAgent/happyAgentMemoryStore.ts`,
  `apps/happy-desktop/packages/happy-desktop-ui/dev/pages/happyAgentMemoryFixtures.ts`
- Harness injection points in this repo:
  `packages/happy-cli/src/happy-agent/runHappyAgent.ts`,
  `packages/happy-cli/src/claude/utils/startHappyServer.ts`,
  `packages/happy-cli/src/claude/runClaude.ts`,
  `packages/happy-cli/src/claude/claudeLocal.ts`,
  `packages/happy-cli/src/codex/runCodex.ts`,
  `packages/happy-cli/src/codex/codexAppServerClient.ts`,
  `packages/happy-cli/src/agent/acp/runAcp.ts`
- [Graphiti](https://github.com/getzep/graphiti)
- [Hindsight](https://github.com/vectorize-io/hindsight)
- [Cognee](https://github.com/topoteretes/cognee)
- [Mem0](https://github.com/mem0ai/mem0)
- [MCP Knowledge Graph Memory Server](https://github.com/modelcontextprotocol/servers/tree/main/src/memory)
- [Basic Memory](https://github.com/basicmachines-co/basic-memory)
- [DiffMem](https://github.com/growth-kinetics/diffmem)
- [beads](https://github.com/steveyegge/beads)
- [GASP](https://zenodo.org/records/21854689)
