# iOS local storage — SQLite, alternatives and WAL

> Status: **archived — abandoned / out of scope (2026-12-18)**. Kept for historical reference only; not a pending plan.

Status: research only. No code change.
Date: 2026-12-05.

This records the storage research prompted by the upstream native client's use
of GRDB and by our own expo-sqlite session cache. It covers engine choices, the
iOS performance evidence, WAL, and the concrete opportunities in our cache.

## 1. What upstream iOS does

- The native package depends on **GRDB.swift 7.x** through Swift Package
  Manager (`packages/happy-ios/Package.swift`).
- GRDB is an MIT-licensed Swift toolkit for SQLite, not a database server and
  not a full ORM. It provides connections, transactions, migrations, record
  mapping, SQL building and database observation.
- `HappyStore/LocalStore.swift` opens the file with `DatabasePool`, i.e. WAL
  mode, so sync writes while the UI reads.
- The schema is migrated append-only (v1–v8): `session`, `machine`, `message`,
  `outbox`, `accountSettings`, `project`, `accountProfile`,
  `pendingSettings`, `attachment`, `draft`, `composerState`, `chatHistory`,
  `intent`, `syncState`.
- Server data is stored as ciphertext columns plus decrypted caches; the store
  is the UI's single source of truth. `ValueObservation` produces reactive
  snapshots, scoped to the tables/columns a surface actually reads.
- Outbox and intent rows carry offline writes and retries. This is local
  cache + queue + merge, not the Happy Cloud memory graph.

## 2. Engine alternatives

| Option | Role | Strengths | Costs |
| --- | --- | --- | --- |
| **SQLite + GRDB** | SQL engine + Swift toolkit | SQL, transactions, WAL, migrations, observation; system SQLite | You design schema/merge |
| **SwiftData** | Apple object persistence on SQLite | SwiftUI-native, less model code, iOS 17+ | Less SQL control; newer; migrations |
| **Core Data** | Apple object persistence on SQLite | Mature, CloudKit integration, migration tooling | Heavier model layer; SQL escape hatches |
| **ObjectBox** | NoSQL object store | Fast writes, small footprint, vector search | No SQL; sync paid |
| **Couchbase Lite** | Document store + replication | Offline-first sync, conflict handling | Licensing/cost; document model |
| **Realm** | Object store | Local OSS database remains | Atlas Device Sync EOL 2025-09-30; avoid new adoption |
| **FMDB / SQLCipher / WCDB** | SQLite wrappers/encryption | Drop-in SQL, encryption, mobile tuning | Still SQLite; own trade-offs |
| **JSONL / Markdown files** | No engine | Human-readable, Git-versionable | No transactions, indexes or concurrency |

For a native client with a sync engine and outbox, **SQLite + GRDB** is the
safe default. SwiftData/Core Data are SQLite underneath, not different engines.
Realm should not be chosen for new work.

## 3. iOS performance evidence

SQLite is fast enough for a local message/session store; configuration matters
more than the engine.

Apple, WWDC19 "Optimizing Storage in Your App":

- WAL reduced fsyncs from **16 to 1** in the demo;
- keeping the database connection open instead of open/close per operation
  reduced physical I/O from **1002 to 54**;
- batching statements into one transaction reduced file-system operations from
  **111 to 37**.

GRDB's published benchmark (MacBook Pro, 200,000-row fetch / 50,000-row insert,
GRDB 7.0.0; the table prints bare values without a unit, so read them as
relative timings; this is not an iPhone run):

- raw SQLite C: ~0.04 fetch / ~0.02 insert;
- GRDB positional: ~0.06 / ~0.06;
- GRDB record objects: ~0.14 / ~0.33;
- GRDB Codable: ~0.24 / ~0.38;
- Core Data/Realm appear only for change-tracked records, so the comparison is
  not like-for-like.

Third-party iPhone results are directional, not authoritative:

- iPhone 15 Pro, 4 writers / 8 readers, 10k operations: DELETE journal + one
  connection ~1,400 ops/s; WAL + single writer ~5,100 ops/s; WAL + pool
  ~5,600 ops/s.
- iPhone 14 Pro, WAL disabled: ~1,840 inserts/s; the author recommends
  `synchronous=NORMAL` because iOS sandbox fsync jitter is high.
- Tencent WCDB claims ~28% faster single writes and ~180% faster batch writes
  than FMDB; vendor numbers, not independently verified.

The practical conclusion: use WAL, keep a long-lived connection, batch writes
in transactions, prepare statements, index the read paths, and scope
observation. Those dominate raw engine choice.

## 4. WAL in one paragraph

Write-Ahead Logging appends changed pages to `-wal` before they are merged back
into the main database. Commits append a commit record and return; a checkpoint
later moves the WAL into the main file. Readers use snapshots, so readers do
not block a writer and a writer does not block readers, though there is still
one writer. The benefits are sequential writes, fewer fsyncs and concurrent
reads; the costs are the extra `-wal`/`-shm` files, checkpoint/WAL growth with
long readers, no network filesystems, and `synchronous=NORMAL` losing the last
commits on a power loss (app crashes remain durable). SQLite calls WAL
"significantly faster in most scenarios"; default `synchronous` is FULL, and
NORMAL is the usual WAL setting for app caches.

## 5. Our current storage

`packages/happy-app/sources/sync/cache/sessionCacheDB.ts` uses expo-sqlite:

- `PRAGMA journal_mode = WAL;`
- `PRAGMA busy_timeout = 5000;`
- one connection, kept on `globalThis` across reloads;
- `StatementQueue` serializes statements;
- autocommit writes deliberately, to avoid abandoned transactions after a JS
  reload;
- passive WAL checkpoint on startup, truncate on clear;
- a synchronous hot-window layer ahead of SQLite for cold opens.

WAL is therefore already on. What is not fully used:

1. `synchronous` is never set, so SQLite's FULL default still fsyncs every
   commit. The cache is reconstructible, so NORMAL is the appropriate trade.
2. One `saveSessionCache` performs several autocommit statements (delete,
   insert messages, upsert the session row). Batching them in one transaction
   would remove extra commits; the transaction must be owned by the queued
   write and rolled back on error, never left open across a reload.
3. One connection means WAL's concurrent-reader benefit is mostly unused; the
   JS queue serializes reads and writes. That is acceptable for this workload,
   but a read pool is the next step if reads become blocked by writes.
4. `cache_size`, `mmap_size` and `wal_autocheckpoint` are unset. Tune only
   after measuring on device.

WAL does not fix cold-start cost: the bottleneck there is JSON parsing and JS
work, which the hot window addresses. SQLite remains the cold fallback and
archive.

## 6. Recommendations

For our app's session cache:

1. Set `PRAGMA synchronous = NORMAL` and measure cold/warm save timings.
2. Wrap one save's statements in an explicit transaction inside the statement
   queue, with rollback on error; keep the reload-safety property.
3. Batch message inserts with one prepared `INSERT OR REPLACE`.
4. Log WAL frame count/file size after large saves; keep checkpoint policy
   PASSIVE for normal use, TRUNCATE for clear/logout.
5. Consider `cache_size`/`mmap_size` and a read connection only when measured.

For a future native client: GRDB + `DatabasePool` (WAL) as upstream does;
SwiftData only for simple SwiftUI apps; Couchbase Lite if built-in replication
is the priority; ObjectBox for high-write object/vector use; not Realm.

For the memory store: SQLite is adequate; use the same WAL + transaction
guidance, or keep the JSONL/Git journal where Git is the persistence boundary.
Performance is not the memory bottleneck; entity resolution, scope and
injection are.

## 7. See also

`docs/ios-message-merge-research.md` covers the upstream message merge, paging
and local cache rules.

## 8. Sources

- [GRDB.swift](https://github.com/groue/GRDB.swift)
- [GRDB Performance](https://github.com/groue/GRDB.swift/wiki/Performance)
- [Apple WWDC19 — Optimizing Storage in Your App](https://developer.apple.com/videos/play/wwdc2019/419/)
- [SQLite WAL](https://sqlite.org/wal.html)
- [SQLite PRAGMA synchronous](https://sqlite.org/pragma.html#pragma_synchronous)
- [MongoDB Atlas Device SDK deprecation](https://www.mongodb.com/docs/atlas/device-sdks/deprecation/)
- [ObjectBox SQLite alternatives](https://objectbox.io/2024-sqlite-alternatives-comparison-matrix.htm)
- [SQLite WAL on high-throughput mobile apps](https://mvpfactory.io/blog/sqlite-wal-mode-connection-strategies/)
