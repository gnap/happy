# Daemon transport rearchitecture

## Target layering

```text
Protocols (LAN reads/RPC, legacy socket, AgentWire SSE, Agent API)
  → request(path, init) / openStream(path, init)

DaemonTransport
  → one transport generation per route; heartbeat, reconnect, resume/network reset
  → all logical streams belong to that generation

Edge
  RelayHub /client WebSocket (one App↔relay connection, multiplexed HTTP + SSE + ws streams)
  LAN direct transport (same interface; physical multiplexing TBD)
```

The transport layer chooses and owns the physical connection. Protocol code keeps only cursor,
snapshot and pending/outbox semantics; a transport reset fails every logical request/stream and
consumers retry against the new generation.

## Implemented slice: relay traffic over the hub connection

- Relay `/client` advertises `hub-http` and `hub-http-stream` in its `ok` frame.
- App `RelayHub` supports:
  - `fetchHttp(tag, path, init)` over `{t:'http'}` / `{t:'http-res'}`;
  - `openHttpStream(tag, path, init)` over `{t:'stream-open'|'stream-head'|'stream-data'|'stream-end'|'stream-error'|'stream-credit'|'stream-abort'}`;
  - stream body backpressure with a byte credit window;
  - failing pending requests/streams on hub disconnect/reset/machine offline.
- Relay maps hub HTTP/stream frames onto the existing daemon `http` / `shttp-*` control frames, so
  the daemon side is unchanged. Header-only timeout and daemon/relay capability checks match the
  `/r/<tag>` path.
- App `sync/transport/daemonTransport.ts` resolves `/r/<tag>/...` URLs against the active hub:
  - unary requests use `hub-http`;
  - `accept: text/event-stream` requests use `hub-http-stream`;
  - older relays (no feature), direct LAN URLs and unsupported request body shapes fall back to the
    direct fetch implementation;
  - once a hub advertises a feature, a disconnected hub fails rather than silently opening a
    second direct connection.
- Wired through `lan/client.ts` (reads, history, auth handshake, RPC/control/spawn), `lan/socket.ts`
  challenge, and `agentWireStreamingFetch()` used by Agent API and AgentWire SSE.
- Network Diagnostics shows hub features, pending hub HTTP requests and active hub SSE streams.

## Follow-ups

1. Deploy the relay build with hub HTTP/stream features, then verify on device that relay daemon
   traffic uses one `/client` socket.
2. Move LAN route behind the same `DaemonTransport` interface and unify generation/reset semantics.
3. Remove protocol-level stale timers/backoff where the transport generation now owns liveness,
   keeping only cursor/snapshot retry.
4. Migrate remaining relay-level or direct fetches if they should share the hub (e.g. AgentWire
   `/health` capability probe; `/machines` directory stays intentionally separate).
