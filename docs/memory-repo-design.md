# Happy memory — research and a Git-backed unified repo

Status: research and preliminary design. Not scheduled and not implemented.
Date: 2026-12-05.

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
`docs/ios-storage-research.md` for the SQLite/WAL evidence and configuration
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

## 8. Sources

- Happy Agent memory read model:
  `apps/happy-desktop/packages/happy-desktop-state/src/happyAgent/happyAgentMemoryRead.ts`
- [Graphiti](https://github.com/getzep/graphiti)
- [Hindsight](https://github.com/vectorize-io/hindsight)
- [Cognee](https://github.com/topoteretes/cognee)
- [Mem0](https://github.com/mem0ai/mem0)
- [MCP Knowledge Graph Memory Server](https://github.com/modelcontextprotocol/servers/tree/main/src/memory)
- [Basic Memory](https://github.com/basicmachines-co/basic-memory)
- [DiffMem](https://github.com/growth-kinetics/diffmem)
- [beads](https://github.com/steveyegge/beads)
- [GASP](https://zenodo.org/records/21854689)
