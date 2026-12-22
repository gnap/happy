# Provider usage / Agy auth 排查计划

状态：**暂停待排查（2026-12-22）。** 当前已确认 App Profile 处于 Agy 登录状态，但线上 profile vault 里 `Antigravity` profile 没有 `AGY_AUTH_JSON`；同时 provider usage 的若干实现问题需要后续会话继续处理。

关联：
- `docs/plans/git-provider-connections.md`（Relay KV / account document / provider token 分发背景）
- `docs/plans/happy-agent-harness.md`（relay profile vault 设计与 `AGY_AUTH_JSON`）

## 当前部署与验证状态

- CLI/daemon 已部署构建：`0.14.0-70e5526c`
- daemon：`com.happy-cli.daemon`，PID `67565`
- 本地 services：`com.happy-cli.services`，PID `67705`
- Relay 具名路由已同步到本机并全部监听：
  - `Luo Yang Anthropic` → `127.0.0.1:57316`
  - `Relay Direct` → `127.0.0.1:57317`
  - `vendor 6` → `127.0.0.1:57001`
- `~/.happy/proxy-routes.json` 已包含以上 3 个 route。
- Agy profile 设计路径：Profile settings `proxyRoute` → `HAPPY_PROXY_ROUTE` → daemon `proxy-routes.json` / services local proxy；Provider usage 通过 `buildProviderChildEnv` 将 `HAPPY_PROXY_ROUTE` 转为 `HTTP(S)_PROXY/ALL_PROXY=http://127.0.0.1:<port>`。
- 已验证 `agy usage` 会读取这些代理环境变量：临时假代理收到了 `CONNECT play.googleapis.com:443 HTTP/1.1`（没有发起真实外部请求）。
- `Antigravity` profile 当前配置：`id=ba03199d-1a2d-4999-ac4e-96dc00dd9588`，`proxyRoute="Relay Direct"`，`environmentVariables` 在线 vault 中只有 `HAPPY_PROXY_ROUTE`。

## 当前阻塞：profile 登录态与 vault 不一致

### 已知事实

- 线上 profile vault：
  - 版本 `v110`
  - `publishedAt=2026-12-22T09:06:25.699Z`（本地 17:06:25）
  - `sourceSettingsVersion=2377`
  - 9 个 profile；`Antigravity` profile **没有** `AGY_AUTH_JSON` / `AGY_AUTH_SAVED_AT`
  - 其他 8 个 profile 也没有 `AGY_AUTH_JSON`
- 线上 server `/v1/account/settings`：
  - 检查时 `settingsVersion=2381`（期间观察到 `2380 -> 2381`）
  - `settings` 密文长度约 `11936` bytes
  - vault 仍是 `v110`，对 daemon `/vault/:id` 请求返回 `304`，没有发布 `v111`
- 用户在 App 的 Profile 中确认 `Antigravity` 处于登录状态。
- 当前 App/CLI 相关代码没有在 profile vault 发布阶段过滤 `AGY_AUTH_JSON`：
  - `settings.ts:408-421`：`profile.agyConfig.auth.tokenJson` → `AGY_AUTH_JSON`
  - `profileVault.ts:158-166`：`profileSnapshot` 使用 `getProfileEnvironmentVariables(profile)`
  - `buildVaultSnapshot` 将 profiles 整体加密进 payload
  - 已用临时 `tsx` 验证：带 `agyConfig.auth` 的 profile 经过 `settingsParse`、`getProfileEnvironmentVariables`、`profileSnapshot` 后会保留 `AGY_AUTH_JSON`；无 auth 的远程 vault 与带 auth 的本地 snapshot `vaultProfilesEqual` / `vaultSnapshotCoversLocal` 均为 `false`。
- App 侧 Agy 登录保存流程：
  - `ProfileEditForm.tsx:216-257`：`startAgyLogin` 成功只 `setAgyAuth(...)`，不立即 `onSave` / 不发布 account document
  - `ProfileEditForm.tsx:272-312`：用户点击 Save 后才写入 `profile.agyConfig.auth`
  - 与 Codex login 不同：Codex 在 `startCodexLogin` 成功时立即调用 `sync.publishCodexLogin(...)`
  - **但用户已确认 Profile 当前为登录状态，因此不能直接归因于“登录未保存”；需要继续核对 App 本地 settings 与 vault 发布链路。**

### 需要优先排查

- [ ] 确认 App 本地 `settings.profiles` 中 `Antigravity` 的 `agyConfig.auth.tokenJson` 是否真实存在，以及本地 `settingsVersion` 当前值（注意不要打印/提交 token）。
- [ ] 核对 server `settingsVersion=2381` 与 vault `sourceSettingsVersion=2377` 之间 4 个版本具体变了什么；若 2381 已包含 Agy auth，说明是 profile vault 未发布；若 2381 不含 auth，说明登录态只存在于某设备本地或同步被覆盖。
- [ ] 检查 App 侧 `publishProfileVault` 的运行时路径（`sync.ts:9477` 起）：
  - `profileVaultSignature` 是否被错误地提前置为已发布签名
  - `profileVaultPublishTimer` / `profileVaultPublishInFlight` / `profileVaultPublishAgain` 是否存在漏触发
  - Relay 请求是否失败（`profile vault publish failed` / `profile vault: relay ...` 日志）
  - `decideVaultConflict` 因 `remoteSettingsVersion > localSettingsVersion` 进入 `wait` 后是否没有后续重试
  - `ProfileVaultConflictNotice` 是否在设备端出现
- [ ] 检查多 App 并发写入 profile settings 的覆盖问题：`sync.ts` 的 `syncSettings` 冲突合并使用 `applySettings(serverSettings, this.pendingSettings)`，`pendingSettings.profiles` 是完整 profiles 数组；旧设备的 pending profiles 可能覆盖另一设备刚保存的 `agyConfig.auth`。
- [ ] 确认登录操作的 App 设备/构建版本及其是否能执行 profile vault 发布（权限/credentials/relay 连接），并核对是否只有旧版 App 在发布 vault。
- [ ] 如果确需读取服务器 settings 密文验证，使用设备侧 account secret 在安全环境下解密，只输出 profile id/字段是否存在，不输出任何 token。

## Provider usage 相关待处理项

- [ ] **Agy 账户 token 路径与 native fallback 对齐**
  - 当前 `authenticatedProviderProfiles` 仍会把无 auth、无 API key 的 Agy profile 当作 native-login profile 发给 daemon。
  - `fetchAgyProviderUsage` 仍保留 native keyring / `savedGeminiDir` 回退；其中 `usage-agy-<profileId>` 路径与 session 的 `sessionTag` managed dir 不一致，按当前设计应优先只使用账户信息里的 `AGY_AUTH_JSON`。
  - 调整前必须保留 `buildProviderChildEnv` 的 route 解析，并验证 Agy 实际请求经代理发出。
- [ ] **Agy native `savedGeminiDir` 回退路径**：若要保留，调查正确目录来源；注意不要读取任意 session 目录造成跨 profile 账户混用。
- [ ] **Claude profile 判定**：App 已修支持在 `CLAUDE_CODE_OAUTH_TOKEN` + 自定义 `ANTHROPIC_BASE_URL` 时跳过；CLI 侧规则保持一致。
- [ ] **Provider usage 请求的超时预算**：App `PROVIDER_RPC_TIMEOUT_MS=65_000`；CLI Agy 多次 attempt 各 45s、Codex 多个 30s 请求的最坏情况可能超过 65s，需统一预算。
- [ ] **Refresh lease**：`useUsageOverview` 的 keepalive 忽略 `acquireUsageLease` 返回值；丢失租约后仍可能继续探测/保存。
- [ ] **`/routes` 鉴权范围**：当前 `GET /routes` 接受任意自签 account key（只验证自签 proof，不验证已注册账户），与注释“recognized account”不一致，确认是否符合预期。
- [ ] **Agy login 立即持久化**：考虑像 Codex 一样在登录成功时立即保存/发布 token，或在 UI 明确要求 Save，避免登录态只在表单 state 中；此项需先与“Profile 已登录但 vault 无 token”的真实原因区分。

## 已做的本地修改（未提交）

当前 worktree 中存在未提交修复，交给下一会话继续前注意保留或决定是否提交：

- App (`/Users/gnap/Worktrees/happy-cursor-ios-wip`)：
  - `packages/happy-app/sources/sync/providerUsage.ts`：Claude OAuth + custom base URL profile 跳过
  - `packages/happy-app/sources/sync/usageRefresh.ts`：`providerEntriesFromDocument` 校验 record signature
  - 对应 `providerUsage.test.ts`、`usageRefresh.test.ts`
- CLI (`/Users/gnap/Projects/happy-coder`)：
  - `packages/happy-cli/src/usage/providerUsage.ts`：provider probe cache key 加入 account identity
  - `packages/happy-cli/src/usage/usageActivity.ts`：activity cache key 加入 token 摘要
  - `packages/happy-cli/src/usage/providerUsage.test.ts`、新 `usageActivity.test.ts`
- 两个 worktree 均有未跟踪 `sources/trash/` 或 `packages/happy-cli/src/trash/`，不要误提交。

## 验证命令

```bash
# App usage tests / typecheck
cd packages/happy-app
yarn test run sources/sync/providerUsage.test.ts sources/sync/usageRefresh.test.ts sources/components/usage/usageModel.test.ts
yarn typecheck

# CLI usage tests（注意 untracked packages/happy-cli/src/trash 可能让 build 失败）
cd /Users/gnap/Projects/happy-coder/packages/happy-cli
../../node_modules/.bin/vitest run src/usage/providerUsage.test.ts src/usage/usageActivity.test.ts

# Relay route tests
cd /Users/gnap/Projects/happy-coder/packages/happy-relay
bun test src/refreshLease.test.ts src/routes.test.ts src/codexAuth.test.ts
```

## 约束

- 不得修改或部署 `happy-server`。
- 不要打印/记录 Agy、Codex、GitHub、Bitbucket 等任何 token。
- 不要在未获用户明确指令时重启 daemon/services；当前 daemon/services 已部署到 `0.14.0-70e5526c`。
- Agy 所有 probe/session 必须继续遵循 profile 的 `proxyRoute`（named route → local proxy），不能为了修 token 路径绕过代理。
- 不要把 native keyring / 本机 saved token 当作跨 daemon/App 的账户 token 来源；设计预期是加密的账户信息分发。
