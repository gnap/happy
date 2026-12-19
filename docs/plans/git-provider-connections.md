# Git provider connections (App-first)

状态：**Phase 1（App 连接 + 加密文档副本 + Relay KV）与 Phase 2 账户级 SSH 公钥管理已实现并通过单测/隔离 UI 测试；GitHub/Bitbucket 两个账号已在 App 认证成功；机器详情页授权开关已完成（2026-12-19）；线上 Relay KV 路由已验证在线。剩余仅为边界验证、双设备联调与可选扩展。**
验证进展（2026-12-19）：
- 用户已在 App 侧认证 GitHub/Bitbucket 两个账号，基础连接与 SSH key 管理已可用，不需要重新授权；本机 Git/SSH 实测通过：GitHub `git@github.com:gnap/happy.git` 认证为 `gnap`，Bitbucket `git@ssh.bitbucket.org:gnap/mymemory.git` 认证并可读 `main`。
- 线上 relay 已支持 `/kv/:vaultId/:key`：无 proof 返回 401，合法账户签名的只读请求对不存在的 key 返回 `404 {"error":"no-key"}`，说明 KV 路由与 proof 校验已部署；durable volume 与磁盘丢失恢复策略尚未从外部确认。
- App 内 provider token 只存在于设备上的加密 account document，本机 CLI 没有账户签名密钥，无法直接读取；scope 细节、422/过期、deploy key 与跨设备联调仍需设备端操作或临时 token 实测。
- 机器详情页已提供 GitHub/Bitbucket 两个授权开关，按机器派生公钥添加/撤销 provider 用户 SSH key；单测与 dev-loop fixture 已验证。

实现位置：
- Relay KV：`packages/happy-relay/src/kv.ts`、`relay.ts`（`/kv/:vaultId/:key` + `kv-updated` hub nudge）、`main.ts`（`RELAY_KV_DIR`）。
- App 文档层：`sources/sync/relayKv.ts`、`sources/sync/accountDocuments.ts`、`sources/sync/persistence.ts`、`sources/hooks/useAccountDocument.ts`、`relayHub.ts`/`sync.ts` nudge 接线。
- Provider 与 UI：`sources/sync/gitProviders/{types,github,bitbucket,store,sshKeys}.ts`、`sources/app/(app)/settings/git-providers.tsx`、`settings/git-provider-keys.tsx`；设置页旧 server GitHub 连接入口已移除。
- 机器级授权：`/machine/[id]` 新增 Git authorization 两组开关，按该机器派生公钥对应到 GitHub/Bitbucket 用户 SSH key（添加/撤销，复用 `addProviderSshKey` / `deleteProviderSshKey`）；`sources/hooks/useMachineGitAuthorizations.ts` + `sources/components/MachineGitAuthorization.tsx`。
- GitHub Device Flow 需要构建时配置 `EXPO_PUBLIC_GITHUB_OAUTH_CLIENT_ID`；未配置时 UI 提供手动 GitHub token 连接。
关联：`docs/ssh-agent-app-managed-key.md`（设备 SSH key 与离线签名/登记）。

## 1. 结论

- Happy 现有“连接 GitHub”原来是 **server-side profile OAuth**，用于头像/用户名/好友，
  不是 App 管理的 Git provider 连接，不能直接用于管理 SSH 公钥：
  - server routes：`GET /v1/connect/github/params`、`GET /v1/connect/github/callback`、
    `DELETE /v1/connect/github`；
  - scope 只有 `read:user,user:email,read:org,codespace`，没有 `public_key` 写权限；
  - OAuth token 加密存在 server 的 `GithubUser.token`，App 拿不到，也没有仓库/SSH key API；
  - callback 固定跳 `https://app.happy.engineering`，App 只负责 `Linking.openURL`。
  - 按约束不改/不部署 happy-server，因此这条现有连接**不复用、不扩展**；App 侧改为本地 connection，
    旧 server profile 连接只保留兼容，不再作为新 GitHub 连接入口（用户已确认其无用）。
- **Bitbucket Cloud 可以做 App 侧连接，但首版用 Atlassian API token with scopes，而不是 OAuth**：
  - Bitbucket Cloud OAuth 没有 PKCE，token exchange 必须 client secret；移动 App 不能安全内嵌 secret，
    且当前没有可改的 server broker；
  - Bitbucket Cloud OAuth consumer scopes 对 SSH key 管理不完整/不可用（需要 API token 的
    `read/write/delete:ssh-key:bitbucket`）；
  - Atlassian API token with scopes 已替代 app password（app password 分阶段废弃），用
    `email + API token`（Basic auth；若 Bearer 可用则优先）调用 Bitbucket Cloud REST API。
- **App-first plan**：App 自己维护 GitHub/Bitbucket connection 和 token（Keychain/SecureStore），
  直接调用 provider API 管理 SSH public keys；不改 server。后续再接 daemon/SSH agent 的设备
  key 登记。

## 2. Provider API / 认证矩阵

### GitHub

- 连接方式：**OAuth Device Flow**（public client，无 client_secret；需在 OAuth App 设置中打开
  Device Flow），App 展示 `user_code` 并打开 `https://github.com/login/device`，轮询 token；
  或先支持手动输入 fine-grained PAT 作为过渡（验证后决定）。
- 需要的 token scope（实现前用真实 token 的 `X-OAuth-Scopes` 验证）：
  - 读取账号：`read:user`（必要时 `user:email`）；
  - 管理用户 SSH keys：`write:public_key` / `admin:public_key`（删除需要 `admin:public_key`；
    优先最小可用 scope）。
- 用户级 SSH key API：
  - `GET /user/keys`
  - `POST /user/keys`（body `key`, `title`）
  - `GET /user/keys/{key_id}`
  - `DELETE /user/keys/{key_id}`
- 仓库级 deploy key API（least privilege 选项）：
  - `GET/POST /repos/{owner}/{repo}/keys`
  - `GET/PATCH/DELETE /repos/{owner}/{repo}/keys/{key_id}`
  - 需要 repo admin 权限；deploy key 单仓库范围；公钥重复使用可能 422。
- 注意：device flow token 若过期/scope 变更需重新授权；删除 key 的权限需求与
  `write:public_key` 是否足够须实测。

### Bitbucket Cloud

- 连接方式（首版）：用户粘贴 **Atlassian API token with scopes** + Atlassian account email；
  App 校验 token、解析账户/workspace，保存到 Keychain/SecureStore。
- Token scopes：
  - `read:user:bitbucket` / `read:workspace:bitbucket` / `read:repository:bitbucket`（读取身份/仓库）
  - `read:ssh-key:bitbucket` + `write:ssh-key:bitbucket` + `delete:ssh-key:bitbucket`
    （管理用户 SSH keys）
  - 如管理仓库 deploy key：`read:repository:bitbucket` + `write:repository:bitbucket` 或
    `admin:repository:bitbucket`（实现前确认）
- API：
  - 用户 SSH key：
    - `GET/POST /2.0/users/{selected_user}/ssh-keys`
    - `GET/PUT/DELETE /2.0/users/{selected_user}/ssh-keys/{key_id}`
    - `selected_user` 为 Atlassian Account ID 或 `{uuid}`
    - `POST` body `key`、`label`（`expires_on` 可选）
    - `PUT` 只能改 label/comment，key 本身需删后重加
  - 仓库 deploy/access key：
    - `GET/POST /2.0/repositories/{workspace}/{repo_slug}/deploy-keys`
    - `GET/PUT/DELETE /2.0/repositories/{workspace}/{repo_slug}/deploy-keys/{key_id}`
  - 认证：HTTP Basic `email:api_token`（部分 API 也支持 Bearer，需实测 SSH-key 端点是否接受
    Basic；社区曾报告该端点对 Bearer 兼容问题）。
- 明确不在首版：Bitbucket OAuth client flow（无 PKCE、需 secret）、Bitbucket Server/Data Center
  （使用 `/rest/ssh/1.0/keys`、`/rest/keys/1.0/...`，另一套 API）。

## 3. App 侧数据模型（不涉及 server）

- `GitProviderConnection`
  - `provider: 'github' | 'bitbucket'`
  - `accountId` / `login` / `email` / `workspace(s)` / `avatar?`
  - `authMethod: 'github_device_flow' | 'github_pat' | 'bitbucket_api_token'`
  - `scopes[]`、`connectedAt`、`lastVerifiedAt`、`status`
  - token 只存在账户加密 document 的 payload 内（App 本地 replica + relay 密文，可选 server 镜像）；本地 Keychain 仅做短期缓存，不写日志、不进 session env
- `GitProviderManagedKey`
  - `provider`、`remoteKeyId`、`publicKey`、`fingerprint`、`label`
  - `scope: { kind: 'account' } | { kind: 'repository'; workspace; repoSlug }`
  - `deviceId?` / `sessionId?` / `keyFingerprint`（后续关联 daemon device key）
  - `createdAt`、`lastUsed?`、`managedByHappy: true`
- **跨 App 记住（使用独立加密文档，Relay 存权威密文，每个 App 存本地副本；Server KV 可作为可选副本）**：
  - server `/v1/kv` 只属于 server 通道，不能作为正确性的依赖或版本权威；但可以保存同一份加密
    document 作为**可选镜像副本**（best-effort，供 relay 不可达时读取或做备份）。核心仍是
    **Relay-backed encrypted document store**：每个 feature/对象一个独立 document，
    不再放进一个大 `Account.settings` object；
  - 复用 relay 现有能力模型（参考 `packages/happy-relay/src/vault.ts`）：relay 持久化密文 +
    version，写入用 account Ed25519 proof + expectedVersion CAS，重启后 version 不倒退，
    读取需要账户/授权签名；但为通用 KV 建独立路由/存储，不复用 profile vault 的大包；
  - **Relay KV 通用路径（多账户隔离）**：
    - 统一路径：`/kv/:vaultId/:key`（GET/HEAD/PUT/DELETE）；`vaultId` 是账户签名公钥的
      `sha256`（与现有 vault 一致），`key` 是加密文档 key（建议 opaque 64 hex，例如
      `HMAC(accountSecret, 'happy-kv-v1' + logicalKey)`；relay 不看到 feature 名称和明文）；
    - 多账户隔离：每个 `(vaultId,key)` 独立命名空间和磁盘目录（如
      `relay/kv/<vaultId>/<key>.json`）；请求必须携带账户公钥并验证
      `vaultIdOf(accountPublicKey) === vaultId`；账户 A 无法读写/删除/枚举账户 B 的 key；
      不提供跨账户全局 list；可选 list 必须按 vaultId 鉴权；
    - proof 绑定完整作用域，不能只签 vaultId：
      - write：`happy-kv-v1.put\nvaultId\nkey\nexpectedVersion\nsha256(ciphertext)`
        （或包含 envelope hash/字段 canonical 串），relay 验证签名 + 版本连续；
      - read：`happy-kv-v1.get\nvaultId\nkey\nat`，复用 `x-happy-account-pub/at/sig`
        header 风格但消息必须包含 key；时间窗/防重放与现有 vault 相同；
    - key 参数严格校验（例如 hex/固定长度、禁止 `/`、`..`）；每账户 key 数/单值大小/总容量
      配额；原子写 temp+rename，损坏文件 fail-closed（不当作空值）；
    - envelope 含 `version`、`ciphertext`、`nonce`、`updatedAt`、可选 `deleted/tombstone`；
      payload 客户端用账户密钥加密，内部带 `schemaVersion`；
    - `GET /kv/:vaultId/:key` 支持 `If-None-Match`/304；`PUT` 带 `expectedVersion` + proof，
      version 必须 `+1`；`DELETE` 或 tombstone 同样版本化；冲突返回 409 + 当前 version/envelope；
    - relay 成功写入后向 `/client` hub 广播不带账号/key 标识 nudge（例如
      `{t:'kv-updated'}`）；App 只对自己账户订阅的 key 做 `If-None-Match` 重验证，不泄露账户关系；
    - **Relay 必须持久化**（不能只放内存）：实现 `RelayKvStore`（类似现有 `VaultStore`），
      每个 `(vaultId,key)` 一个密文文件，写 temp + atomic rename + 0600；version、tombstone 和
      ciphertext 一起落盘，relay 重启/升级后 version 不能回退；磁盘损坏/无法解析 fail-closed，
      不能当作空值让旧版本覆盖；部署需要 durable volume（如 `RELAY_KV_DIR` 或
      `RELAY_VAULT_DIR/kv`）。若 relay 多实例/容器无持久磁盘，需要共享存储或明确单实例权威；
      磁盘丢失时不能自动把 version 归零接受任意旧 App 写入，应从备份/App 最高 version 恢复或
      进入需要显式重置的降级状态。
  - **每个 App 是本地副本**：
    - App 启动/登录先从本地 replica 读（不发 server 请求）；后台按需从 relay 拉取/校验
      签名并解密更新本地 replica；本地持久化加密缓存，内存中才解密；
    - 写入先本地乐观落盘并记 pending mutation；在线时带当前 version PUT relay，成功后更新
      本地 version；离线时排队，恢复后 flush；
    - 409/version mismatch 时取当前密文，按 feature 的 merge/conflict 策略重试或提示；
      tombstone/删除同样按 version 同步到其它 App；
    - 新 App 登录后通过账户密钥读取对应 relay `/kv/:vaultId/:key` 即恢复连接，不依赖 server
      settings；
  - **扩展性原则**：GitHub/Bitbucket 各自一个 document（例如 logical key
    `git-provider.github` / `git-provider.bitbucket`），未来 SSH signer、memory 等加密功能各自
    独立 doc key；每 doc 独立 version/CAS、按需加载/传输，不互相阻塞或膨胀单一大对象。
  - **多副本职责**：
    - Relay：document version 的权威 CAS 存储（持久化、account proof、ETag/304、重启不退版）；
    - 每个 App：本地持久化副本按 `(vaultId,key)` 分账户存储 + pending mutation；账户切换/登出
      不能串读另一个账户的副本；离线可读写，恢复后向 relay 同步；新 App 登录后即可从本地/relay
      恢复；
    - Server 通道（可选副本）：Relay 写入成功后，App 异步把同一账号签名/加密 envelope 镜像到
      server `/v1/kv`（按当前 server 账户隔离，key 包含 vaultId+opaque key，值为密文 envelope）；
      server online 时也可按该副本刷新本地，但比较内部 document version 防止旧副本覆盖新版本；
      `kv-batch-update` 仅作为刷新提示。
      server 不在线、KV 不可用或老 server 不支持时，不影响 Relay/App 正常工作；v1 **不把 server
      KV 当作可独立写入的副本**（避免双权威 split-brain）；relay 不可达时写入留在 App pending
      queue，恢复后再发 relay，随后镜像 server。
  - `Settings`/`profiles` 继续保留现有用途；**新增加密功能不进入 `Account.settings`；server KV
    仅作为可选副本，不是依赖**。
  - **Relay 定位说明（App 副本为主，Relay 做协调/追赶）**：完整状态始终在每个 App 本地副本，
    Relay KV 不是唯一来源；它主要承担在线通知 + 离线设备下次上线的 catch-up。若未来要改成
    纯无状态 hub（只转发、不存 KV），必须补齐：按账户认证的 App peer sync/active-roster、
    重连 digest/version anti-entropy、CRDT/逻辑时钟/tombstone 冲突合并，并接受“没有其他 App
    在线且 server 副本缺失时无法恢复新设备”。当前 provider document 很小、写入低频，保留
    Relay KV 持久化作为 catch-up 更简单可靠；App 本地副本仍可完全离线读写。

## 4. 实施顺序（App-first）

### Phase 0 — API contract spike（App 代码前验证）
- GitHub：注册/配置可 Device Flow 的 OAuth App；用真实 token 验证 scopes、`/user/keys`
  list/create/delete、422 重复 key、deploy key 权限。
- Bitbucket：用 Atlassian API token + scopes 验证 Basic/Bearer、`GET /2.0/user`（或 workspace
   discovery）、`/2.0/users/{id}/ssh-keys` CRUD、repo deploy-keys 权限与 token 过期。
- 产出：固定 fixture/错误映射，明确每个 provider 的 `add/list/delete` 最小 scope。

### Phase 1 — App connection framework + Relay document store + UI
- 新增 App 内的 Git provider connections 模块（替代现有 server GitHub profile 连接作为新入口）：
  - `sources/sync/gitProviders/` 或 `sources/providers/`：connect/cancel/refresh/list/revoke；
  - 通用 App 侧加密 document replica store（本地副本 + pending mutation + relay sync +
    optional server KV mirror）；连接状态和 token 写入独立 document（GitHub/Bitbucket 各一 doc），
    本地 Keychain 只做短期缓存；
  - Settings 新分组 “Git providers”：GitHub / Bitbucket 状态、账号、连接/断开、重新授权；
  - 现有 `apiGithub.ts` 的 server OAuth connect 路径从 Settings 新连接入口移除，旧 server 接口
    保留兼容但不再被 App 使用；`profile.github` 旧数据只读保留，不依赖它做 key 管理。
- GitHub Device Flow UI：显示/复制 `user_code`、打开 verification URL、轮询、超时/拒绝/过期错误；
  连接成功后写 `git-provider.github` document，其它 App 通过 relay document sync/nudge 收到
  状态/token。
- Bitbucket API token UI：email + token 输入（token 不显示、不进日志）、scope 说明/帮助链接、
  校验失败明确提示（缺 scope、过期、账号不匹配）；同样写入 `git-provider.bitbucket` document
  跨 App 同步。
- 加密存储：新增通用 encrypted document store（Relay `/kv/:vaultId/:key` 权威密文 + App
  本地 replica + 可选 server KV 镜像），每 feature 一个 opaque key、内部 schemaVersion；
  建立 relay KV route/CAS/hub nudge，并接本地副本与离线 pending flush；不把新字段塞进
  `Account.settings`。

### Phase 2 — App 管理 SSH public keys
- 通用 `GitProviderSshKeyService` 接口：`listKeys`、`addKey`、`deleteKey`、`verifyKey`。
- 先实现 **账户级 user SSH keys**（GitHub `/user/keys`，Bitbucket `/2.0/users/{id}/ssh-keys`）：
  - 手动粘贴/导入公开 key → fingerprint 计算 → 添加 → 保存 remoteKeyId；
  - 列表显示 label、fingerprint、provider、创建时间、managed 标记；
  - 删除只允许删 App 管理/用户确认的 key；
  - 处理 422/已存在、权限不足、token 过期、scope 不足；
  - 不把 private key 上传；只发送 public key（为后续 device key 登记做准备）。
- 可选：repo-scoped deploy keys（GitHub repo keys / Bitbucket deploy-keys）作为 Phase 2b，
  需选 workspace/repo、明确 repo admin 权限；优先作为 least-privilege 模式。

### Phase 3 — 与设备 key / SSH agent 对接（后续）
- daemon 生成 device-bound SSH key（见 `docs/ssh-agent-app-managed-key.md`）后，把 public key +
  fingerprint + device label 通过已认证通道交给 App；
- App 调 provider API 注册为账户 key 或 repo deploy key，保存 mapping；
- 撤销/轮换时 App 删除 provider key 并通知 daemon 清本地 key；
- 期间 App 离线不影响 daemon 用本机 key 做 Git 签名；App 只负责登记/撤销控制面。

## 5. 待验证清单

### Provider API
- [ ] GitHub Device Flow 是否允许 `admin:public_key`（或足够 `write:public_key` + 删除权限）以及
      删除 key 的确切 scope；`X-OAuth-Scopes` 行为；重复 key 的 422 文案/幂等策略。（待真实 token 实测）
- [ ] Bitbucket Cloud 用 Atlassian API token + scopes 调用 SSH-key 端点的实际认证方式
      （Basic `email:token` vs Bearer）与 `read/write/delete:ssh-key:bitbucket` 是否足够；
      获取当前用户 account id/UUID、workspace/repo 列表的端点。（待真实 token 实测）
- [ ] Bitbucket repo deploy-key 的最小权限/scope、权限错误形状；GitHub deploy key 的单仓库限制。
- [ ] Token 过期/撤销/用户改密码后的失效行为与重新连接流程。

### App 实现与跨 App 同步（Relay KV + local replica）
- [x] relay KV route：`/kv/:vaultId/:key` GET/HEAD/ETag、PUT CAS + account proof、
      DELETE/tombstone；proof 绑定 vaultId+key+version；hub nudge 不带账号/key 标识。
      （`packages/happy-relay/src/kv.test.ts` 覆盖读写/ETag/409/tombstone/重启持久化/隔离/坏 proof；hub nudge 由 relay 广播并由 App 订阅）
- [x] Relay KV 持久化：密文/version/tombstone 原子落盘，relay 重启/升级后 version 不倒退、
      读回一致；文件损坏 fail-closed（`KvStore` temp+rename、0600、损坏抛错）。
- [ ] 部署 durable volume、单实例/共享存储约束及磁盘丢失恢复策略：代码默认 `RELAY_KV_DIR=/opt/happy-relay/kv`；
      2026-12-19 线上已验证 `/kv` 路由与 proof 校验在线（合法 proof 读不存在 key 返回 `404 no-key`），durable volume 与磁盘丢失恢复策略仍需确认。
- [x] 多账户隔离：账户 A 无法读写/删除/枚举账户 B 的 `(vaultId,key)`（即使猜到路径）；
      vaultId 必须由 accountPublicKey 校验；App 本地 replica 按 `(vaultId, opaqueKey)` 分开存储，
      切换账户立即清空内存视图（`accountDocuments.test.ts` 验证跨账户隔离）。
- [ ] Server KV 可选镜像（尚未实现，v1 不依赖）。
- [x] App 本地 replica：启动先用本地副本、后台从 relay 校验签名/解密更新；断网写入 pending
      mutation，恢复后 flush；409 conflict merge/retry；删除/tombstone（`accountDocuments.test.ts`
      覆盖本地恢复、离线 pending、409 rebase/merge、tombstone）。
- [ ] 跨 App 真机/双设备联调：App A 连接 GitHub 后 App B（同账号不同设备）从 relay 获取独立 key
      并显示已连接；校验 relay 只见密文、opaque key 不暴露 feature 名称、日志无 token/明文。
      （nudge 订阅、刷新与密文存储已实现并有单测；线上 Relay 已在线，仍待双设备联调）
- [ ] Server 可选副本：relay 写入成功后异步镜像到 `/v1/kv`；server 副本落后时读取只按内部
      document version 比较，不覆盖 relay/App 更新；server 离线/旧版本时 Relay/App 正常工作；
      `kv-batch-update` 仅刷新提示，不触发版本反转。
- [x] 扩展性：GitHub/Bitbucket 各自独立 document key/version/opaque key；通用 `useAccountDocument`
      可直接用于未来加密功能；未知 schema 不会被 UI 当作有效连接读取。
- [ ] iOS/Android/macOS/Tauri 的 Keychain/SecureStore/OS keychain 适配（当前本地副本为加密 envelope
      存 MMKV，plaintext 只在内存；token 输入用 secure-text；未额外写 Keychain 缓存）；web 端边界仍待明确。
- [x] Device Flow 的浏览器跳转、轮询调度、slow_down/过期/拒绝处理（UI 代码已实现）；
- [ ] App 后台/被杀恢复、深链、token 刷新/过期真实联调。
- [x] Token 与 public key 列表的安全存储（只存账户加密文档 envelope、不写日志）、断开连接写入
      `connection: null` 清理 token 与 UI 状态。
- [x] 重复 key、401/403、请求失败与非法 SSH key 的本地化错误文案与重试入口已实现。

### 安全/范围
- [x] 账户级 user key 管理（GitHub `/user/keys`、Bitbucket `/2.0/users/{id}/ssh-keys`）已实现列表/添加/删除
      与 fingerprint 计算；
- [x] 机器详情页按机器勾选 GitHub/Bitbucket 授权已实现（添加/撤销机器派生公钥；`useMachineGitAuthorizations` + `MachineGitAuthorization`，单测 + dev-loop fixture 已验证）；
- [ ] repo deploy key 与 least-privilege 默认策略（首版未做 repo-scoped）。
- [ ] 是否支持多个 provider 账号/workspace（先单账号，后续扩展）；
- [ ] Bitbucket OAuth broker 是否需要作为后续 server 能力（当前不做）；
- [ ] 与后续 SSH agent/device key 的映射、撤销、审计与多设备并发。

## 6. 明确不做（本计划首版）
- 不改 happy-server，不依赖现有 `/v1/connect/github/*` 的 token 或扩展其 scopes；
- 不内嵌 Bitbucket OAuth consumer secret，不把 OAuth token 放到 server；
- 不管理 private key（App 只管理 provider 连接与 public key 注册/撤销）；
- 不做 Bitbucket Server/Data Center，不支持 GitLab（除非后续新增 provider）。
