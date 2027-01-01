# Deploying the CLI proxy service (macOS and Linux)

Status: **target runbook for the accepted deployment design; the `happy cli-proxy` commands are
not implemented yet.** The design record is
[`plans/cli-proxy-deployment.md`](plans/cli-proxy-deployment.md). Until the commands land, the
service can be run by the daemon from a manually installed binary at
`$HAPPY_HOME_DIR/cli-proxy/bin/cli-proxy-api`; this runbook becomes the operator procedure once the
installation commands are implemented.

The CLI proxy is an optional machine service. It is deployed only on selected machines, is owned
and supervised by the Happy daemon, and is not installed or managed by the App. The App only reads
the machine service status and displays protocol base URLs and client API keys.

## 1. What a machine needs

- A supported platform and architecture:
  - macOS `arm64` or `x86_64`;
  - Linux `arm64` or `x86_64`.
- A working Happy daemon installed and running (`docs/daemon-deployment.md`).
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
  config.yaml                      0600   daemon-generated CLIProxyAPI config
  state.json                       0600   proxy PID and start time
  auths/                           0700   projected access-token-only Codex auth files + kv state
  projected-codex-auths.json       0600   projection manifest
  cli-proxy.log / cli-proxy.log.1  0600   proxy output log and rotated previous log
```

`install`/`update` only manage the binary and `install.json`; they preserve existing
`config.json`, `auths/`, and projection files. The daemon owns the runtime files.

## 3. Install and enable

### macOS

Install the daemon first and confirm the OS service is running:

```bash
launchctl print system/com.happy-cli.daemon | grep -E "state = |pid ="
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:55673/lan/ping   # 200
```

Install the pinned CLIProxyAPI binary, enable the daemon service, and start it:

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
```

The binary is placed in `~/.happy/cli-proxy/bin/cli-proxy-api` and recorded in
`~/.happy/cli-proxy/install.json`. On the first run against an older manual install, the managed
binary replaces the manual one atomically while preserving service config and keys.

### Linux

Install and start the daemon service first (see `docs/daemon-deployment.md`):

```bash
systemctl --user is-active happy-daemon
```

Then install the pinned binary and enable the service:

```bash
happy cli-proxy install --enable
happy cli-proxy status
```

The daemon's systemd unit remains `happy-daemon.service`; do not create a separate systemd unit
for CLIProxyAPI. Its daemon unit uses `KillMode=process`, so a daemon restart leaves the detached
proxy running to be adopted by the new daemon.

If the daemon is not running, `install` still places the verified binary and manifest, but
`--enable` cannot start the service; the command reports that the daemon must be started. Run
`happy cli-proxy start` after the daemon is up.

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

The create command prints the key once for immediate configuration. The daemon stores it in
`config.json` and the App's proof-protected machine view can show/copy it later.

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

The daemon projects Codex OAuth accounts from the profile vault; it does not require a separate
OAuth login in CLIProxyAPI.

- Profiles are eligible when they reference a Codex OAuth account and are not explicitly
  incompatible with Codex. API-key/base-URL-only profiles are excluded.
- Accounts are deduplicated by `accountId`. Profile order determines CLIProxyAPI `priority`
  (higher value for earlier profiles); a later profile sharing an account does not move it.
- Projected auth files are access-token-only: no `refresh_token` is written to
  `~/.happy/cli-proxy/auths/`. The daemon refreshes through Happy's shared Codex auth store
  (relay document, refresh lease, CAS) before rewriting the projection.
- A profile's named route (`proxyRoute` / `HAPPY_PROXY_ROUTE`) becomes the projected auth's
  `proxy_url` pointing at the local named-route listener (`127.0.0.1:<port>` from
  `proxy-routes.json`). `direct` becomes `proxy_url: "direct"`.
- If a named route is not served by this machine, the account fails closed and is not projected.
  Check `~/.happy/proxy-routes.json`, `happy services status`, and the daemon log if an account is
  missing.
- Projected files are managed through `projected-codex-auths.json`; do not edit them by hand.
  Removing a profile or changing its route triggers reconciliation on the daemon's vault refresh.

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
- the daemon log (`~/.happy/daemon.log`, or the systemd journal) — `[CLI-PROXY]` and profile
  projection messages.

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
  restart and used for automatic rollback if the restarted service fails its health check.
- If the daemon or service is stopped, only the binary/manifest are updated; the next daemon start
  uses the new version.
- To roll back manually, stop the service, replace `bin/cli-proxy-api` with
  `bin/cli-proxy-api.prev`, restore the previous `install.json`, and start the service. If no
  `.prev` remains, run `happy cli-proxy update --force` with the previous known archive or reinstall
  the matching CLI release.

Do not overwrite the binary while the proxy is running without going through the installer or a
restart procedure; the daemon must be allowed to restart and health-check the new process.

## 9. Process supervision and logs

The daemon supervises the service; the OS service manager supervises the daemon:

- If CLIProxyAPI exits while the daemon is alive, the daemon watchdog restarts it with bounded
  backoff and updates its capability state.
- On daemon restart, a healthy proxy already running is adopted from `state.json`; a stopped or
  dead proxy is restarted if the service is enabled.
- On machine reboot, launchd/systemd starts the daemon, which starts the enabled proxy.
- `cli-proxy.log` is rotated at process start when it exceeds 10 MiB (`cli-proxy.log.1` keeps the
  previous file).
- A user-requested `stop` disables the service and prevents watchdog restarts until started again.

## 10. Uninstall

Stop the service before removing the daemon. To remove the CLI proxy installation while preserving
`config.json` (including client API keys) for a later reinstall:

```bash
happy cli-proxy uninstall
```

This stops/disables the service and removes the binary, `install.json`, generated `config.yaml`,
`state.json`, projected auths/manifest, and logs. `config.json` remains under
`~/.happy/cli-proxy/`.

To remove every remaining file, including API keys, management key, and logs:

```bash
happy cli-proxy uninstall --purge
```

If you remove the Happy daemon afterward, ensure the CLI proxy service is stopped first; a detached
proxy can otherwise outlive the daemon.

## 11. Troubleshooting

| Symptom | Check / action |
| --- | --- |
| `state: not-installed` | `happy cli-proxy install`; confirm `install.json` and `bin/cli-proxy-api` exist. |
| `daemon not running` / `--enable` did not start | Start/install the daemon (`happy daemon status`, `happy daemon install`), then `happy cli-proxy start`. |
| Download or checksum failure | Check network/proxy or use `--archive`; verify the archive SHA-256 matches the pinned release table. |
| `proxy_url` missing or account not projected | Check profile `CODEX_AUTH_ACCOUNT_ID`, profile compatibility, and `proxy-routes.json`; a named route must be served by local services, otherwise projection fails closed. |
| Profile route changed but proxy still uses old route | Wait for the daemon vault refresh/projection cycle (~30 s), or inspect `[CLI-PROXY] profile codex projection` in the daemon log; restart the service if needed. |
| `401`/`403` from `/v1/models` | Use the client key from `happy cli-proxy status`; check the key was not revoked. |
| Codex refresh failure | Check relay connectivity and profile login; refresh tokens are owned by Happy and never by CLIProxyAPI. |
| Proxy process died | Watchdog should restart it; inspect `cli-proxy.log` and daemon log. If the watchdog is intentionally disabled or the binary is missing, fix the binary/permissions and run `happy cli-proxy restart`. |
| Port already in use | Change the service port through the daemon config API, restart the service, and update client base URLs. |
| Linux permission or service issue | Check `systemctl --user status happy-daemon`, daemon env file (`~/.config/happy/daemon.env`), and file modes under `~/.happy/cli-proxy` (root `0700`, binary `0700`, config/auth `0600`). |
| macOS LaunchAgent/LaunchDaemon conflict | Ensure only one daemon OS service with the daemon label is loaded; check the system LaunchDaemon first. |

## 12. Security and operational rules

- Bind only to loopback (`127.0.0.1`); do not expose the proxy port remotely.
- Treat `config.json` (management key and client keys), `install.json`, and `auths/` as private
  machine state; never print or copy them into chat/logs.
- Never copy `~/.happy/access.key` between machines; each machine authenticates to Happy itself.
- Do not add a second CLIProxyAPI process or a separate OS service beside the daemon-managed one.
- Only install on machines that are deliberately expected to host the service; this is not a
  default dependency for every demo host.
- Keep the CLI release's pinned CLIProxyAPI version and SHA-256 table under review; update the pin
  and runbook together.
