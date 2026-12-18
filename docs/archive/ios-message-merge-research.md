# Upstream iOS — message merge, paging and local cache

> Status: **archived — abandoned / out of scope (2026-12-18)**. Kept for historical reference only; not a pending plan.

Status: research only. No code change.
Date: 2026-12-05.

Source: upstream `packages/happy-ios` (`slopus/happy` `d57625f3`), especially
`HappyStore/LocalStore.swift`, `LocalStore+Chat.swift`,
`LocalStore+ChatHistory.swift`, `MessagePageBatch.swift`,
`HappyCore/Chat/ChatReducer.swift`, `ChatHistory.swift`,
`ChatHistoryPager.swift`, `ChatOlderPaging.swift`,
`HappyCore/Sync/LegacySyncEngine.swift`, and `HappyStore/Schema.swift`.

## 1. The model in one sentence

**Server `seq` is the only order axis for synced messages; the local SQLite
store is an append-only log; every merge is idempotent and independent of
arrival order.**

## 2. Message merge rules

### 2.1 Identity and dedupe

- `message.id` is the primary key; `(sessionId, seq)` is unique.
- `localId` is the send idempotency key. When the server echoes the same
  `localId`, the reducer joins the server id to the existing local row instead
  of creating a second bubble.
- Storing a server copy deletes the outbox row with that `localId`.
- Inserts use `ON CONFLICT IGNORE`: a replayed record cannot overwrite a row.

### 2.2 Live updates never advance the cursor

`applyLiveMessage`:

- inserts the record;
- moves `session.seq` to the max and `updatedAt` to the max;
- advances `syncedMessageSeq` only when `seq == syncedMessageSeq + 1`;
- `seq <= syncedMessageSeq` is already applied;
- anything else returns `.gap`, and the sync engine runs a delta fetch.

A socket message is therefore never trusted to skip a missing prefix.

### 2.3 Delta fetch

- `GET /v3/sessions/:id/messages?after_seq=<syncedMessageSeq>`, 100 rows a page.
- Only a session whose server `seq` is ahead is fetched.
- The cursor advances only after the final page; `syncedThrough` covers burned
  seqs with no message.
- Pages are committed in batches (up to 1000 records / 4MB / 400ms); no
  transaction spans an `await`. A retry keeps completed pages and their page
  cursors.
- Page writes are grouped by session; a memory boundary never advances the
  final cursor of a page that was not fully fetched.

### 2.4 Pending user messages

- A user row is held `pending` until an accepted/rejected receipt arrives.
- Pending rows sort with `createdAt + 8e15`, i.e. pinned below every settled
  row.
- Accepted uses the receipt time as `sortAt`; rejected records the error and
  settles at the receipt time.
- Receipts can arrive before the row; they are buffered and applied when the
  server id is joined.

This prevents a sent-but-not-yet-accepted bubble from jumping above the
agent's next reply, and prevents a duplicate local/server bubble.

### 2.5 Tool calls

- Joined by the provider's call id, never by name or timestamp.
- Permission placeholder, tool start, and result all merge into one row.
- Results that arrive before their call are buffered; calls that arrive first
  adopt their orphans.
- Inputs merge recursively; sidechains attach to the owning call.
- A permission row and a call row keep one identity and one original time.

### 2.6 Ordering

- `sortKey` is the user row's receipt `sortAt` when settled, otherwise
  `createdAt`.
- Ties break on id; rows are inserted into a sorted array incrementally, not
  re-sorted on every batch.
- Message bodies are keyed by server id; versioned metadata/state only move
  forward.

## 3. Paging

### 3.1 Two independent cursors

- **Forward**: `syncedMessageSeq` — the contiguous synced prefix, used for gap
  recovery.
- **Backward**: a `chatHistory` marker per session:
  - `newestLoaded`
  - `oldestRawSeq`
  - `newestRawSeq`
  - `serverHasMore`
  - `checkedThroughSeq`

Backward downloads never advance the forward cursor.

### 3.2 Coverage rules

- Opening a chat asks for the newest page once; if the marker already covers
  the session's `seq`, no request is made.
- Older pages are fetched before `oldestRawSeq`, one page at a time.
- Rows and marker commit in one transaction.
- A newest refresh unions only overlapping or numerically adjacent coverage; a
  disjoint refresh must not hide the gap between them.
- An older page is valid only when `marker.oldestRawSeq == before` and every
  row is `< before`; otherwise it is a stale backward page and is rejected.
- `chatPage` reads increments by **rowid insertion cursor**, not by seq: a
  socket record with seq 500 may arrive before 499, and rowid catches the late
  lower seq.
- `lowerSeqExclusive` excludes disconnected older cache islands; local rows
  (`seq <= 0`) and the outbox always pass.

### 3.3 UI paging policy

`ChatOlderPaging` + `ChatHistoryPager`:

- when the oldest rendered row is within a screen, grow the local window first;
- only when the store has no more rows does it fetch one older page;
- five pages that bring no visible new row (hidden events) stop auto-paging and
  show **Load more**;
- a failure stops paging and shows **Retry**;
- only the active screen pages; requests carry numbers and a generation, so a
  response from a previous screen/window is dropped;
- concurrent newest/older requests are coalesced.

## 4. Local cache

- Everything is in one GRDB/SQLite store opened with `DatabasePool` (WAL):
  sessions, machines, messages, outbox, history marker, attachments, drafts,
  composer state, intents, settings.
- Messages keep ciphertext and decrypted plaintext; the UI reads the local
  store, never waits on the network to render.
- The chat observation projects only the fields chat uses; message bodies are
  read after a rowid cursor advances, so permission/outbox updates do not
  reload the transcript.
- Outbox and intents support offline sends and retries; storing a server echo
  removes the matching outbox item.
- The cache is a durable local log of the history this device has downloaded,
  with a history marker — not a fixed “last 60 messages” window; the rendered
  window grows on demand.

## 5. What we already have

- `messageIdentity.ts`: `localId` identity, server copy wins, collapsing
  duplicates at the projection boundary.
- `channelMerge.ts` / `mergePageIntoWindow`: a page merges into the held
  window; it never replaces it; identity is `localId` or delivery id.
- `sessionCacheDB.ts`: SQLite cache with WAL, a hot window, reducer state,
  message rows, and a statement queue.
- `messageMerge` / reducer `seen` ids: replayed records do not create duplicate
  messages.
- Outbox statuses: sending / acked / delivered / failed.

## 6. What to borrow

High value, in order:

1. **Separate the forward cursor from the backward history marker.**
   Our `oldestSeq + hasOlderMessages` conflates the synced prefix with history
   coverage. Adopt `newestLoaded / oldestRawSeq / newestRawSeq / serverHasMore
   / checkedThroughSeq` and the stale/disjoint page rules.
2. **Window growth before network + invisible-page limit.**
   Render cached older rows first; fetch only when the store is spent; stop
   after five pages with no visible new row and offer Load more. This directly
   attacks pagination spin and blank stretches.
3. **Rowid insertion cursor for incremental UI reads.**
   Do not assume `seq` arrival order; read new rows by local insertion order and
   order for display separately.
4. **Request generation and coalescing.**
   A response from a previous session/window must never settle the current one.
5. **Batched transactional cache writes.**
   Batch a fetch's rows and marker in one transaction; keep completed pages on
   failure; combine with the WAL findings in
   `docs/ios-storage-research.md` (`synchronous=NORMAL`, fewer commits).
6. **Pending user-message receipts — protocol-dependent.**
   The correct semantics need `user-message-accepted/rejected` receipts. Our
   protocol currently exposes only local outbox `acked/delivered`, not a durable
   receipt (confirmed by search). We can pin sending bubbles at the bottom now,
   but cannot claim “accepted by the agent” until the CLI/server emits receipts.

Do not copy:

- the full two-cursor/marker complexity if we do not also change the channel
  and cache model; it would add state without a consumer;
- GRDB/Swift specifics; we can implement the same rules on expo-sqlite and the
  JS reducer;
- duplicate-bubble handling that already exists in `messageIdentity.ts`.

## 7. Testing implications

Fixtures/unit tests worth adding when implemented:

- live message with seq gap, then delta page fills it;
- late lower-seq message arriving after a higher one;
- disjoint newest refresh must not hide the gap;
- stale older page response rejected;
- five invisible older pages stop at Load more;
- failed older page offers Retry and does not spin;
- switch session while an older page is in flight; the late response is
  dropped;
- pending user bubble stays pinned until receipt, then settles at receipt time;
- cache restart: marker + rows reproduce the same paging state without a
  network request.

## 8. Sources

- `packages/happy-ios/Sources/HappyStore/LocalStore.swift`
- `packages/happy-ios/Sources/HappyStore/LocalStore+Chat.swift`
- `packages/happy-ios/Sources/HappyStore/LocalStore+ChatHistory.swift`
- `packages/happy-ios/Sources/HappyStore/MessagePageBatch.swift`
- `packages/happy-ios/Sources/HappyCore/Chat/ChatReducer.swift`
- `packages/happy-ios/Sources/HappyCore/Chat/ChatHistory.swift`
- `packages/happy-ios/Sources/HappyCore/Chat/ChatHistoryPager.swift`
- `packages/happy-ios/Sources/HappyCore/Chat/ChatOlderPaging.swift`
- `packages/happy-ios/Sources/HappyCore/Sync/LegacySyncEngine.swift`
- Our side: `packages/happy-app/sources/sync/messageIdentity.ts`,
  `channelMerge.ts`, `sources/sync/cache/sessionCacheDB.ts`
