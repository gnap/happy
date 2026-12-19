# App-managed SSH key + SSH agent signing — research

状态：调研与可行性评估（2026-12-18）；已落地第一阶段设备 key + 本地 SSH agent：
- App 与 CLI 从机器 `machineKey` 通过 HMAC-SHA256(`happy-machine-ssh-key-v1\n`) 确定性派生
  固定 Ed25519 key；公钥为标准 OpenSSH `ssh-ed25519 <base64> <固定 hostname>`（App 侧
  `sources/sync/gitProviders/machineKeys.ts`，CLI 侧 `src/sshAgent/identity.ts`）。
- App 的 Git Providers → SSH Keys 页面可按机器添加/删除该公钥到 GitHub/Bitbucket；机器详情页（`/machine/[id]`）提供 GitHub/Bitbucket 两个授权开关。
- CLI daemon 启动本机用户专属 agent socket `$HAPPY_HOME_DIR/ssh-agent.sock`，实现
  `REQUEST_IDENTITIES` / `SIGN_REQUEST`；会话只注入 `SSH_AUTH_SOCK`，sandbox 只放行该 socket；
  同时写出 `$HAPPY_HOME_DIR/ssh-agent.pub`（固定 hostname comment 的标准公钥文件）。不注入
  `GIT_SSH_COMMAND` 或 ssh wrapper：会话内按 OpenSSH 正常顺位优先使用 agent key，传统 key/配置
  继续兼容；会话外不注入环境变量，完全保持原有配置。真实 `ssh-add -L`、`ssh-keygen -Y sign`
  与 GitHub SSH 客户端探测已通过。
目标：把目前分散在设备/会话上的免 passphrase SSH 私钥收敛到 App 管理，让不同机器、
不同 harness 的会话通过类似 SSH agent forwarding 的机制请求签名，而不是持有私钥文件。

## 1. 结论先行

**技术上可行，SSH agent 协议部分并不复杂；真正的工作在 App 侧密钥保管、远程签名通道、
授权/防滥用以及离线可用性。**

建议走两段式：

1. **先做软件密钥的 App vault + daemon SSH agent proxy**：App 持有加密的 OpenSSH 私钥
   （passphrase 由 Keychain/SecureStore/生物识别解锁；私钥永不离开 App），daemon 在每台机器
   暴露本地 `SSH_AUTH_SOCK`，把 `SSH_AGENTC_SIGN_REQUEST` 通过 Happy 通道转给 App 签名。
2. **再评估硬件密钥**：iOS Secure Enclave / Android Keystore 只能直接生成非导出的 EC P-256
   （OpenSSH `ecdsa-sha2-nistp256` 可用），不能导入现有 Ed25519/RSA 密钥。它适合新建 key，
   不适合先直接替代已有 key；软件加密 key 更适合第一版兼容。

## 2. 现有仓库里的相关拼图

- 当前 CLI/App 还没有内置 SSH agent、私钥托管或代理签名实现；sandbox 默认把 `~/.ssh`
  列为 `denyReadPaths`（`packages/happy-cli/src/sandbox/config.ts`、`commands/sandbox.ts`）。
- App 已有 `expo-secure-store` 作为登录凭据存储（`sources/auth/tokenStorage.ts`）；桌面端有
  OS keychain 相关基础（`happyAgentClusterSecret...`、Electron keychain 处理）。
- macOS daemon/sidecar 已有 `keychain` 能力位与登录会话边界
  （`packages/happy-cli/src/daemon/sidecar.ts`、`sidecarHub.ts`），但当前 sidecar keychain
  capability 是占位 `unknown`，尚未实现具体 keychain 操作。
- Happy Cloud 的 Secrets 目录已有 `ssh_key` 类型（hosts + privateKey + 可选 passphrase），
  UI 文案明确写着：**“The cluster signs, so the key never reaches an agent’s machine.”**
  这说明“密钥不落到执行机器、由远端 signer 签名”的产品方向已经存在；本调研讨论的是把
  signer 放在 **App**（用户设备）而不是 Cloud，或做成可替换的 signer provider。
- 会话进程由 daemon 统一 spawn 并接收 env（`daemon/run.ts`），因此可以在 spawn 时注入
  `SSH_AUTH_SOCK` / `GIT_SSH_COMMAND`，无需逐个改造 Claude Code、Codex、Happy Harness、
  Antigravity；只要它们调用 `ssh`/`git`，都会走同一个本地 agent 协议。
- 暂无需要引入的现成 SSH 依赖；SSH agent 协议（`draft-miller-ssh-agent`）是简单的长度前缀
  二进制消息，可以在 Node/Bun/App 侧自行实现并用真实 `ssh-add`/`git` 验证。

## 3. 可行架构

### 3.1 角色拆分

```text
[Agent harness / git / ssh]
        │  SSH_AUTH_SOCK（本机 Unix socket，标准 ssh-agent 协议）
        ▼
[Happy daemon / per-session ssh-agent proxy]
        │  认证过的 Happy 通道（LAN / relay；自定义 sign RPC，不是 raw SSH agent over WAN）
        ▼
[App key vault + signer]
        │  私钥只在这里；Keychain / SecureStore / 生物识别 / passphrase
        └─ 返回 SSH signature blob
```

### 3.2 Daemon 侧：本地 SSH agent proxy

- 在 daemon 启动时为会话创建本机 Unix socket（例如
  `$HAPPY_HOME_DIR/ssh-agent/<sessionTag>.sock`，0600；或按机器共享 socket + peer 认证，
  但 per-session 隔离更简单）。
- 实现 SSH agent 协议最小集合：
  - `SSH_AGENTC_REQUEST_IDENTITIES` → 返回仅公钥列表（key blob + comment）；
  - `SSH_AGENTC_SIGN_REQUEST` → 校验 key、flags，转发给 App 请求签名，返回 `signature blob`；
  - 可扩展 `EXTENSION` / constraints / session-bind（取决于客户端支持）；
  - 其余消息返回 failure/空列表，不暴露无关 agent 状态。
- 子进程 spawn 时注入 `SSH_AUTH_SOCK`；sandbox 配置允许该 Unix socket 路径（当前
  `allowUnixSockets: []` 需要加入），同时继续 deny `~/.ssh`，确保没有私钥文件落到会话环境。
- 用 `GIT_SSH_COMMAND` 或 ssh config 最小化身份选择：`IdentityAgent=$SSH_AUTH_SOCK` +
  `IdentitiesOnly=yes`，并可在 wrapper 中记录目标 host / 限制 Git 允许的 remote host。
- 若 Linux/macOS 的 ssh 客户端要求 agent socket 在特定路径/权限，按 platform 做路径与
  peer credential 校验；socket 生命周期跟随会话/daemon，进程退出可清理旧 socket。

### 3.3 App 侧：密钥 vault 与远程签名器

- **密钥存储**：
  - 导入 OpenSSH private key（Ed25519 / RSA / ECDSA；首版至少 Ed25519 + RSA 兼容现有 Git host）；
  - 私钥用 passphrase 加密存储（或 App 自定义密钥包裹），passphrase 存入 Keychain /
    SecureStore；支持 biometric/device-passcode 解锁；默认不导出私钥；
  - 只向 daemon/账户发布公钥指纹和公钥 blob；App 提供锁/解锁、过期、多个 key、打开 host
    allowlist 的元数据。
- **远程签名协议**：
  - App 注册为账户/机器的 trusted signer（可用现有账户/设备认证），daemon 发起
    `sign(keyFingerprint, sessionId/machineId, keyBlob, data, flags, context)` RPC；
  - App 校验请求来自已授权 daemon/session、未过期、未重复，按策略解锁/请求生物识别/审批，
    用私钥对 `data` 签名，返回 SSH signature blob；
  - 通道使用现有 relay/LAN（或未来 v0 通道），但**不是把 SSH agent socket 暴露到公网**；
    sign RPC 有认证、nonce、超时、审计日志；私钥/passphrase 从不上通道。
- **解锁/审批策略**：
  - 首次/每个会话：App 显示“某机器/某会话/某项目请求使用 SSH key”，用户 biometric/passphrase
    确认；
  - 可提供一个短时 lease（例如 N 分钟或本会话/turn 内有效），避免 git pull/push 每次弹窗；
  - App 锁屏/后台/离线时明确失败并给 CLI 可读错误；是否允许缓存签发由策略决定，不默认静默放行；
  - 记录签名事件（fingerprint、sessionId、时间、如可得的目标 host/remote），不记录私钥/passphrase。
- **硬件密钥演进**：
  - Secure Enclave / Android Keystore 生成非导出 EC P-256 key，公钥导出为 OpenSSH
    `ecdsa-sha2-nistp256`；签名由硬件完成；
  - 限制：不能导入现有 Ed25519/RSA key；部分 Git 托管/旧 ssh 客户端对 ECDSA 支持需验证；
    可作为“新建高安全 key”选项，不阻塞第一版软件 vault。

## 4. 如何解决免 passphrase 私钥的问题

- 每个 daemon/设备不再需要长期保存私钥文件：只需要 App 公钥和签名的本地代理能力；
- App 是唯一持有私钥的地方，可用 Keychain/生物识别/passphrase 管理，支持集中撤销/轮换；
- Harness 无感知：`git`/`ssh` 通过 `SSH_AUTH_SOCK` 正常认证，Claude Code、Codex、Happy Harness、
  Antigravity 都复用同一代理，不需要为每个 harness 单独存 key 或写配置；
- 对现有免 passphrase key 的迁移路径：App 中生成/导入新 key → 把新公钥加到 Git host 部署 key/
  账户 → 切换 daemon 注入新 agent proxy → 确认所有会话可用后删除旧免 passphrase 私钥。

## 5. 安全与防滥用要点

1. **Agent forwarding 本身权限很宽**：OpenSSH agent 协议没有天然的目标 host 参数（更新版
   有 `session-bind@openssh.com`，依赖客户端支持）。拿到 `SSH_AUTH_SOCK` 的进程可能请求任意签名。
   因此：
   - 建议为 Git 使用专用 SSH key，不和通用交互式 SSH 混用；
   - 代理只给 Git/允许的 SSH 客户端暴露，`GIT_SSH_COMMAND` wrapper 限制目标 remote host/命令；
   - App 端可要求确认或短时 lease，记录 session/目标；不要把通用 agent socket 暴露给远端不受信进程；
   - 更高阶可考虑为每次会话签发短生命周期 SSH certificate（后续项，先不做）。
2. **App 侧密钥保护**：加密 at-rest、Keychain access control/biometric、内存中尽量减少明文
   生命周期、锁屏/后台锁定、禁止日志/剪贴板/导出泄漏。
3. **通道安全**：daemon↔App 的签名请求要认证（account/machine/session 身份）、防重放
   （nonce/expiry/单次）、TLS/现有 relay 保护；签名响应只含签名，不含私钥。
4. **沙箱边界**：继续 deny `~/.ssh`；只 allow 一个受控 Unix socket；避免 session 之间互用
   socket（per-session socket 或 peer credential + session claim）。
5. **撤销/轮换**：App 删除 key/解绑设备后 daemon 不再接受该 signer；Git host 侧移除公钥；
   旧会话可能仍持有 socket，需在 daemon 侧同步拒绝。
6. **离线可用性**：App 不可达时签名失败是安全默认；若业务需要离线 Git，需要显式策略（如
   设备本地临时授权/硬件 key）而不能回退到免 passphrase 私钥。

## 6. 主要风险与限制

- **iOS 后台限制**：App 被挂起/杀死时无法签名；需要 App 在线且解锁，或推送唤醒/用户打开
  App；SSH 握手有超时，不能无限等待。
- **延迟**：每个 SSH handshake 可能需要一次网络 roundtrip + 生物识别；短时 lease 可减少
  频繁确认，但不等于取消安全边界。
- **agent 授权粒度**：不解析 SSH 客户端目标 host，代理层只能做粗粒度限制；需要 wrapper/
  session-bind 或限制专用 Git key 来弥补。
- **硬件 key 类型**：Secure Enclave 仅 P-256；现有 Ed25519/RSA key 不可导入，需要新建并
  在 Git host 重新授权。
- **多 App/多设备**：需决定密钥是否只在单一 signer（主设备），还是通过 E2E 备份/多设备
  授权；避免多设备各自持有不同 key 造成体验分裂。
- **Non-goal**：不让 daemon/远程机器持有明文私钥；不把 SSH agent 协议直接暴露在公网；
  不把此功能做成某单个 harness 的私有能力。

## 7. 待验证/调研清单

- [ ] 用真实 OpenSSH 客户端验证：`ssh-add -L`、`git ls-remote`、`git fetch`、`git push`
      经过本机 proxy + 远程 App signer 的 Ed25519/RSA 签名与 flags。
- [ ] 确认 App 各平台安全存储：iOS Keychain/SecureStore + biometric、Android Keystore、
      macOS Keychain、Tauri/desktop keychain；Web 端不作为私钥 signer 的边界。
- [ ] 确认 Secure Enclave / Android Keystore 生成 EC P-256 key 的 SSH public key/signature
      编码，及 GitHub/GitLab 兼容性。
- [ ] 验证 Happy 通道承载 sign RPC 的延迟、断线/超时、重试幂等、离线提示；App 后台/锁屏行为。
- [ ] 验证 sandbox `allowUnixSockets` 与 per-session socket 权限，确保 `~/.ssh` 继续被 deny。
- [ ] 验证 Git 目标 host allowlist / `GIT_SSH_COMMAND` wrapper 对 `git@host:path` 与
      `ssh://` 两种 remote 形式都生效。
- [ ] 与现有 Happy Cloud `ssh_key` Secret（cluster signer）比较：是否可以统一 `SSHSigner`
      provider 接口，App signer 作为其中一种实现。
- [ ] 定义 passphrase 丢失/重装 App/换手机/多设备授权与撤销流程。
- [ ] 明确 lease 时长、是否允许 silent sign、审计记录字段和隐私边界。

## 8. 离线可用性（约束更新：Git 服务端不可控，SSH CA 不可行）

**重要约束：我们对 Git 服务端不可控，不能要求 GitHub/GitLab 或用户已有的 SSH host 配置
`TrustedUserCAKeys` 或接受自定义 SSH CA。** 因此“App 持有 CA、签发短期 SSH certificate”
这条离线方案不成立，不能作为主方案。

这也给出一个基本事实：如果 Git 服务端只接受**预先登记在账户/仓库上的普通 SSH public key**，
而设备在离线时仍要完成 SSH 认证，那么设备必须持有某种可签名的本地私钥能力，或者始终有一个
在线的 signer。**不可能同时满足**“长期私钥只存在 App”+“App 离线时设备仍能独立 SSH”+
“Git 服务端只信任普通注册公钥”三者。必须接受一个最小化的离线委托，而不是把同一把长期
免 passphrase 私钥复制到所有设备。

### 8.1 推荐：每台设备在 OS 安全存储中生成设备 key，App 做登记/授权/撤销控制面

对 GitHub/GitLab 这类只能登记普通 public key 的平台，推荐把离线能力放到**设备绑定 key**，
把 App 放在**控制面**而不是每次签名的数据面：

```text
App（控制面，偶然在线）
  │ 通过 Git host API（或一次性人工确认）登记/轮换/移除 public key
  ▼
每台机器/daemon：device-bound key（OS Keychain/Keystore/TPM/Secure Enclave）
  │ 本机 happy-ssh-agent Unix socket，直接签名，不需要 App 在线
  ▼
git / ssh ── SSH_AUTH_SOCK ──> Git host（只看到普通注册公钥）
```

- **每台机器生成独立 key**，默认不导出私钥：
  - macOS/iOS 优先 Secure Enclave（P-256），不可用则 OS Keychain 保护的加密 key；
  - Linux 优先 TPM/secret service/keyring，headless 无硬件时使用受系统凭据保护的加密 key 或
    启动时显式解锁；
  - 不回退为 `~/.ssh` 中的无 passphrase 明文文件；sandbox 继续 `denyReadPaths: ~/.ssh`，
    只 allow 本机 agent Unix socket。
- **App 控制面**（App 可离线后恢复，不阻塞日常 Git）：
  - 生成/导入设备公钥（只上传公钥），通过 GitHub/GitLab API 登记到账号或仓库 deploy key；
    API 不可用/无足够 scope 时，App 展示 public key + fingerprint，引导用户一次性添加；
  - 保存机器、key 指纹、用途（Git/SSH/仓库范围）、创建时间、最后使用与撤销状态；
  - 撤销/轮换：App 调 Git host API 删除公钥并清理本机 key；无法 API 时生成明确的人工撤销步骤；
  - 在 Git 侧每台设备是一把独立 key，可单独撤销；不是所有设备共享一把长期 key。
- **离线行为**：`git ls-remote/fetch/push` 直接由本机 `happy-ssh-agent` 用设备 key 签名；
  App 离线、手机锁屏、网络断开都不影响 Git。首次登记/轮换/撤销需要 App 在线（或用户手工操作）。
- **signing agent**：daemon/session 暴露本机 `SSH_AUTH_SOCK`，只加载该设备的 Git key；
  `GIT_SSH_COMMAND`/ssh config 使用 `IdentityAgent`、可选限制 remote host；会话进程永远拿不到
  私钥文件，只拿到 agent socket。

这个方案的安全性相对现状的改善：
- 私钥不再是无 passphrase 的共享文件；每台机器一个受 OS 保护的 key，可独立撤销；
- 私钥不进入 session env、不落在 `~/.ssh`、sandbox 无法读取；
- App 统一管理授权对象和生命周期（登记、轮换、撤销、审计），离线时以设备本地 key 工作。

限制：
- 每台设备有一把长期设备 key（即使受 OS 保护），不是“私钥只在 App”。这是 Git 服务端不可控
  前提下的离线代价。
- 需要 Git provider API 才能让 App 自动登记/撤销；无 API 时必须人工操作。
- 无 OS 安全存储/无 TPM 的 headless 机器需要加密 key + 解锁策略，安全性弱于硬件 key。

### 8.2 App-only 私钥 + 离线的替代方案（按优先级）

1. **常开桌面/本机 signer replica**
   - 如果必须保持同一把 App-held key 且要离线可用，可让常开的 Happy Desktop/Tauri/sidecar
     作为 signer，私钥存在桌面 OS keychain；daemon 在手机离线时找本机/局域网桌面 signer。
   - 适用于有常开 Mac/桌面的场景，不解决完全没有在线 signer 的纯 headless 集群。

2. **加密离线 lease（不推荐默认）**
   - App 在线时把 key 以设备安全模块/OS keystore 包裹并设 TTL 交给设备；离线时设备解封使用。
   - 风险：解封后设备/root 可提取使用或忽略时间限制；TTL 只是策略而非硬件强制；一旦下发就
     很难保证到期销毁。只有在“无法接受每设备 key 登记”或“没有常开 signer”时才作为例外，
     需要明确告知风险与撤销方案。

3. **严格在线模式**
   - App 持有 key，daemon 每次签名找 App；App 离线即失败。安全最高但不满足离线要求，
     只适合交互式、低频高敏感操作，不作为 Git 主路径。

4. **Git HTTPS token/credential 替代**（若只需要 Git，不限定 SSH）
   - 可由 App 签发短期/按仓库 scope 的 Git token 或 deploy token，设备离线时仍依赖本地缓存
     的 token；它同样需要本地可撤销凭据，不能绕过“离线必须有本地能力”的事实；可作为某些
     provider 不支持 SSH key API 时的补充，但不在本 SSH 方案主路径。

### 8.3 明确不采用

- 用 SSH CA / `TrustedUserCAKeys`：Git 服务端不可控，已否决；
- 把长期免 passphrase 私钥复制到每台设备/所有会话作为 fallback；
- 依赖 iOS 后台长期签名（系统会挂起 App；锁屏/biometric key 不能后台静默使用）；
- 预签名/缓存可重放的 SSH auth token（SSH 认证绑定 session，不能预签复用）。

### 8.4 Offline 方案对比（在 Git 服务端不可控前提下）

| 方案 | 离线可用 | 长期私钥位置 | 是否需改 Git 服务端 | 主要代价 |
| --- | --- | --- | --- | --- |
| App 在线签名（严格模式） | ❌ | App | 否 | App 离线即失败 |
| **每设备 OS-keystore key + App 登记/撤销** | ✅ | 每台设备 OS 安全存储 | 否（普通公钥登记） | 每设备一把 key；需 provider API/人工登记 |
| 桌面/本机常开 signer replica | ✅（有在线 signer 时） | App/桌面 OS keychain | 否 | 需常开主机；多端同步/撤销 |
| 加密离线 lease / 复制 key | ✅（TTL） | 设备 + App | 否 | 密钥落到设备且可被提取，不推荐默认 |
| SSH CA / certificate | ✅（TTL） | CA 在 App | 是（TrustedUserCAKeys） | **不可行（服务端不可控）** |

### 8.5 需要先验证的离线关键点

- [ ] GitHub.com 个人账号/deploy key、GitLab.com 及自有 Git host 的 **public key API**：
      需要哪些 OAuth/app scope，能否由 App 自动登记/轮换/删除设备公钥；无 API 时给出人工流程。
- [ ] 每设备 key 在 macOS/Linux 的生成与存储：Secure Enclave/TPM/OS Keychain/Keyring；
      无硬件/headless 机器的加密 key 解锁策略；确认不回退到明文 `~/.ssh` 文件。
- [ ] 各平台硬件/OS key 能否通过本地 `ssh-agent` 协议签名（OpenSSH key 类型 P-256/Ed25519/RSA
      兼容性；GitHub/GitLab 是否接受对应 ECDSA key）。
- [ ] daemon 注入 `SSH_AUTH_SOCK` + sandbox `allowUnixSockets` 后，会话仍无法读 `~/.ssh`，
      且只暴露该设备的 Git key。
- [ ] Git provider 对用户 key 数量/命名/scope 的限制（per-repo deploy key vs account key；
      多设备 key 管理/撤销审计）。
- [ ] 断网、App 后台/锁屏/退出时 `git ls-remote`、`fetch`、`push` 的行为；首次登记/轮换后
      旧 key 的撤销时机。
- [ ] 桌面/常开 signer replica 的密钥同步、设备解绑及 fallback 顺序（若采用）。
- [ ] 从现有免 passphrase 私钥迁移：设备生成新 key → App 登记到 Git host → 确认所有会话
      通过设备 agent 成功 → 从 Git host 移除旧免 passphrase key 并清理设备文件。

### 8.6 Public-key 管理 API 调研（GitHub / Bitbucket Cloud）

- **GitHub**
  - 用户级 SSH key：`GET/POST /user/keys`，`GET/DELETE /user/keys/{key_id}`；
    classic token 需要 `read:public_key` / `write:public_key` / `admin:public_key`，
    fine-grained/GitHub App user token 需要 “Git SSH keys” 写权限；installation token
    不能调用 `/user/keys`。
  - 仓库级 deploy key：`GET/POST /repos/{owner}/{repo}/keys`，
    `GET/PATCH/DELETE /repos/{owner}/{repo}/keys/{key_id}`；需要 repo admin 权限；
    key 用于单个仓库，不能随手复用到多个仓库。
  - 注意：同一公钥可能已在账户/其他仓库使用时返回 422 / “key has already been taken”。
- **Atlassian Bitbucket Cloud**
  - 用户级 SSH key：`GET/POST /2.0/users/{selected_user}/ssh-keys`，
    `GET/PUT/DELETE /2.0/users/{selected_user}/ssh-keys/{key_id}`；
    用户标识用 Atlassian Account ID 或 UUID（`{...}`）。
    scopes：`account` / `account:write`，或 API token 的
    `read:ssh-key:bitbucket` / `write:ssh-key:bitbucket` / `delete:ssh-key:bitbucket`；
    PUT 只能改 label/comment，key 本身需删除重加。
  - 仓库级 deploy/access key：`GET/POST /2.0/repositories/{workspace}/{repo_slug}/deploy-keys`，
    `GET/PUT/DELETE /2.0/repositories/{workspace}/{repo_slug}/deploy-keys/{key_id}`；
    需要 repo admin 权限；项目级还有
    `/2.0/workspaces/{workspace}/projects/{project_key}/deploy-keys`。
  - Bitbucket Server / Data Center 使用另一套 REST（如 `/rest/ssh/1.0/keys`、
    `/rest/keys/1.0/...`），不能和 Cloud 混用。
- **结论**：GitHub 和 Bitbucket Cloud 都可以由 App 控制面自动登记/轮换/撤销设备公钥；
  但 OAuth/App 权限、用户 key vs deploy key 的范围、以及已有公钥的唯一性限制必须在实现前
  逐项验证。
