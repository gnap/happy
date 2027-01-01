# Deploying the CLI proxy service (macOS and Linux)

Status: **implemented for macOS and Linux** (real macOS arm64 install verified in an isolated
`HAPPY_HOME_DIR`; Linux paths are covered by unit tests and still need a Linux host/CI pass). The
design record is [`plans/cli-proxy-deployment.md`](plans/cli-proxy-deployment.md).

The CLI proxy is an optional module of the independent local services process (`happy services`).
Like the message bridge, memory service, route/session proxy, and SSH agent, it runs under the
`com.happy-cli.services` LaunchDaemon/Agent (macOS) or `happy-services.service` (Linux) and is not
owned by the daemon. The daemon only owns profile-vault/Codex-auth refresh and pushes projected
auth records to local services over `services.sock`; it also exposes read/control status to the
App. The App remains read-only for installation and displays protocol base URLs and client API
keys.

## 1. What a machine needs

- A supported platform and architecture:
  - macOS `arm64` or `x86_64`;
  - Linux `arm64` or `x86_64`.
- Happy local services installed and running (`happy services install`, `happy services status`;
  see `docs/daemon-deployment.md` for the daemon and local services OS units).
- A working Happy daemon for profile-managed Codex OAuth projection (the proxy process itself and
  `happy cli-proxy` commands work without the daemon running).
- For profile-managed Codex OAuth accounts:
  - a loaded profile vault snapshot (relay configured);
  - profiles that reference Codex OAuth accounts with `CODEX_AUTH_ACCOUNT_ID` (or the legacy
    `happyCodexAuthReference` placeholder);
  - the machine's Happy account supports reading/refreshing shared Codex auth documents.
- For profile routes:
  - named route listeners registered in `$HAPPY_HOME_DIR/proxy-routes.json` and served by the
    local services proxy (`happy services status`);
  - a profile naming a route this machine does not serve fails closed and its account is not
    projected.
- Outbound network access to the pinned CLIProxyAPI GitHub release, or an archive/mirror path for
  offline or restricted networks.

Commands below are shown as `happy ...`. From a source checkout, the same CLI is
`bun packages/happy-cli/dist/index.bun.mjs ...` (build it with `bun run build:bun` from
`packages/happy-cli`).

## 2. Directory and files

The service owns `$HAPPY_HOME_DIR/cli-proxy/`:

```text
~/.happy/cli-proxy/                0700
  bin/cli-proxy-api                0700   installed CLIProxyAPI binary
  install.json                     0600   pinned version, target, sha256, source, installedAt
  config.json                      0600   service config: enabled, port, management key, client keys
  config.yaml                      0600   generated CLIProxyAPI config
  state.json                       0600   proxy PID and start time
  auths/                           0700   projected access-token-only Codex auth files + kv state
  projected-codex-auths.json       0600   projection manifest
  cli-proxy.log / cli-proxy.log.1  0600   proxy output log and rotated previous log
```

`install`/`update` only manage the binary and `install.json`; they preserve existing
`config.json`, `auths/`, and projection files. The **local services process** owns the runtime
files and proxy lifecycle. The daemon owns only the profile vault/Codex auth store, computes the
projected records, and sends them over `$HAPPY_HOME_DIR/services/services.sock`.

## 3. Install and enable

### macOS

Install/confirm the independent local services and daemon OS jobs first (see
`docs/daemon-deployment.md`):

```bash
launchctl print system/com.happy-cli.services | grep -E "state = |pid ="
launchctl print system/com.happy-cli.daemon | grep -E "state = |pid ="
happy services status
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:55673/lan/ping   # 200
```

If local services is not installed, install it per `docs/daemon-deployment.md` (on this Mac it is
`com.happy-cli.services`; the installer chooses a system LaunchDaemon when run as root or a user
LaunchAgent otherwise). Then install the pinned CLIProxyAPI binary, enable the local service
module, and start it:

```bash
happy cli-proxy install --enable
```

If you want to install the binary without starting the service:

```bash
happy cli-proxy install
happy cli-proxy start
```

Check the install and service:

```bash
happy cli-proxy status
happy cli-proxy status --json
happy services status
```

The binary is placed in `~/.happy/cli-proxy/bin/cli-proxy-api` and recorded in
`~/.happy/cli-proxy/install.json`. On the first run against an older manual install, the managed
binary replaces the manual one atomically while preserving service config and keys.

### Linux

Install and start the local services and daemon units first (see `docs/daemon-deployment.md`):

```bash
systemctl --user is-active happy-services.service
systemctl --user is-active happy-daemon.service
```

Then install the pinned binary and enable the local service module:

```bash
happy cli-proxy install --enable
happy cli-proxy status
happy services status
```

The systemd units remain `happy-services.service` (bridge, memory, proxy, ssh-agent, CLI proxy)
and `happy-daemon.service`; do not create a separate systemd unit for CLIProxyAPI. The services
unit is independent of the daemon, so daemon restart/deploy does not restart the proxy. On an
orderly services restart the CLI proxy is stopped and started with the services unit; if the
services process crashes, the next services start adopts a healthy detached proxy from
`state.json`.

If local services are not running, `install` still places the verified binary and manifest, but
`--enable` cannot start the service; the command reports that local services must be started.
Run `happy services start` (or restart the OS unit) and then `happy cli-proxy start`.

### Offline or mirror install

The default source is the pinned GitHub release asset. For restricted networks or pre-staged
artifacts:

```bash
# Mirror serving the release assets at this base URL
HAPPY_CLIPROXY_RELEASE_BASE_URL=https://mirror.example/cliproxy/v8.2.0 \
  happy cli-proxy install --enable

# Local archive (downloaded from the matching release asset)
happy cli-proxy install --archive /media/usb/CLIProxyAPI_8.2.0_linux_amd64.tar.gz --enable
```

The SHA-256 must match the CLI's pinned release table even for mirrors and local archives. A
mismatch aborts before extraction or replacement.

## 4. Client API keys

Client API keys gate access to the local proxy; they do not represent a separate Codex login.
Create one for each external tool or operator workflow:

```bash
happy cli-proxy keys create "Codex CLI"
happy cli-proxy keys list
```

The create command prints the key once for immediate configuration. Local services store it in
`config.json` and the daemon relays the App's proof-protected machine view so it can show/copy it
later.

Revoke keys that are no longer used:

```bash
happy cli-proxy keys revoke key_xxxxxxxx
```

All keys share the same profile-managed Codex account pool in this phase. Key-to-Smart-Profile
binding is deferred to later work.

## 5. Codex CLI configuration

Find the OpenAI-compatible base URL from `happy cli-proxy status` (default
`http://127.0.0.1:8317/v1`), then configure a temporary or dedicated Codex home:

```toml
model = "gpt-6.3-astra"
model_provider = "happy-proxy"

[model_providers.happy-proxy]
name = "Happy CLI Proxy"
base_url = "http://127.0.0.1:8317/v1"
env_key = "CODEX_API_KEY"
wire_api = "responses"
```

```bash
export CODEX_API_KEY='<key created above>'
codex exec --skip-git-repo-check "Reply with exactly: codex-proxy-ok"
```

Available model slugs are returned by the proxy's `/v1/models`. Happy's stable Codex tiers map to
concrete slugs (`sol`, `astra`, `terra`, `luna`); the default `astra` mapping currently resolves to
`gpt-6.3-astra`. External Codex CLI configurations need a concrete slug, not the tier name `astra`.

## 6. Profile accounts, priority, and routes

The daemon computes the Codex OAuth projection from the profile vault and pushes the resulting
access-only auth records to local services over `services.sock`; CLIProxyAPI itself does not need a
separate OAuth login.

- Profiles are eligible when they reference a Codex OAuth account and are not explicitly
  incompatible with Codex. API-key/base-URL-only profiles are excluded.
- Accounts are deduplicated by `accountId`. Profile order determines CLIProxyAPI `priority`
  (higher value for earlier profiles); a later profile sharing an account does not move it.
- Projected auth files are access-token-only: no `refresh_token` is written to
  `~/.happy/cli-proxy/auths/`. The daemon refreshes through Happy's shared Codex auth store
  (relay document, refresh lease, CAS) before sending updated projection records; local services
  rejects any record carrying `refresh_token`.
- A profile's named route (`proxyRoute` / `HAPPY_PROXY_ROUTE`) becomes the projected auth's
  `proxy_url` pointing at the local named-route listener (`127.0.0.1:<port>` from
  `proxy-routes.json`). `direct` becomes `proxy_url: "direct"`.
- If a named route is not served by this machine, the account fails closed and is not projected.
  Check `~/.happy/proxy-routes.json`, `happy services status`, and the daemon log if an account is
  missing.
- Projected files are managed through `projected-codex-auths.json`; do not edit them by hand.
  Removing a profile or changing its route triggers reconciliation on the daemon's vault refresh.
  Projection survives a daemon outage/restart; when the daemon returns it re-sends the current
  projection to local services.

## 7. Verify

```bash
happy cli-proxy status
# Confirm the service is ready and endpoints are listed.

# Verify the proxy and credentials
KEY='<client key>'
curl -sS -H "Authorization: Bearer $KEY" http://127.0.0.1:8317/v1/models | head -c 300; echo
```

Expected health and artifacts:

- `~/.happy/cli-proxy/install.json` exists and its `sha256` matches the pinned manifest;
- `~/.happy/cli-proxy/config.json` has `"enabled": true` and the configured port;
- `~/.happy/cli-proxy/auths/happy-codex-*.json` files contain `type: "codex"`, `priority`, and
  `proxy_url` where the profile has a route, and do not contain `refresh_token`;
- `happy cli-proxy status --json` shows the service ready and, when present, the installed
  version/target;
- proxy requests work through Codex CLI as shown above.

Logs:

- `~/.happy/cli-proxy/cli-proxy.log` — CLIProxyAPI output;
- local services logs (`~/.happy/services.log` / `services.err` on macOS, or `journalctl --user -u
  happy-services` on Linux) — `[services][cli-proxy]` module and watchdog messages;
- the daemon log (`~/.happy/daemon.log`, or the systemd journal) — `[CLI-PROXY]` projection
  messages.

## 8. Upgrade and rollback

Upgrades use the CLI's pinned release version; there is no automatic "latest" download:

```bash
happy cli-proxy update
happy cli-proxy update --force
happy cli-proxy update --archive /path/to/CLIProxyAPI_8.2.0_darwin_aarch64.tar.gz
```

- If the installed version already matches and `--force` is not set, the command reports it is up
  to date.
- The new binary is verified and swapped atomically; the previous binary is retained during the
  restart of the local services `cliProxy` module and used for automatic rollback if the restarted
  service fails its health check.
- If local services or the proxy module is stopped/unavailable, only the binary/manifest are
  updated; the next local services start (or `happy cli-proxy start`) uses the new version.
- To roll back manually, stop the proxy module with `happy cli-proxy stop`, replace
  `bin/cli-proxy-api` with `bin/cli-proxy-api.prev`, restore the previous `install.json`, and
  start the module. If no `.prev` remains, run `happy cli-proxy update --force` with the previous
  known archive or reinstall the matching CLI release.

Do not overwrite the binary while the proxy is running without going through the installer or a
restart procedure; local services must be allowed to restart and health-check the new process.

## 9. Process supervision and logs

The OS service manager supervises the independent local services process; the local services
process supervises its CLI proxy module:

- If CLIProxyAPI exits while local services is alive, the services-side watchdog restarts it with
  bounded backoff and updates the `services/state.json` cliProxy module state.
- Daemon restarts/deploys never stop or replace local services or the CLI proxy process.
- On an orderly local services restart/stop, the CLI proxy process is stopped with the module and
  started again on the next services start when enabled. If the services process crashes
  unexpectedly, the next services start adopts a healthy detached proxy from `state.json` or
  restarts it if enabled.
- On machine reboot, launchd/systemd starts local services, which starts the enabled CLI proxy.
- `cli-proxy.log` is rotated at process start when it exceeds 10 MiB (`cli-proxy.log.1` keeps the
  previous file).
- A user-requested `happy cli-proxy stop` disables the module and prevents watchdog restarts until
  started again.

## 10. Uninstall

To remove the CLI proxy installation while preserving `config.json` (including client API keys)
for a later reinstall:

```bash
happy cli-proxy uninstall
```

This stops/disables the local services CLI proxy module and removes the binary, `install.json`,
generated `config.yaml`, `state.json`, projected auths/manifest, and logs. `config.json` remains
under `~/.happy/cli-proxy/`. The Happy daemon and local services OS unit can remain installed.

To remove every remaining file, including API keys, management key, and logs:

```bash
happy cli-proxy uninstall --purge
```

If you remove local services, ensure the CLI proxy module is stopped first; otherwise a detached
proxy can outlive the services process.

## 11. Troubleshooting

| Symptom | Check / action |
| --- | --- |
| `state: not-installed` | `happy cli-proxy install`; confirm `install.json` and `bin/cli-proxy-api` exist. |
| `local services unavailable` / `--enable` did not start | Start/install local services (`happy services status`, `happy services start`, or `happy services install` with the required privileges), then `happy cli-proxy start`. |
| Download or checksum failure | Check network/proxy or use `--archive`; verify the archive SHA-256 matches the pinned release table. |
| `proxy_url` missing or account not projected | Check profile `CODEX_AUTH_ACCOUNT_ID`, profile compatibility, and `proxy-routes.json`; a named route must be served by local services, otherwise projection fails closed. |
| Profile route changed but proxy still uses old route | Wait for the daemon vault refresh/projection cycle (~30 s), or inspect `[CLI-PROXY] profile codex projection` in the daemon log and `happy services status`; restart the module if needed. |
| `401`/`403` from `/v1/models` | Use the client key from `happy cli-proxy status`; check the key was not revoked. |
| Codex refresh failure | Check relay connectivity and profile login; refresh tokens are owned by Happy and never by CLIProxyAPI. |
| Proxy process died | Watchdog in local services should restart it; inspect `cli-proxy.log`, services logs, and `happy services status`. If the binary is missing, fix it and run `happy cli-proxy restart`. |
| Port already in use | Change the service port through the App/LAN config API, restart the service, and update client base URLs. |
| Linux permission or service issue | Check `systemctl --user status happy-services.service` and `happy-daemon.service`, the env files under `~/.config/happy/`, and file modes under `~/.happy/cli-proxy` (root `0700`, binary `0700`, config/auth `0600`). |
| macOS LaunchAgent/LaunchDaemon conflict | Check `com.happy-cli.services` and `com.happy-cli.daemon`; ensure only one job per label is loaded (system LaunchDaemon first). |

## 12. Security and operational rules

- Bind only to loopback (`127.0.0.1`); do not expose the proxy port remotely.
- Treat `config.json` (management key and client keys), `install.json`, and `auths/` as private
  machine state; never print or copy them into chat/logs.
- Never copy `~/.happy/access.key` between machines; each machine authenticates to Happy itself.
- Do not add a second CLIProxyAPI process or a separate OS service unit beside the local services
  module.
- Only install on machines that are deliberately expected to host the service; this is not a
  default dependency for every demo host.
- Keep the CLI release's pinned CLIProxyAPI version and SHA-256 table under review; update the pin
  and runbook together.
