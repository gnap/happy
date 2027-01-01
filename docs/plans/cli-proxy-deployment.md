# CLI proxy deployment design (macOS and Linux)

Status: **accepted design, implemented (2027-01-01).** Managed install/update/rollback/uninstall,
the `happy cli-proxy` command group, manifest-sourced version reporting, local-services
supervision/watchdog, log rotation, permission normalization, and the deployment runbook are
implemented. CLIProxyAPI runs as a module of the independent `happy services` OS unit (like the
route proxy, bridge, memory, and SSH agent), not inside the daemon. Real macOS arm64 installation
was verified in an isolated `HAPPY_HOME_DIR`; Linux target/install paths are covered by unit
tests but still need a Linux host/CI run.

The operator-facing runbook is
[`docs/cli-proxy-deployment.md`](../cli-proxy-deployment.md).

## 1. Scope

The CLI proxy is an **optional machine service module** of the independent local services
process (`happy services`), deployed only on selected macOS and Linux machines. It is not a
dependency of every development/demo host and is not a session capability. Its lifecycle is
independent of the daemon, matching the bridge, memory, route/session proxy, and SSH agent.

This design covers:

- installing and upgrading the upstream CLIProxyAPI binary;
- pinning its version and verifying its integrity;
- managing local CLI commands and local-services control operations;
- directory ownership, permissions, logs, and process supervision;
- macOS and Linux deployment behavior and documentation.

Out of scope for this phase:

- App-side install/upgrade/management. The App remains a read-only view of machine status,
  endpoints, and client API keys.
- Windows support.
- Forking CLIProxyAPI. We deploy the stock upstream release and integrate it through generated
  configuration and daemon-side credential projection.
- Automatic background updates from an unpinned upstream "latest" release.
- Plugin-based credential providers. Profile-owned Codex auth is currently projected as
  access-token-only `type: codex` auth files; plugins may be revisited later.
- Per-API-key binding to a Smart Profile or account tier.

## 2. Current baseline

Runtime ownership:

- `packages/happy-cli/src/services/cliProxyService.ts` owns config/keys, generated `config.yaml`,
  process start/stop/restart, health checks, log rotation, watchdog, and projected auth file
  application inside the independent `happy services` process;
- `packages/happy-cli/src/daemon/cliProxyProjection.ts` computes the profile-vault Codex OAuth
  projection (access-token-only) and refreshes expiring accounts through `ensureFreshCodexAuth`
  (lease/CAS), then pushes records to local services over `services.sock`;
- `packages/happy-cli/src/daemon/cliProxyClient.ts` is the daemon's LAN/server-RPC facade and
  capability provider (`service:cli-proxy`) over that services module;
- local services `state.json` reports `modules.cliProxy` summary (state, enabled, version, base
  URL, port, pid, key count, last error) without secrets;
- loopback-only listener, default `127.0.0.1:8317`;
- generated `config.yaml` with `routing.session-affinity: true`;
- profile vault projection of Codex OAuth accounts as access-token-only auth JSON:
  - `CODEX_AUTH_ACCOUNT_ID` and legacy auth-reference parsing;
  - profile compatibility filtering and API-key profile exclusion;
  - deduplication by `accountId`;
  - profile-order numeric `priority`;
  - profile route resolution (`proxyRoute` / `HAPPY_PROXY_ROUTE`: named local route or `direct`,
    fail-closed when a named route is not served);
  - managed projection manifest under `~/.happy/cli-proxy/projected-codex-auths.json`;
- LAN and server RPC surfaces for status, start/stop/restart, config, and API keys;
- App read-only machine section showing status, protocol base URLs, and copyable client keys.

Delivered by this design:

- managed binary installation, pinned checksum verification, upgrade, rollback, and uninstall;
- the `happy cli-proxy` operator command group backed by the local services control socket;
- manifest-sourced version reporting (with `HAPPY_CLIPROXY_BIN` treated as unmanaged);
- services-side watchdog supervision for a proxy process that exits while local services remains
  alive;
- log rotation at process start;
- deployment runbook and this design record.

Remaining validation gap: Linux installation has not yet been exercised on a Linux host/CI runner.

## 3. Supported platforms and pinned release

Supported targets:

| Platform | Architecture | CLIProxyAPI asset suffix | Upstream target |
| --- | --- | --- | --- |
| macOS | arm64 | `darwin_aarch64` | `CLIProxyAPI_<version>_darwin_aarch64.tar.gz` |
| macOS | x86_64 | `darwin_amd64` | `CLIProxyAPI_<version>_darwin_amd64.tar.gz` |
| Linux | arm64 | `linux_aarch64` | `CLIProxyAPI_<version>_linux_aarch64.tar.gz` |
| Linux | x86_64 | `linux_amd64` | `CLIProxyAPI_<version>_linux_amd64.tar.gz` |

The default pinned version is `v8.2.0`. The standard (plugin-enabled) release asset is used on
all four targets for parity with macOS and to keep the future plugin authentication path open;
plugins are disabled in generated configuration and no plugin directory is configured. The Linux
`_no-plugin` variants are not used by default.

The pin is compiled into the CLI release as a release table containing the version, asset names,
and SHA-256 values from the upstream release's `checksums.txt`. Updating the pin is a reviewed
code change, not an automatic "latest" lookup. For `v8.2.0` the four pinned hashes are:

| Target | SHA-256 |
| --- | --- |
| `darwin_aarch64` | `d882f85dfd0c3d37c4cb25d64abe2567d2cb36d23a397c0ea1673e9b96add385` |
| `darwin_amd64` | `b290fd1361e04eee118649d58b3125f954f431bcc9a9e0d908a9575c01674ba6` |
| `linux_aarch64` | `b50e4f3d5889d5762c90e5ab1e5f132475e446522f1bfa6a0a79d1a44e3a0d66` |
| `linux_amd64` | `e8cab3bb4478fbc44ada97e7573e4490646943543eb53a21facde8c96b6ccd4a` |

Upstream project: `router-for-me/CLIProxyAPI`, MIT license. The release provenance and version are
recorded in `install.json`.

## 4. Directory layout and ownership

The existing directory is formalized as the single service root:

```text
$HAPPY_HOME_DIR/cli-proxy/          0700
  bin/                             0700
    cli-proxy-api                  0700   installed binary
    cli-proxy-api.prev             0700   only during upgrade/rollback
  install.json                     0600   installer-owned install manifest
  config.json                      0600   local-services-owned service config
  config.yaml                      0600   generated CLIProxyAPI config
  state.json                       0600   runtime PID and startup metadata
  auths/                           0700   projected Codex auth files and proxy state
  projected-codex-auths.json       0600   projected auth manifest
  cli-proxy.log                    0600   proxy stdout/stderr
  cli-proxy.log.1                  0600   previous rotated log, when present
```

Ownership rules:

- The **installer** owns `bin/`, `install.json`, and temporary staging files. Normal install or
  update must not overwrite existing `config.json`, `auths/`, or the projection manifest.
- The **local services process** owns `config.json`, `config.yaml`, `state.json`, `auths/`, the
  projection manifest, and the proxy process. It reads `install.json` to report the installed
  version.
- The **daemon** owns only the profile vault/Codex auth store and computes projection records; it
  pushes them over `services.sock` and never spawns the proxy process.
- The runtime creates `cli-proxy/` and `bin/` with `0700` where it creates them, and normalizes
  permissions on files it writes. `HAPPY_CLIPROXY_BIN` remains a development/emergency override;
  when set, it is documented as an unmanaged path and not represented as a pinned install.

The existing manual binary in `~/.happy/cli-proxy/bin/cli-proxy-api` is migrated by the first
`install`/`update`: the managed binary replaces it atomically, `install.json` is written, and
existing service config/keys/projected auth are preserved.

### Install manifest

`install.json` records the installed artifact and is written with mode `0600`:

```json
{
  "schema": 1,
  "version": "8.2.0",
  "target": "darwin-aarch64",
  "asset": "CLIProxyAPI_8.2.0_darwin_aarch64.tar.gz",
  "sha256": "d882f85dfd0c3d37c4cb25d64abe2567d2cb36d23a397c0ea1673e9b96add385",
  "source": "github-release",
  "binary": "bin/cli-proxy-api",
  "installedAt": 1798780000000
}
```

`source` distinguishes `github-release`, `mirror`, and `archive`; the SHA-256 must always match the
pinned release table.

## 5. Installation and upgrade behavior

### Install

1. Detect `process.platform` and `process.arch`; map to a supported target from the table above.
2. Resolve the artifact:
   - default: HTTPS download of the pinned GitHub release asset;
   - mirror: `HAPPY_CLIPROXY_RELEASE_BASE_URL` replaces the release download base;
   - offline: `--archive <path>` reads a local release archive.
3. Stream the archive into a private staging directory under `~/.happy/cli-proxy/`; reject
   oversized downloads; compute SHA-256 while streaming.
4. Verify the digest against the pinned table before extracting.
5. Extract safely: accept only regular files, reject absolute paths, `..`, symlinks, and paths
   escaping the staging directory; select the `cli-proxy-api` binary.
6. Set mode `0700`; place `bin/cli-proxy-api.next`, then atomically rename:
   - if an installed binary exists, move it to `bin/cli-proxy-api.prev`;
   - rename the new binary into `bin/cli-proxy-api`.
7. Write `install.json` atomically.
8. If local services is running and the module is enabled/running (or `--enable` is passed),
   request a restart of the local services `cliProxy` module. If the restarted service does not
   become healthy, restore `cli-proxy-api.prev`, restore the previous manifest entry, and restart
   the previous binary. A failed first install leaves the module in an error state rather than
   reporting success.
9. Remove staging and `cli-proxy-api.prev` after success.

`--force` re-installs even when `install.json` already matches the pinned version.

### Upgrade

`update` follows the same download/verify/swap/restart flow. There is no background poller and no
unpinned "latest" download:

- if the installed version matches the CLI's pinned version, report "already up to date" and exit
  successfully unless `--force` is passed;
- if local services is not running or the module is stopped, replace the binary and manifest; the
  next local services start or `happy cli-proxy start` uses the new binary;
- if local services is running and the module is running, restart the module and verify health;
  roll back on failure.

## 6. Command surface

New CLI command group `happy cli-proxy`:

```text
happy cli-proxy install [--enable] [--force] [--archive <path>]
happy cli-proxy update [--force] [--archive <path>]
happy cli-proxy status [--json]
happy cli-proxy start
happy cli-proxy stop
happy cli-proxy restart
happy cli-proxy keys list
happy cli-proxy keys create <label>
happy cli-proxy keys revoke <keyId>
happy cli-proxy uninstall [--purge]
```

Behavior:

| Command | Behavior |
| --- | --- |
| `install` | Install pinned binary and `install.json`; do not change service config/keys/auth unless `--enable` is given. `--enable` requires local services to be reachable, enables the module, and starts it. |
| `update` | Install the CLI's pinned version, then restart the local services `cliProxy` module when running/enabled; roll back on unhealthy restart. |
| `status` | Query the local services `cliProxy` snapshot; also show installed manifest, target, binary path, version, port, endpoints, and projection summary. When local services is unavailable, show local install/config state and clearly say local services are not running. `--json` is stable for automation. |
| `start` / `stop` / `restart` | Call the local services control socket so service state and the proxy process stay coherent. If local services is not running, fail with a clear instruction to start/install local services. |
| `keys list` | List key metadata (`id`, `label`, `createdAt`) from local services without printing secrets unless an explicit copy/show operation is added later. |
| `keys create <label>` | Create a client key through local services, print `id`/`label` and the key secret for immediate configuration; App remains able to view/copy it later from the daemon snapshot. |
| `keys revoke <keyId>` | Revoke through local services; proxies reject it on the next request. |
| `uninstall` | Stop/disable the module through local services when running, or by writing `enabled: false` if local services is down; remove the binary, `install.json`, generated `config.yaml`, `state.json`, projected auths/manifest, and logs; preserve `config.json` so keys/config can be reused by a reinstall. |
| `uninstall --purge` | Same, plus delete `~/.happy/cli-proxy` entirely, including `config.json`, API keys, management key, and any remaining logs. |

`install --enable` and `update` operate on files directly first; service actions use the local
services control socket. They must not start a second proxy beside the local services module.

### Local services control additions

The independent `happy services` control socket gains CLI-proxy operations and projection updates:

- `cliProxyStatus`
- `cliProxyStart` / `cliProxyStop` / `cliProxyRestart`
- `cliProxyUpdateConfig`
- `cliProxyCreateKey` / `cliProxyRevokeKey`
- `replaceCliProxyCodexAuths` (daemon → services projection records)

The daemon also exposes read/control status to the App through existing LAN
`/lan/services/cli-proxy/*` and server machine RPCs (now served by its local-services client
facade), and keeps the legacy loopback `/cli-proxy/*` routes as compatibility shims. Those routes
are not required for `happy cli-proxy` operation.

## 7. Runtime supervision and logs

### OS service model

CLIProxyAPI is **not** registered as a separate launchd or systemd unit. It is a module of the
merged independent local services process (`com.happy-cli.services` on macOS,
`happy-services.service` on Linux), alongside bridge, memory, route/session proxy, and SSH agent:

- `happy services install/start/stop/restart` manage the OS unit and the services process;
- the daemon communicates route/config/projection updates over `services.sock`; daemon restarts
  never stop or replace local services or the proxy process;
- local services owns the proxy PID/state and starts/stops it with the services process; if the
  services process crashes unexpectedly, a healthy detached proxy can be adopted from `state.json`
  on the next services start;
- machine/OS boot: launchd/systemd starts local services, which starts the enabled proxy;
- operators should stop the CLI proxy before removing local services; otherwise a detached proxy
  may remain.

### Watchdog

The local services process runs the supervisor loop for its `CliProxyService` module:

- only active when the module is enabled and a binary exists;
- check PID liveness and health on an interval (default 15 s);
- if the process died or health failed, restart with bounded backoff (5 s → 15 s → 60 s, reset
  after sustained health);
- publish state changes into `services/state.json` (`modules.cliProxy`);
- never restart while another start/stop/restart operation is in flight;
- a user-requested stop clears scheduling and keeps the module disabled.

The daemon's LAN/RPC facade refreshes the machine capability provider from the services module so
`service:cli-proxy` remains available/unavailable accurately.

### Log rotation

At each proxy spawn, before opening the log FD:

- if `cli-proxy.log` is larger than a threshold (default 10 MiB), rename it to `cli-proxy.log.1`
  (replacing any previous `.1`) and open a fresh log;
- rotation happens during start/restart because the child holds the open log FD; do not truncate a
  live file from another thread;
- logs stay under `~/.happy/cli-proxy/` with mode `0600`.

The local services log keeps module lifecycle/watchdog messages (`[services][cli-proxy] ...`);
the daemon log keeps profile projection messages (`[CLI-PROXY] ...`); proxy request/error logs
remain in `cli-proxy.log`.

## 8. Security and permissions

- Listener remains loopback-only (`127.0.0.1`); remote management is disabled; LAN access uses
  machine token + account proof; App only receives the proof-protected snapshot.
- Management key and client API keys are never logged; `config.json`, `install.json`,
  `config.yaml`, `state.json`, and auth JSON files are `0600`; directories are `0700`.
- Projected Codex auth files contain only short-lived access tokens and public account metadata;
  refresh tokens stay exclusively in Happy's account store and are refreshed by daemon lease/CAS.
- A profile requesting an unavailable named route fails closed: no projected auth is published,
  rather than falling back to direct egress.
- Downloaded artifacts are verified against pinned SHA-256 values before extraction or execution.
- No plugin directory is configured and plugins remain disabled in generated config.

## 9. Documentation deliverables

1. `docs/plans/cli-proxy-deployment.md` (this document): decisions, directory/file contracts,
   command behavior, platform matrix, release pinning, supervision, security, testing.
2. `docs/cli-proxy-deployment.md`: operator runbook for macOS and Linux.
3. Update `docs/daemon-deployment.md` to cross-link the CLI proxy runbook and fix the stale
   development-host LaunchAgent/LaunchDaemon note to match the installed system state.
4. Add a `docs/README.md` index entry for the new deployment runbook.

## 10. Code layout and test plan

Modules:

- `packages/happy-cli/src/daemon/cliProxyRelease.ts`
  - pinned release table, platform mapping, asset URL resolution, SHA-256 pin lookup.
- `packages/happy-cli/src/daemon/cliProxyInstall.ts`
  - staging download/archive read, checksum verification, safe extraction, atomic install/update,
    rollback, manifest read/write, uninstall/purge.
- `packages/happy-cli/src/commands/cliProxy.ts`
  - `happy cli-proxy` command parsing/output, talking to local services.
- `packages/happy-cli/src/services/cliProxyService.ts`
  - runtime module inside local services: config/keys, process lifecycle, health, manifest version,
    permission normalization, log rotation, watchdog, projected auth file application.
- `packages/happy-cli/src/services/controlProtocol.ts` / `controlClient.ts` / `controlServer.ts`
  - local services socket messages for CLI proxy lifecycle/keys and projection updates.
- `packages/happy-cli/src/services/start.ts` / `types.ts` / `cli.ts`
  - start the CLI proxy module in the merged services process, publish `modules.cliProxy` state,
    include it in `happy services status`.
- `packages/happy-cli/src/daemon/cliProxyProjection.ts`
  - profile-vault projection and Codex refresh, pushing records over `services.sock`.
- `packages/happy-cli/src/daemon/cliProxyClient.ts`
  - daemon LAN/server-RPC facade and capability provider over local services.
- `packages/happy-cli/src/daemon/lanServer.ts`, `controlServer.ts`, `apiMachine.ts`
  - route App/server/legacy CLI calls to the daemon facade.
- `packages/happy-cli/src/index.ts` (or the current command dispatch point)
  - register the `cli-proxy` command group and help text.

Tests:

- release target selection and pinned checksum table;
- download/archive checksum match and mismatch rejection;
- path traversal/symlink rejection in archive extraction;
- atomic binary swap, `.prev` rollback when restart health fails, manifest update;
- first-run migration of an existing manual binary preserving config/auths;
- install/update with local services stopped vs running, `--enable` behavior;
- uninstall default vs `--purge` data semantics;
- key commands and status JSON shape;
- log rotation threshold behavior;
- local-services watchdog restart/backoff and disabled-service behavior;
- command parsing/help output;
- local services process integration (module state, keys, projection apply/cleanup/preserve, start
  failure isolation);
- daemon facade capability refresh and unavailable-services behavior;
- real macOS arm64 install into an isolated `HAPPY_HOME_DIR`, and Linux CI/container verification
  for both architectures where available.

## 11. Future work

- optional `auth_provider` plugin to replace auth-file projection if on-demand credential callbacks
  are needed;
- per-client API key binding to Smart Profile groups/tiers and daemon-side usage-ranked scheduling;
- Windows support;
- signed/notarized distribution and additional mirror automation;
- telemetry/metrics for proxy restart and request failure diagnostics.

## 12. Open edge cases to keep explicit in implementation

- If both a LaunchAgent and LaunchDaemon with the local-services label exist, stop one; CLI proxy
  install assumes local services is already a single OS service.
- Installing CLI proxy while local services is down succeeds at the file layer but cannot enable or
  start the module; command output distinguishes installed vs enabled/running. Starting the module
  after `happy services start` applies the persisted enabled state.
- Profile edits during an in-flight proxy sync are coalesced, and an unavailable named route removes
  the managed auth file rather than preserving a stale route. A daemon outage leaves the last
  projection and proxy process untouched; the next daemon vault refresh re-pushes the projection.
- `HAPPY_CLIPROXY_BIN` overrides are unmanaged and must not be reported as a verified pinned
  install.
