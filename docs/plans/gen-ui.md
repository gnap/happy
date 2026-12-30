# Gen UI 评估计划

**状态**：待评估（2026-12-30 拆出）。本计划独立于 `happy-harness-agent-parity-plan.md`；在完成价值、架构冲击和耦合关系评估前，不进入 Happy Harness Agent API parity 的盘点或实施范围。

## 背景与拆分原因

Gen UI（Agent 生成的交互式 UI 文档）目前在 Happy Harness / Desktop / App 中已有 v1 实现，但它同时牵涉：

- `happy-wire` Gen UI document schema / renderer；
- Happy Harness 的 `gen_ui` tool、Agent API 事件投影与 direct-chat 消息内嵌；
- artifact 版本/权限/密钥体系与独立 artifact 页面；
- 交互 action 类型及宿主能力：`message`、`copy`、`open`、`secret`、`cluster_secret`、`plugin`、`tool`（及官方后续扩展）；
- Happy Agent secret vault、Happy Cloud cluster secrets、plugin catalog/install/capabilities；
- 多端渲染一致性与降级/禁用边界（App、Desktop、旧 daemon/旧客户端）。

这些内容与当前 Happy Harness Agent API parity 的主线存在明显耦合，因此拆出单独管理，避免与 parity 收口清单混在一起。

## 本轮先评估，不直接实现

### 1. 效果价值

- 哪些用户场景真正需要可交互 Gen UI，而不是纯文本/Markdown/tool card？
- direct-chat 内嵌与 artifact 页面各自的价值边界：
  - direct-chat：轻量消息内交互，主要价值/限制是什么？
  - artifact：持久化文档、版本/共享/权限，是否值得独立承载？
- 哪些 action 有实际价值：
  - `message` / `copy` / plain `https open` 已开放；
  - `secret` / `cluster_secret` / `plugin` / `tool` 各自解决什么问题，是否有更简单的替代方案？
- 成本/收益：实现、维护、安全审查、跨客户端兼容与测试成本。

### 2. 对现有应用架构的冲击

- `happy-wire` Gen UI schema 与版本演进；
- CLI/Agent API/daemon/relay 的 Gen UI 事件与 tool result 投影；
- App Happy Harness renderer（`HappyHarnessGenUi`、adapter、presentation 层）及其他客户端（Desktop/iOS/Web）的一致性；
- artifact 系统：版本目录、权限、加密 key 生命周期、更新与密钥重加密；
- 宿主能力层：secret vault、cluster secrets、plugin catalog/install、action result 回传；
- 安全边界：模型生成内容触发 UI action 的权限模型、直接聊天 vs artifact 的信任差异；
- 性能/体积：Gen UI 文档解析、渲染、嵌套/循环保护、消息缓存与旧客户端 fallback。

### 3. 相互之间的耦合关系

需要画出并确认以下依赖方向，再决定是否拆分/抽象：

- Gen UI renderer ↔ Happy Harness direct-chat transcript；
- Gen UI renderer ↔ artifact 页面/版本模型；
- `gen_ui` tool ↔ provider runtime / Agent API event producer；
- `secret` action ↔ Happy Agent secret vault（`/v0/secrets` / capability）；
- `cluster_secret` action ↔ Happy Cloud cluster secrets 与账户/集群权限；
- `plugin` action ↔ plugin capability/catalog/install API；
- App 与 Desktop 对 action 支持程度的差异（同一文档在不同客户端的 disabled/降级行为）；
- 与旧 daemon / 旧 App 的兼容策略。

## 当前已知边界（仅作为评估输入，不是本计划实施项）

- direct-chat 消息内嵌当前只开放 `message`、`copy`、plain `https open`；`secret`、`cluster_secret`、`plugin`、`tool`、未知动作保持禁用并标记 disabled。
- artifact 级 secret action 依赖 `capabilities.artifactSecretActions` 与 artifact 版本/action 路由；cluster secret 依赖 cluster-only `/v0/cluster/secrets`；plugin 依赖 `capabilities.plugins` 与 catalog/install API。
- 当前本地 daemon/server 没有上述 `/v0/secrets`、`/v0/cluster/secrets`、`/v0/plugins`、`/v0/artifacts` 版本目录等能力面；部分能力属于 Happy Cloud 强绑定范围。
- 现有 parity plan 中已完成 v1 的 Gen UI 渲染/合法 action 边界继续保留，不在本次拆出后回退。

## 评估产出

评估完成后产出：

1. Gen UI 独立范围与明确不做清单；
2. 效果价值/优先级排序；
3. 架构冲击与迁移/兼容方案；
4. 耦合关系图与拆分边界（renderer / artifact / host capabilities）；
5. 分阶段实施计划与验收标准（含安全与多端测试）。
