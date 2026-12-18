# Porting the channel layer to native

> Status: **archived — consolidated (2026-12-18)** into `docs/plans/native-migration.md`; kept for the full channel-port design and phases.

Status: design notes; nothing implemented.

The native client already has account, sync, store, reducer and UI. The part
that has no native equivalent is our channel model in
`packages/happy-app/sources/sync/channels` plus the LAN/relay transports in
`sources/sync/lan`. This is the critical path for a native iOS/Mac client.

## What the channel layer decides

Inputs:

- the machine roster (server machines, LAN sightings, relay directory);
- per-machine LAN endpoints, relay endpoints and candidate health;
- socket state per machine (LAN/relay) and the account server socket;
- the channel priority setting;
- per-session identity: `id`, `sessionUid`, `serverSessionId`, `daemonTag`,
  machine id, path/worktree.

Outputs (pure where possible):

- `SessionReach`: is anything reaching this session, over which channel,
  and when it was last seen;
- `channelAvailability`: which channels this device can use for a machine;
- per-operation channel choice (`read`, `send`, `restart`, `identity`,
  `listSessions`, `archive`, `delete`, `spawn`, `stop`, `exec`);
- ordered endpoints for a machine, with proven addresses first;
- the socket target to hold for a machine;
- the reason a choice was made (the info/dev pages print it).

The TS implementation is ~3k lines of pure logic plus the LAN/relay
transports. The pure resolver is the part to port first.

## Native seams

`HappyCore` already defines:

- `HTTPTransport` — one request in, one response out;
- `WebSocketConnector` — open a socket;
- `AgentTransport` — the newer per-computer protocol;
- `AccountSession.Dependencies` — injects transport/connector into
  `HappyAPI`, the Socket.IO realtime client and `LegacySyncEngine`;
- `AgentConnections` — several computers, each with its own `SyncEngine`,
  transport and event stream (the Agent protocol).

Two facts constrain the port:

1. `HappyAPI` is built around one account `serverURL`; session reads/writes
   are URLs on that base. Our model routes per session/machine.
2. The legacy account has one Socket.IO connection; our LAN/relay model holds
   one socket per machine.

So a transport wrapper is enough for routing individual HTTP requests only if
the URL carries the session id and a mapping table can resolve it. Live
updates and per-machine sockets need a router above `HappyAPI`/realtime, not
just a different URLSession.

## Recommended shape

Add a Swift module `HappyChannels` with:

```
ChannelKind        server | lan | relay
ChannelDriver      protocol (link, session, machine, capable, supports,
                   endpoints, hubTarget, socketTarget, accepts)
ChannelRouter      owns drivers, priority, candidate health; resolves
                   reach and per-operation endpoints
ChannelHTTPTransport  implements HTTPTransport; asks the router for the
                   endpoint of a request (server or daemon address)
ChannelSocketPool  holds per-machine LAN/relay sockets; feeds presence and
                   live frames into the legacy sync path
```

The native store needs fields the current schema does not have:

- session `sessionUid`, `serverSessionId`, `daemonTag`, `localFirst`;
- LAN endpoints/sightings and relay directory per machine;
- candidate health (in memory is fine, as in TS);
- the channel priority setting;
- local-first pending rows and the registrar/outbox state.

The reducer, message store and UI can remain upstream's; they only need to
accept the alias row shape and the extra fields.

## Phases

1. **Pure resolver + fixtures.** Port `types.ts`, `resolve.ts`, `health.ts`
   and `candidates.ts` to Swift with table-driven tests copied from the TS
   tests. No networking.
2. **HTTP routing.** Implement `ChannelHTTPTransport`; map a request's session
   id to the chosen endpoint. Verify session list, read and send against the
   isolated server, a LAN daemon and the relay.
3. **Sockets.** Implement `ChannelSocketPool` for LAN/relay; keep the account
   server Socket.IO for the server channel. Define how live frames enter the
   native store/reducer.
4. **Local-first aliases.** Add the sessionUid/serverSessionId/localFirst
   columns, pending rows, adoption and registrar replay. This is the largest
   store change.
5. **UI.** Activity rail, channel badges, project/host grouping and the info
   pages read the resolver's outputs; the upstream goal/rig bars stay.

## Open decisions

- **Legacy channels vs AgentConnection.** Upstream's multi-computer model is
  the Agent protocol; our daemon speaks the legacy/LAN protocol. Port legacy
  channels into a new module (preserves our infrastructure) or move the
  daemon to the Agent protocol first (much larger). Recommended: legacy.
- **Socket ownership.** One per machine, or reuse the AgentConnection's
  per-computer stream for LAN/relay? The latter requires the daemon to speak
  that protocol.
- **Server socket.** Keep one account-level Socket.IO connection; per-session
  routing is only for reads/writes and machine channels.
- **LAN discovery on Mac App Store.** mDNS needs multicast entitlements; see
  `docs/mac-distribution.md`.

## Why this order

The resolver is pure and testable without UI or network; it lets the native
client make the same reachability decisions before any transport exists.
HTTP routing then proves the protocol and the daemon/relay compatibility.
Sockets and local-first aliases are the risky parts and come after that.
