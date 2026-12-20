# dsh-superagent 优化路线图：设计说明与实施计划

| 项目 | 内容 |
| --- | --- |
| 文档类型 | 总体规划 / 设计说明（Roadmap Design） |
| 版本 | v3（根据第二轮独立复审 N1–N15 修订） |
| 状态 | 草案，待复审 |
| 日期 | 2026-12-20 |
| 输入 | [BACKLOG.md](../../../BACKLOG.md) 的 15 项待优化问题 |
| 适用代码 | 当前 `dsh-superagent` 原型（DSH dev 依赖 `0.3.0-rc.4`，peer 依赖 `^0.3.0-rc.4`，schema 11） |
| 后续文档 | 每个切片进入实施前，另写 `docs/superpowers/plans/` 下的任务级实施计划 |

**修订记录**
- v1：初始路线图。
- v2：根据第一轮独立评审 R1–R6、Y1–Y6 修订，补齐基线、决策登记、切片拆分、验收护栏与覆盖矩阵。
- v3：根据第二轮独立复审 N1–N15 修订：解除决策门自指/循环（D14/D15/D19/D21 等）；明确 D4/D5 的 DSH 实际能力与可用 fallback；拆分 15.1a/15.1b、12.1a1/12.1a2、S-2a/b、S-7a/b；新增 D23–D26 与设计契约产物；修正验收护栏、依赖图/关键路径、事实基线与估算。

## 1. 背景与目标

`BACKLOG.md` 记录了 15 项待完善能力，覆盖长期运行上下文治理、多项目隔离、自然语言入口、GitHub 可靠性、安全、Worker 生命周期、资源与可观测性、自愈、非代码领域、部署运维、测试、界面误选防护、Session 查看入口和通知打扰控制。

这些条目不是 15 个可任意排序的独立需求：当前代码以“单部署、单 `stateDir`、单 SQLite、单 `masterId`、单 GitHub 仓库”为前提（`src/app/runtime.ts`、`src/deployment.ts`、`src/app/sessions.ts`），多项能力共享这一前提，也存在跨条目的机制复用（指标、迁移、测试、Workspace、上下文投影）。

本路线图的目标：

1. 明确各条目的依赖关系、关键路径和可并行工作。
2. 把大条目拆成可独立交付、可独立验证的切片，减少一次性大改的风险。
3. 标出必须先完成的架构决策、Spike 与上游能力确认，避免返工。
4. 给出分阶段顺序、可度量验收口径和持续回归策略。
5. 作为后续逐切片编写任务级实施计划的母文档。

## 2. 范围与非目标

### 2.1 范围

- 覆盖 `BACKLOG.md` 全部 15 项，并给出每项的切片、依赖、建议阶段与验收标准。
- 给出跨条目的基础层拆分：Workspace 基座、Host 调度、指标基础、迁移框架、备份边界、测试设施、安全基础。
- 给出决策登记表（D1–D26）、Phase 0A Spike 与设计契约产物清单、阶段准出条件。

### 2.2 非目标（本期明确不做，除非另有 ADR）

- **跨 Workspace 协作与共享知识（A2A）**：默认禁止 Workspace 间上下文和授权泄漏；跨 Workspace 共享/协作留待后续显式设计。
- **GitHub Enterprise Server**：当前部署文档明确不支持；如需要，单独立项评估。
- **非 DSH Executor**：本期默认 Worker 仍由 DSH Session 驱动；是否支持由 D15 决策，未批准前不作为实现目标。
- **多用户认证/RBAC**：当前管理 HTTP 为 loopback + same-origin + 请求头校验，没有用户模型（`src/app/http.ts`）；默认单操作者本地使用。是否引入多用户认证由 D18 决策，未批准前不实现。
- **默认自动删除含用户改动的目录**：任何清理都不得在未备份/未确认的情况下删除未提交或 untracked 文件。
- **备份加密与异地合规**：由 D11 明确决策；若不实现，必须记录为剩余风险/运维要求，而非默认承诺。

## 3. 约束、基线与设计原则

### 3.1 现有架构约束与术语

- **术语**：本文 **Workspace** 默认指 **Superagent Workspace**（逻辑项目隔离边界）；**DSH Workspace** 指 DSH 的项目/工作区注册（`workspaceRegistry`）。二者不是同一概念，文中涉及 DSH 时显式写“DSH Workspace”。
- **单一状态目录与单库**：`Runtime` 构造时锁住 `machine.stateDir` 并打开 `<stateDir>/orchestrator.sqlite`；第二个进程会被目录锁阻止。`docs/007-architecture.md` 规定一个 SQLite 文件只由 Store 打开，每类状态只有一个写入者。
- **单身份与 ID 派生**：逻辑主 Session 的 `masterId` 来自 `KV.runtime.masterId`，缺失时由 `stateDir` 派生；`ticketId = key('ticket', evaluation.id)`；Worker Session ID 为 `worker-<ticketId>`；GitHub Issue Trigger ID 为 `key('github-issue', String(issue.number))`（不含仓库名）。DSH `SessionId` 是全局 catalog 身份，同一 ID 绑定不同 cwd 会触发 `ApiSessionCwdConflict`。
- **进程级环境**：Setup 通过 `applyEnvironment` 修改 `process.env`（`PATH`、`GIT_CONFIG_GLOBAL` 等），shim 与 gitconfig 固定在单一 `stateDir/worker-bin`、`stateDir/worker-gitconfig`；Setup 变更通过插件级 `restart` 重跑整个插件。DSH 模型驱动的 Worker shell 由 DSH 启动，dsh-superagent 不能直接注入 per-session env。
- **全局事件监听**：`Sessions.install` 与 `DshExecutor.install` 在共享 `ctx` 上监听全局 `agent/*`、`session/event`，并按 Session ID 前缀/是否属于本 store 判断归属。
- **Source 插件模型**：source 插件（`github-watch`、`feishu-watch`）通过 `inject = ['orchestrator']` 向单一 `SourceHost` 注册 kind，并在插件 `apply` 中启动轮询循环；多 Workspace 需要改造宿主协议，不能简单复制多个 `orchestrator` Service。
- **架构依赖方向**：`src/core` 不做 I/O；`src/sources` 不导入 `src/app`；面板只从宿主侧导入类型与白名单纯值（`docs/007-architecture.md`）。
- **持久化迁移**：当前 schema 11，只能自动迁移 schema 10；新版本数据库不能被旧版本打开，回滚依赖升级前备份。
- **运行权限**：当前 Router / Worker preset 均为 `danger-full-access`，以操作者 OS 用户运行。DSH subprocess 的 `scrubbedParentEnv()` 仅从 ambient `process.env` 剥离名称匹配 `KEY/PASSWORD/SECRET/TOKEN` 与 `DSH_*` 的变量；**显式传入的 env 在 scrub 之后合并，不会被剥离**。
- **验证命令**：`pnpm check` 执行 typecheck、全量测试与构建；现有测试和文档一致性测试（`tests/docs.spec.ts`、`tests/class-docs.spec.ts`）必须保持通过。仓库当前没有 `.github` CI 配置。
- **模型可见文本预算**：`tests/model-surface.spec.ts` 限制 orchestrator 系统提示词与工具定义合计 59,000 字符、worker 40,500 字符；新增工具/提示词必须纳入预算。

### 3.2 DSH 与代码现状基线

| 主题 | 现状与证据 | 对计划的影响 |
| --- | --- | --- |
| DSH 版本 | `package.json` devDependencies 固定 `0.3.0-rc.4`，peerDependencies 为 `^0.3.0-rc.4`；`docs/006-deployment.md` 安装示例仍出现旧版本字符串 | 涉及上游升级的切片（13.1b）需同步版本与兼容回归；文档版本漂移纳入 DoD |
| Preset 隐藏 | 本仓库可直接核查的是 `@deepseek-ai/dsh-agent-preset-registry@0.3.0-rc.4`：`AgentPreset` 信息只有 id/name/description/order/broken，preset 定义字段为 id/name/description/order/plugins；`@deepseek-ai/dsh-agent-preset` 与客户端 preset picker 包不在本仓库依赖中 | 13.1a 必须检查 DSH app/profile 实际安装或显式补 devDependency；上游元数据/客户端扩展点未验证前不能承诺本地过滤 |
| Session 创建/可见性 | DSH `SessionCreateRequest` 支持 `workspaceId` 或 `cwd` 二选一（互斥）；**传 `cwd` 且不传 `workspaceId`** 时 Session 拥有自己目录；两者都不传时使用 `defaultCwd = process.cwd()`；`workspaceRegistry.delete(id)` 删除注册并保留目录与 Session 日志；`archiveSession/unarchiveSession` 从展示面隐藏 Session（活跃 Session 默认拒绝，除非 `stopActivity`）；同一规范路径复用 DSH Workspace；`WorkspaceRegistry.bootstrap()` 在 registry 未初始化/重置/恢复不完整时会扫描 stored Session header 并按 canonical cwd 自动建 DSH Workspace | #6/#14 不再硬等“上游 hidden workspace”；S-5 必须验证 session-owned cwd 在 Web UI/侧栏/Ungrouped/恢复/`openKnownSession` 中的行为，以及 bootstrap 重建 DSH Workspace 的场景；不得直接编辑 DSH storage backend 文件 |
| Session 导航 | 面板实际通过 `openSession` 调用 `openKnownSession`（`src/client/index.tsx`、`src/navigation.ts`）；catalog 未列出时抛 `not-listed`；`openMaster` 只是 locale key | #14 必须验证归档/隐藏/未列出 Session 的打开方式，提供只读 transcript 或刷新 catalog 的兜底 |
| 权限预设/沙箱 | `dsh-permission-presets` 支持 sandbox mode `read-only`/`workspace-write`/`danger-full-access`；默认 preset 只有 `workspace-write`（sandbox=workspace-write, approval=ask）与 `danger-full-access`（sandbox=danger-full-access, approval=never）；`read-only` 需要自定义 preset；当前代码统一设置 `danger-full-access`；`ask` 在无审批答案者时 fail-closed | 5.3a 可先评估自定义 `read-only`/受限 preset + 受限凭据 wrapper，必须定义无人值守 Worker 的审批答案者/拒绝策略（D26）；文件权限模式不能阻止读取 home 凭据，仍需 OS 级隔离（D7） |
| 进程环境 | `applyEnvironment` 修改进程 `process.env`；`runAsWorker` 通过 DSH subprocess spawn，可传显式 `env`；DSH 模型驱动 shell 无 per-session env 接口；`scrubbedParentEnv()` 只剥离 ambient 敏感名/`DSH_*`，显式 env 合并后对子进程可见 | 多 Workspace 不能靠每个 Workspace 修改全局 `PATH`/`GIT_CONFIG_GLOBAL`；D4 fallback 需采用全局 dispatcher（按 cwd/git includeIf 分派）+ 每 Workspace 配置目录，或等待上游 per-session env；凭据不得放入显式 env 给模型 shell |
| GitHub Source | 已有 `observeIssues/observePulls/observeComments/observeCi`、`failuresBeforeError`、ETag/since、cursor、重试 map、24h 放弃、健康条目（`src/sources/github.ts`）；Source 会过滤自身账号事件（`sameName`） | 4.1/4.3 是基于现状补缺（scope 诊断、模式可见、rate limit、噪音），不是从零建设；Chat Intake 不能用 agent 账号自建 Issue @ 自己 |
| 命令执行 | 宿主 `Commands` 已有 90s 超时、`CliError` 错误分类与仓库范围限制；Worker 的 `git`/`gh` 走 `runAsWorker`/PATH shim；`prepare` 命令以 `runAsWorker` 执行（默认 10 分钟超时） | 4.2 必须拆成 host CLI（4.2a）与 Worker git/gh（4.2b）两条设计线；Worker 侧重试/幂等需 wrapper/shim 或 prepare 契约 |
| 通知模型 | `OutboundMessage.kind` 为 `acknowledgement`/`reply`/`notice`；`ReplyRequest.purpose` 为 `acknowledgement`/`answer`/`result`/`attention`；Worker report 有 `progress` 状态；现有代码已按 purpose 控制回复，`progress` 默认不转发；`pullEndNotices` 等仍可能叠加 | #15 先对齐现有类型并测量实际重复源（15.1a），不重新发明分类体系 |
| 上下文/压缩 | `cordis.patch.yml` 已配置 `compaction-basic`、`command-compact`、`tool-result-pruner`；已有 Inline & Spill 与链式召回 | #1 的增量是主动预算/快照/checkpoint/epoch 与幂等；DSH token/窗口/压缩控制 API 未验证，需 Spike S-1 |
| 持久化保留 | `trigger`/`disposition`/`decision`/已结束 Ticket/Thread、`outbox` receipts（用于消息幂等）、`kv` 中 settings/prompt 历史均无限增长（`docs/007-architecture.md` Persistence） | 11.4 不能简单删除旧数据，需 D13 定义 tombstone/去重窗口与审计保留边界 |
| 客户端/面板 API | 管理 API 仅 loopback + same-origin + `x-orchestrator-request` 校验，无用户模型；面板 draft key 使用 `masterId` | #14 的用户权限需要 D18；#1 epoch 轮换会改变物理 Session ID，需处理 draft/导航键映射 |
| 测试与 CI | 现有 `tests/` 全量 vitest 套件与文档/模型文本预算测试；仓库无 `.github` CI 配置 | 12.1b 需要实际建立快速/慢速测试分层与 CI（平台/凭据/分支策略由 D23 定）；soak/benchmark 不得拖慢默认 `pnpm check` |

### 3.3 实施原则

1. **先基座、后产品化**：大条目（尤其 #2、#1）先交付解除阻塞的基础切片，再交付面板、生命周期等产品化切片。
2. **每个切片可独立合入**：切片必须自带测试、兼容/迁移和可回滚路径；不把多个大条目绑成一个超大 PR。
3. **权威状态与模型上下文分离**：长程状态以 SQLite/事件日志为事实来源，主 Session 上下文是可重建投影（#1）。
4. **先定义作用域与 ID 再放数据**：多 Workspace 改造前先定存储布局、命名空间与调度归属，避免二次迁移。
5. **逻辑隔离不是安全边界**：Workspace/目录级隔离不等于 OS 权限隔离；安全验收必须等沙箱/凭据边界到位，审计日志在沙箱前不宣称防篡改。
6. **外部依赖尽早暴露并时间盒**：DSH 上游能力与现有 API 先做 Spike；每个决策门有截止点和 fallback，不无限等待。
7. **测试与度量随功能交付**：测试设施先建，场景套件随切片落地；验收标准必须可观测/可测量，不以“稳定/明显降低”等定性词结项。
8. **决策门不得自指**：决策证据必须来自独立 Spike、设计预研或前置切片，不能要求被该决策门控的实现切片先产出证据。
9. **默认向后兼容**：已有 Session 可恢复、已有 Ticket/日志/PR 可追溯；涉及持久化结构的改动必须走迁移框架并保留回滚保护。

## 4. 决策登记表（Decision Register）

Owner 为角色建议，Phase 0A 启动时必须落实到具体姓名；状态列在决策定稿时更新为“已定稿/结论/日期”，未定稿保持“待定”。证据必须来自独立 Spike/设计预研或前置切片，不得由本决策门控的实现切片自证。

| 编号 | 决策 | 建议方向 / 备选 / fallback | 所需证据与来源 | Owner（角色） | 状态 | 最迟决策点 | 影响切片 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| D1 | Superagent Workspace 存储布局与 Host 元数据权威 | **推荐**：每 Workspace 独立 stateDir + SQLite；Host 元数据库权威保存 Workspace 注册/生命周期、全局配额配置与调度许可/租约；聚合视图/指标 rollup 可重建。备选：单库加 `workspace_id`。fallback：Host 元数据库仅存注册/指针，许可/配额以 Workspace 库为主并配补偿修复 | S-3 对比原型与设计评审：隔离性、单 Workspace 备份恢复、迁移复杂度、N SQLite 连接/懒加载成本、跨库 saga/幂等修复/孤儿清理、聚合索引重建；与 D12 的权威边界对齐 | 架构负责人 | 待定（Phase 0A） | Phase 0A 结束前 | 2.1a、11.1a、8.1b、11.2、2.6 |
| D2 | 跨 Workspace / DSH ID 命名空间与旧 ID 映射 | **推荐**：Workspace 内部领域 ID 局部唯一；跨 Workspace、DSH catalog、URL/API 标识带 Workspace 命名空间（DSH SessionId、组合聚合键）；default Workspace 保留旧 DSH Session ID 或建立显式映射。fallback：新增 Workspace 用新命名空间，旧 Workspace 保留旧 ID + 迁移映射表 | S-3 代码审计与冲突原型：`masterId`、`ticketId`、`workerSessionId`、GitHub Trigger ID、`openKnownSession`、面板 draft key；双 Workspace 同仓库同 Issue 号、克隆 Workspace 冲突测试 | 平台运行时负责人 | 待定（Phase 0A） | Phase 0A 结束前 | 2.1a、2.1b、1.4、14.1 |
| D3 | 多 Workspace 运行时、服务与 Source 插件隔离 | **推荐**：全局 Host 持有唯一 `orchestrator` Cordis 服务、HTTP 路由/命名空间、调度器；每 Workspace CoreRuntime 为普通组合对象（不再注册同名 Service）；Source 插件只注册 kind 工厂，Host/Workspace Runtime 按 Workspace 创建 `SourceContext` 与轮询循环；`Sessions`/`DshExecutor` 事件按 owner 过滤或由 Host 分发。fallback：若 Cordis 子上下文不可行，Host 显式持有所有 Workspace 上下文包装与事件路由器 | S-2a（服务/事件隔离、Cordis 子上下文）与 S-2b（SourceKind 宿主协议）；产出设计契约 C1（见 §5.1） | 平台运行时负责人 | 待定（Phase 0A） | Phase 0A 结束前 | 2.2a、2.2b、2.2c、2.3、5.4a |
| D4 | 每 Workspace 环境/账号注入路径与 Setup 重启粒度 | **推荐**：不用每 Workspace 修改进程 `process.env`；若上游支持 per-session env 则优先；否则单一全局 PATH dispatcher shim + gitconfig `includeIf`（按 Worker cwd 分派到每 Workspace 配置目录/credential wrapper），显式 env 仅用于 `runAsWorker`/prepare 且不放凭据；账号修改只重配受影响 Workspace Runtime。fallback：上游 per-session env 或按 Workspace 独立 DSH profile（成本更高） | S-4 验证：模型驱动 Worker shell 的 cwd/env 来源、`runAsWorker`/prepare 显式 env、DSH subprocess 敏感变量剥离边界、单 Workspace 重配隔离；产出设计契约 C1/C2 相关部分 | 平台运行时 + 安全负责人 | 待定（Phase 0A） | Phase 0A 结束前 | 5.4a、2.2b、4.2a、4.2b |
| D5 | DSH Worker Session 可见性与工作区方案 | **推荐**：`sessionController.create({ cwd: ticketDir })` 且不传 `workspaceId`（session-owned cwd）替代逐 Ticket 创建 DSH Workspace；Ticket 结束/归档后调用 `archiveSession`（必要时用 `workspaceRegistry.delete` 清理历史注册，均走 DSH API）；S-5 验证 Ungrouped 行为；若接受运行中 Worker Session 仅出现在 Ungrouped 且不出现在 DSH Workspace 列表，则可行；备份恢复/registry 重置后加 bootstrap 守卫。fallback：若 session-owned cwd 不可接受，每 Ticket 临时 DSH Workspace + 结束时 `delete` 注册 + archive Session；不使用“共享 DSH Workspace + 独立 cwd”（API 互斥/不支持） | S-5 验证 Web UI/侧栏/Ungrouped/恢复/`openKnownSession`；`archiveSession` 对 active 的拒绝与 `stopActivity`；`delete` 后 Session 去向；`WorkspaceRegistry.bootstrap()` 重建场景；不得手改 DSH storage 文件 | 平台运行时 + 前端面板负责人 | 待定（Phase 0A） | Phase 0A 结束前 | 6.1、6.2、14.1、14.2 |
| D6 | Preset 隐藏元数据、客户端过滤扩展点与 DSH 升级策略 | **推荐**：上游增加 `internal`/`hidden`/`selectable` 元数据，registry/API 保留完整列表，UI picker 过滤；本地扩展点可用时做过滤，否则仅做描述/提示与误选恢复提示；明确是否提供“显示内部 preset”高级开关。fallback：上游与本地扩展点都不可用时，#13 标记“受上游阻塞”，仅交付提示文案，不删除 preset 行 | S-6 + 13.1a：检查 DSH app/profile 实际安装（本仓库无 `@deepseek-ai/dsh-agent-preset`/picker 包），确认扩展点、上游方案与版本兼容矩阵 | 前端面板 + 平台运行时负责人 | 待定（Phase 0A） | Phase 0A 结束前 | 13.1a、13.1b、13.2、13.3、14.2 |
| D7 | Worker 沙箱机制与隔离粒度 | 选项：独立 OS 用户 / 容器 / DSH sandbox+permission preset 组合；**推荐**：完整隔离采用每 Workspace 独立 OS 用户或容器（按 S-7a），最小门用受限 preset + 受限凭据 wrapper；明确隔离粒度（per-deployment/per-Workspace/per-Ticket）、文件系统/网络/可执行限制、凭据代理与内网兼容、高风险确认；审批答案者策略由 D26 定。fallback：5.3a 最小门未通过前禁止开放 #3/#10 外部写 | S-7a 验证 `workspace-write`+ask / 自定义 `read-only` preset、`ask` fail-closed 行为、OS 用户/容器与 `runAsWorker`/shim/CLI wrapper 兼容性；证明能否阻止读取 home 凭据 | 安全负责人 | 待定（Phase 0A） | Phase 0A 结束前 | 5.3a、5.3b、5.4b、10.2 |
| D8 | 凭据代理、审计存储/防篡改与日志保留 | **推荐**：凭据经 wrapper/credential proxy/临时 token 注入；禁止放入模型提示词、上下文、日志与显式 env；审计事件写 Host/Workspace DB 的受限表；5.3b 前审计仅为应用层记录、不宣称防篡改；定义日志脱敏与保留策略。fallback：每部署独立 OS 用户 + 独立配置目录 + 脱敏测试，审计只作运维追踪 | S-7b 验证凭据代理对 gh/lark-cli/git 的兼容、审计存储位置与权限边界、日志泄露红队用例、隐私保留期限 | 安全负责人 | 待定（Phase 0A） | Phase 0A 结束前 | 5.2、5.3a、5.3b、5.4b、14.3 |
| D9 | 逻辑 Router ↔ 物理 Session epoch 切换协议 | **推荐**：对外逻辑 `masterId` 稳定；持久化 `activePhysicalSessionId` + epoch 映射；所有 prompt/relay/notice/AgentDelivery 通过逻辑身份路由到当前物理 Session；状态机：暂停注入→排空/持久化待投递→新建物理 Session→恢复 checkpoint/权威状态→原子切换指针→旧 Session 只读归档；崩溃后可幂等恢复。fallback：切换前强制停止并等待空闲，失败回滚旧指针 | S-1 结果 + Phase 1 设计预研：列出全部 `masterId` 调用点（relay/notice/prompt、master 判断、shutdown agent 列表、resources/http/panel draft key、`KV.sessions.prompts`/`mayRead`、`AgentDelivery` 去重键、`openKnownSession`）；状态机与崩溃恢复测试设计（不依赖 1.3/1.4 实现） | 架构 + 平台运行时负责人 | 待定（Phase 1） | Phase 1 结束前（1.3/1.4 任务级计划前） | 1.4、14.1、14.2 |
| D10 | DSH 上下文控制能力与预算 fallback | 优先接入 DSH token/上下文窗口/压缩/重建能力；若不可得，fallback 为 token-equivalent 字符/事件数估算预算 + 定期 checkpoint 与新 Session 轮换；明确压缩/摘要触发策略与保真字段 | S-1 验证 DSH 模型请求 usage/token 事件、窗口上限、compaction 触发/事件/控制 API、主动重建上下文与新物理 Session 行为；给出实测证据与 fallback | 架构 + 平台运行时负责人 | 待定（Phase 0A） | Phase 0A 结束前 | 1.2、1.3、1.4、1.5 |
| D11 | 备份/恢复一致性边界、频率与范围 | **推荐**：备份清单含 Workspace SQLite、Host 元数据库、DSH profile storage（Session 日志、workspace registry）、配置/profile；worktree 是否包含由决策；一致快照方式（排空/停止 + `sessionPersistence.flush` + SQLite online backup）；**初始建议**：升级前强制备份 + 每日自动备份，保留 7 日/4 周（可配置），加密/异地是否本期实现明确记录。fallback：仅升级前/按需手动备份并文档化 RPO 风险 | S-9 盘点 DSH profile storage 结构与快照一致性；Phase 2 设计评审确认备份频率/保留/加密/异地与恢复验证步骤（不依赖 11.2 实现） | 运维负责人 | 范围待定（Phase 0A）；细节待定（Phase 2） | 范围 Phase 0A 结束前；频率/加密细节 Phase 2 结束前（11.2 前） | 11.1b、11.2、11.3 |
| D12 | 全局调度/配额归属与持久化/恢复 | **推荐**：Host 元数据库是全局 worker slot、配额/权重配置、许可/租约的权威存储；Workspace 库持久化 `launch`/`delivery` 排队任务；执行前向 Host 申请带 fencing token 的租约；崩溃后回收/过期租约并恢复排队；`DshExecutor`/`WorkerSlots` 通过接口申请。fallback：Host 以全局互斥+内存队列串行化许可，重启后重建许可并重扫 Workspace 待办 | S-2a/S-3 + 调度许可模型设计（契约 C3）：申请/释放/租约/fencing/崩溃恢复状态机；全局 `maxWorkers` 多 Workspace 不失效测试；与 D1 权威边界对齐 | 平台运行时 + 架构负责人 | 待定（Phase 0A） | Phase 0A 结束前 | 2.6、8.3、9.2 |
| D13 | 数据保留/归档与幂等/审计永久保留冲突 | **推荐**：outbox receipts 与幂等索引长期保留或压缩为 tombstone（去重窗口可配置），大文本 payload 到期归档；`trigger`/`disposition`/`decision`/结束 Ticket/Thread 与 `kv` 历史按保留策略归档到冷存储；默认不物理删除审计/幂等关键键，删除仅针对可重建大文本/详情；磁盘配额/告警阈值可配置（初始建议：剩余磁盘 <10% 或 work 目录超过配额告警）。fallback：只归档不删除 | Phase 1 设计预研（不依赖 7.2/11.4 实现）：永久保留点分析、去重窗口/tombstone/归档恢复设计、磁盘配额/告警阈值设计；与 11.4/7.2 的测试映射 | 架构 + 运维负责人 | 待定（Phase 1） | Phase 1 结束前（7.2/11.4 任务级计划前） | 11.4、7.2、7.3 |
| D14 | Chat Intake 身份、Policy 路径与确认/幂等契约 | **推荐**：3.1 只交付内部 `chat-intake` SourceKind/入口，以配置的操作者身份（映射到该 Source 的 Policy 允许名单）生成 Trigger，走正常 gate/Mandate；明确单操作者本地信任边界与不可在对话中切换身份；确定性确认参数 + 本地 receipt + 幂等键；Issue 创建路径推迟到 3.2，需单写者串行化 + receipt/HTML marker 预搜索对账。fallback：若必须 3.1 支持 Issue，则要求用户账号独立 CLI 凭据 + 单写者锁 + 对账窗口 | Phase 1 设计预研：身份/Policy/确认/幂等契约设计与审计设计（不依赖 3.1 实现）；明确 intake Session 预设/工具注册方式、与 #13 关系、Policy 拒绝路径 | 产品 + 安全 + 平台运行时负责人 | 待定（Phase 1） | Phase 1 结束前（3.1 任务级计划前） | 3.1、3.2、3.3 |
| D15 | Executor/Artifact/Verification/Channel 抽象与领域模型影响 | **推荐**：本期 Worker 仍由 DSH Session 驱动，定义可插拔 Executor 适配层与通用 Artifact/Verification/Channel 契约，不改变现有核心领域规则；是否支持非 DSH Executor 默认非目标，需显式批准。fallback：保持 GitHub 专用实现藏在适配层后，仅完成 10.1a 解耦与最小契约 | S-11 契约设计 Spike + 设计评审（不依赖 10.1a/10.1b 实现）：契约草案、与 `docs/001-domain.md` 的差异与迁移影响、是否支持非 DSH Executor 结论 | 架构 + 领域负责人 | 待定（Phase 0A） | Phase 0A 结束前 | 10.1a、10.1b、10.2、3.3 |
| D16 | Watchdog 作用域、权限与上下文边界 | **推荐**：Host 级轻量 Watchdog（定时 Pass/服务，非每 Workspace 独立 LLM Session）；先只告警/建议，自动动作仅限状态询问/暂停/通知，停止/重试需策略授权与审计；使用最小权限凭据/只读指标，不持有外部写权限；防误杀/冷却。fallback：仅每 Workspace 告警条目，不自动干预 | Phase 2 设计预研：Watchdog 权限矩阵、作用域、上下文边界、动作授权与故障场景测试设计（不依赖 9.1 实现） | 架构 + 安全负责人 | 待定（Phase 2） | Phase 2 结束前（9.1 任务级计划前） | 9.1、9.2、9.3 |
| D17 | Prepare 清理元数据契约与恢复/用户文件规则 | **推荐**：声明式 prepare 元数据契约（prepare 通过受控 sidecar/元数据文件或约定环境变量写出 repo/worktree/branch；兼容旧命令时仅清理内部工作根内可验证目录，不猜测任意命令副作用）；未提交/untracked/ignored 或用户文件默认拒绝删除（可先打包备份）；失败/阻塞 Ticket 默认可恢复，不自动清理现场；不删除 fork/保护分支/远端分支。fallback：无元数据时仅 dry-run 报告，不自动删 worktree/分支 | Phase 1 设计预研：prepare 元数据协议/兼容方案、清理安全规则/恢复规则评审（不依赖 7.1 实现）；盘点评测现有 `Ticket.execution` 字段 | 平台运行时 + 领域负责人 | 待定（Phase 1） | Phase 1 结束前（7.1 任务级计划前） | 7.1、7.2、4.2b |
| D18 | Session 访问权限/HTTP 身份模型与已归档 Session 打开行为 | **推荐**：默认单操作者本地模式（loopback + same-origin 保持），面板展示明确本机操作者边界；不引入用户认证/RBAC，多用户作为后续独立项目；查看 Worker Session 提供只读 transcript/受控打开；`openKnownSession` 未列出时刷新 catalog 失败则只读兜底；发消息/重试等动作仅本机操作者且审计。fallback：拒绝归档 Session 直接打开，仅只读展示 | S-5 的 `openKnownSession`/归档行为结果 + Phase 1 设计预研：访问/动作权限矩阵、打开归档/未列出 Session 协议（不依赖 2.4/14.2 实现） | 前端面板 + 安全负责人 | 待定（Phase 1） | Phase 1 结束前（2.4/14.2 任务级计划前） | 2.4、3.2、14.2、14.3 |
| D19 | 指标存储/保留/基数/隐私与导出 | **推荐**：指标事件/rollup 存 Host 元数据库（按 Workspace 维度）或 Workspace 库+Host 聚合（随 D1）；原始保留 7 天、rollup 90 天（可配置），限制标签基数，不含敏感内容，导出可选 Prometheus/OTel。fallback：仅进程内+Workspace 本地查询，不导出 | D1 存储布局 + Phase 0A 设计评审（不依赖 8.1b 实现）：容量/基数估算、脱敏规则、保留期、聚合/查询接口 | 平台运行时 + 可观测性负责人 | 待定（Phase 0A） | Phase 0A 结束前（2.1a/8.1b 设计前） | 8.1a、8.1b、8.4 |
| D20 | 模型 usage/成本数据来源与预算策略 | **推荐**：S-8 验证 DSH LLM usage 可得性；可得则记录真实 token/模型/耗时；不可得则用字符/调用次数估算并显式标注估算；定价/币种可配置；预算按 Workspace/Ticket/周期配置，默认软告警，硬暂停/排队需显式开启。fallback：仅展示 token/请求估算，不做成本/硬限制 | S-8 结果 + Phase 2 设计预研：usage 数据来源、成本归因、预算周期/超限策略（不依赖 8.2 实现） | 平台运行时 + 产品负责人 | 待定（Phase 2） | Phase 2 结束前（8.2 任务级计划前） | 8.2、8.4 |
| D21 | 通知分级模型与可控代理指标口径 | **推荐**：对齐现有 `OutboundMessage.kind`、`ReplyRequest.purpose`、report `progress`；默认仅结果/需人工通知，progress 不单独外发；高优先级白名单=失败/阻塞/提问；系统验收用可控代理指标（每 Ticket 评论/通知数、重复率、人工响应时长），不用“用户邮箱噪音”作确定验收。fallback：仅先做默认合并去重，配置项后续开放 | 15.1a 现状基线与分类映射结果（Phase 0A，独立于 15.1b 实现）：实际重复源测量、类型映射、白名单与代理指标口径 | 产品 + 沟通负责人 | 待定（Phase 0A） | Phase 0A 结束前（15.1b 任务级计划前） | 15.1b、15.2、15.3 |
| D22 | Git Data API fallback 范围与幂等/审计 | **推荐**：仅在 git push 重试耗尽后启用；通过 Git Data API 创建 blob/tree/commit/ref 与 PR，保持 author/branch/PR 关联，并核对 base/head 与本地 worktree；以 branch/PR 搜索与幂等键防重；记录审计；API 也失败则失败 Ticket 并给诊断。fallback：不做自动 fallback，保持清晰失败 | 4.2a/4.2b 结果 + Phase 3 开始前设计评审：一致性/幂等/审计设计（不依赖 4.4 实现） | 平台运行时负责人 | 待定（Phase 3） | Phase 3 开始前（4.4 任务级计划前） | 4.4 |
| D23 | CI 平台、真实 GitHub 测试仓库与预算/清理 | **推荐**：GitHub Actions（或现有可用 CI）+ 专用测试仓库/账号；快速门禁与定时慢速 job 分离；测试仓库每轮创建后清理/归档，设运行频率、预算与失败告警；真实沙箱不可用时用本地 mock/fixture 降级。fallback：仅本地/手工触发真实 GitHub 测试 | Phase 0A 预研（不依赖 12.1b/12.3 实现）：CI 平台/凭据/分支保护/工件存储、测试仓库隔离/清理/预算方案 | 测试 + 运维负责人 | 待定（Phase 0A） | Phase 0A 结束前 | 12.1b、12.3 |
| D24 | 代理/DNS/网络配置作用域与优先级 | **推荐**：部署级默认（Host settings/环境）→ Workspace 级覆盖（Settings）→ Worker 通过 D4 dispatcher/wrapper 继承生效；凭据与代理配置分离；不写全局用户配置；记录生效值诊断。fallback：仅部署级配置 | Phase 0A 设计评审（不依赖 4.2a 实现）：配置 schema、优先级/覆盖规则、与 D4/5.4a 接口、凭据安全 | 平台运行时 + 安全负责人 | 待定（Phase 0A） | Phase 0A 结束前 | 4.2a、4.2b、5.4a |
| D25 | Superagent Workspace 模型、生命周期与配置继承规则 | **推荐**：Workspace 字段（id/name/状态/domain template/stateDir/配额/创建时间/归档时间等）；状态机 `creating → active ↔ paused → archived → deleted`（可恢复/导入）；配置继承优先级：Workspace 显式覆盖 > 领域模板 > 部署/全局默认；Settings/Prompts/Policy/Sources/技能按 Workspace 独立存储，模板仅提供初始值/默认。fallback：扁平 Workspace 配置 + 手动模板复制 | S-2a/S-3 产物 + Phase 0A 设计评审（不依赖 2.1a/2.3 实现）：数据模型、状态机、配置继承/覆盖规则、迁移映射 | 架构 + 平台运行时负责人 | 待定（Phase 0A） | Phase 0A 结束前 | 2.1a、2.2c、2.3、10.2 |
| D26 | 无人值守 Worker 权限升级/审批答案者策略 | **推荐**：默认 `workspace-write` 且 `ask` 在无答案者时自动拒绝，不挂起 Worker；高风险升级通过面板审批入口/通知人工（带超时与审计），每 Workspace 可配置；不使用 `danger-full-access` 作为默认。fallback：只允许无审批的受限 preset（自定义 read-only/workspace-write + deny-by-default） | S-7a 验证 `ask` fail-closed/拒绝行为、自定义 `read-only` preset、审批通知与超时；与 D7/D8 接口 | 安全 + 平台运行时负责人 | 待定（Phase 0A） | Phase 0A 结束前 | 5.3a、5.3b、15.2 |

## 5. Phase 0A Spike 清单、时间盒与设计契约产物

### 5.1 设计契约产物（必须产出，作为后续任务级计划的输入）

| 契约 | 内容要求 | 产出切片/Spike | 对应决策 |
| --- | --- | --- | --- |
| C1 SourceKind 宿主协议 | kind 工厂注册方式；每 Workspace `SourceContext` 的 deployment/commands/env/storage/health 命名空间；poll/watch 的 start/stop/pause 生命周期归属；现有 GitHub/Feishu 插件 `apply` 轮询循环的迁移路径；事件 owner 过滤 API | S-2b / 2.2b 设计 | D3、D4 |
| C2 Superagent Workspace 模型与配置继承 | Workspace 字段、生命周期状态机、创建/归档/删除/恢复转换条件、Settings/Prompts/Policy/Source/技能模板继承与覆盖优先级、迁移映射 | D25 设计预研 / 2.1a | D25、D1 |
| C3 Host 调度/配额许可模型 | 全局 slot/租约/fencing token 的数据结构与权威存储；Workspace 申请/释放/崩溃回收状态机；与 Workspace effect 队列关系；配额/权重/优先级接口 | S-3、S-2a / 2.6、8.3 设计 | D12、D1 |
| C4 网络/代理配置作用域 | 部署/Workspace/Worker 配置字段、覆盖优先级、生效诊断与凭据隔离边界；与 D4 wrapper/dispatcher 的关系 | Phase 0A 设计评审 / 4.2a | D24、D4 |
| C5 候选注入背压语义 | 计数对象（未投递候选/主 Session 待处理卡/每 Thread Eval）、持久化位置、单批上限、与 `candidateDelivered`/Eval deadline 关系；不改变 Eval 分批与最强 Trigger basis 语义 | Phase 1 设计 / 1.1 | D10 |
| C6 Prepare 清理元数据契约 | prepare 声明 repo/worktree/branch 的 sidecar/元数据协议、旧命令兼容策略、清理前安全规则与恢复规则 | Phase 1 设计预研 / 7.1 | D17 |
| C7 指标契约与存储 | metric 维度/tag、聚合/保留/基数上限、脱敏、Host/Workspace 存储归属、HealthBoard 桥接 | Phase 0A 设计 / 8.1a、8.1b | D19 |
| C8 Session 打开/权限契约 | 逻辑主 Session/Worker Session 元数据投影、`openKnownSession` 刷新/只读兜底、查看/发消息/重试权限与审计、单操作者边界 | S-5 + Phase 1 设计预研 / 14.2 | D18、D9 |

### 5.2 Spike 清单与时间盒

时间盒以人日为上限；每个 Spike 产出固定模板：**假设 → 验证方法 → 证据（命令/代码路径/测试）→ 结论 → fallback → 对决策的影响**。Spike 未完成不得进入依赖它的实现切片。

| Spike | 要验证的事实 | 关联决策 | 时间盒 | 失败/不可用时的 fallback |
| --- | --- | --- | --- | --- |
| S-1 | DSH token/上下文窗口/usage 事件、compaction 触发/控制 API、主动压缩或重建、新物理 Session 与持久化/恢复行为 | D10、D9 | 3 人日 | token-equivalent 字符/事件数估算预算；只通过新 Session 轮换实现压缩/重置；细化 checkpoint 保真字段 |
| S-2a | Cordis 子上下文/isolate、全局事件过滤、Host + 每 Workspace CoreRuntime 可行性、HTTP/Health 命名空间、配置/服务隔离 | D3、D12、D25 | 3 人日 | Host 单进程内普通组合对象承载每 Workspace Runtime，事件按 owner 分发；上下文包装显式传递 |
| S-2b | Source 插件 kind 工厂化、每 Workspace 轮询循环生命周期、现有 GitHub/Feishu `apply` 改造范围与接口草案（契约 C1） | D3 | 3 人日 | Host 统一持有 Source 实例调度与 loop，插件仅提供 kind 定义与实例启动函数 |
| S-3 | 跨库一致性/幂等补偿原型；ID 冲突与旧 ID 迁移映射（同仓库/同 Issue/克隆 Workspace）；Host 注册/聚合索引重建；Workspace 模型/配置继承草案（C2） | D1、D2、D12、D25 | 3 人日 | Workspace 库独立、Host 元数据库只存注册/指针/许可且可重建；ID 命名空间纳入 D2 |
| S-4 | DSH 模型驱动 Worker shell 的 cwd/env 来源；`runAsWorker`/prepare 显式 env；subprocess scrub 边界；单 Workspace 重配不影响其他 Workspace（dispatcher/includeIf fallback） | D4 | 3 人日 | 单一全局 PATH dispatcher（按 cwd 分派）+ gitconfig `includeIf` + 每 Workspace 配置目录；显式 env 不放凭据；或等待上游 per-session env |
| S-5 | 传 `cwd` 不传 `workspaceId` 创建 Session 在 Web UI/侧栏/Ungrouped/catalog/恢复/`openKnownSession` 的表现；`archiveSession` 对活跃 Session 拒绝与 `stopActivity`；`workspaceRegistry.delete` 后 Session 去向；`WorkspaceRegistry.bootstrap()` 重建场景；历史清理 API 效果 | D5、D18 | 2 人日 | 若 session-owned cwd 不可接受：每 Ticket 临时 DSH Workspace + 结束时 `delete` 注册 + `archiveSession`；不接受“共享 DSH Workspace + 独立 cwd”作为可行选项 |
| S-6 | 检查 DSH app/profile 实际安装的 preset/picker 包与客户端扩展点；上游隐藏元数据提案、版本节奏、升级兼容范围 | D6 | 2 人日 | 仅做文案/描述标注 + 误选恢复提示 + 上游清单；记录阻塞项，不删除 preset 行 |
| S-7a | OS 用户/容器/DSH sandbox 权限 preset（默认 `workspace-write`+ask、自定义 `read-only`）与 wrapper/CLI 兼容性；`ask` 无答案者 fail-closed；能否阻止读取 home 凭据；高风险确认流程 | D7、D26 | 3 人日 | 5.3a 最小门：受限 preset + 受限凭据 wrapper + 脱敏审计；`ask` 默认自动拒绝；#3/#10 外部写不得在门通过前开放 |
| S-7b | 凭据代理/受限配置目录对 gh/lark-cli/git 兼容性；审计存储位置/权限边界；日志脱敏红队用例；保留/隐私策略 | D8 | 2 人日 | 每部署独立 OS 用户 + 独立配置目录 + 脱敏测试；审计仅为应用层记录 |
| S-8 | DSH LLM 事件/模型响应是否提供 token usage 与窗口信息；provider 定价来源 | D20 | 2 人日 | 无 usage 时按字符/调用次数估算并标注估算值；成本展示降级为可选 |
| S-9 | DSH profile storage（Session 日志、DSH workspace 注册）结构与快照一致性；备份清单/频率/加密/异地需求边界 | D11 | 2 人日 | 明确备份排除项并文档化；升级前最小备份先覆盖 stateDir 数据库/配置并演练回滚 |
| S-11 | Executor/Artifact/Verification/Channel 契约草案、是否支持非 DSH Executor、对 `docs/001-domain.md` 的影响与迁移说明 | D15 | 2 人日 | 保持 DSH Session-only、GitHub 实现藏在适配层，仅完成 10.1a 解耦与最小契约 |

**Phase 0A 切片**：13.1a、15.1a（通知现状基线测量，约 2 人日，不依赖 D21；产出 D21 证据）。

**Phase 0A 容量假设**：上述 Spike 合计 30 人日 + 15.1a 约 2 人日 ≈ 32 人日（不含评审等待）；按 2 名工程师并行 + 1 名兼职评审估算，参考 **4–5 周**。这是规划假设而非固定承诺，启动时确认实际容量并重排。

**Phase 0A 准出**：D1–D8、D10–D12、D15、D19、D21、D23–D26 有结论/证据与 fallback；D9、D13、D14、D17、D18 落实 owner 与最迟 Phase 1 结束前决策；D16、D20 最迟 Phase 2 结束前；D22 最迟 Phase 3 开始前；12 个 Spike 与 15.1a 有书面结论与证据。

## 6. 切片拆分与依赖

### 6.1 切片依赖总表（唯一权威）

图中关系、阶段表与关键路径均以本表为准；表外不得自行增加硬依赖。规模说明见 §6.3；决策门列为开始实现前必须定稿的决策。

| 切片 | 名称 | 阶段 | 规模 | 硬依赖 | 软依赖 / 协同 | 决策门 / 外部依赖 |
| --- | --- | --- | --- | --- | --- | --- |
| 13.1a | Preset picker 扩展点 Spike 与上游方案 | 0A | S | 无 | 13.1b、13.2 | 无（产出 D6 证据）；DSH app/profile 检查 |
| 15.1a | 通知现状基线测量与分类映射 | 0A | S | 无 | 15.1b | 无（产出 D21 证据） |
| 4.1 | GitHub token scope/push 权限/通知模式诊断 | 0B | S | 无 | 4.2a、4.3、15.2 | 无（gh API 行为） |
| 4.2a | 宿主 CLI/git 网络韧性与配置作用域 | 0B | M | 无 | 4.1、4.2b | D24 |
| 8.1a | 指标契约与进程内健康桥接 | 0B | S | 无 | 8.1b | 无（契约产出供 D19） |
| 12.1a1 | 测试基础设施核心（fake clock/DSH fake host/确定性回放） | 0B | M | 无 | 12.1a2、全部 | 无 |
| 12.1a2 | 故障注入矩阵与 soak/benchmark runner | 0B | M | 12.1a1 | 全部 | 无 |
| 12.1b | CI 快慢分层与基准基线策略 | 0B | S | 12.1a1 | 全部 | D23 |
| 15.1b | 通知去重/合并规则落地 | 0B | S | 15.1a | 15.2 | D21 |
| 13.2 | 本地 preset 过滤/提示与误选恢复提示 | 0B | S | 13.1a | 13.3、3.1、14.2 | D6 |
| 11.1a | 多库 schema 迁移引擎与启动/升级检查 | 1 | M | 无 | 2.1a、11.1b | D1 |
| 11.1b | 升级前最小备份与失败回滚演练 | 1 | S | 11.1a | 2.1b、11.2 | D11 |
| 2.1a | Superagent Workspace 模型、Host 注册库、存储布局与 ID 规则 | 1 | M | 11.1a | 2.1b、2.2a、8.1b | D1、D2、D3、D25 |
| 2.1b | 旧单仓库状态迁移到 default Workspace 与校验/回滚 | 1 | M | 2.1a、11.1a、11.1b | 2.2a | D1、D2 |
| 2.2a | Host/CoreRuntime 拆分与单 Workspace 兼容 | 1 | M | 2.1a | 2.3、2.2b | D3、D25 |
| 2.3 | Settings/Prompts/Policy/Source 实例/队列/健康作用域与配置继承 | 1 | M | 2.2a | 2.2b、5.4a、2.4 | D1、D3、D25 |
| 2.2b | Source 插件宿主与事件/HTTP/Health 隔离 | 1 | M | 2.2a、2.3 | 2.2c、2.6、5.4a | D3（契约 C1） |
| 2.2c | 多 Workspace 加载/暂停/卸载/恢复生命周期 | 1 | M | 2.2b | 2.4、1.2、6.1、5.4a | D3、D25 |
| 2.6 | Host 全局调度最小版（跨 Workspace 全局 maxWorkers + 配额钩子） | 1 | M | 2.2b | 8.3、2.2c | D12（契约 C3） |
| 1.1 | 幂等校验与有界候选注入 | 1 | S | 无 | 1.2、12.1a1 | 契约 C5（不改变 Eval 批语义） |
| 5.1 | 威胁模型、外部内容标记、Policy 复核点与红队用例 | 1 | S | 无 | 5.2、3.1、9.2 | 无（威胁模型先输出） |
| 5.2 | 凭据不进上下文、日志脱敏与审计事件模型 | 1 | M | 5.1 | 5.3a、5.4a、5.4b | D8 |
| 5.4a | 每 Workspace 最小执行环境/账号绑定 | 1 | M | 2.2b、2.2c、2.3、5.2 | 4.2b、5.3b | D4、D24 |
| 8.1b | 持久化指标存储/聚合/保留/基数控制 | 1 | M | 8.1a、2.1a | 1.5、7.2、8.2、8.3、9.1、11.4、14.1、15.3、4.3 | D19 |
| 13.1b | 上游 internal preset 元数据与 DSH 升级兼容回归 | 1 | M | 13.1a | 13.3 | D6；DSH 上游（触发条件见 13.1b） |
| 13.3 | Preset 可见性验收与升级回归测试 | 1 | S | 13.2 | 13.1b | 无（条件验收见 §8.1） |
| 1.2 | Router Context Snapshot、预算管理与结构化压缩 | 2 | L | 2.1a、2.2c、2.3、8.1b、11.1a | 1.3 | D10 |
| 1.3 | Checkpoint、归档与链式召回 | 2 | M | 1.2、11.1a | 1.4、7.2 | D10、D13（软） |
| 1.4 | Epoch 轮换（逻辑 masterId ↔ 物理 Session） | 2 | L | 1.3、2.2c | 14.1 | D9 |
| 1.5 | 上下文指标、压力回放与 soak 测试 | 2 | M | 1.2、1.3、1.4、8.1b、12.1a1、12.1a2 | 12.2 | D10 |
| 6.1 | DSH Worker Session 可见性方案落地 | 2 | M | 2.1a、2.2c | 6.2、7.1 | D5 |
| 6.2 | 归档/清理 Worker 工作区注册、bootstrap 守卫与历史条目 | 2 | M | 6.1 | 14.1 | D5 |
| 7.1 | 清理元数据/Prepare 契约、安全检查与 dry-run | 2 | M | 6.1、2.1a | 7.2 | D17 |
| 7.2 | 保留期 Janitor、worktree/目录/分支清理、归档与磁盘告警 | 2 | M | 7.1、8.1b、11.1a | 7.3、11.4 | D13、D17 |
| 14.1 | Ticket↔Worker Session 与逻辑主 Session 元数据投影 | 2 | M | 6.2、1.4、8.1b | 14.2 | D9 |
| 14.2 | 面板 Session 入口与只读/受控打开 | 2 | M | 14.1、13.2 | 14.3 | D5、D18 |
| 5.3a | 最小隔离门（受限权限 preset/凭据 wrapper/审批策略） | 2 | M | 2.2b、5.1、5.2 | 3.1、10.2 | D7、D8、D26 |
| 3.1 | Chat Intake 最小版（单 Workspace，内部 Trigger 路径） | 2 | L | 13.2、2.2b、2.3、5.1、5.2、5.3a | 4.1、4.2a、15.2 | D14 |
| 15.2 | 按 Workspace/Source 通知级别、静默/摘要与 GitHub 引导 | 2 | M | 15.1b、4.1、2.3 | 15.3 | D21 |
| 2.4 | 管理 API 与面板 Workspace 切换/聚合待人工事项 | 2 | L | 2.2c、2.3 | 2.5、3.2、10.2 | D18、D25 |
| 4.2b | Worker git/gh 韧性、shim/wrapper 与 prepare 契约 | 2 | M | 4.2a、2.2b、5.4a | 4.3、4.4、9.1 | D4、D17、D24 |
| 10.1a | 通用模块去 GitHub/Feishu 硬编码（行为保持重构） | 2 | M | 无 | 10.1b、2.2b | 无（D15 软依赖） |
| 10.1b | Executor/Artifact/Verification/Channel 契约落地与领域模型评审 | 2 | M | 10.1a | 10.2 | D15 |
| 12.2 | 场景回归套件（随各切片交付） | 全程 | 持续 | 12.1a1、12.1a2 + 对应切片 | 全部 | 无 |
| 2.5 | Workspace 生命周期 API（归档/删除/恢复等） | 3 | M | 2.4 | 11.3、11.2 | 无 |
| 11.2 | 完整备份/恢复（SQLite+DSH profile+配置）与校验 | 3 | L | 11.1b、2.1a | 11.3 | D11（细节） |
| 11.3 | 单 Workspace 备份/导入/导出/恢复验证 | 3 | M | 2.5、11.2 | 无 | D11、D13 |
| 11.4 | 保留/归档、热冷分离、tombstone 与容量健康 | 3 | L | 1.3、7.2、8.1b | 7.3、11.3 | D13 |
| 7.3 | 历史遗留清理整合与报告 | 3 | M | 7.2、11.4 | 无 | D13 |
| 8.2 | 模型用量/成本统计与预算策略 | 3 | L | 8.1b | 8.4 | D20 |
| 8.3 | Host 配额/公平调度/背压（Workspace 级） | 3 | L | 2.6、8.1b | 8.4、9.2 | D12 |
| 8.4 | 运行指标、面板异常展示与可选导出 | 3 | M | 8.2、8.3、1.2、4.3 | 无 | D19、D20 |
| 4.3 | GitHub Source 健康/rate limit/observe 模式/降噪补缺 | 3 | M | 4.1、8.1b | 8.4、15.3 | 无 |
| 4.4 | Git Data API fallback | 3 | L | 4.2a、4.2b | 无 | D22 |
| 5.3b | 完整 Worker 沙箱（OS/容器/网络/凭据代理/确认） | 3 | L | 5.3a、5.4a | 5.4b、10.2 | D7、D8、D26 |
| 5.4b | 每 Workspace 权限/凭据绑定与审计查询面板 | 3 | M | 5.3b、5.4a、8.1b | 10.2、14.3 | D7、D8 |
| 9.1 | Watchdog 进展信号与异常检测（先告警） | 3 | M | 8.1b、4.2b、5.1 | 9.2 | D16 |
| 9.2 | Watchdog 分级干预、幂等与防误杀 | 3 | M | 9.1、8.3、5.1、5.2 | 9.3 | D16 |
| 9.3 | Watchdog 服务化与面板报告/人工入口 | 3 | M | 9.2 | 无 | D16 |
| 10.2 | Workspace 领域模板与首个非代码领域 Pilot | 3 | L | 2.2c、2.3、2.4、5.3b、5.4b、10.1a、10.1b、12.1a1 | 10.3、3.3 | D15、D25 |
| 10.3 | 非代码写操作安全、领域化文案与第二领域验证 | 3 | M | 10.2、5.3b、5.4b | 无 | D15 |
| 3.2 | Chat Intake 产品化入口与 Workspace 选择（含 Issue 路径） | 3 | M | 3.1、2.4、5.2 | 3.3 | D14、D18 |
| 3.3 | 非 GitHub 领域 Intake/Trigger 入口 | 3 | M | 3.2、10.2 | 无 | D14、D15 |
| 14.3 | Session 交互权限、失败/阻塞直达恢复与审计 | 3 | M | 14.2、5.4b、5.2 | 无 | D18 |
| 15.3 | 通知代理指标与验收 | 3 | S | 15.2、8.1b | 无 | D21 |
| 12.3 | 真实 GitHub 沙箱端到端（仓库隔离/清理/成本预算） | 3 | M | 12.1a1、12.1a2、4.1、5.3a | 无 | D23；外部测试仓库/预算 |

### 6.2 依赖图（主要依赖链概览）

```mermaid
flowchart TB
  subgraph P0["Phase 0"]
    S131["13.1a"] --> S132["13.2"]
    N151a["15.1a"] --> N151b["15.1b"]
  end
  subgraph P1["Phase 1 基座"]
    M11a["11.1a"] --> M11b["11.1b"]
    M11a --> W21a["2.1a"]
    W21a --> W21b["2.1b"]
    M11b --> W21b
    W21a --> W22a["2.2a"] --> W23["2.3"] --> W22b["2.2b"] --> W22c["2.2c"]
    W22b --> SCH["2.6"]
    W22c --> ENV["5.4a"]
    METa["8.1a"] --> MET["8.1b"]
    W21a --> MET
    S132 --> S133["13.3"]
  end
  subgraph P2["Phase 2 核心可靠性"]
    W22c --> CTX2["1.2"] --> CTX3["1.3"] --> CTX4["1.4"] --> CTX5["1.5"]
    W22c --> WKV1["6.1"] --> WKV2["6.2"]
    WKV1 --> WCL1["7.1"] --> WCL2["7.2"]
    WKV2 --> SES1["14.1"]
    CTX4 --> SES1
    MET --> SES1
    SES1 --> SES2["14.2"]
    S132 --> SES2
    ISO["5.3a"] --> INT["3.1"]
    W22b --> ISO
    W22c --> UIX["2.4"]
    W22b --> GHW["4.2b"]
    ENV --> GHW
    DEC["10.1a"] --> DEC2["10.1b"]
    N151b --> N152["15.2"]
  end
  subgraph P3["Phase 3 运维/自治/泛化"]
    WCL2 --> RET["11.4"] --> WCL3["7.3"]
    W21a --> BK["11.2"]
    M11b --> BK
    UIX --> LC["2.5"] --> OPS["11.3"]
    BK --> OPS
    SCH --> QTA["8.3"]
    MET --> QTA
    MET --> C82["8.2"]
    MET --> G43["4.3"]
    QTA --> WD["9.2"]
    WD --> WD3["9.3"]
    QTA --> METR["8.4"]
    C82 --> METR
    G43 --> METR
    CTX2 --> METR
    MET --> WD1["9.1"]
    GHW --> WD1 --> WD
    GHW --> GHF["4.4"]
    ISO --> SEC["5.3b"]
    ENV --> SEC
    SEC --> SEC2["5.4b"]
    SEC2 --> DOM["10.2"]
    DEC2 --> DOM
    DOM --> DOM3["10.3"]
    INT --> INT2["3.2"]
    UIX --> INT2
    INT2 --> INT3["3.3"]
    DOM --> INT3
    N152 --> N153["15.3"]
    MET --> N153
    SES2 --> SES3["14.3"]
    SEC2 --> SES3
  end
```

说明：图为主要依赖链概览，**完整依赖以 §6.1 总表为准**；图中无表外硬边。`12.1a1/12.1a2` 为测试基础，`12.1b` 为 CI 门禁，`12.2` 随对应切片交付，`12.3` 依赖 `12.1a1/12.1a2/4.1/5.3a/D23`，图中从略。

### 6.3 关键路径、可并行项与估算/容量假设

**关键路径**
1. 基座路径：`11.1a → 11.1b → 2.1b` 与 `11.1a → 2.1a → 2.2a → 2.3 → 2.2b → 2.2c`（所有多 Workspace 能力的前置）
2. 上下文路径：`2.2c → 1.2 → 1.3 → 1.4 → 1.5`（`1.5` 不阻塞 `14.2`）
3. Session 入口路径：`2.2c → 6.1 → 6.2 → 14.1 → 14.2`（`14.1` 另依赖 `1.4`、`8.1b`）
4. 清理路径：`6.1 → 7.1 → 7.2 → 11.4 → 7.3`
5. 调度路径：`2.2b → 2.6 → 8.3`

**可并行项**
- Phase 0A：Spike 可按 owner 并行（S-2a/S-2b 可同人串行、S-7a/S-7b 分开），15.1a/13.1a 可与部分 Spike 并行。
- Phase 0B：4.1、4.2a、8.1a、12.1a1、12.1a2、12.1b、15.1b 可在不同负责人间并行；13.2 依赖 13.1a 结论。
- Phase 1：11.1a/11.1b 与 5.1/5.2 可与 2.1a 并行；1.1、8.1b 可穿插；但 2.2a→2.3→2.2b→2.2c 为串行主链。
- Phase 2：1.x、6.x/7.x、14.x、10.1a/b、4.2b 可在 2.x 完成后按模块并行，但需先冻结共享接口（C1/C2/C3/C5/C6/C7/C8）。
- Phase 3：运维（11.x）、配额（8.x/9.x）、安全（5.3b/5.4b）、领域（10.x）可并行，但 10.2 依赖安全与配额接口完成。

**共享文件冲突面（每个 Phase 先冻结接口与文件所有权）**
- 宿主/运行时/核心：`src/app/runtime.ts`、`sessions.ts`、`store.ts`、`migration.ts`、`effects.ts`、`outbox.ts`、`notices.ts`、`assessment.ts`、`settings.ts`、`policy.ts`、`http.ts`、`api.ts`、`deployment.ts`、`setup.ts`
- 核心领域：`src/core/engine.ts`、`src/core/evals.ts`、`src/core/tickets.ts`、`src/core/replies.ts`
- Source/执行器：`src/executor/dsh.ts`、`src/sources/github*.ts`、`src/sources/feishu*.ts`、`src/infra/environment.ts`、`src/infra/commands.ts`
- 面板/配置/文档：`src/client/app.tsx`、`src/client/settings-kit.tsx`、`cordis.patch.yml`、`package.json`、`docs/001-domain.md`、`docs/003-execution.md`、`docs/004-prompts.md`、`docs/007-architecture.md`、`docs/008-cookbook.md`、`tests/model-surface.spec.ts`、`tests/docs.spec.ts`

**估算与容量假设（初始估算，任务级计划确认）**
- 假设团队为 **2 名工程师 + 1 名兼职评审**；规模参考：`S ≤ 2 人日`，`M 3–5 人日`，`L 6–10 人日`；任何 `L` 切片在写任务级计划时必须再拆成可独立验收的子任务。
- Phase 0A：约 32 人日，参考 4–5 周（2 人并行 + 兼职评审，不含评审等待）。
- Phase 0B：约 15–27 人日（8 个切片：S/M 混合），2 人并行参考 2–4 周。
- Phase 1：约 40–68 人日（12 个 M + 4 个 S；主链 2.2a→2.3→2.2b→2.2c 串行），2 人并行参考 6–10 周（不含外部 DSH 上游等待）。
- Phase 2：约 63–105 人日（4 个 L + 13 个 M），2 人并行参考 10–16 周。
- Phase 3：约 85–142 人日（7 个 L + 14 个 M + 1 个 S），2 人并行参考 14–24 周。
- 以上不含评审等待、外部上游阻塞与真实 GitHub 沙箱外部成本；整体规模显著超过短期项目，若目标窗口更短需裁剪范围或增加人手。周期在对应任务级计划中按实际容量重排。

## 7. 分阶段路线图

所有 Phase 的通用准出：Phase 内每个切片必须满足其 §8.x 切片验收与 §11 DoD；`12.2` 场景回归套件随各切片交付；不得跳过 §6.1 硬依赖或未定决策门。

### 7.1 Phase 0A：决策、Spike 与设计契约

- **切片**：13.1a、15.1a。
- **内容**：S-1 至 S-11（含 S-2a/S-2b、S-7a/S-7b）；产出设计契约 C1–C4/C7/C8 及 C6 初稿；完成 D1–D8、D10–D12、D15、D19、D21、D23–D26 的决策结论/证据/fallback；其余决策落实 owner 与最迟决策点。
- **准出条件**：
  - 每个 Spike/15.1a/13.1a 有书面结论、证据与 fallback；决策证据不依赖被门控实现切片。
  - 阻断决策全部定稿或有明确 fallback 与复审日期；无“无限等待上游”项。
  - Phase 0B/1 的任务级计划可以据此编写；未通过的 Spike 不得进入其依赖实现。

### 7.2 Phase 0B：独立快赢

- **切片**：4.1、4.2a、8.1a、12.1a1、12.1a2、12.1b、15.1b、13.2。
- **目标**：不依赖 Workspace 基座的可靠性、测试设施、指标契约、通知去重与 preset 本地缓解。
- **准出条件**：
  - 每个切片自带失败复现/回归测试，`pnpm check` 通过。
  - 12.1b 按 D23 建立 CI 快速门禁与慢速/定期测试分层、基准工件存储与阈值变更规则。
  - 4.1 在缺少 `notifications` scope 时给出可操作诊断；4.2a 按 D24 覆盖超时、错误分类、有限重试/退避与配置作用域的测试矩阵。
  - 15.1b 基于 15.1a 基线完成去重/合并规则与回归测试；8.1a 契约不依赖未定存储布局。
  - 13.2 若扩展点不可用则只记录上游依赖与临时文案，不阻塞其他项。

### 7.3 Phase 1：架构底座

- **切片**：11.1a、11.1b、2.1a、2.1b、2.2a、2.3、2.2b、2.2c、2.6、1.1、5.1、5.2、5.4a、8.1b、13.1b（外部可延迟）、13.3；完成 D9/D13/D14/D17/D18 设计预研与决策。
- **目标**：把单部署前提改为 Workspace 作用域；建立多库迁移/回滚、Host 调度最小版、安全基础与每 Workspace 最小执行环境。
- **准出条件**：
  - 默认 Workspace 迁移完成，旧数据可读、旧 Session 可恢复，单 Workspace 行为无回归；迁移失败数据库保持原状并可通过升级前备份回滚。
  - 测试中第二个 Workspace 可独立创建、运行、暂停、恢复，数据/队列/健康/上下文不串扰；全局 `maxWorkers` 跨 Workspace 仍生效（2.6）。
  - 每 Workspace Worker 使用正确账号/gitconfig/shim/环境，不修改进程全局 `process.env` 来区分 Workspace；改一个 Workspace 账号只重配该 Workspace；此处仅验收账号绑定/配置隔离（5.4a 范围），不宣称完整凭据隔离。
  - 5.1/5.2 验收仅覆盖威胁模型/不可信内容标记/Policy 复核点/脱敏/审计事件模型，不宣称 OS 安全边界或防篡改。
  - 设计契约 C1/C2/C3/C5/C6/C7/C8 完成并冻结；多库迁移/升级兼容矩阵、Host 聚合索引重建、Workspace 数量上限与懒加载策略写入 ADR/设计文档。

### 7.4 Phase 2：核心运行可靠性与产品化基础

- **切片**：1.2、1.3、1.4、1.5、6.1、6.2、7.1、7.2、14.1、14.2、5.3a、3.1、15.2、2.4、4.2b、10.1a、10.1b。
- **设计预研**：D16 Watchdog 权限/作用域、D20 usage/成本与预算策略（在对应 Phase 3 切片开工前定稿）。
- **目标**：解决主 Session 长期运行风险、Worker 项目污染、清理与 Session 入口；在最小隔离门通过后开放单 Workspace Chat Intake（内部 Trigger 路径）。
- **准出条件**：
  - §8.1 #1 量化护栏通过：不超限、不重复决策、不丢人工约束与待办；checkpoint/epoch 轮换后状态连续且崩溃可恢复。
  - 完成多个 Ticket 后 DSH 用户 Workspace/项目列表不出现 Worker 目录；历史 Worker 注册通过 DSH API 清理；bootstrap 守卫在 profile 重置/恢复后生效；面板可查看/打开主 Session 与 Worker Session（Ungrouped/归档行为按 D5/D18 验收）。
  - 已结束且超保留期的 Ticket 可按策略清理，支持 dry-run/手动保护与磁盘告警；运行中 Worker 绝不清理；清理元数据来自 D17 契约。
  - 5.3a 最小隔离门按 D7/D8/D26 通过；3.1 只交付内部 `chat-intake` Trigger 路径，单操作者本地信任边界明确，重复确认/超时重试仅产生 1 个 Trigger/Ticket。
  - 通知级别/静默可配置，默认任务去重规则通过测试；Workspace 切换/管理 API 与聚合待人工事项可用；10.1a/10.1b 完成契约落地与评审。

### 7.5 Phase 3：运维、自治与领域泛化

- **切片**：2.5、11.2、11.3、11.4、7.3、8.2、8.3、8.4、4.3、4.4、5.3b、5.4b、9.1、9.2、9.3、10.2、10.3、3.2、3.3、14.3、15.3、12.3。
- **目标**：在多 Workspace 基础上补齐资源治理、自动恢复、非代码领域、运维生命周期、产品化入口与完整安全边界。
- **准出条件**：
  - 全局 + Workspace 配额与公平调度生效：一个 Workspace 大量任务不会饿死其他 Workspace（按 §8.1 #8 初始护栏）；预算超限有明确策略；运行指标/面板/告警可见。
  - Watchdog 按 D16 权限边界覆盖卡死、循环、长时间无报告、网络故障等场景，正常长任务/后台 Job/等待人工不被误干预；所有自动干预幂等、有审计。
  - 至少一个非代码领域 Workspace 端到端闭环（Source→Trigger→Eval→Ticket→Worker→验证→原信道交付），不依赖 git/PR；Policy/权限/审计仍有效；领域模型变更经评审（D15）。
  - 按 D11 从备份可在干净环境恢复完整部署（含 DSH Session 日志/DSH workspace 注册/配置）并通过健康检查；升级失败可回滚；单 Workspace 备份/导入/导出不影响其他 Workspace；保留/归档遵守 D13 且不破坏消息幂等与审计。
  - 完整 Worker 沙箱与每 Workspace 凭据/权限绑定落地并通过红队/隔离测试（#5 的跨 Workspace 凭据泄漏在此验收）；Chat Intake 产品化（含 Issue 路径串行化/对账）支持 Workspace 选择；#13 上游/本地缓解状态明确并有升级回归。

## 8. Epic 拆分、现状基线与验收标准

验收护栏（§8.1）中的数值为**初始建议值**，在 Phase 0B/对应任务级计划中由评审确认并版本化；测试不得用“稳定/明显降低/受控”等不可测量词结项。Policy：BACKLOG 条目仅在对应 Epic 总验收满足（或明确标注剩余依赖/阻塞）后才勾选。

### 8.1 量化验收护栏（建议初始值）

| 领域 | 可执行验收标准（初始建议） |
| --- | --- |
| 上下文治理（#1） | 强制预算 16,000 token（若 D10 确认 token API 可得）**或**由 D10 确认的 token-equivalent 字符/事件预算公式：回放 2,000 Trigger + 200 Worker Report 事件，0 次超限失败；0 次重复 Ticket/ack/result 决策；未决候选、活跃 Ticket、人工约束/停止、Policy 版本保留率 100%；checkpoint/epoch 轮换崩溃恢复后状态一致且无重复投递；soak 期间无未配置上限的增长，p95 pass 延迟不超过基线 2 倍 |
| 多 Workspace（#2） | 两个 Workspace 同时运行同一仓库/同号 Issue、克隆 Workspace 场景：0 跨 Workspace 数据/上下文/队列/健康泄漏；账号绑定/配置隔离（5.4a 范围）0 串用；凭据级“0 泄漏”归 #5 验收。旧单仓库状态迁移前后记录数/ID 映射校验一致；迁移失败 DB 哈希不变且可从升级前备份恢复；第二个 Workspace 创建/暂停/恢复测试通过 |
| Chat Intake（#3） | 内部 Trigger 路径：重复确认 10 次与确认超时重试 5 次仅创建 1 个 Trigger/Ticket；Policy 拒绝违规请求 100% 生效；agent 自身账号事件 0 次进入 intake 流程；创建有审计记录。Issue 路径（3.2）：单写者串行化下重复确认/超时重试经对账窗口后至多 1 个 Issue，并发/搜索延迟条件单独测试 |
| GitHub 可靠性（#4） | host CLI 每次尝试在配置超时内返回（默认 ≤ 90s）；Worker git/gh 按 4.2b 配置超时（网络操作初始默认 ≤ 300s，可配置）；prepare 保持默认 10 分钟（可配置）；重试次数/退避符合配置，无无限挂起；幂等测试下重复外部写入为 0；缺 `notifications` scope 时 Setup/面板诊断测试通过；GitHub Source 健康/rate limit/observe 模式展示测试通过 |
| 安全（#5） | 5.3a 前仅应用层：外部恶意内容不能改变 Policy/Mandate 决策、日志/报告不含配置 secrets；5.3b/5.4b 后：Worker 进程无法读取 home/其他 Workspace 凭据与审计库（含跨 Workspace 凭据泄漏=0），跨 Workspace 文件/网络访问测试通过，高风险操作有审计与确认路径（D26），红队用例全通过 |
| Worker 工作区（#6） | 创建 5 个 Ticket 后 DSH Workspace/项目列表新增 Worker 项为 0；session-owned cwd 下运行中 Worker Session 若显示仅允许出现在 Ungrouped 且按 D5 明确接受；Ticket 结束/归档后 Session archive 生效（历史注册清理只移除目标注册，Ticket/Session 日志/PR/目录保留）；profile 重置/备份恢复后 bootstrap 守卫阻止 Worker DSH Workspace 重建（重建数=0）；面板可打开 Worker/Master 且新增用户项目 0 |
| 清理（#7） | dry-run 输出与预期路径 100% 一致；有未提交/untracked/用户文件、运行中 Assignment、未关闭 PR（除非允许）时拒绝删除并给出原因；运行中 Worker 被清理次数为 0；超过保留期的安全 Ticket 目录/worktree/分支清理后磁盘占用按预期下降；剩余磁盘 <10% 或 work 目录超配置配额时健康告警（D13 阈值可调） |
| 资源/成本（#8） | 指标可按 Workspace/Ticket/Session 查询；全局 `maxWorkers` 下等权 Workspace 同时排队时，任一 Workspace 连续获得启动许可不超过 `max(1, ceil(maxWorkers/2))` 个（初始公平护栏，D12/8.3 可调并写入测试）；A 提交 100 任务、B 提交 1 任务时 B 在 2 个启动周期内获得许可；预算超限按配置告警/暂停；无 usage 时显示估算标识 |
| Watchdog（#9） | 模拟卡死/循环/无报告/网络故障在配置阈值内检测并按策略动作；合法长任务/后台 Job/等待人工场景误干预为 0；所有自动动作有审计且重复触发幂等；外部副作用重试经幂等键校验无重复 |
| 非代码领域（#10） | 至少 1 个领域端到端：Source 事件→Trigger→Eval→Ticket→Worker→验证→Channel 交付全链路通过，0 依赖 git/PR；Policy/权限/审计测试通过；第二个领域配置复用契约无需改核心；领域模型变更经 D15 评审 |
| 运维（#11） | 按 D11 清单备份→干净 profile 恢复→健康检查全通过（含 Session 日志/DSH workspace registry/配置）；备份频率/保留按 D11 验证（初始建议升级前强制 + 每日自动，保留 7 日/4 周或按配置）；schema 迁移失败可回滚；单 Workspace 备份/恢复不影响其他 Workspace；容量/健康异常被告警；保留/归档后旧消息重复入队为 0 |
| 测试（#12） | `pnpm check` 快速门禁稳定通过（目标 ≤ 10 分钟，可调）；慢速 soak/基准按计划运行，连续 20 次 flake < 1%；基准工件带版本可比较，阈值变更需评审记录；真实 GitHub 沙箱按 D23 频率/预算/清理策略运行，不可用时 mock/fixture 降级测试通过 |
| Preset（#13） | 若 D6 确认本地扩展点可用：用户 picker/新建/设置入口不显示两个内部 preset（或由显式高级开关控制），测试通过；若上游与本地扩展点均不可用：验收降级为描述/提示文案与误选恢复提示测试通过，BACKLOG #13 标记“受上游阻塞”，不得删除 preset 行；程序化创建/恢复与升级兼容测试始终通过 |
| Session 入口（#14） | 面板可查看/打开主 Session 与任意 Worker Session；打开操作新增用户项目 0；归档/未列出/删除目录场景有只读/兜底显示；失败/阻塞可直达恢复/重试并有权限/审计测试；Ungrouped 行为按 D5/D18 验收 |
| 通知（#15） | 普通成功任务（仅 progress 报告）产生无行动价值渠道消息 0；重复结果通知重复率 0；失败/阻塞/提问高优先级通知不被压制；按 Workspace/Source 配置生效；代理指标（每 Ticket 评论/通知数、重复率、人工响应时长）可查询；不以用户邮箱设置为确定验收 |

### 8.2 #1 主 Session 长时间运行与上下文治理

**现状基线**：主 Session 为常驻单 Session；已有 DSH `compaction-basic`/`tool-result-pruner`、Inline & Spill、链式召回与 `orchestrator_read`/`orchestrator_eval_read`；`orchestrator_route` 单次最多 20 条决策；`masterId` 直接作为 DSH Session ID 贯穿 Sessions/资源/面板；`assessment` effect 已是持久队列（并发 4），每 Eval 一张候选卡，`candidateDelivered` 后才开始 deadline。

- **1.1 幂等校验与有界候选注入**（Phase 1）
  - `Engine.decide`/`attach` 对 Trigger/Ticket ID 权威校验；重复决策检测与记录。
  - 按契约 C5 明确背压计数对象（每 Workspace 主 Session 未投递/未处理候选卡）、单批上限、持久化位置（复用/扩展现有持久 Eval/assessment 队列，不重复造队列）及与 `candidateDelivered`/deadline 关系；超出上限保持排队而非丢弃。
  - **只限制注入/展示或路由处理批次，不改变 Eval 分批与最强 Trigger basis 语义**；若需改变批语义，必须单独评审并更新 `docs/001-domain.md` 与相关测试。
  - 验收：重复 Trigger 不重复建单/回复；突发批量 Trigger 被分批处理且不丢事件；deadline 从实际投递后开始。
- **1.2 Router Context Snapshot 与预算管理**（Phase 2）
  - 从 SQLite 渲染有界工作集：活跃候选、开放 Ticket 摘要、待人工问题、人工停止/约束、Policy 版本与规则、最近少量事件、可召回对象 ID/引用。
  - 按 D10 确定的 token 或 token-equivalent 字符/事件预算主动总结/分段压缩/重建；结构化摘要保留关键状态；按 D9 预留逻辑 Router 接口。
  - 验收：§8.1 上下文护栏通过；压缩摘要字段测试覆盖全部关键状态。
- **1.3 Checkpoint、归档与链式召回**（Phase 2）
  - 周期性结构化 checkpoint；旧历史归档（保留审计与可召回）；历史 Trigger/Thread/Decision/Ticket 检索；与 11.1/D13 保留边界一致。
  - 验收：跨天/跨月回放可召回旧记录；归档不破坏幂等键/审计；checkpoint 可重建。
- **1.4 Epoch 轮换**（Phase 2）
  - 按 D9：逻辑 `masterId` 不变，物理 Session 纪元轮换；状态机处理待投递 relay/notice/AgentDelivery/prompt 历史/面板 draft key；崩溃一致性与旧 Session 只读归档。
  - 验收：强制轮换测试无消息丢失/重复投递；旧 Session 仍可审计/召回；Worker Session 不受影响。
- **1.5 上下文指标、压力测试与 soak**（Phase 2）
  - 指标接入 8.1b；小窗口回放、长会话/高事件量 soak、checkpoint/epoch 恢复回归进入 12.2。
- **总验收**：§8.1 #1 全部通过；DSH 能力结论（S-1）与 fallback 文档化。

### 8.3 #2 多项目支持与工作区隔离

**现状基线**：`Config.stateDir` 单目录锁 + 单 SQLite；`masterId` 存 KV；`Runtime` 是 `orchestrator` Cordis Service；Setup 修改进程 env；`executionRoot` 默认 `<stateDir>/work`；`WorkerSlots` 读全局 `executor.maxWorkers`；无多 Workspace 配置/迁移/鉴权。

**Router 边界**：每个 Workspace 强制独立逻辑主 Session/Router（独立 `masterId`、上下文与记忆），不共享 Router 对话状态；跨 Workspace 共享/协作留待 A2A（本期非目标）。

- **2.1a Superagent Workspace 模型、Host 注册库、存储布局与 ID 规则**（Phase 1）
  - 按 D1/D2/D25 与契约 C2：Workspace 字段/状态机/配置继承优先级；Workspace 独立 stateDir/SQLite；Host 元数据库权威保存注册/生命周期/全局配额配置/调度许可与租约，可重建聚合索引/rollup；跨库操作 saga/幂等修复/孤儿清理；ID 命名空间（DSH SessionId、URL/API、聚合键）与 Workspace 数量上限/懒加载/文件权限。
  - 验收：双 Workspace 同仓库/同号 Issue/克隆 Workspace 下 DSH SessionId 与面板路由无冲突；Host 索引重建测试通过；跨库故障注入后无幽灵 Workspace/孤儿 DB 不被误删（按策略标记可清理）。
- **2.1b 旧状态迁移到 default Workspace**（Phase 1）
  - 使用 11.1a 迁移框架；迁移前检查、后校验、失败回滚、升级前备份；保留 default Workspace 旧 DSH Session ID 或显式映射。
  - 验收：旧 Ticket/Trigger/Thread/Decision/Settings/Prompts/Session 可读取恢复；校验失败回滚原状。
- **2.2a Host/CoreRuntime 拆分与单 Workspace 兼容**（Phase 1）
  - 全局 Host 持有唯一 `orchestrator` Service、Web/模型连接/调度入口；CoreRuntime 为普通组合对象；单 Workspace 行为无回归。
- **2.3 配置/数据/Source 作用域与配置继承**（Phase 1）
  - Settings/Prompts/Policy/允许名单/Source 实例/KV/Effects 队列/Health 命名空间按 Workspace 隔离；按 D25/C2 实现模板/Workspace 显式覆盖/全局默认的继承优先级；定义 `WorkspaceEnvPort` 接口供 5.4a 实现（2.3 不依赖 5.4a 实现）。
- **2.2b Source 插件宿主与事件/HTTP/Health 隔离**（Phase 1）
  - 按 D3 与契约 C1：Source 插件只注册 kind 工厂，Host/Runtime 按 Workspace 启动 `SourceContext` 与轮询循环（含 start/stop/pause、deployment/commands/env/storage/health 命名空间）；`Sessions`/`DshExecutor` 全局事件按 owner 过滤或由 Host 分发；HTTP/Health 带 Workspace 命名空间。
  - 验收：双 Workspace 事件不串扰、不误装饰/误恢复其他 Workspace Session；HTTP 路由与 Health 条目归属正确；现有 GitHub/Feishu 插件迁移回归通过。
- **2.2c 多 Workspace 生命周期**（Phase 1）
  - 按 D25 状态机实现加载/暂停/卸载/恢复；与 Host 关闭/崩溃恢复顺序明确；单 Workspace 重配不打断其他 Workspace。
- **2.4 管理 API 与面板 Workspace 切换**（Phase 2）
  - API/路由作用域与 D18 权限范围；面板创建/切换/归档 Workspace；聚合待人工事项、按 Workspace 隔离详情。
- **2.5 Workspace 生命周期 API**（Phase 3）
  - 导入/导出（工具在 11.3）、暂停、归档、删除、恢复；不替代 11.2/11.3 备份恢复；旧状态迁移已在 2.1b 收口。
- **2.6 Host 全局调度最小版**（Phase 1）
  - 按 D12/C3：Host 元数据库持有跨 Workspace 全局 worker slot/配额配置/许可租约；Workspace 内 `launch`/`delivery` 持久化排队任务并申请带 fencing token 的许可；全局 `maxWorkers` 不因多 Workspace 失效；崩溃后回收/过期租约并恢复排队；8.3 在其上实现配额/权重/优先级/背压。
- **总验收**：§8.1 #2 全部通过（逻辑/数据/账号绑定隔离；凭据级隔离归 #5）；A2A 明确保持非目标；默认禁止跨 Workspace 上下文与授权泄漏；实际安全隔离边界以 5.3b/5.4b 为准（2.x 仅逻辑/数据/账号绑定隔离）。

### 8.4 #3 自然语言需求入口（Chat Intake）

**现状基线**：需求仅来自 Source（GitHub/Feishu）；部署只有 agent 账号 CLI；GitHub Source 过滤自身账号事件；`Sessions.decorate` 只装饰 master/worker；`gh issue create` 无服务端幂等键。

- **3.1 最小版（单 Workspace，内部 Trigger 路径）**（Phase 2）
  - 按 D14 确定身份与 Policy 路径：内部 `chat-intake` SourceKind/入口，以配置的操作者身份（在 intake Source 的允许名单内，单操作者本地信任边界，不可在对话中切换/伪造）生成 Trigger，走正常 gate/Mandate/Ticket/Worker；**不使用 agent 账号自建 Issue @ 自己**；3.1 不包含 GitHub Issue 创建路径。
  - 确定性确认：独立确认工具/参数 + 确认 token + 本地 receipt + 幂等键；重复确认/超时重试返回同一结果；Policy 拒绝路径与审计。
  - 明确 intake Session 的预设/工具注册与 #13 关系；不伪装主 Session，不绕过 Policy。
  - 依赖 5.3a 最小隔离门；测试覆盖重复确认、超时重试、Policy 拒绝、自身账号过滤、审计。
- **3.2 产品化入口（含 Issue 路径）**（Phase 3）
  - Web/Chat SourceKind 或面板 intake API；目标 Workspace/仓库选择（2.4）；确认状态机、去重、对话历史保存与隐私边界。
  - 若提供 GitHub Issue 创建路径：需单写者串行化 + 本地 receipt + 预搜索/HTML marker 对账窗口（考虑搜索延迟/并发确认），测试其对账后至多 1 个 Issue；否则仅生成 Trigger。
- **3.3 非 GitHub 领域入口**（Phase 3）
  - 基于 10.2 的 Source/领域模板生成对应事件/工单。
- **总验收**：§8.1 #3 全部通过（Trigger 路径与可选 Issue 路径分开验收）；端到端正常产生主 Session 路由、Ticket、Worker 与结果（或原信道交付）。

### 8.5 #4 GitHub 连接、权限与通知可靠性

**现状基线**：GitHub Source 已有 observe 开关、失败阈值、健康条目、ETag/since/cursor、重试 map、24h 放弃；宿主 `Commands` 已有 90s 超时与 `CliError`；Worker git/gh 走 `runAsWorker`/shim（prepare 默认 10 分钟）；worker gitconfig 隔离已存在。

- **4.1 Setup 权限与模式诊断**（Phase 0B）
  - 检测 token scopes（`notifications`/`repo`/`workflow`）与 push 权限；缺失时面板给出 `gh-agent auth refresh -h github.com -s notifications` 等可操作诊断；明确展示 notifications 与 observe-all 模式及噪音/配额影响；GHES 保持非目标说明。
- **4.2a 宿主 CLI/git 网络韧性与配置作用域**（Phase 0B）
  - 按 D24/C4：部署/Workspace/Worker 配置作用域与优先级、生效诊断；`Commands`/宿主 git 操作超时矩阵、错误分类（DNS/TLS/HTTP 限流/认证/冲突）、有限重试与退避、幂等键；代理/DNS/`http.curloptResolve` 等不写全局用户配置。
  - 验收：超时/重试/错误分类矩阵测试；外部副作用重试不重复；缺配置诊断可读。
- **4.2b Worker git/gh 韧性、shim/wrapper 与 prepare 契约**（Phase 2）
  - 单独设计 Worker shell/`runAsWorker`/`prepare` 的超时、重试、错误诊断、幂等与凭据 wrapper（依赖 D4/D17/D24/5.4a）；网络操作初始默认单次超时 ≤ 300s（可配置），prepare 保持默认 10 分钟（可配置）；不改宿主 `Commands` 冒充 Worker 行为。
- **4.3 GitHub Source 健康与配额补缺**（Phase 3）
  - 在现有能力上补齐 rate limit 监控、健康失败计数、observe 模式展示、观察流去重与降噪（与 15.x 配合）；验收：健康/限流/降噪测试与 API 使用指标（8.1b）可见。
- **4.4 Git Data API fallback**（Phase 3）
  - 按 D22：push 重试耗尽后 API 创建 commit/branch/PR；保持 author/branch/PR/worktree 一致、幂等与审计；API 也失败时清晰失败。
- **总验收**：§8.1 #4 全部通过。

### 8.6 #5 安全、凭据与权限隔离

**现状基线**：Router/Worker 以 `danger-full-access` + 操作者 OS 用户运行；shim/wrapper 仅选择凭据不做进程隔离；subprocess 仅剥离 ambient 敏感名/`DSH_*`，显式 env 合并后不会被剥离；默认权限 preset 只有 `workspace-write`+ask 与 `danger-full-access`+never，`read-only` 为 sandbox mode 需自定义 preset；`ask` 在无答案者时 fail-closed。

- **5.1 威胁模型与外部内容防护**（Phase 1）
  - 外部输入（GitHub/Feishu/文档/IM）标记不可信；在 Eval/route/写操作前设置 Policy/Mandate 复核点；建立提示词注入红队用例与测试；输出威胁模型与明确边界（5.3b 前不宣称防泄露 secret 的 OS 边界）。
- **5.2 凭据卫生、日志脱敏与审计事件模型**（Phase 1）
  - 按 D8：凭据不进模型提示词/上下文/日志/报告/显式 env；输出脱敏；高风险操作审计事件模型（外部写入、凭据调用、命令执行、跨 Workspace 访问）与审计存储位置；明确沙箱前审计不防篡改。
- **5.3a 最小隔离门**（Phase 2，3.1/10.2 前置）
  - 按 D7/D8/D26：评估并落地最小限制（受限权限 preset、必要时自定义 `read-only` preset、受限凭据 wrapper/独立配置目录、高风险工具限制、日志脱敏）；无人值守 Worker 的 `ask` 默认自动拒绝或走面板审批（带超时/审计），不得挂起或静默升级；明确验收边界并测试；若无法满足最小安全要求，3.1/10.2 不得开工。
- **5.3b 完整 Worker 沙箱**（Phase 3）
  - 按 D7/D8/D26：OS 用户/容器/网络/挂载/可执行限制、凭据代理与本地内网资源兼容、高风险操作人工确认、审计存储防篡改与隐私保留；通过跨 Workspace 凭据隔离测试（“0 跨 Workspace 凭据泄漏”在此验收）。
- **5.4a 每 Workspace 最小执行环境/账号绑定**（Phase 1）
  - 按 D4/D24：每 Workspace 独立 shim/config/凭据包装或全局 dispatcher（按 cwd/git includeIf 分派）+ 显式 env 仅用于 `runAsWorker`/prepare 且不放凭据；不按 Workspace 修改进程级 `process.env`；单 Workspace 重配不影响其他 Worker。
- **5.4b 每 Workspace 权限/凭据绑定与审计面板**（Phase 3）
  - 每 Workspace/Source 绑定账号/权限范围；审计查询面板；与 5.3b/8.1b 联动。
- **总验收**：§8.1 #5 分阶段通过；5.3a 与 5.3b 边界清晰并有安全测试证明；跨 Workspace 凭据泄漏=0 在 5.3b/5.4b 后验收。

### 8.7 #6 Worker 工作区可见性

**现状基线**：`Sessions.ensure` 对每个 Ticket 目录调用 `workspaceRegistry.create(cwd)`；DSH 已有传 `cwd` 不传 `workspaceId` 创建 Session（不加入 DSH Workspace；两者都不传时默认 `process.cwd()`）、`workspaceRegistry.delete`（只删注册保留目录/Session 日志）、`archiveSession`（活跃 Session 默认拒绝，除非 `stopActivity`）、同路径复用 DSH Workspace；未归属 DSH Workspace 的 Session 在 DSH 侧栏 `Ungrouped` 显示；`WorkspaceRegistry.bootstrap()` 在 registry 未初始化/重置/恢复不完整时会按 canonical cwd 重建 DSH Workspace；历史条目由 DSH storage backend 持久化（路径随 profile/backend 配置，BACKLOG 观察到 workspace.json），必须经 DSH API 操作，不能直接手改；`openKnownSession` 对未列出 Session 抛 `not-listed`。

- **6.1 DSH Worker Session 可见性方案落地**（Phase 2）
  - 按 D5/S-5：优先用 `sessionController.create({ cwd: ticketDir })` 且不传 `workspaceId`（session-owned cwd），验证 UI/侧栏/Ungrouped/恢复/`openKnownSession`；接受“运行中 Worker Session 仅出现在 Ungrouped、不出现在 DSH Workspace/项目列表”或按 D5 结论采用每 Ticket 临时 DSH Workspace + 结束时 `delete` 注册 + `archiveSession`；**不使用“共享 DSH Workspace + 独立 cwd”**。
- **6.2 归档/清理 Worker 工作区注册、bootstrap 守卫与历史条目**（Phase 2）
  - Ticket 结束/停止/归档后通过 DSH API `archiveSession`（必要时 `stopActivity`）并清理遗留 DSH Workspace 注册；一次性历史清理工具（dry-run + 报告）不删 Ticket/Session 日志/PR/用户目录；不直接编辑 DSH storage 文件。
  - 增加 bootstrap 守卫/清理：启动与备份恢复/registry 重置后检测并删除位于内部执行根目录下的 Worker DSH Workspace 注册、归档对应 Session，防止 `WorkspaceRegistry.bootstrap()` 把 Worker cwd 重新聚成 DSH Workspace（测试覆盖）。
  - 验收：§8.1 #6 全部通过；Ungrouped/归档行为符合 D5/D18。

### 8.8 #7 Worker 目录、worktree 与分支生命周期清理

**现状基线**：每个 Ticket 在 `<stateDir>/work/<worktree_name>` 创建目录；典型 prepare 命令创建 git worktree/branch，但 `Ticket.execution` 只有 name/directory/assignment，没有结构化 repo/worktree/branch 元数据；完成/失败后无清理策略；无磁盘配额/告警规则。

- **7.1 清理元数据/Prepare 契约、安全检查与 dry-run**（Phase 2）
  - 按 D17/C6：声明式 prepare 元数据契约（sidecar/元数据文件/约定环境变量，兼容旧 prepare 命令；不猜测任意命令副作用），记录清理状态。
  - 安全检查：无运行 Assignment、无未提交/untracked/ignored 或用户文件（或先打包备份）、PR 状态合适、不触碰用户主仓库；失败/阻塞 Ticket 默认可恢复；不删除 fork/保护分支/远端分支；dry-run。
- **7.2 保留期 Janitor 与清理执行**（Phase 2）
  - 可配置保留期；`mark archived → 隐藏/归档 DSH Workspace 注册 → 删除 worktree 与目录 → 仅安全时删本地分支`；支持手动归档/保留/删除、启动扫描孤儿目录、大目录压缩归档；Effects/Passes 幂等可观察；运行中 Worker 绝不清理；磁盘配额/剩余空间告警阈值按 D13 配置（初始建议剩余 <10% 或 work 目录超配额告警）。
- **7.3 历史遗留清理整合与报告**（Phase 3）
  - 与 11.4 保留/归档和容量指标联动；一次性历史遗留清理与报告。
- **总验收**：§8.1 #7 全部通过；审计/Ticket/日志/PR/恢复能力不受影响；磁盘配额/告警符合 D13。

### 8.9 #8 资源配额、成本与可观测性

**现状基线**：仅全局 `executor.maxWorkers`（当前 3）由 `WorkerSlots` 控制；`RetryHealth` 暴露模型预算等待；无 Workspace 配额、公平调度、token/成本统计、队列/延迟指标；指标存储尚未定归属。

- **8.1a 指标契约与进程内健康桥接**（Phase 0B）
  - 定义统一 metric 接口/tag 维度（Workspace/Ticket/Session）与 HealthBoard/概览桥接；不持久化、不决定存储归属（契约 C7 输出供 D19）。
- **8.1b 持久化指标存储/聚合/保留/基数控制**（Phase 1）
  - 按 D19/D1/C7 决定存储位置；保留期、基数上限、脱敏、聚合与查询接口；指标供 #1/#4/#7/#8/#9/#11/#14/#15 复用。
- **8.2 模型用量/成本统计与预算策略**（Phase 3）
  - 按 D20/S-8：记录 token/模型/耗时/估算成本（来源/精度明确）；预算周期与硬限制/软告警行为；按 Workspace/Ticket/Session 归因。
- **8.3 Host 配额与公平调度**（Phase 3）
  - 在 2.6 Host 调度器上实现 Workspace 配额/权重/优先级、有界队列、公平调度与背压；按 §8.1 #8 初始公平护栏（等权连续许可 ≤ `max(1, ceil(maxWorkers/2))`）扩展并写入测试。
- **8.4 运行指标、面板与可选导出**（Phase 3）
  - 队列等待、Worker 启动/完成/失败/阻塞时长、上下文使用/压缩/召回/重复决策、GitHub API 使用率；面板异常展示；可选 Prometheus/OTel 导出（遵守 D19 隐私/基数）。
- **总验收**：§8.1 #8 全部通过。

### 8.10 #9 Watchdog 与任务级自愈

**现状基线**：已有 HealthBoard、失败重试、备份恢复、重启 Recovery Note、Assignment/Report/健康事件；无任务进展监控、无外部 Watchdog、无异常干预策略；Watchdog 自身权限/作用域未定义。

- **9.1 进展信号与异常检测（先告警）**（Phase 3）
  - 按 D16 明确 Host/Workspace 作用域、最小权限与上下文边界；从 Session 事件、工具调用、报告、Assignment 状态提取最后进展时间、轮次/token 消耗、重复模式、范围偏离；区分合法长任务/后台 Job/等待人工；阈值按任务类型/Workspace 配置。
- **9.2 分级干预、幂等与防误杀**（Phase 3）
  - 询问/提醒→暂停→停止/重试→通知人工；基础设施错误退避追查；自动干预与外部副作用重试必须通过对象/消息幂等键校验，幂等、有审计、防误杀与冷却；与人工确认边界明确；与 8.3 配额/调度联动。
- **9.3 Watchdog 服务化与面板**（Phase 3）
  - 外部 Watchdog 服务/定时 Session 或 Pass；人工可读故障报告与面板入口（修正提示词/暂停 Source/调整规则）；与 7.2 停止/清理联动。
- **总验收**：§8.1 #9 全部通过；Watchdog 权限/上下文边界按 D16 文档化并测试。

### 8.11 #10 非代码领域泛化

**现状基线**：核心领域模型通用，但通用模块存在 GitHub/Feishu 特例（`docs/007-architecture.md` Source-specific dependencies：Outbox 字数限制、links/cards/resources、Runtime `pullEndNotices`、Executor PR 绑定、MasterAssessor 仓库读取、内置 skills/Setup 字段等）；`Ticket.execution`/面板/提示词默认假设代码仓库/PR；尚未确定 Artifact/Verification 模型。

- **10.1a 通用模块去 GitHub/Feishu 硬编码（行为保持重构）**（Phase 2）
  - 逐项清理 Source-specific dependencies；**行为保持、不引入新抽象契约**，不依赖 D15；完成标准可验证：列出的通用模块不再直接引用 GitHub/Feishu 专属逻辑/字段，相关测试通过，`docs/007-architecture.md` 更新；`docs/001/003/004` 等受影响文档同步。
- **10.1b Executor/Artifact/Verification/Channel 契约落地与领域模型评审**（Phase 2）
  - 按 D15/S-11 产出的契约实现适配层与通用交付物/验收证据/Channel；非 DSH Executor 未经批准仍非目标；如改动领域模型需单独设计评审与迁移影响说明（D15 已评审）。
- **10.2 Workspace 领域模板与首个 Pilot**（Phase 3）
  - 按 D25/C2 领域模板/schema（Source/Executor/Channel/技能/提示词/Policy/验收规则继承覆盖）；至少一个非代码领域端到端（如学习计划/知识管理，或电商可控 API 场景）：Source 事件→Ticket→Worker→验证→原信道交付。
- **10.3 非代码写操作安全、领域化文案与第二领域验证**（Phase 3）
  - 外部写操作权限/确认/幂等；面板/术语去掉仓库/PR 默认假设；第二个领域复用契约无需改核心。
- **总验收**：§8.1 #10 全部通过；不依赖 git/PR，Policy/权限/审计仍有效。

### 8.12 #11 部署运维与数据生命周期

**现状基线**：单个 `stateDir`（SQLite/锁/worktrees/shim）、profile 配置、管理脚本；升级需手动备份，schema 11 单步迁移且新库不能被旧版本打开；无自动备份/恢复命令、无多 Workspace 存储布局、无完整启动/升级兼容检查；DSH Session 日志/DSH workspace 注册位于 DSH profile storage，不在 `stateDir`；旧记录默认永久保留；无备份频率/保留策略。

- **11.1a 多库 schema 迁移引擎与启动/升级检查**（Phase 1）
  - 按 D1：Host 元数据库与各 Workspace DB 的 schema 版本、迁移顺序、事务/失败回滚、旧版本兼容/新版本拒绝、升级锁、启动检查（schema/版本/配置/preset/锁/端口/磁盘）；迁移测试覆盖成功/失败/部分失败/版本偏斜。
- **11.1b 升级前最小备份与回滚演练**（Phase 1）
  - 升级前备份 `stateDir` 数据库/配置（含 WAL 一致性），迁移失败保持原状；恢复演练与验证；完整 profile/Session 日志恢复在 11.2。
- **11.2 完整备份/恢复与校验**（Phase 3）
  - 按 D11 清单：Workspace SQLite/Host 元数据库、DSH profile storage（Session 日志、DSH workspace 注册）、配置/profile、worktree（按决策）；一致快照（排空/停止、`sessionPersistence.flush`、SQLite online backup）、manifest、校验、干净 profile 恢复命令与健康检查；按 D11 验证备份频率（初始建议升级前强制 + 每日自动）、保留（初始建议 7 日/4 周）、加密/异地决策（未实现则明确记录风险）。
- **11.3 单 Workspace 备份/导入/导出/恢复验证**（Phase 3）
  - 复用 2.5 生命周期 API 与 11.2 工具；单 Workspace 恢复不影响其他 Workspace；旧单仓库迁移已由 2.1b 收口，不重复。
- **11.4 保留/归档、热冷分离、tombstone 与容量健康**（Phase 3）
  - 按 D13 处理幂等/审计保留冲突（outbox receipts、trigger/disposition/decision、KV 历史）；归档元数据/可恢复；磁盘配额/剩余空间、DB/WAL/日志/锁/端口/来源健康告警（接 8.1b，初始建议剩余磁盘 <10% 或 work 目录超配额告警）。
- **总验收**：§8.1 #11 全部通过。

### 8.13 #12 测试与回归基准

**现状基线**：现有 vitest 套件（含领域/存储/面板/文档/模型文本预算测试）；仓库无 `.github` CI；无统一 fake clock/故障注入/soak runner；真实 GitHub 沙箱无清理/成本策略/预算。

- **12.1a1 测试基础设施核心**（Phase 0B）
  - fake clock、DSH fake host/session、确定性事件回放、强制小上下文窗口基础夹具；供所有回归测试复用。
- **12.1a2 故障注入矩阵与 soak/benchmark runner**（Phase 0B）
  - GitHub DNS/TLS 超时、API 限流、git push 失败、网络断开、模型失败/预算等待、Worker 卡死/循环等故障注入；soak/benchmark runner 与基准结果采集。
- **12.1b CI 快慢分层与基准基线策略**（Phase 0B）
  - 按 D23 建立 CI（建议 GitHub Actions）与快速门禁（`pnpm check` + 单元/集成）、慢速/定期 job（soak/benchmark/真实沙箱）；明确凭据/分支保护/工件存储、基准版本化、阈值变更评审与 flake 策略。
- **12.2 场景回归套件**（全程，随各切片交付）
  - 上下文回放/轮换（#1）、多 Workspace 隔离/迁移（#2）、GitHub 故障（#4）、安全红队（#5）、Worker 生命周期/UI/preset/通知（#6/#7/#13/#14/#15）、Watchdog（#9）、非代码 E2E（#10）、运维恢复（#11）。
- **12.3 真实 GitHub 沙箱端到端**（Phase 3）
  - 按 D23：专用测试仓库与账号身份；每轮创建后清理/归档规则、预算与噪音上限、失败告警；可在 CI 定期或手动触发，不阻塞快速门禁；无外部仓库预算时以 mock/fixture 降级并记录。
- **总验收**：§8.1 #12 全部通过；每个功能/修复附带失败复现用例；基准可比较、可追踪。

### 8.14 #13 Agent Preset 可见性与误选防护

**现状基线**：本仓库可核查的 `@deepseek-ai/dsh-agent-preset-registry@0.3.0-rc.4` 中 `AgentPreset` 信息无 hidden/internal；`@deepseek-ai/dsh-agent-preset` 与客户端 preset picker 包不在本仓库依赖中；`cordis.patch.yml` 已用注释/描述说明仅供内部使用；误选恢复提示仅依赖描述文案。

- **13.1a Preset picker 扩展点 Spike 与上游方案**（Phase 0A）
  - 检查 DSH app/profile 实际安装或显式补 devDependency；验证客户端扩展点/包；产出上游内部/隐藏/可选元数据提案（`internal`/`hidden`/`selectable`），registry/API 保留完整列表、UI 默认过滤；确定“显示内部 preset”高级开关需求；明确 DSH 升级/兼容矩阵。
- **13.1b 上游 internal preset 元数据与 DSH 升级兼容回归**（Phase 1，外部可延迟）
  - 上游元数据实现后升级 DSH 依赖，修正文档版本漂移，增加升级兼容回归；触发条件：上游版本发布或每 2 个迭代/每季度复审；若 Phase 1 结束仍无上游，保持本地缓解 + 标记阻塞。
- **13.2 本地过滤/提示与误选恢复提示**（Phase 0B）
  - 按 D6：若扩展点可用则过滤两个内部 id；否则仅增强文案/提示；**不删除 preset 行**；为已误选 Session 提供识别/恢复提示（与 3.1/14.2 协同）。
- **13.3 Preset 可见性验收与升级回归测试**（Phase 1）
  - 按 §8.1 #13 条件验证：本地扩展点可用时断言默认用户入口不可见（或高级开关控制）；否则验证文案/误选提示与上游阻塞标记；始终验证程序化按 id 创建/恢复成功、已有 Session 可恢复。
- **总验收**：§8.1 #13 通过（含上游不可用时的条件验收与阻塞标记）。

### 8.15 #14 主 Session / Worker Session 查看入口

**现状基线**：面板已有 `openSession` → `openKnownSession` 打开能力；`openKnownSession` 在 catalog 未列出/未 ready 时抛 `not-ready`/`not-listed`；面板 draft key 使用 `masterId`；HTTP API 无用户模型；Worker Session 依赖 DSH 项目/侧边栏暴露；未归属 DSH Workspace 的 Session 在 Ungrouped 显示。

- **14.1 Session 元数据投影**（Phase 2）
  - Ticket ↔ Worker Session（ID、状态、模型、最后活动、上下文/运行状态、目录、PR）；逻辑主 Session ↔ 当前 epoch 物理 Session（D9）；已归档/删除目录处理；数据来自 Store/DSH Session 状态且有测试。
- **14.2 面板 Session 入口与只读/受控打开**（Phase 2）
  - 按 D5/D18/C8：复用 `openSession`/`openKnownSession`；验证归档/隐藏/未列出 Session 的打开行为，提供只读 transcript 或刷新 catalog 后的受控打开兜底，默认不提升为用户项目；主 Session 稳定入口；打开操作不新增 DSH 用户项目；明确单操作者本地边界。
- **14.3 Session 交互权限、失败直达与审计**（Phase 3）
  - 按 D18：查看/发消息权限边界（本机操作者）与审计；失败/阻塞直达恢复/重试；与 5.2/5.4b 审计联动。
- **总验收**：§8.1 #14 全部通过。

### 8.16 #15 通知打扰控制

**现状基线**：`OutboundMessage.kind`（acknowledgement/reply/notice）、`ReplyRequest.purpose`（acknowledgement/answer/result/attention）与 report `progress` 已存在；现有代码已按规则控制 ack/answer/result/attention，progress 默认不单独转发；`pullEndNotices` 等仍可能与其他结果消息叠加；GitHub 邮件噪音部分由用户账号设置决定。

- **15.1a 通知现状基线测量与分类映射**（Phase 0A）
  - 对齐现有 `OutboundMessage.kind`/`ReplyRequest.purpose`/report `progress`，测量实际重复源（progress/result/PR 结束/交叉引用），输出通知分类映射、白名单与系统可控代理指标口径；产出 D21 证据。
- **15.1b 通知去重/合并规则落地**（Phase 0B）
  - 按 D21 落地合并确认/结果、去掉重复进度与无意义交叉提醒/纯 CI-review 噪音；保留失败/阻塞/提问高优先级；回归测试（不改变 Eval 领域语义）。
- **15.2 按 Workspace/Source 通知级别、静默/摘要与 GitHub 引导**（Phase 2）
  - 通知级别（仅结果/仅需人工/正常/静默/摘要批处理）按 Workspace/Source 配置；GitHub Watch/Email/Unsubscribe 配置引导但系统侧不依赖；面板集中呈现待人工事项；审批通知（D26）路由人可读。
- **15.3 通知代理指标与验收**（Phase 3）
  - 系统可控代理指标（每 Ticket agent 评论/通知数、重复率、人工响应时长）接 8.1b；不以“用户邮箱噪音明显降低”作为确定性验收。
- **总验收**：§8.1 #15 全部通过。

## 9. BACKLOG 设计问题覆盖矩阵

| 条目 | BACKLOG 中需要进一步设计的问题 | 覆盖位置 / 结论 |
| --- | --- | --- |
| #1 | 长期记忆分层；预算与触发策略；压缩保真；避免重复决策；长程检索；监控可观测；压力测试 | 1.2（分层/预算/保真）、1.1（幂等/C5 背压）、1.3（checkpoint/检索）、1.5（指标/压测）、D9/D10、12.2 |
| #2 | 数据模型/存储/迁移；每 Workspace 独立 Router；多领域配置；凭据隔离；全局并发/配额；生命周期；A2A/共享知识 | 2.1a/2.1b（Workspace 模型/存储/迁移）、2.2a/2.2b/2.2c/2.3（每 Workspace 独立 CoreRuntime/masterId 与作用域/配置继承）、5.4a/5.4b（账号绑定/凭据隔离；凭据级隔离归 #5）、2.5、2.6/8.3、2.4；A2A 明确非目标；多领域见 10.x |
| #3 | 发起身份/审计；确认语义；防重复；与 Workspace 关系；对话历史/隐私；非 GitHub 入口 | D14、3.1（内部 Trigger/身份/确认/幂等/审计）、3.2（Issue 路径/Workspace 选择/历史/隐私）、3.3/10.2 |
| #4 | token scope 检测兼容；可重试操作与幂等；GitHub API fallback 一致性；代理/DNS 配置作用域与凭据安全 | 4.1、4.2a/4.2b、4.4、D22、D24；GHES 明确非目标 |
| #5 | 文件系统/网络隔离级别；凭据代理兼容本地服务；高风险人工确认；提示词注入威胁模型；日志脱敏与隐私保留 | D7/D8/D26、5.1、5.2、5.3a/5.3b、5.4b |
| #6 | DSH 是否支持隐藏/归档；清理时机/保留周期；目录仍在磁盘时恢复与审计；与多 Workspace 命名空间接口 | D5、S-5、6.1、6.2（bootstrap 守卫/Ungrouped/归档）、7.1/7.2、2.1a；使用 DSH 既有 API 而非手改 storage |
| #7 | 与 Recovery Note 冲突；未提交/untracked/用户文件；分支清理边界；磁盘配额/告警/人工入口 | D17、7.1（安全规则/恢复规则）、7.2（分支/保护/fork 与磁盘配额/告警）、11.4 |
| #8 | 成本归因/定价；硬限制 vs 软告警；指标采样与隐私；多 Workspace 调度/公平性 | D19/D20、8.1b、8.2、8.3、8.4 |
| #9 | Watchdog 自身权限/上下文边界；阈值配置；自动修复与人工确认边界；通知渠道 | D16、9.1、9.2、9.3、15.2 |
| #10 | Executor 接口与 DSH 关系；非代码 ready/验证/交付；外部写权限/确认/幂等；面板术语与领域化 | D15/S-11、10.1a/10.1b、10.2、10.3；是否支持非 DSH Executor 由 D15 决定 |
| #11 | 备份一致性/频率（Session 日志/worktree）；加密/权限/异地/隐私；单 Workspace 备份恢复；升级失败回滚边界 | D11（含备份频率/保留/加密/异地）、S-9、11.1a/11.1b、11.2、11.3、11.4 |
| #12 | 真实 GitHub 测试成本/噪音/清理；回归门禁指标/阈值；确定性回放与时间/网络依赖隔离 | 12.1a1/12.1a2、12.1b、12.2、12.3、D23、§8.1 |
| #13 | 隐藏元数据归属（声明/property/配置）与高级开关；影响 UI picker 还是 API/管理页；误选后提示与恢复 | D6、13.1a/13.1b、13.2、13.3（含条件验收与阻塞标记） |
| #14 | dsh-superagent 面板与 DSH 会话界面分工；内嵌 transcript vs DSH UI 与 hidden workspace；归档/删除目录处理；权限与审计 | D5、D18、14.1、14.2、14.3 |
| #15 | 确认回复是否必须；邮件/IM 设置边界；多 Workspace 通知聚合/静默/升级 | D21、15.1a/15.1b、15.2、15.3；系统验收使用可控代理指标 |

## 10. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| DSH 上游不支持 preset 隐藏，或本地扩展点也不可用 | #13 无法完全达成，但可保留上游依赖 | S-6/13.1a 先行检查 DSH app/profile 安装；13.2 仅做文案/提示 + 上游清单；D6 条件验收与阻塞标记；不删除 preset 行 |
| DSH session-owned cwd 仍在 Ungrouped 显示，或 bootstrap 重建 DSH Workspace | #6/#14 验收与备份恢复后回归 | S-5 验证 Ungrouped/archive/bootstrap/openKnownSession；D5 明确接受范围或改每 Ticket 临时 DSH Workspace + delete；6.2 启动/恢复 bootstrap 守卫；只读 transcript 兜底 |
| #2 Workspace 重构范围蔓延、共享文件冲突 | 阻塞主路径、引入回归 | 切片拆分 2.1a/2.1b/2.2a/2.2b/2.2c；D1/D2/D3/D25 定稿 + 契约 C1/C2/C3 冻结；默认单 Workspace 兼容；跨库故障注入与迁移回滚；共享文件 owner 协调 |
| 多库跨库一致性/ID 冲突/全局配额失效 | 数据错乱、Session 冲突、资源绕过 | D2 命名空间与迁移映射；Host 元数据库权威边界/saga/索引重建；D12 许可/租约/fencing + 2.6 Host 全局调度；双 Workspace 同仓库/克隆测试 |
| D4 环境注入方案在 DSH 模型驱动 shell 不可行或显式 env 泄露凭据 | 多 Workspace 账号串用/凭据暴露 | S-4 验证模型驱动 shell env 来源；fallback 为单一全局 dispatcher + git includeIf + 每 Workspace 配置目录；显式 env 不放凭据；凭据只经 wrapper/proxy；不按 Workspace 改 process.env |
| 存储布局决策错误导致二次迁移 | 迁移成本与风险 | S-3/D1 证据与评审；11.1a 迁移框架先行；2.1b 迁移前备份/校验/回滚与演练 |
| 上下文压缩/轮换丢失关键状态、重复决策或消息丢失 | 错误路由、重复接单/回复 | 权威状态与上下文分离；决策前 DB 幂等校验；结构化保真字段；D9 状态机与崩溃恢复测试；小窗口回放/soak（§8.1 #1 含 token/字符 fallback） |
| 安全基础被功能开发越过，或在沙箱前宣称安全 | 提示词注入/凭据泄露/审计可篡改 | 5.3a 门先于 #3.1/#10.2；5.3b/5.4b 完整沙箱与凭据代理/审计边界；D26 无人值守审批策略；红队测试；明确 5.1/5.2 验收边界；凭据隔离验收归 #5 |
| Chat Intake 身份伪造/重复创建或 Issue 搜索延迟导致重复 | 不受控工单或重复 Issue | 3.1 仅内部 chat-intake Trigger + 配置操作者身份 + 单操作者信任边界 + receipt/幂等键；Issue 路径推迟 3.2 + 单写者串行化 + marker/预搜索对账 |
| 决策门自指/外部等待无期 | 阶段无法启动或无限拖延 | §4 决策证据仅来自独立 Spike/设计预研/前置切片；Phase 0A 清单与契约产出；D15/D21/D14 等已重排；上游项设复审日期/触发条件与 fallback |
| Phase 容量估算失真/切片过载 | 计划延期、返工 | S-7a/b、S-2a/b、12.1a1/a2 拆分；按 Phase 汇总人日区间；L 切片必须再拆；共享文件 owner 与接口冻结；启动时确认团队容量 |
| 通知规则改动导致重要事项漏报 | 人工响应延迟 | D21 基线测量与白名单（失败/阻塞/提问）；代理指标与回归测试；级别/静默可配置；灰度发布 |
| Git 网络故障不可完全消除、Worker git/gh 与宿主行为不同 | Worker prepare/交付失败 | 4.2a/4.2b 分线设计；D24 配置作用域；超时/错误分类/重试/退避/幂等；4.4 Git Data API fallback；健康条目与告警 |
| 自动清理误删用户代码/分支 | 数据丢失 | D17 prepare 契约 + 7.1 安全前置检查；dry-run；未提交/untracked 打包或拒绝；运行中绝不清理；保护分支/fork；磁盘阈值告警 |
| 保留/归档破坏消息幂等或审计 | 重复入队/审计缺失 | D13 定义 tombstone/去重窗口与审计保留边界（Phase 1 决策）；11.4 迁移/归档测试；outbox receipts 不可静默删除 |
| 备份遗漏 DSH profile/Session 日志或备份频率不足 | 恢复失败/审计丢失 | S-9/D11 明确清单、频率/保留与一致快照；11.2 干净 profile 恢复校验；升级前最小备份 + 回滚演练 |
| 验收不可测量/测试过载或不稳定 | 无法证明完成、CI 慢/flaky | §8.1 量化护栏（含 token fallback/超时矩阵/公平阈值/条件验收）；12.1b 快慢分层、flake 策略与基准工件；每切片失败复现用例；阈值变更评审 |
| Watchdog 自身越权或误杀 | 正常任务被中断/安全风险 | D16 Host 级最小权限、先告警、动作授权审计/冷却/幂等键；误杀场景测试；人工确认边界 |

## 11. 变更控制与跟踪

- **单一依赖来源**：§6.1 切片依赖总表为唯一权威；新增/修改切片先改总表，再同步图、阶段表与 Epic 描述；图中不得出现表外硬边。
- **切片跟踪**：在路线图附带或单独跟踪文件维护切片级 checklist；`BACKLOG.md` 仅在对应 Epic 的总验收满足后才勾选整个条目（若存在外部阻塞/剩余跨 Epic 项，在条目中注明）；避免中途误勾选。
- **任务级计划**：每个切片进入实施前编写 `docs/superpowers/plans/YYYY-MM-DD-<slice>.md`，包含精确文件、接口、失败测试、验证命令与提交步骤；`L` 级切片必须先拆子任务；计划需引用对应决策 D 编号、设计契约 C 编号与 §8.1 验收护栏；决策未定稿/证据未出时不得绕过门。
- **Definition of Done（每切片）**：
  - 失败复现/回归测试通过；`pnpm check` 通过；涉及共享文本时 `tests/model-surface.spec.ts` 预算通过。
  - 涉及持久化结构：schema 迁移、升级前备份/回滚测试、旧数据兼容验证。
  - 涉及模块/测试新增：更新 `docs/007-architecture.md` 模块表和测试表；涉及领域规则/提示词：更新 `docs/001/003/004` 并评审。
  - 涉及 UI/文案：面板双语与 glossary 更新；涉及安全/外部写：审计字段与权限测试；涉及运维：健康条目/诊断文档更新。
- **决策记录**：D1–D26 定稿后在 §4 更新状态/结论/日期；重大变更（范围、顺序、存储布局、安全边界、领域模型）需评审并记录在对应设计文档或计划中。
- **里程碑评审**：每个 Phase 准出条件满足后再进入下一 Phase；Phase 内可并行但不得跳过硬依赖/决策门；每 Phase 结束复核估算与实际差异。

## 12. 下一步

1. 复审本文档（v3），确认切片总表、决策登记表、Phase 0A Spike/契约产物与阶段门。
2. 启动 Phase 0A：指定 D1–D26 owner 与姓名；按时间盒执行 S-1 至 S-11（含 S-2a/b、S-7a/b）及切片 13.1a、15.1a；先产出 D1/D2/D3/D4/D5/D6/D7/D8/D10/D11/D12/D15/D19/D21/D23/D24/D25/D26 证据、fallback 与设计契约 C1–C4/C7/C8（C6 初稿）。
3. 在 Phase 0A 结论基础上编写 Phase 0B/Phase 1 首批任务级计划（11.1a、2.1a、4.1/4.2a、12.1a1/a2、15.1b 等），并为每个切片配 §8.1 量化验收测试与 §11 DoD。
4. 按 §11 更新跟踪与文档；任何阶段门/决策变化先更新决策登记表与切片总表再实施。
