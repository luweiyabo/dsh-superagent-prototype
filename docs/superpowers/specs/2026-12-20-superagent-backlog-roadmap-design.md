# dsh-superagent 优化路线图：设计说明与实施计划

| 项目 | 内容 |
| --- | --- |
| 文档类型 | 总体规划 / 设计说明（Roadmap Design） |
| 版本 | v2（根据独立评审 R1–R6、Y1–Y6 修订） |
| 状态 | 草案，待复审 |
| 日期 | 2026-12-20 |
| 输入 | [BACKLOG.md](../../../BACKLOG.md) 的 15 项待优化问题 |
| 适用代码 | 当前 `dsh-superagent` 原型（DSH dev 依赖 `0.3.0-rc.4`，peer 依赖 `^0.3.0-rc.4`，schema 11） |
| 后续文档 | 每个切片进入实施前，另写 `docs/superpowers/plans/` 下的任务级实施计划 |

**修订记录**
- v1：初始路线图。
- v2：补充 DSH 现有能力基线、Workspace 存储/ID/调度/备份设计决策、安全阶段门、Chat Intake 身份与幂等契约、上下文能力 Spike 与 epoch 映射；重写切片依赖表与阶段计划；补充可度量验收护栏、现状基线、BACKLOG 设计问题覆盖矩阵、容量/时间盒假设。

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
- 给出决策登记表（D1–D22）、Phase 0 Spike 清单与阶段准出条件。

### 2.2 非目标（本期明确不做，除非另有 ADR）

- **跨 Workspace 协作与共享知识（A2A）**：默认禁止 Workspace 间上下文和授权泄漏；跨 Workspace 共享/协作留待后续显式设计。
- **GitHub Enterprise Server**：当前部署文档明确不支持；如需要，单独立项评估。
- **非 DSH Executor**：本期默认 Worker 仍由 DSH Session 驱动；是否支持非 DSH Executor 由 D15 决策，未批准前不作为实现目标。
- **多用户认证/RBAC**：当前管理 HTTP 为 loopback + same-origin + 请求头校验，没有用户模型（`src/app/http.ts`）；默认单操作者本地使用。是否引入多用户认证由 D18 决策，未批准前不实现。
- **默认自动删除含用户改动的目录**：任何清理都不得在未备份/未确认的情况下删除未提交或 untracked 文件。
- **备份加密与异地合规**：由 D11 明确决策；若不实现，必须记录为剩余风险/运维要求，而非默认承诺。

## 3. 约束、基线与设计原则

### 3.1 现有架构约束

- **单一状态目录与单库**：`Runtime` 构造时锁住 `machine.stateDir` 并打开 `<stateDir>/orchestrator.sqlite`；第二个进程会被目录锁阻止。`docs/007-architecture.md` 规定一个 SQLite 文件只由 Store 打开，每类状态只有一个写入者。
- **单身份与 ID 派生**：逻辑主 Session 的 `masterId` 来自 `KV.runtime.masterId`，缺失时由 `stateDir` 派生；`ticketId = key('ticket', evaluation.id)`；Worker Session ID 为 `worker-<ticketId>`；GitHub Issue Trigger ID 为 `key('github-issue', String(issue.number))`（不含仓库名）。DSH `SessionId` 是全局 catalog 身份，同一 ID 绑定不同 cwd 会触发 `ApiSessionCwdConflict`。
- **进程级环境**：Setup 通过 `applyEnvironment` 修改 `process.env`（`PATH`、`GIT_CONFIG_GLOBAL` 等），shim 与 gitconfig 固定在单一 `stateDir/worker-bin`、`stateDir/worker-gitconfig`；Setup 变更通过插件级 `restart` 重跑整个插件。
- **全局事件监听**：`Sessions.install` 与 `DshExecutor.install` 在共享 `ctx` 上监听全局 `agent/*`、`session/event`，并按 Session ID 前缀/是否属于本 store 判断归属。
- **Source 插件模型**：source 插件（`github-watch`、`feishu-watch`）通过 `inject = ['orchestrator']` 向单一 `SourceHost` 注册 kind，并在插件 `apply` 中启动轮询循环；多 Workspace 需要改造宿主协议，不能简单复制多个 `orchestrator` Service。
- **架构依赖方向**：`src/core` 不做 I/O；`src/sources` 不导入 `src/app`；面板只从宿主侧导入类型与白名单纯值（`docs/007-architecture.md`）。
- **持久化迁移**：当前 schema 11，只能自动迁移 schema 10；新版本数据库不能被旧版本打开，回滚依赖升级前备份。
- **运行权限**：当前 Router / Worker preset 均为 `danger-full-access`，以操作者 OS 用户运行；DSH subprocess 会剥离名称匹配 `KEY|PASSWORD|SECRET|TOKEN` 的环境变量。
- **验证命令**：`pnpm check` 执行 typecheck、全量测试与构建；现有测试和文档一致性测试（`tests/docs.spec.ts`、`tests/class-docs.spec.ts`）必须保持通过。仓库当前没有 `.github` CI 配置。
- **模型可见文本预算**：`tests/model-surface.spec.ts` 限制 orchestrator 系统提示词与工具定义合计 59,000 字符、worker 40,500 字符；新增工具/提示词必须纳入预算。

### 3.2 DSH 与代码现状基线

| 主题 | 现状与证据 | 对计划的影响 |
| --- | --- | --- |
| DSH 版本 | `package.json` devDependencies 固定 `0.3.0-rc.4`，peerDependencies 为 `^0.3.0-rc.4`；`docs/006-deployment.md` 安装示例仍出现旧版本字符串 | 涉及上游升级的切片（13.1b、6.1）需同步版本与兼容回归；文档版本漂移纳入 DoD |
| Preset 隐藏 | `@deepseek-ai/dsh-agent-preset` 配置字段无 `hidden`/`internal`/`selectable`；registry 的 `AgentPreset` 信息只有 id/name/description/order/broken；当前 client `inject` 列表不含 preset picker 包 | 13.1a 必须先确认客户端扩展点是否存在；上游元数据不可用时的本地过滤方案未验证前不能承诺 |
| Session 创建/可见性 | DSH `SessionCreateRequest` 支持 `workspaceId` 或 `cwd` 二选一（互斥）；不传 `workspaceId` 时 Session 拥有自己目录；`workspaceRegistry.delete(id)` 删除注册并保留目录与 Session 日志；`archiveSession/unarchiveSession` 从展示面隐藏 Session；`create(path)` 对同一规范路径复用 Workspace | #6/#14 不再硬等“上游 hidden workspace”；Spike S-5 验证 session-owned cwd 在 Web UI/侧栏/恢复/`openKnownSession` 中的实际表现 |
| Session 导航 | 面板实际通过 `openSession` 调用 `openKnownSession`（`src/client/index.tsx`、`src/navigation.ts`）；catalog 未列出时抛 `not-listed`；`openMaster` 只是 locale key | #14 必须验证归档/隐藏/未列出 Session 的打开方式，提供只读 transcript 或重新刷新 catalog 的兜底 |
| 权限预设/沙箱 | `dsh-permission-presets` 支持 `read-only`/`workspace-write`/`danger-full-access` sandbox 模式；默认含 `workspace-write`（ask）与 `danger-full-access`（never）；当前代码统一设置 `danger-full-access` | 5.3a 可先评估把 Worker 切到受限 preset + 受限凭据 wrapper，但文件权限模式不能阻止读取 home 凭据，仍需 OS 级隔离（D7） |
| 进程环境 | `applyEnvironment` 修改进程 `process.env`；`runAsWorker` 通过 DSH subprocess spawn，可传显式 `env`；subprocess 会剥离 `SENSITIVE_ENV_PATTERN` | 多 Workspace 不能靠每个 Workspace 修改全局 `PATH`/`GIT_CONFIG_GLOBAL`；D4 需确定 per-session/per-command env 注入或按 Workspace 独立 wrapper 目录与显式 env |
| GitHub Source | 已有 `observeIssues/observePulls/observeComments/observeCi`、`failuresBeforeError`、ETag/since、cursor、重试 map、24h 放弃、健康条目（`src/sources/github.ts`）；Source 会过滤自身账号事件（`sameName`） | 4.1/4.3 是基于现状补缺（scope 诊断、模式可见、rate limit、噪音），不是从零建设；Chat Intake 不能用 agent 账号自建 Issue @ 自己 |
| 命令执行 | 宿主 `Commands` 已有 90s 超时、`CliError` 错误分类与仓库范围限制；Worker 的 `git`/`gh` 走 `runAsWorker`/PATH shim；`prepare` 命令以 `runAsWorker` 执行（默认 10 分钟超时） | 4.2 必须拆成 host CLI（4.2a）与 Worker git/gh（4.2b）两条设计线；Worker 侧重试/幂等需 wrapper/shim 或 prepare 契约 |
| 通知模型 | `OutboundMessage.kind` 为 `acknowledgement`/`reply`/`notice`；`ReplyRequest.purpose` 为 `acknowledgement`/`answer`/`result`/`attention`；Worker report 有 `progress` 状态；现有代码已按 purpose 控制回复，`progress` 默认不转发 | #15 先对齐现有类型并测量实际重复源，不重新发明分类体系 |
| 上下文/压缩 | `cordis.patch.yml` 已配置 `compaction-basic`、`command-compact`、`tool-result-pruner`；已有 Inline & Spill 与链式召回 | #1 的增量是主动预算/快照/checkpoint/epoch 与幂等；DSH token/窗口/压缩控制 API 未验证，需 Spike S-1 |
| 持久化保留 | `trigger`/`disposition`/`decision`/已结束 Ticket/Thread、`outbox` receipts（用于消息幂等）、`kv` 中 settings/prompt 历史均无限增长（`docs/007-architecture.md` Persistence） | 11.4 不能简单删除旧数据，需 D13 定义 tombstone/去重窗口与审计保留边界 |
| 客户端/面板 API | 管理 API 仅 loopback + same-origin + `x-orchestrator-request` 校验，无用户模型；面板 draft key 使用 `masterId` | #14 的用户权限需要 D18；#1 epoch 轮换会改变物理 Session ID，需处理 draft/导航键映射 |
| 测试与 CI | 现有 `tests/` 全量 vitest 套件与文档/模型文本预算测试；仓库无 `.github` CI 配置 | 12.1b 需要实际建立快速/慢速测试分层与 CI；soak/benchmark 不得拖慢默认 `pnpm check` |

### 3.3 实施原则

1. **先基座、后产品化**：大条目（尤其 #2、#1）先交付解除阻塞的基础切片，再交付面板、生命周期等产品化切片。
2. **每个切片可独立合入**：切片必须自带测试、兼容/迁移和可回滚路径；不把多个大条目绑成一个超大 PR。
3. **权威状态与模型上下文分离**：长程状态以 SQLite/事件日志为事实来源，主 Session 上下文是可重建投影（#1）。
4. **先定义作用域与 ID 再放数据**：多 Workspace 改造前先定存储布局、命名空间与调度归属，避免二次迁移。
5. **逻辑隔离不是安全边界**：Workspace/目录级隔离不等于 OS 权限隔离；安全验收必须等沙箱/凭据边界到位，审计日志在沙箱前不宣称防篡改。
6. **外部依赖尽早暴露并时间盒**：DSH 上游能力与现有 API 先做 Spike；每个决策门有截止点和 fallback，不无限等待。
7. **测试与度量随功能交付**：测试设施先建，场景套件随切片落地；验收标准必须可观测/可测量，不以“稳定/明显降低”等定性词结项。
8. **默认向后兼容**：已有 Session 可恢复、已有 Ticket/日志/PR 可追溯；涉及持久化结构的改动必须走迁移框架并保留回滚保护。

## 4. 决策登记表（Decision Register）

每条决策必须有明确 owner（默认由架构负责人指定，Phase 0A 启动时落实）与最迟决策点；Spike 证据未出前不得以“临时拍板”进入实现。

| 编号 | 决策 | 建议方向与备选 | 判据 / 所需证据 | 最迟决策点 | 影响切片 |
| --- | --- | --- | --- | --- | --- |
| D1 | Workspace 存储布局与 Host 元数据权威 | **推荐**：每 Workspace 独立 stateDir + SQLite；Host 级元数据库保存 Workspace 注册/生命周期/全局配额指针/可重建聚合索引。备选：单库加 `workspace_id` 列 | 对比隔离性、单 Workspace 备份/恢复、迁移复杂度、N 个 SQLite 连接与启动成本、跨库一致性方案；定义 Host 与 Workspace 库权威边界、跨库 saga/幂等修复、聚合索引重建、Workspace 数量上限与懒加载 | Phase 0A 结束前（S-3 证据） | 2.1a、11.1a、8.1b、11.2 |
| D2 | 跨 Workspace / DSH ID 命名空间与旧 ID 映射 | **推荐**：Workspace 内部领域 ID 保持局部唯一；所有跨 Workspace、DSH catalog、URL/API 标识带 Workspace 命名空间（如 DSH Session ID、组合聚合键）；default Workspace 保留旧 DSH Session ID 或建立显式映射 | 审计 `masterId`、`ticketId`、`workerSessionId`、GitHub Trigger ID、`openKnownSession` 与面板 draft key；双 Workspace 同仓库同 Issue 号、克隆 Workspace 的冲突测试；旧 Session 恢复映射 | Phase 0A 结束前（S-3 证据） | 2.1a、2.1b、1.4、14.1 |
| D3 | 多 Workspace 运行时、服务与 Source 插件隔离 | **推荐**：全局 Host 持有唯一 `orchestrator` Cordis 服务、HTTP 路由/命名空间、调度器；每 Workspace CoreRuntime 为普通组合对象（不再注册同名 Service）；Source 插件只注册 kind 工厂，由 Host/Workspace Runtime 按 Workspace 创建 `SourceContext` 与轮询循环；`Sessions`/`DshExecutor` 事件按 owner 过滤或由 Host 分发 | S-2 验证 Cordis 子上下文/isolate、DSH `ctx` 全局事件过滤、Source 循环宿主化、HTTP/Health 命名空间；列出所有单例/全局监听点并给出替换方案 | Phase 0A 结束前（S-2 证据） | 2.2a、2.2b、2.2c、2.3、5.4a |
| D4 | 每 Workspace 环境/账号注入路径与 Setup 重启粒度 | **推荐**：禁止按 Workspace 修改进程 `process.env`；确认 DSH 是否支持 per-session/per-subprocess env 与 cwd；若不支持，用每 Workspace 独立 shim/config 目录 + 显式命令 env（wrapper 参数/启动脚本）区分；账号修改只重配受影响 Workspace Runtime | S-4 验证 worker shell、`runAsWorker`、`prepare` 命令、DSH subprocess env 注入与敏感变量剥离；验证单 Workspace 重启不打断其他 Workspace Worker | Phase 0A 结束前（S-4 证据） | 5.4a、2.2b、4.2b |
| D5 | DSH Worker Session 可见性与工作区方案 | **推荐**：优先验证并使用 `sessionController.create({ cwd })`（不创建 Workspace）；历史/遗留 Workspace 用 `workspaceRegistry.delete` / `archiveSession` API 清理；上游 hidden 标记仅作可选增强。若只能用共享 Workspace，必须验证每 Session 独立 cwd 与文件工具不跨 Ticket 访问 | S-5 验证 Web UI/侧栏/会话列表/`openKnownSession`/恢复/归档下的实际表现；验证不创建 Workspace 时是否仍污染 DSH 项目列表；验证 `workspaceRegistry.delete` 不删目录与 Session 日志 | Phase 0A 结束前（S-5 证据） | 6.1、6.2、14.1、14.2 |
| D6 | Preset 隐藏元数据、客户端过滤扩展点与 DSH 升级策略 | **推荐**：上游增加 `internal`/`hidden`/`selectable` 元数据，registry/API 保留完整列表，UI picker 过滤；若客户端扩展点可用则做本地过滤；否则仅做提示文案并保留上游依赖。是否提供“显示内部 preset”高级开关在此定 | S-6 检查已安装 DSH 包/客户端扩展点；上游沟通结论与版本兼容矩阵；升级回归测试范围；不得删除 preset 行 | Phase 0A 结束前（S-6 证据） | 13.1a、13.1b、13.2、13.3、14.2 |
| D7 | Worker 沙箱机制与隔离粒度 | 选项：独立 OS 用户 / 容器 / DSH 沙箱与权限 preset 组合；明确隔离粒度（per-deployment / per-Workspace / per-Ticket）、文件系统/网络/可执行限制、凭据代理与内网资源兼容、高风险操作确认 | S-7 对比验证与 `runAsWorker`/shim/CLI wrapper 兼容性；确认 `workspace-write`+ask 等 preset 能限制到何种程度、是否能阻止读取 home 凭据；给出 5.3a 最小隔离与 5.3b 完整沙箱边界 | Phase 0A 结束前（S-7 证据）；5.3a 细节在 Phase 2 前定稿 | 5.3a、5.3b、5.4b、10.2 |
| D8 | 凭据代理、审计存储/防篡改与日志保留 | 明确凭据注入方式（wrapper / credential proxy / 临时 token）与不进入模型上下文/日志的保证；审计事件写到哪里、是否在 Worker 可写路径、5.3b 前不宣称防篡改；日志脱敏与保留策略 | 审计存储位置与权限边界；凭据代理对 gh/lark-cli/git 的兼容；日志泄露红队用例；隐私保留期限 | Phase 0A 结束前 | 5.2、5.3a、5.3b、5.4b、14.3 |
| D9 | 逻辑 Router ↔ 物理 Session epoch 切换协议 | **推荐**：对外逻辑 `masterId` 稳定；持久化 `activePhysicalSessionId` + epoch 映射；所有 prompt/relay/notice/AgentDelivery 通过逻辑身份路由到当前物理 Session；切换用状态机：暂停注入→排空/持久化待投递→新建物理 Session→恢复 checkpoint/权威状态→原子切换指针→旧 Session 只读归档；崩溃后可幂等恢复 | 列出所有 `masterId` 调用点（relay/notice/prompt、master 判断、shutdown agent 列表、resources/http/panel draft key、`KV.sessions.prompts`/`mayRead`、`AgentDelivery` 去重键、`openKnownSession`）；给出状态机与崩溃恢复测试；确认无重复投递/丢失 | Phase 1 结束前（与 1.3 设计并行，S-1 证据） | 1.4、14.1、14.2 |
| D10 | DSH 上下文控制能力与预算 fallback | 优先接入 DSH token/上下文窗口/压缩/重建能力；若不可得，fallback 为字符/事件数估算预算 + 定期 checkpoint 与新 Session 轮换；明确压缩/摘要触发策略与保真字段 | S-1 验证 DSH 模型请求 usage/token 事件、窗口上限、compaction 触发/事件/控制 API、主动重建上下文与新物理 Session 行为；给出实测证据与 fallback 方案 | Phase 0A 结束前（S-1 证据） | 1.2、1.3、1.4、1.5 |
| D11 | 备份/恢复一致性边界与范围 | 明确备份清单：Workspace SQLite/ Host 元数据库、DSH profile storage（Session 日志、workspace registry）、配置/profile、worktree 是否包含；一致快照方式（停止/排空 + `sessionPersistence.flush` + SQLite online backup）；加密/异地/隐私是否本期实现 | S-9 盘点 DSH profile storage 结构与快照一致性；恢复验证步骤；加密与异地若不做明确列为非目标/运维风险 | Phase 0A 结束前定范围；11.2 前细化 | 11.1b、11.2、11.3 |
| D12 | 全局调度/配额归属与持久化/恢复 | **推荐**：Host 级调度器持有全局 worker slot 与 Workspace 配额/权重/优先级；Workspace 内 `launch`/`delivery` 仅持久化任务，执行前向 Host 申请许可；崩溃后重置/回收许可并恢复排队；`DshExecutor`/`WorkerSlots` 改为通过接口申请 | S-3/S-2 验证权限申请与释放的生命周期；全局 `maxWorkers` 在多 Workspace 下不失效；配额持久化与恢复测试；与 8.3 的公平调度边界 | Phase 0A 结束前 | 2.6、8.3、9.2 |
| D13 | 数据保留/归档与幂等/审计永久保留冲突 | 明确 `trigger`/`disposition`/`decision`/Ticket/Thread/`outbox` receipt/`kv` 历史的保留/归档/删除边界；定义 tombstone、去重窗口、消息幂等 IDs 的保留方式；审计/合规保留优先于空间回收 | 分析永久保留点（outbox receipts 防重复入队、disposition 防重复评估）；给出归档后恢复与重复请求测试；与 11.4 保留/容量、7.2 清理联动 | Phase 2 结束前（11.4 开工前） | 11.4、7.2、7.3 |
| D14 | Chat Intake 身份、Policy 路径与确认/幂等契约 | **推荐**：新增内部 `chat-intake` SourceKind/入口，以明确配置的操作者身份（映射到该 Source 的 Policy 允许名单）生成 Trigger，走正常 gate/Mandate；不依赖 agent 账号自建 Issue（会被 Source 自身过滤）；确定性确认参数 + 本地 receipt + 幂等键；Issue 路径需预搜索对账/HTML marker。备选：为用户账号绑定独立 CLI 凭据 | 明确 intake Session 预设/工具注册方式；测试重复确认、超时重试、Policy 拒绝、审计、自身账号过滤；说明与 #13 的关系 | Phase 2 开始前（3.1 开工前） | 3.1、3.2、3.3 |
| D15 | Executor/Artifact/Verification/Channel 抽象与领域模型影响 | 明确是否支持非 DSH Executor；定义通用交付物/验收/信道契约；评估对 `docs/001-domain.md` 领域模型的改动并单独评审（不默认改动核心规则） | 10.1b 设计评审；领域模型兼容性/迁移影响；契约测试与至少一个非代码 pilot 映射 | Phase 2 开始前 | 10.1a、10.1b、10.2、3.3 |
| D16 | Watchdog 作用域、权限与上下文边界 | 明确 Watchdog 是 Host 全局还是每 Workspace；其自身权限/凭据/上下文边界、动作授权（只告警 vs 可暂停/停止/重试）、审计与防误杀；避免成为全局瓶颈或越权通道 | 9.1 设计评审；权限矩阵与故障场景测试；自动干预与人工确认边界 | Phase 2 结束前（9.1 开工前） | 9.1、9.2、9.3 |
| D17 | Prepare 清理元数据契约与恢复/用户文件规则 | 明确 Ticket 如何得知 repo/worktree/branch（声明式 prepare 元数据/受控 sidecar/安全探测，不改用户任意命令契约前需评审）；未提交/untracked/ignored/用户手动文件/fork/保护分支处理；失败/阻塞 Ticket 与恢复现场冲突规则 | 7.1 设计评审；dry-run 探测与安全用例；与现有 `prepare` 命令兼容 | Phase 2 开始前 | 7.1、7.2 |
| D18 | Session 访问权限/HTTP 身份模型与已归档 Session 打开行为 | 明确默认单操作者本地模式或引入用户认证；谁可查看/向主 Session/Worker 发消息；打开已归档/未在 catalog 的 Session 的兜底方式与审计；管理 API 作用域/鉴权 | 14.2/2.4/3.2 设计评审；`openKnownSession` 行为测试；明确非目标/权限边界 | Phase 2 开始前 | 2.4、3.2、14.2、14.3 |
| D19 | 指标存储/保留/基数/隐私与导出 | 指标存 Host 库还是 Workspace 库、聚合与保留期、标签基数限制、是否含敏感内容、导出协议（Prometheus/OTel） | D1 存储定稿后评审；基数/容量估算；脱敏规则；8.1b 设计 | Phase 1 开始前（8.1b 开工前） | 8.1a、8.1b、8.4 |
| D20 | 模型 usage/成本数据来源与预算策略 | 确认 DSH LLM 事件是否提供 token/usage；不同 provider 定价来源；预算周期（天/任务/Workspace）；硬限制 vs 软告警的降级行为；无 usage 时的估算 fallback | S-8 验证数据可得性；成本归因模型；超限策略与测试 | Phase 2 结束前（8.2 开工前） | 8.2、8.4 |
| D21 | 通知分级模型与可控代理指标口径 | 对齐现有 `OutboundMessage.kind`、`ReplyRequest.purpose`、report `progress`；定义按 Source/Workspace 的通知级别/静默/摘要；系统验收用可控代理指标（agent 评论数/重复率/通知数），不用“用户邮箱噪音”作确定验收 | 15.1 现状基线测量；通知类别映射表；高优先级白名单；测试口径 | Phase 0B 开始前（15.1 开工前） | 15.1、15.2、15.3 |
| D22 | Git Data API fallback 范围与幂等/审计 | 仅 push 不可用时降级；保持 commit author、branch、PR 关联、worktree/远端恢复一致；重复创建防护与审计 | 4.2a/4.2b 完成后评估；API fallback 一致性测试；审计字段 | Phase 3 开始前（4.4 开工前） | 4.4 |

## 5. Phase 0A Spike 清单与时间盒

时间盒以人日为上限；每个 Spike 产出固定模板：**假设 → 验证方法 → 证据（命令/代码路径/测试）→ 结论 → fallback → 对决策的影响**。Spike 未完成不得进入依赖它的实现切片。

| Spike | 要验证的事实 | 关联决策 | 时间盒 | 失败/不可用时的 fallback |
| --- | --- | --- | --- | --- |
| S-1 | DSH token/上下文窗口/usage 事件、compaction 触发/控制 API、主动压缩或重建、新物理 Session 与持久化/恢复行为 | D10、D9 | 3 人日 | 字符/事件数估算预算；只通过新 Session 轮换实现压缩/重置；细化 checkpoint 保真字段 |
| S-2 | Cordis 子上下文/isolate 与全局事件过滤；Host 服务 + 每 Workspace CoreRuntime 可行性；Source 插件 kind 工厂化与每 Workspace 轮询循环 | D3、D12 | 5 人日 | Host 单进程内用普通组合对象承载每 Workspace Runtime，事件按 owner 分发；Source 宿主改造纳入 2.2b 任务级计划 |
| S-3 | 跨库一致性/幂等补偿原型；ID 冲突与旧 ID 迁移映射（同仓库/同 Issue/克隆 Workspace）；Host 聚合索引重建 | D1、D2、D12 | 3 人日 | 保守方案：Workspace 库独立、Host 元数据库只存注册/指针且可重建；ID 命名空间纳入 D2 强制规则 |
| S-4 | DSH per-session/per-subprocess env/cwd 注入；worker shell、`runAsWorker`、`prepare` 命令与敏感变量剥离；单 Workspace 重配不影响其他 Workspace | D4 | 3 人日 | 每 Workspace 独立 shim/config 目录 + 命令显式 env 注入，不修改全局 `process.env`；Setup 按 Workspace 重启 |
| S-5 | `sessionController.create({cwd})` 不创建 Workspace 时的 UI/侧栏/catalog/恢复表现；`workspaceRegistry.delete`、`archiveSession` 对历史条目效果；`openKnownSession` 对归档/未列出 Session 的行为 | D5 | 2 人日 | 若 session-owned cwd 不可行：每 Ticket 临时 `workspaceRegistry.create` + 结束时 `delete` 注册（走 API，不直接改 `workspace.json`），或共享工作区下验证每 Session 独立 cwd 不串读 |
| S-6 | 已安装 DSH 的 preset picker 客户端扩展点/包与插件注入方式；上游增加隐藏元数据的可行性与版本节奏 | D6 | 2 人日 | 仅做文案/描述标注 + 上游清单；记录上游依赖阻塞项，不删除 preset 行 |
| S-7 | OS 用户 / 容器 / DSH 权限 preset（`workspace-write`+ask、`read-only`）与现有 wrapper/CLI 的兼容性；能否阻止读取 home 凭据；高风险确认与凭据代理方案 | D7、D8 | 3 人日 | 5.3a 最小门：Worker 使用受限权限 preset + 受限凭据 wrapper + 脱敏审计；#3/#10 外部写能力不得在门通过前开放 |
| S-8 | DSH LLM 事件/模型响应是否提供 token usage 与窗口信息；provider 定价来源 | D20 | 2 人日 | 无 usage 时用字符/调用次数估算并标注为估算值；成本展示降级为可选，不阻塞配额/指标基础 |
| S-9 | DSH profile storage（Session 日志、workspace registry）结构与快照一致性；备份加密/异地需求边界 | D11 | 2 人日 | 备份范围明确排除项并文档化；升级前最小备份先覆盖 stateDir 数据库/配置并演练回滚 |

**Phase 0A 容量假设**：按 2 名工程师并行 + 1 名兼职评审估算，上述 Spike 合计约 25 人日，理想并行加评审约 3 周；这是规划假设而非固定承诺，需在启动时确认实际容量并重排。Phase 0A 准出：D1–D8、D10–D12、D14、D19、D21 有结论/证据与 fallback；D9（最迟 Phase 1 结束前）、D13（最迟 Phase 2 结束前）、D15–D18（最迟各自切片开工前）、D20（最迟 Phase 2 结束前）、D22（最迟 Phase 3 开始前）明确 owner 与最迟决策点。

## 6. 切片拆分与依赖

### 6.1 切片依赖总表（唯一权威）

图中关系与阶段表均以本表为准。规模说明见 §6.3；"决策门"列为开始实现前必须定稿的决策。

| 切片 | 名称 | 阶段 | 规模 | 硬依赖 | 软依赖 / 协同 | 决策门 / 外部依赖 |
| --- | --- | --- | --- | --- | --- | --- |
| 13.1a | Preset picker 扩展点 Spike 与上游方案 | 0A | S | 无 | 13.1b、13.2 | D6；DSH 上游 |
| 4.1 | GitHub token scope/push 权限/通知模式诊断 | 0B | S | 无 | 4.2a、4.3、15.2 | 无（gh API 行为） |
| 4.2a | 宿主 CLI/git 网络韧性与配置作用域 | 0B | M | 无 | 4.1、4.2b | 无 |
| 8.1a | 指标契约与进程内健康桥接 | 0B | S | 无 | 8.1b | 无（输出供 D19） |
| 12.1a | 测试基础设施（fake clock/回放/故障注入/soak） | 0B | M | 无 | 全部 | 无 |
| 12.1b | CI 快慢分层与基准基线策略 | 0B | S | 12.1a | 全部 | 无（当前无 CI 配置） |
| 15.1 | 通知现状基线映射与去重/合并 | 0B | S | 无 | 15.2 | D21 |
| 13.2 | 本地 preset 过滤/提示与误选恢复提示 | 0B | S | 13.1a | 13.3、3.1、14.2 | D6 |
| 11.1a | 多库 schema 迁移引擎与启动/升级检查 | 1 | M | 无 | 2.1a、11.1b | D1 |
| 11.1b | 升级前最小备份与失败回滚演练 | 1 | S | 11.1a | 2.1b、11.2 | D11 |
| 2.1a | Workspace 模型、Host 注册库、存储布局与 ID 规则 | 1 | M | 11.1a | 2.1b、2.2a、8.1b | D1、D2、D3 |
| 2.1b | 旧单仓库状态迁移到 default Workspace 与校验/回滚 | 1 | M | 2.1a、11.1a、11.1b | 2.2a | D1、D2 |
| 2.2a | Host/CoreRuntime 拆分与单 Workspace 兼容 | 1 | M | 2.1a | 2.3、2.2b | D3 |
| 2.3 | Settings/Prompts/Policy/Source 实例/队列/健康作用域 | 1 | M | 2.2a | 2.2b、5.4a、2.4 | D1、D3 |
| 2.2b | Source 插件宿主与事件/HTTP/Health 隔离 | 1 | M | 2.2a、2.3 | 2.2c、2.6、5.4a | D3 |
| 2.2c | 多 Workspace 加载/暂停/卸载/恢复生命周期 | 1 | M | 2.2b | 2.4、1.2、6.1 | D3 |
| 2.6 | Host 全局调度最小版（跨 Workspace 全局 maxWorkers + 配额钩子） | 1 | M | 2.2b | 8.3、2.2c | D12 |
| 1.1 | 幂等校验与有界候选注入 | 1 | S | 无 | 1.2、12.1a | 无（不改 Eval 批语义） |
| 5.1 | 威胁模型、外部内容标记、Policy 复核点与红队用例 | 1 | S | 无 | 5.2、3.1、9.2 | 无（威胁模型先输出） |
| 5.2 | 凭据不进上下文、日志脱敏与审计事件模型 | 1 | M | 5.1 | 5.3a、5.4a、5.4b | D8 |
| 5.4a | 每 Workspace 最小执行环境/账号绑定 | 1 | M | 2.2b、2.3、5.2 | 4.2b、5.3b | D4 |
| 8.1b | 持久化指标存储/聚合/保留/基数控制 | 1 | M | 8.1a、2.1a | 1.5、7.2、8.2、8.3、9.1、11.4、14.1、15.3、4.3 | D19 |
| 13.1b | 上游 internal preset 元数据与 DSH 升级兼容回归 | 1 | M | 13.1a | 13.3 | D6；DSH 上游（可延迟） |
| 13.3 | Preset 可见性验收与升级回归测试 | 1 | S | 13.2 | 13.1b | 无 |
| 1.2 | Router Context Snapshot、预算管理与结构化压缩 | 2 | L | 2.1a、2.2c、2.3、8.1b、11.1a | 1.3 | D10 |
| 1.3 | Checkpoint、归档与链式召回 | 2 | M | 1.2、11.1a | 1.4、7.2 | D10、D13 |
| 1.4 | Epoch 轮换（逻辑 masterId ↔ 物理 Session） | 2 | L | 1.3、2.2c | 14.1 | D9 |
| 1.5 | 上下文指标、压力回放与 soak 测试 | 2 | M | 1.2、1.3、1.4、8.1b、12.1a | 12.2 | D10 |
| 6.1 | DSH Worker Session 可见性方案落地 | 2 | M | 2.1a、2.2c | 6.2、7.1 | D5 |
| 6.2 | 归档/清理 Worker 工作区注册与历史条目 | 2 | M | 6.1 | 14.1 | D5 |
| 7.1 | 清理元数据/Prepare 契约、安全检查与 dry-run | 2 | M | 6.1、2.1a | 7.2 | D17 |
| 7.2 | 保留期 Janitor、worktree/目录/分支清理与归档 | 2 | M | 7.1、8.1b、11.1a | 7.3、11.4 | D13、D17 |
| 14.1 | Ticket↔Worker Session 与逻辑主 Session 元数据投影 | 2 | M | 6.2、1.4、8.1b | 14.2 | D9 |
| 14.2 | 面板 Session 入口与只读/受控打开 | 2 | M | 14.1、13.2 | 14.3 | D5、D18 |
| 5.3a | 最小隔离门（受限权限 preset/凭据 wrapper/最小隔离评估） | 2 | M | 2.2b、5.1、5.2 | 3.1、10.2 | D7、D8 |
| 3.1 | Chat Intake 最小版（单 Workspace） | 2 | L | 13.2、2.2b、2.3、5.1、5.2、5.3a | 4.1、4.2a、15.2 | D14 |
| 15.2 | 按 Workspace/Source 通知级别、静默/摘要与 GitHub 引导 | 2 | M | 15.1、4.1、2.3 | 15.3 | D21 |
| 2.4 | 管理 API 与面板 Workspace 切换/聚合待人工事项 | 2 | L | 2.2c、2.3 | 2.5、3.2、10.2 | D18（API 权限范围） |
| 4.2b | Worker git/gh 韧性、shim/wrapper 与 prepare 契约 | 2 | M | 4.2a、2.2b、5.4a | 4.3、4.4、9.1 | D4、D17 |
| 10.1a | 通用模块去 GitHub/Feishu 硬编码 | 2 | M | 无 | 10.1b、2.2b | D15 |
| 10.1b | Executor/Artifact/Verification/Channel 契约与领域模型评审 | 2 | M | 10.1a | 10.2 | D15 |
| 12.2 | 场景回归套件（随各切片交付） | 全程 | 持续 | 12.1a + 对应切片 | 全部 | 无 |
| 2.5 | Workspace 生命周期 API（归档/删除/恢复等） | 3 | M | 2.4 | 11.3、11.2 | 无 |
| 11.2 | 完整备份/恢复（SQLite+DSH profile+配置）与校验 | 3 | L | 11.1b、2.1a | 11.3 | D11 |
| 11.3 | 单 Workspace 备份/导入/导出/恢复验证 | 3 | M | 2.5、11.2 | 无 | D11 |
| 11.4 | 保留/归档、热冷分离、tombstone 与容量健康 | 3 | L | 1.3、7.2、8.1b | 7.3、11.3 | D13 |
| 7.3 | 历史遗留清理整合与报告 | 3 | M | 7.2、11.4 | 无 | D13 |
| 8.2 | 模型用量/成本统计与预算策略 | 3 | L | 8.1b | 8.4 | D20 |
| 8.3 | Host 配额/公平调度/背压（Workspace 级） | 3 | L | 2.6、8.1b | 8.4、9.2 | D12 |
| 8.4 | 运行指标、面板异常展示与可选导出 | 3 | M | 8.2、8.3、1.2、4.3 | 无 | D19、D20 |
| 4.3 | GitHub Source 健康/rate limit/observe 模式/降噪补缺 | 3 | M | 4.1、8.1b | 8.4、15.3 | 无 |
| 4.4 | Git Data API fallback | 3 | L | 4.2a、4.2b | 无 | D22 |
| 5.3b | 完整 Worker 沙箱（OS/容器/网络/凭据代理/确认） | 3 | L | 5.3a、5.4a | 5.4b、10.2 | D7、D8 |
| 5.4b | 每 Workspace 权限/凭据绑定与审计查询面板 | 3 | M | 5.3b、5.4a、8.1b | 10.2、14.3 | D7、D8 |
| 9.1 | Watchdog 进展信号与异常检测（先告警） | 3 | M | 8.1b、4.2b、5.1 | 9.2 | D16 |
| 9.2 | Watchdog 分级干预、幂等与防误杀 | 3 | M | 9.1、8.3、5.1、5.2 | 9.3 | D16 |
| 9.3 | Watchdog 服务化与面板报告/人工入口 | 3 | M | 9.2 | 无 | D16 |
| 10.2 | Workspace 领域模板与首个非代码领域 Pilot | 3 | L | 2.2c、2.3、2.4、5.3b、5.4b、10.1a、10.1b、12.1a | 10.3、3.3 | D15 |
| 10.3 | 非代码写操作安全、领域化文案与第二领域验证 | 3 | M | 10.2、5.3b、5.4b | 无 | D15 |
| 3.2 | Chat Intake 产品化入口与 Workspace 选择 | 3 | M | 3.1、2.4、5.2 | 3.3 | D14、D18 |
| 3.3 | 非 GitHub 领域 Intake/Trigger 入口 | 3 | M | 3.2、10.2 | 无 | D14、D15 |
| 14.3 | Session 交互权限、失败/阻塞直达恢复与审计 | 3 | M | 14.2、5.4b、5.2 | 无 | D18 |
| 15.3 | 通知代理指标与验收 | 3 | S | 15.2、8.1b | 无 | D21 |
| 12.3 | 真实 GitHub 沙箱端到端（仓库隔离/清理/成本预算） | 3 | M | 12.1a、4.1、5.3a | 无 | 外部测试仓库/预算 |

### 6.2 依赖图（概览）

```mermaid
flowchart TB
  subgraph P0["Phase 0"]
    S131["13.1a"] --> S132["13.2"]
    N151["15.1"]
  end
  subgraph P1["Phase 1 基座"]
    M11a["11.1a"] --> M11b["11.1b"]
    M11a --> W21a["2.1a"]
    W21a --> W21b["2.1b"]
    W21a --> W22a["2.2a"] --> W23["2.3"] --> W22b["2.2b"] --> W22c["2.2c"]
    W22b --> SCH["2.6"]
    W22b --> ENV["5.4a"]
    METa["8.1a"] --> MET["8.1b"]
    W21a --> MET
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
    DEC["10.1a"] --> DEC2["10.1b"]
    N151 --> N152["15.2"]
  end
  subgraph P3["Phase 3 运维/自治/泛化"]
    WCL2 --> RET["11.4"] --> WCL3["7.3"]
    W21a --> BK["11.2"]
    M11b --> BK
    UIX --> LC["2.5"] --> OPS["11.3"]
    BK --> OPS
    SCH --> QTA["8.3"]
    MET --> QTA
    QTA --> WD["9.2"]
    WD --> WD3["9.3"]
    WD --> METR["8.4"]
    QTA --> METR
    GHW --> WD1["9.1"] --> WD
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
  end
```

说明：图为主要依赖链概览，**完整依赖以 §6.1 总表为准**；无环。`12.1a/12.1b` 为测试与 CI 基础，`12.2` 随对应切片交付，`12.3` 依赖 `12.1a/4.1/5.3a`，图中从略。

### 6.3 关键路径、可并行项与估算/容量假设

**关键路径**
1. `11.1a → 2.1a → 2.1b / 2.2a → 2.3 → 2.2b → 2.2c`（所有多 Workspace 能力的前置）
2. `2.2c → 1.2 → 1.3 → 1.4 → 1.5 → 14.2`（上下文治理与 Session 入口）
3. `2.2c → 6.1 → 6.2 → 14.1 → 14.2`（Worker 可见性与入口）
4. `6.1 → 7.1 → 7.2 → 11.4 → 7.3`（清理与保留归档）
5. `2.2b → 2.6 → 8.3`（全局调度与配额）

**可并行项**
- Phase 0B：4.1、4.2a、8.1a、12.1a、12.1b、15.1 可在不同负责人间并行；13.2 依赖 13.1a 结论。
- Phase 1：11.1a/11.1b 与 5.1/5.2 可与 2.1a 并行；1.1、8.1b 可穿插。
- Phase 2：1.x、6.x/7.x、14.x、10.1a/b、4.2b 可在 2.x 完成后按模块并行，但需先冻结共享接口（Runtime/Source 宿主、Host 调度接口、Store schema）。
- Phase 3：运维（11.x）、配额（8.x/9.x）、安全（5.3b/5.4b）、领域（10.x）可并行，但 10.2 依赖安全与配额接口完成。

**估算与容量假设**
- 假设团队为 **2 名工程师 + 1 名兼职评审**；若人数不同，阶段周期与并行度需重排。
- 规模参考：`S ≤ 2 人日`，`M 3–5 人日`，`L 6–10 人日`；任何 `L` 切片在写任务级计划时必须再拆成可独立验收的子任务，超过约 10 人日不得直接开工。
- 不承诺固定日历日期；Phase 0A 参考约 3 周（见 §5），Phase 1–3 周期由各切片规模与容量汇总后，在对应任务级计划中确认。
- 并行约束：`runtime.ts`、`sessions.ts`、`store.ts`、`docs/007-architecture.md` 模块/测试表、`tests/model-surface.spec.ts` 文本预算为共享冲突面；每个 Phase 先冻结接口与文件所有权再并行。

## 7. 分阶段路线图

### 7.1 Phase 0A：决策与 Spike

- **切片**：13.1a。
- **内容**：S-1 至 S-9（§5）；完成 D1–D8、D10–D12、D14、D19、D21 的决策结论/证据/fallback；其余决策落实 owner 与最迟决策点。
- **准出条件**：
  - 每个 Spike 有书面结论与证据（命令/测试/代码路径）及 fallback。
  - 阻断决策全部定稿或有明确 fallback 与复审日期；无“无限等待上游”项。
  - Phase 0B/1 的任务级计划可以据此编写；未通过的 Spike 不得进入其依赖实现。

### 7.2 Phase 0B：独立快赢

- **切片**：4.1、4.2a、8.1a、12.1a、12.1b、15.1、13.2（依赖 13.1a 结论，可与 0A 尾部并行）。
- **目标**：不依赖 Workspace 基座的可靠性、测试设施、指标契约、通知去重与 preset 本地缓解。
- **准出条件**：
  - 每个切片自带失败复现/回归测试，`pnpm check` 通过。
  - 12.1b 建立快速门禁与慢速/定期测试分层，明确基准工件存储与阈值变更规则。
  - 4.1 在缺少 `notifications` scope 时给出可操作诊断；4.2a 覆盖超时、错误分类、有限重试/退避的测试矩阵。
  - 15.1 完成现有通知类型基线映射与重复源测量，去重规则有回归测试。
  - 8.1a 契约不依赖未定的存储布局；13.2 若扩展点不可用则只记录上游依赖与临时文案，不阻塞其他项。

### 7.3 Phase 1：架构底座

- **切片**：11.1a、11.1b、2.1a、2.1b、2.2a、2.3、2.2b、2.2c、2.6、1.1、5.1、5.2、5.4a、8.1b、13.1b（外部可延迟）、13.3。
- **目标**：把单部署前提改为 Workspace 作用域；建立多库迁移/回滚、Host 调度最小版、安全基础与每 Workspace 最小执行环境。
- **准出条件**：
  - 默认 Workspace 迁移完成，旧数据可读、旧 Session 可恢复，单 Workspace 行为无回归；迁移失败数据库保持原状并可通过升级前备份回滚。
  - 测试中第二个 Workspace 可独立创建、运行、暂停、恢复，数据/队列/健康/上下文不串扰；全局 `maxWorkers` 跨 Workspace 仍生效（2.6）。
  - 每 Workspace Worker 使用正确账号/gitconfig/shim/环境，不需要按 Workspace 修改进程全局 `process.env`；改一个 Workspace 账号只重配该 Workspace。
  - 5.1/5.2 验收仅覆盖威胁模型/不可信内容标记/Policy 复核点/脱敏/审计事件模型，不宣称 OS 安全边界或防篡改；其红队用例与 5.3a/5.3b 测试衔接。
  - 多库迁移/升级兼容矩阵、Host 聚合索引重建、Workspace 数量上限与懒加载策略写入 ADR/设计文档。

### 7.4 Phase 2：核心运行可靠性与产品化基础

- **切片**：1.2、1.3、1.4、1.5、6.1、6.2、7.1、7.2、14.1、14.2、5.3a、3.1、15.2、2.4、4.2b、10.1a、10.1b、12.2（随切片）。
- **目标**：解决主 Session 长期运行风险、Worker 项目污染、清理与 Session 入口；在最小隔离门通过后开放单 Workspace Chat Intake。
- **准出条件**：
  - 强制小上下文窗口回放长事件流通过量化护栏（§8 验收护栏）：不超限、不重复决策、不丢人工约束与待办；checkpoint/epoch 轮换后状态连续且崩溃可恢复。
  - 完成多个 Ticket 后用户 DSH 工作区/项目列表不出现 Worker 目录；历史 `workspace.json` 注册通过 DSH API 清理；面板可查看/打开主 Session 与 Worker Session。
  - 已结束且超保留期的 Ticket 可按策略清理，支持 dry-run/手动保护；运行中 Worker 绝不清理；清理元数据来自明确 prepare 契约（D17），不猜测任意命令副作用。
  - 5.3a 最小隔离门通过（受限权限 preset/凭据 wrapper/脱敏审计，明确尚非完整沙箱）；3.1 Chat Intake 单 Workspace 端到端可用，不依赖 agent 自建 Issue，重复确认/超时重试不重复创建。
  - 通知级别/静默可配置，默认任务去重规则通过测试；Workspace 切换/管理 API 与聚合待人工事项可用。

### 7.5 Phase 3：运维、自治与领域泛化

- **切片**：2.5、11.2、11.3、11.4、7.3、8.2、8.3、8.4、4.3、4.4、5.3b、5.4b、9.1、9.2、9.3、10.2、10.3、3.2、3.3、14.3、15.3、12.3。
- **目标**：在多 Workspace 基础上补齐资源治理、自动恢复、非代码领域、运维生命周期、产品化入口与完整安全边界。
- **准出条件**：
  - 全局 + Workspace 配额与公平调度生效：一个 Workspace 大量任务不会饿死其他 Workspace；预算超限有明确策略；运行指标/面板/告警可见。
  - Watchdog 覆盖卡死、循环、长时间无报告、网络故障等场景，正常长任务/后台 Job/等待人工不被误干预；所有自动干预有审计、幂等且权限边界符合 D16。
  - 至少一个非代码领域 Workspace 端到端闭环（Source→Trigger→Eval→Ticket→Worker→验证→原信道交付），不依赖 git/PR；Policy/权限/审计仍有效；领域模型变更经评审。
  - 从备份可在干净环境恢复完整部署（含 DSH Session 日志/workspace registry/配置，按 D11）并通过健康检查；升级失败可回滚；单 Workspace 备份/导入/导出不影响其他 Workspace；保留/归档不破坏消息幂等与审计（D13）。
  - 完整 Worker 沙箱与每 Workspace 凭据/权限绑定落地并通过红队/隔离测试；Chat Intake 产品化支持 Workspace 选择；#13 上游/本地缓解状态明确并有升级回归测试。

## 8. Epic 拆分、现状基线与验收标准

验收护栏（§8.1）中的数值为**初始建议值**，在 Phase 0B/对应任务级计划中由评审确认并版本化；测试不得用“稳定/明显降低/受控”等不可测量词结项。

### 8.1 量化验收护栏（建议初始值）

| 领域 | 可执行验收标准（初始建议） |
| --- | --- |
| 上下文治理（#1） | 强制预算 16,000 tokens（或模型窗口 × 50%，取小者）回放 2,000 Trigger + 200 Worker Report 事件：0 次超限失败；0 次重复 Ticket/ack/result 决策；未决候选、活跃 Ticket、人工约束/停止、Policy 版本保留率 100%；checkpoint/epoch 轮换崩溃恢复后状态一致且无重复投递；soak 期间无未配置上限的增长，p95 pass 延迟不超过基线 2 倍 |
| 多 Workspace（#2） | 两个 Workspace 同时运行同一仓库/同号 Issue、克隆 Workspace 场景：0 跨 Workspace 数据/上下文/凭据/队列/健康泄漏；旧单仓库状态迁移前后记录数/ID 映射校验一致；迁移失败 DB 哈希不变且可从升级前备份恢复；第二个 Workspace 创建/暂停/恢复测试通过 |
| Chat Intake（#3） | 重复确认 10 次与确认超时重试 5 次结果均仅创建 1 个 Trigger/Issue/Ticket；Policy 拒绝违规请求 100% 生效；agent 自身账号事件 0 次进入 intake 流程；所有创建有审计记录 |
| GitHub 可靠性（#4） | 模拟 DNS/TLS 超时、限流、git push 失败：每次尝试在配置超时内返回（默认 ≤ 90s），重试次数/退避符合配置，无无限挂起；幂等测试下重复外部写入为 0；缺 `notifications` scope 时 Setup/面板诊断测试通过；GitHub Source 健康/rate limit/observe 模式展示测试通过 |
| 安全（#5） | 5.3a 前安全测试仅覆盖应用层：外部恶意内容不能改变 Policy/Mandate 决策、日志/报告不含配置 secrets；5.3b 后：Worker 进程无法读取 home/其他 Workspace 凭据与审计库，跨 Workspace 文件/网络访问测试通过，高风险操作有审计与确认路径，红队用例全通过 |
| Worker 工作区（#6） | 创建 5 个 Ticket 后 DSH 用户 Workspace 列表新增 Worker 项为 0；历史清理仅移除目标注册，Ticket/Session 日志/PR/目录保留；面板可打开 Worker/Master 且不新增用户项目（0） |
| 清理（#7） | dry-run 输出与预期路径 100% 一致；有未提交/untracked 改动、运行中 Assignment、未关闭 PR（除非允许）时拒绝删除并给出原因；运行中 Worker 被清理次数为 0；超过保留期的安全 Ticket 目录/worktree/分支清理后磁盘占用按预期下降 |
| 资源/成本（#8） | 指标可按 Workspace/Ticket/Session 查询；Workspace A 提交 100 任务时 Workspace B 单任务不被饿死（队列等待有界，按 D12/8.3 阈值测试）；预算超限按配置告警/暂停，无静默超支；token/成本为空时有明确降级标识 |
| Watchdog（#9） | 模拟卡死/循环/无报告/网络故障在配置阈值内检测并按策略动作；合法长任务/后台 Job/等待人工场景误干预为 0；所有自动动作有审计且重复触发幂等 |
| 非代码领域（#10） | 至少 1 个领域端到端：Source 事件→Trigger→Eval→Ticket→Worker→验证→Channel 交付全链路通过，0 依赖 git/PR；Policy/权限/审计测试通过；第二个领域配置复用契约无需改核心 |
| 运维（#11） | 备份→干净 profile 恢复→健康检查全通过（含 Session 日志/workspace registry，按 D11 范围）；schema 迁移失败可回滚；单 Workspace 备份/恢复不影响其他 Workspace；容量/健康异常被告警；保留/归档后旧消息重复入队为 0 |
| 测试（#12） | `pnpm check` 快速门禁稳定通过（目标 ≤ 10 分钟，可调）；慢速 soak/基准按计划运行，连续 20 次 flake < 1%；基准工件带版本可比较，阈值变更需评审记录 |
| Preset（#13） | 用户 picker/新建/设置入口不显示两个内部 preset（或显式高级开关控制）；程序化创建/恢复测试通过；升级兼容回归测试通过；误选提示/恢复路径可用 |
| Session 入口（#14） | 面板可查看/打开主 Session 与任意 Worker Session；打开操作新增用户项目 0；归档/删除目录场景有只读/兜底显示；失败/阻塞可直达恢复/重试并有权限/审计测试 |
| 通知（#15） | 普通成功任务（仅 progress 报告）产生无行动价值渠道消息 0；重复结果通知重复率 0；失败/阻塞/提问高优先级通知不被压制；按 Workspace/Source 配置生效；代理指标可查询 |

### 8.2 #1 主 Session 长时间运行与上下文治理

**现状基线**：主 Session 为常驻单 Session；已有 DSH `compaction-basic`/`tool-result-pruner`、Inline & Spill、链式召回与 `orchestrator_read`/`orchestrator_eval_read`；`orchestrator_route` 单次最多 20 条决策；`masterId` 直接作为 DSH Session ID 贯穿 Sessions/资源/面板。

- **1.1 幂等校验与有界候选注入**（Phase 1）
  - `Engine.decide`/`attach` 对 Trigger/Ticket ID 权威校验；重复决策检测与记录。
  - 候选注入设单批上限，超出保留在持久队列/背压调度；**明确只限制注入/展示或路由处理批次，不改变 Eval 分批与最强 Trigger basis 语义**；若需改变批语义，必须单独评审并更新 `docs/001-domain.md` 与相关测试。
  - 验收：重复 Trigger 不重复建单/回复；突发批量 Trigger 在测试中被分批处理且不丢事件。
- **1.2 Router Context Snapshot 与预算管理**（Phase 2）
  - 从 SQLite 渲染有界工作集：活跃候选、开放 Ticket 摘要、待人工问题、人工停止/约束、Policy 版本与规则、最近少量事件、可召回对象 ID/引用。
  - 按 D10 确定的 token/轮次/事件数预算主动总结/分段压缩/重建；结构化摘要保留关键状态；按 D9 预留逻辑 Router 接口。
  - 验收：§8.1 上下文护栏通过；压缩摘要字段测试覆盖全部关键状态。
- **1.3 Checkpoint、归档与链式召回**（Phase 2）
  - 周期性结构化 checkpoint；旧历史归档（保留审计与可召回）；历史 Trigger/Thread/Decision/Ticket 检索；与 11.1/11.4 保留边界一致。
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

- **2.1a Workspace 模型、Host 注册库、存储布局与 ID 规则**（Phase 1）
  - 按 D1/D2：Workspace 实体/命名/生命周期状态；Workspace 独立 stateDir/SQLite；Host 元数据库/注册/全局配额指针/可重建聚合索引；跨库操作 saga/幂等修复/孤儿清理；ID 命名空间（DSH SessionId、URL/API、聚合键）与 Workspace 数量上限/懒加载/文件权限。
  - 验收：双 Workspace 同仓库/同号 Issue/克隆 Workspace 下 DSH SessionId 与面板路由无冲突；Host 索引重建测试通过；跨库故障注入后无幽灵 Workspace/孤儿 DB 不被误删（按策略标记可清理）。
- **2.1b 旧状态迁移到 default Workspace**（Phase 1）
  - 使用 11.1a 迁移框架；迁移前检查、后校验、失败回滚、升级前备份；保留 default Workspace 旧 DSH Session ID 或显式映射。
  - 验收：旧 Ticket/Trigger/Thread/Decision/Settings/Prompts/Session 可读取恢复；校验失败回滚原状。
- **2.2a Host/CoreRuntime 拆分与单 Workspace 兼容**（Phase 1）
  - 全局 Host 持有唯一 `orchestrator` Service、Web/模型连接/调度入口；CoreRuntime 为普通组合对象；单 Workspace 行为无回归。
- **2.3 配置/数据/Source 作用域**（Phase 1）
  - Settings/Prompts/Policy/允许名单/Source 实例/KV/Effects 队列/Health 命名空间按 Workspace 隔离；定义 `WorkspaceEnvPort` 接口供 5.4a 实现（2.3 不依赖 5.4a 实现）。
- **2.2b Source 插件宿主与事件/HTTP/Health 隔离**（Phase 1）
  - 按 D3：Source 插件只注册 kind 工厂，Host/Runtime 按 Workspace 启动 `SourceContext` 与轮询循环；`Sessions`/`DshExecutor` 全局事件按 owner 过滤或由 Host 分发；HTTP/Health 带 Workspace 命名空间。
  - 验收：双 Workspace 事件不串扰、不误装饰/误恢复其他 Workspace Session；HTTP 路由与 Health 条目归属正确。
- **2.2c 多 Workspace 生命周期**（Phase 1）
  - 加载/暂停/卸载/恢复；与 Host 关闭/崩溃恢复顺序明确；单 Workspace 重配不打断其他 Workspace。
- **2.4 管理 API 与面板 Workspace 切换**（Phase 2）
  - API/路由作用域与 D18 权限范围；面板创建/切换/归档 Workspace；聚合待人工事项、按 Workspace 隔离详情。
- **2.5 Workspace 生命周期 API**（Phase 3）
  - 导入/导出（工具在 11.3）、暂停、归档、删除、恢复；不替代 11.2/11.3 备份恢复；旧状态迁移已在 2.1b 收口。
- **2.6 Host 全局调度最小版**（Phase 1）
  - 按 D12：Host 调度器持有跨 Workspace 全局 worker slot 与配额接口；Workspace 内 `launch`/`delivery` 通过接口申请许可；全局 `maxWorkers` 不因多 Workspace 失效；崩溃后回收许可；8.3 在其上实现配额/权重/优先级/背压。
- **总验收**：§8.1 #2 全部通过；A2A 明确保持非目标；默认禁止跨 Workspace 上下文与授权泄漏；实际安全隔离边界以 5.3b/5.4b 为准（2.x 仅逻辑/数据隔离）。

### 8.4 #3 自然语言需求入口（Chat Intake）

**现状基线**：需求仅来自 Source（GitHub/Feishu）；部署只有 agent 账号 CLI；GitHub Source 过滤自身账号事件；`Sessions.decorate` 只装饰 master/worker；`gh issue create` 无服务端幂等键。

- **3.1 最小版（单 Workspace）**（Phase 2）
  - 按 D14 确定身份与 Policy 路径：推荐内部 `chat-intake` SourceKind/入口，以配置的操作者身份（在 intake Source 的允许名单内）生成 Trigger，走正常 gate/Mandate/Ticket/Worker；**不使用 agent 账号自建 Issue @ 自己**；若保留 Issue 路径，必须绑定用户账号 CLI 或独立凭据并保留审计。
  - 确定性确认：独立确认工具/参数 + 确认 token + 本地 receipt + 幂等键；Issue 路径需预搜索对账/HTML marker；重复确认/超时重试返回同一结果。
  - 明确 intake Session 的预设/工具注册与 #13 关系；不伪装主 Session，不绕过 Policy。
  - 依赖 5.3a 最小隔离门；测试覆盖重复确认、超时重试、Policy 拒绝、自身账号过滤、审计。
- **3.2 产品化入口**（Phase 3）
  - Web/Chat SourceKind 或面板 intake API；目标 Workspace/仓库选择（2.4）；确认状态机、去重、对话历史保存与隐私边界。
- **3.3 非 GitHub 领域入口**（Phase 3）
  - 基于 10.2 的 Source/领域模板生成对应事件/工单。
- **总验收**：§8.1 #3 全部通过；端到端正常产生主 Session 路由、Ticket、Worker 与结果（或原信道交付）。

### 8.5 #4 GitHub 连接、权限与通知可靠性

**现状基线**：GitHub Source 已有 observe 开关、失败阈值、健康条目、ETag/since/cursor、重试 map、24h 放弃；宿主 `Commands` 已有 90s 超时与 `CliError`；Worker git/gh 走 `runAsWorker`/shim（prepare 默认 10 分钟）；worker gitconfig 隔离已存在。

- **4.1 Setup 权限与模式诊断**（Phase 0B）
  - 检测 token scopes（`notifications`/`repo`/`workflow`）与 push 权限；缺失时面板给出 `gh-agent auth refresh -h github.com -s notifications` 等可操作诊断；明确展示 notifications 与 observe-all 模式及噪音/配额影响；GHES 保持非目标说明。
- **4.2a 宿主 CLI/git 网络韧性与配置作用域**（Phase 0B）
  - `Commands`/宿主 git 操作的超时矩阵、错误分类（DNS/TLS/HTTP 限流/认证/冲突）、有限重试与退避、幂等键；代理/DNS/`http.curloptResolve` 等配置作用域（部署/Workspace/Worker）与凭据安全；不写全局用户配置。
  - 验收：超时/重试/错误分类矩阵测试；外部副作用重试不重复。
- **4.2b Worker git/gh 韧性、shim/wrapper 与 prepare 契约**（Phase 2）
  - 单独设计 Worker shell/`runAsWorker`/`prepare` 的超时、重试、错误诊断、幂等与凭据 wrapper（依赖 D4/5.4a）；不改宿主 `Commands` 冒充 Worker 行为。
- **4.3 GitHub Source 健康与配额补缺**（Phase 3）
  - 在现有能力上补齐 rate limit 监控、健康失败计数、observe 模式展示、观察流去重与降噪（与 15.x 配合）；验收：健康/限流/降噪测试与 API 使用指标（8.1b）可见。
- **4.4 Git Data API fallback**（Phase 3）
  - 按 D22：push 不可用时 API 创建 commit/branch/PR；保持 author/branch/PR/worktree 一致、幂等与审计。
- **总验收**：§8.1 #4 全部通过。

### 8.6 #5 安全、凭据与权限隔离

**现状基线**：Router/Worker 以 `danger-full-access` + 操作者 OS 用户运行；shim/wrapper 仅选择凭据不做进程隔离；subprocess 剥离敏感名环境变量；审计/日志尚无防篡改边界；DSH 支持 `workspace-write`+ask 等权限 preset 但不阻止读取 home 凭据。

- **5.1 威胁模型与外部内容防护**（Phase 1）
  - 外部输入（GitHub/Feishu/文档/IM）标记不可信；在 Eval/route/写操作前设置 Policy/Mandate 复核点；建立提示词注入红队用例与测试；输出威胁模型与明确边界（5.3b 前不宣称防泄露 secret 的 OS 边界）。
- **5.2 凭据卫生、日志脱敏与审计事件模型**（Phase 1）
  - 凭据不进模型提示词/上下文/日志/报告；输出脱敏；高风险操作审计事件模型（外部写入、凭据调用、命令执行、跨 Workspace 访问）与 D8 存储位置；明确沙箱前审计不防篡改。
- **5.3a 最小隔离门**（Phase 2，3.1/10.2 前置）
  - 按 D7/D8：评估并落地最小限制（如 Worker 使用受限权限 preset、受限凭据 wrapper/独立配置目录、高风险工具限制、日志脱敏）；明确验收边界并测试；若无法满足最小安全要求，3.1/10.2 不得开工。
- **5.3b 完整 Worker 沙箱**（Phase 3）
  - 按 D7：OS 用户/容器/网络/挂载/可执行限制、凭据代理与本地内网资源兼容、高风险操作人工确认、审计存储防篡改与隐私保留。
- **5.4a 每 Workspace 最小执行环境/账号绑定**（Phase 1）
  - 按 D4：每 Workspace 独立 shim/config/凭据包装或显式 env 注入；不按 Workspace 修改进程级 `process.env`；单 Workspace 重配不影响其他 Worker。
- **5.4b 每 Workspace 权限/凭据绑定与审计面板**（Phase 3）
  - 每 Workspace/Source 绑定账号/权限范围；审计查询面板；与 5.3b/8.1b 联动。
- **总验收**：§8.1 #5 分阶段通过；5.3a 与 5.3b 边界清晰并有安全测试证明。

### 8.7 #6 Worker 工作区可见性

**现状基线**：`Sessions.ensure` 对每个 Ticket 目录调用 `workspaceRegistry.create(cwd)`；DSH 已有 session `cwd`（不创建 Workspace）、`workspaceRegistry.delete`、`archiveSession`、同路径复用 Workspace；`openKnownSession` 对未列出 Session 抛 `not-listed`；历史条目存在 `~/.dsh/storages/workspace.json`（实际为 DSH storage domain 管理，不能直接手改）。

- **6.1 DSH Worker Session 可见性方案落地**（Phase 2）
  - 按 D5/S-5：优先用 session-owned cwd（不创建 Workspace）；验证 UI/侧栏/恢复/`openKnownSession`；若不可行则使用每 Ticket 临时 Workspace + 结束时通过 API `delete` 注册，或共享工作区下验证每 Session 独立 cwd 且文件工具不跨 Ticket 读取。
- **6.2 归档/清理 Worker 工作区注册与历史条目**（Phase 2）
  - Ticket 结束/停止/归档后按策略通过 `workspaceRegistry.delete`/`archiveSession` 处理；一次性历史清理工具（迁移/命令）不删 Ticket/Session 日志/PR/用户目录；提供 dry-run 与报告。
  - 验收：§8.1 #6 全部通过；不得直接编辑 DSH workspace 存储文件。

### 8.8 #7 Worker 目录、worktree 与分支生命周期清理

**现状基线**：每个 Ticket 在 `<stateDir>/work/<worktree_name>` 创建目录；典型 prepare 命令创建 git worktree/branch，但 `Ticket.execution` 只有 name/directory/assignment，没有结构化 repo/worktree/branch 元数据；完成/失败后无清理策略。

- **7.1 清理元数据/Prepare 契约、安全检查与 dry-run**（Phase 2）
  - 按 D17：定义 Ticket 获取 repo/worktree/branch 的声明式契约（配合 4.2b `prepare` 契约/环境变量/sidecar，不猜测任意命令），兼容现有 prepare 命令；记录清理状态。
  - 安全检查：无运行 Assignment、无未提交/untracked/ignored 或用户文件（或先打包备份）、PR 状态合适、不触碰用户主仓库；明确恢复/失败 Ticket 规则；dry-run。
- **7.2 保留期 Janitor 与清理执行**（Phase 2）
  - 可配置保留期；`mark archived → 隐藏无活动工作区 → 删除 worktree 与目录 → 仅安全时删本地分支`；支持手动归档/保留/删除、启动扫描孤儿目录、大目录压缩归档；Effects/Passes 幂等可观察；运行中 Worker 绝不清理；默认保护 fork/保护分支/远端分支。
- **7.3 历史遗留清理整合与报告**（Phase 3）
  - 与 11.4 保留/归档和容量指标联动；一次性历史遗留清理与报告。
- **总验收**：§8.1 #7 全部通过；审计/Ticket/日志/PR/恢复能力不受影响。

### 8.9 #8 资源配额、成本与可观测性

**现状基线**：仅全局 `executor.maxWorkers`（当前 3）由 `WorkerSlots` 控制；`RetryHealth` 暴露模型预算等待；无 Workspace 配额、公平调度、token/成本统计、队列/延迟指标；指标存储尚未定归属。

- **8.1a 指标契约与进程内健康桥接**（Phase 0B）
  - 定义统一 metric 接口/tag 维度（Workspace/Ticket/Session）与 HealthBoard/概览桥接；不持久化、不决定存储归属（留给 D19/8.1b）。
- **8.1b 持久化指标存储/聚合/保留/基数控制**（Phase 1）
  - 按 D19/D1 决定存储位置；保留期、基数上限、脱敏、聚合与查询接口；指标供 #1/#4/#7/#8/#9/#11/#14/#15 复用。
- **8.2 模型用量/成本统计与预算策略**（Phase 3）
  - 按 D20/S-8：记录 token/模型/耗时/估算成本（来源/精度明确）；预算周期与硬限制/软告警行为；按 Workspace/Ticket/Session 归因。
- **8.3 Host 配额与公平调度**（Phase 3）
  - 在 2.6 Host 调度器上实现 Workspace 配额/权重/优先级、有界队列、公平调度与背压；避免单 Workspace 饿死其他 Workspace。
- **8.4 运行指标、面板与可选导出**（Phase 3）
  - 队列等待、Worker 启动/完成/失败/阻塞时长、上下文使用/压缩/召回/重复决策、GitHub API 使用率；面板异常展示；可选 Prometheus/OTel 导出（遵守 D19 隐私/基数）。
- **总验收**：§8.1 #8 全部通过。

### 8.10 #9 Watchdog 与任务级自愈

**现状基线**：已有 HealthBoard、失败重试、备份恢复、重启 Recovery Note、Assignment/Report/健康事件；无任务进展监控、无外部 Watchdog、无异常干预策略；Watchdog 自身权限/作用域未定义。

- **9.1 进展信号与异常检测（先告警）**（Phase 3）
  - 按 D16 明确作用域（Host/Workspace）与权限边界；从 Session 事件、工具调用、报告、Assignment 状态提取最后进展时间、轮次/token 消耗、重复模式、范围偏离；区分合法长任务/后台 Job/等待人工；阈值按任务类型/Workspace 配置。
- **9.2 分级干预、幂等与防误杀**（Phase 3）
  - 询问/提醒→暂停→停止/重试→通知人工；基础设施错误退避追查；自动干预与外部副作用重试必须通过对象/消息幂等键校验，幂等、有审计、防误杀与冷却；与人工确认边界明确；与 8.3 配额/调度联动。
- **9.3 Watchdog 服务化与面板**（Phase 3）
  - 外部 Watchdog 服务/定时 Session 或 Pass；人工可读故障报告与面板入口（修正提示词/暂停 Source/调整规则）；与 7.2 停止/清理联动。
- **总验收**：§8.1 #9 全部通过；Watchdog 权限/上下文边界文档化并测试。

### 8.11 #10 非代码领域泛化

**现状基线**：核心领域模型通用，但通用模块存在 GitHub/Feishu 特例（`docs/007-architecture.md` Source-specific dependencies：Outbox 字数限制、links/cards/resources、Runtime `pullEndNotices`、Executor PR 绑定、MasterAssessor 仓库读取、内置 skills/Setup 字段等）；`Ticket.execution`/面板/提示词默认假设代码仓库/PR；尚未确定 Artifact/Verification 模型。

- **10.1a 通用模块去 GitHub/Feishu 硬编码**（Phase 2）
  - 按 D15 逐项清理 Source-specific dependencies；完成标准可验证：列出的通用模块不再直接引用 GitHub/Feishu 专属逻辑/字段，相关测试通过，`docs/007-architecture.md` 更新；`docs/001`/`003`/`004` 等受影响文档同步。
- **10.1b Executor/Artifact/Verification/Channel 契约与领域模型评审**（Phase 2）
  - 定义可插拔 Executor、通用交付物、验收证据、Channel 交付；明确是否支持非 DSH Executor；如改动领域模型需单独设计评审与迁移影响说明。
- **10.2 Workspace 领域模板与首个 Pilot**（Phase 3）
  - 领域模板/schema（Source/Executor/Channel/技能/提示词/Policy/验收规则继承覆盖）；至少一个非代码领域端到端（如学习计划/知识管理，或电商可控 API 场景）：Source 事件→Ticket→Worker→验证→原信道交付。
- **10.3 非代码写操作安全、领域化文案与第二领域验证**（Phase 3）
  - 外部写操作权限/确认/幂等；面板/术语去掉仓库/PR 默认假设；第二个领域复用契约无需改核心。
- **总验收**：§8.1 #10 全部通过；不依赖 git/PR，Policy/权限/审计仍有效。

### 8.12 #11 部署运维与数据生命周期

**现状基线**：单个 `stateDir`（SQLite/锁/worktrees/shim）、profile 配置、管理脚本；升级需手动备份，schema 11 单步迁移且新库不能被旧版本打开；无自动备份/恢复命令、无多 Workspace 存储布局、无完整启动/升级兼容检查；DSH Session 日志/workspace registry 位于 DSH profile storage，不在 `stateDir`；旧记录默认永久保留。

- **11.1a 多库 schema 迁移引擎与启动/升级检查**（Phase 1）
  - 按 D1：Host 元数据库与各 Workspace DB 的 schema 版本、迁移顺序、事务/失败回滚、旧版本兼容/新版本拒绝、升级锁、启动检查（schema/版本/配置/preset/锁/端口/磁盘）；迁移测试覆盖成功/失败/部分失败/版本偏斜。
- **11.1b 升级前最小备份与回滚演练**（Phase 1）
  - 升级前备份 `stateDir` 数据库/配置（含 WAL 一致性），迁移失败保持原状；恢复演练与验证；完整 profile/Session 日志恢复在 11.2。
- **11.2 完整备份/恢复与校验**（Phase 3）
  - 按 D11 清单：Workspace SQLite/Host 元数据库、DSH profile storage（Session 日志、workspace registry）、配置/profile、worktree（按决策）；一致快照（排空/停止、`sessionPersistence.flush`、SQLite online backup）、manifest、校验、干净 profile 恢复命令与健康检查；加密/异地按 D11 决策（未实现则明确记录风险）。
- **11.3 单 Workspace 备份/导入/导出/恢复验证**（Phase 3）
  - 复用 2.5 生命周期 API 与 11.2 工具；单 Workspace 恢复不影响其他 Workspace；旧单仓库迁移已由 2.1b 收口，不重复。
- **11.4 保留/归档、热冷分离、tombstone 与容量健康**（Phase 3）
  - 按 D13 处理幂等/审计保留冲突（outbox receipts、trigger/disposition/decision、KV 历史）；归档元数据/可恢复；磁盘/DB/WAL/日志/锁/端口/来源健康告警（接 8.1b）。
- **总验收**：§8.1 #11 全部通过。

### 8.13 #12 测试与回归基准

**现状基线**：现有 vitest 套件（含领域/存储/面板/文档/模型文本预算测试）；仓库无 `.github` CI；无统一 fake clock/故障注入/soak runner；真实 GitHub 沙箱无清理/成本策略。

- **12.1a 测试基础设施**（Phase 0B）
  - fake clock、确定性事件回放、强制小上下文窗口、故障注入（GitHub DNS/TLS 超时、API 限流、git push 失败、网络断开、模型失败/预算等待、Worker 卡死/循环）、DSH fake host/session、soak/benchmark runner。
- **12.1b CI 快慢分层与基准基线策略**（Phase 0B）
  - 建立 CI 配置与快速门禁（`pnpm check` + 单元/集成）；慢速/定期 job（soak/benchmark/真实沙箱）；基准结果带版本工件、阈值变更评审与 flake 策略；明确快速门禁时间预算。
- **12.2 场景回归套件**（全程）
  - 随各切片交付：上下文回放/轮换（#1）、多 Workspace 隔离/迁移（#2）、GitHub 故障（#4）、安全红队（#5）、Worker 生命周期/UI/preset/通知（#6/#7/#13/#14/#15）、Watchdog（#9）、非代码 E2E（#10）、运维恢复（#11）。
- **12.3 真实 GitHub 沙箱端到端**（Phase 3）
  - 专用测试仓库与账号身份；每轮创建后清理/归档规则、预算与噪音上限、失败告警；定期或手动触发，不阻塞快速门禁。
- **总验收**：§8.1 #12 全部通过；每个功能/修复附带失败复现用例；基准可比较、可追踪。

### 8.14 #13 Agent Preset 可见性与误选防护

**现状基线**：DSH `0.3.0-rc.4` preset 配置无隐藏字段，registry `AgentPreset` 信息无 hidden/internal；当前插件 client `inject` 未声明 preset picker 包，扩展点未验证；`cordis.patch.yml` 已用注释/描述说明仅供内部使用；误选现有恢复提示仅依赖描述文案。

- **13.1a Preset picker 扩展点 Spike 与上游方案**（Phase 0A）
  - 验证已安装 DSH 包的客户端扩展点/包；产出上游内部/隐藏/可选元数据提案（`internal`/`hidden`/`selectable`），registry/API 保留完整列表、UI 默认过滤；确定“显示内部 preset”高级开关需求；明确 DSH 升级/兼容矩阵。
- **13.1b 上游 internal preset 元数据与 DSH 升级兼容回归**（Phase 1，外部可延迟）
  - 上游元数据实现后升级 DSH 依赖，修正文档版本漂移，增加升级兼容回归；未落地时保持外部依赖标记与 fallback，不阻塞其他项。
- **13.2 本地过滤/提示与误选恢复提示**（Phase 0B）
  - 按 D6：若扩展点可用则过滤两个内部 id；否则仅增强文案/提示；**不删除 preset 行**；为已误选 Session 提供识别/恢复提示（与 3.1/14.2 协同）。
- **13.3 Preset 可见性验收与升级回归测试**（Phase 1）
  - 断言默认用户入口不可见（或高级开关控制）、程序化按 id 创建/恢复成功、已有 Session 可恢复、误选提示可用。
- **总验收**：§8.1 #13 全部通过。

### 8.15 #14 主 Session / Worker Session 查看入口

**现状基线**：面板已有 `openSession` → `openKnownSession` 打开能力；`openKnownSession` 在 catalog 未列出/未 ready 时抛 `not-ready`/`not-listed`；面板 draft key 使用 `masterId`；HTTP API 无用户模型；Worker Session 依赖 DSH 项目/侧边栏暴露。

- **14.1 Session 元数据投影**（Phase 2）
  - Ticket ↔ Worker Session（ID、状态、模型、最后活动、上下文/运行状态、目录、PR）；逻辑主 Session ↔ 当前 epoch 物理 Session（D9）；已归档/删除目录处理；数据来自 Store/DSH Session 状态且有测试。
- **14.2 面板 Session 入口与只读/受控打开**（Phase 2）
  - 复用 `openSession`/`openKnownSession`；验证归档/隐藏/未列出 Session 的打开行为，提供内嵌只读 transcript 或受控内部打开方式，默认不提升为用户项目；主 Session 稳定入口；打开操作不新增 DSH 用户项目。
- **14.3 Session 交互权限、失败直达与审计**（Phase 3）
  - 按 D18：查看/发消息权限边界与单一/多用户模式；失败/阻塞直达恢复/重试；打开/交互审计（接 5.2/5.4b）。
- **总验收**：§8.1 #14 全部通过。

### 8.16 #15 通知打扰控制

**现状基线**：`OutboundMessage.kind`（acknowledgement/reply/notice）、`ReplyRequest.purpose`（acknowledgement/answer/result/attention）与 report `progress` 已存在；现有代码已按规则控制 ack/answer/result/attention，progress 默认不单独转发；`pullEndNotices` 等仍可能与其他结果消息叠加；GitHub 邮件噪音部分由用户账号设置决定。

- **15.1 通知现状基线映射与去重/合并**（Phase 0B）
  - 按 D21 对齐现有类型，测量实际重复源（progress/result/PR 结束/交叉引用）；合并确认/结果、去掉重复进度与无意义交叉提醒/纯 CI-review 噪音；保留失败/阻塞/提问高优先级；输出通知分类映射表与测试。
- **15.2 按 Workspace/Source 通知级别、静默/摘要与 GitHub 引导**（Phase 2）
  - 通知级别（仅结果/仅需人工/正常/静默/摘要批处理）按 Workspace/Source 配置；GitHub Watch/Email/Unsubscribe 配置引导但系统侧不依赖；面板集中呈现待人工事项。
- **15.3 通知代理指标与验收**（Phase 3）
  - 系统可控代理指标（每 Ticket agent 评论/通知数、重复率、人工响应时长）接 8.1b；不以“用户邮箱噪音明显降低”作为确定性验收。
- **总验收**：§8.1 #15 全部通过。

## 9. BACKLOG 设计问题覆盖矩阵

| 条目 | BACKLOG 中需要进一步设计的问题 | 覆盖位置 / 结论 |
| --- | --- | --- |
| #1 | 长期记忆分层；预算与触发策略；压缩保真；避免重复决策；长程检索；监控可观测；压力测试 | 1.2（分层/预算/保真）、1.1（幂等）、1.3（checkpoint/检索）、1.5（指标/压测）、D9/D10、12.2 |
| #2 | 数据模型/存储/迁移；每 Workspace 独立 Router；多领域配置；凭据隔离；全局并发/配额；生命周期；A2A/共享知识 | 2.1a/2.1b（每 Workspace 独立 CoreRuntime/masterId 与迁移）、2.3、5.4a/5.4b、2.5、2.6/8.3、2.4；A2A 明确非目标；多领域见 10.x |
| #3 | 发起身份/审计；确认语义；防重复；与 Workspace 关系；对话历史/隐私；非 GitHub 入口 | D14、3.1（身份/确认/幂等/审计）、3.2（Workspace 选择/历史/隐私）、3.3/10.2 |
| #4 | token scope 检测兼容；可重试操作与幂等；GitHub API fallback 一致性；代理/DNS 配置作用域与凭据安全 | 4.1、4.2a/4.2b、4.4、D22；GHES 明确非目标 |
| #5 | 文件系统/网络隔离级别；凭据代理兼容本地服务；高风险人工确认；提示词注入威胁模型；日志脱敏与隐私保留 | D7/D8、5.1、5.2、5.3a/5.3b、5.4b |
| #6 | DSH 是否支持隐藏/归档；清理时机/保留周期；目录仍在磁盘时恢复与审计；与多 Workspace 命名空间接口 | D5、S-5、6.1、6.2、7.1/7.2、2.1a；使用 DSH 既有 API 而非手改存储 |
| #7 | 与 Recovery Note 冲突；未提交/untracked/用户文件；分支清理边界；磁盘配额/告警/人工入口 | D17、7.1（安全规则/恢复规则）、7.2（分支/保护/fork/配额告警）、11.4 |
| #8 | 成本归因/定价；硬限制 vs 软告警；指标采样与隐私；多 Workspace 调度/公平性 | D19/D20、8.1b、8.2、8.3、8.4 |
| #9 | Watchdog 自身权限/上下文边界；阈值配置；自动修复与人工确认边界；通知渠道 | D16、9.1、9.2、9.3、15.2 |
| #10 | Executor 接口与 DSH 关系；非代码 ready/验证/交付；外部写权限/确认/幂等；面板术语与领域化 | D15、10.1a/10.1b、10.2、10.3；是否支持非 DSH Executor 由 D15 决定 |
| #11 | 备份一致性/频率（Session 日志/worktree）；加密/权限/异地/隐私；单 Workspace 备份恢复；升级失败回滚边界 | D11、S-9、11.1a/11.1b、11.2、11.3、11.4 |
| #12 | 真实 GitHub 测试成本/噪音/清理；回归门禁指标/阈值；确定性回放与时间/网络依赖隔离 | 12.1a、12.1b、12.2、12.3、§8.1 |
| #13 | 隐藏元数据归属（声明/property/配置）与高级开关；影响 UI picker 还是 API/管理页；误选后提示与恢复 | D6、13.1a/13.1b、13.2、13.3 |
| #14 | dsh-superagent 面板与 DSH 会话界面分工；内嵌 transcript vs DSH UI 与 hidden workspace；归档/删除目录处理；权限与审计 | D5、D18、14.1、14.2、14.3 |
| #15 | 确认回复是否必须；邮件/IM 设置边界；多 Workspace 通知聚合/静默/升级 | D21、15.1、15.2、15.3；系统验收使用可控代理指标 |

## 10. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| DSH 上游不支持 preset 隐藏，或本地扩展点也不可用 | #13 无法完全达成，但可保留上游依赖 | S-6 先行；13.2 仅做文案/提示 + 上游清单；不删除 preset 行；D6 明确 fallback |
| DSH session-owned cwd 仍出现在用户项目列表或 `openKnownSession` 无法打开归档 Session | #6/#14 方案需调整 | S-5 验证 UI/侧栏/catalog/恢复；fallback 使用 DSH registry API 删除注册 + 只读 transcript |
| #2 Workspace 重构范围蔓延、共享文件冲突 | 阻塞主路径、引入回归 | 切片拆分 2.1a/2.1b/2.2a/2.2b/2.2c；D1/D2/D3 定稿 + 接口冻结；默认单 Workspace 兼容；跨库故障注入与迁移回滚；共享文件 owner 协调 |
| 多库跨库一致性/ID 冲突/全局配额失效 | 数据错乱、Session 冲突、资源绕过 | D2 命名空间与迁移映射；Host 元数据库权威边界/saga/索引重建；2.6 Host 全局调度；双 Workspace 同仓库/克隆测试 |
| 存储布局决策错误导致二次迁移 | 迁移成本与风险 | S-3/D1 证据与评审；11.1a 迁移框架先行；2.1b 迁移前备份/校验/回滚与演练 |
| 每 Workspace 环境混用/账号串用 | 凭据越权、Worker 用错账号 | D4/S-4 验证 per-session/显式 env 注入；每 Workspace 独立 wrapper/config 目录；单 Workspace 重配隔离测试；禁止进程级按 Workspace 改 env |
| 上下文压缩/轮换丢失关键状态、重复决策或消息丢失 | 错误路由、重复接单/回复 | 权威状态与上下文分离；决策前 DB 幂等校验；结构化保真字段；D9 状态机与崩溃恢复测试；小窗口回放/soak（§8.1 #1） |
| 安全基础被功能开发越过，或在沙箱前宣称安全 | 提示词注入/凭据泄露/审计可篡改 | 5.3a 门先于 #3.1/#10.2；5.3b 完整沙箱与凭据代理/审计边界；红队测试；明确 5.1/5.2 验收边界 |
| Chat Intake 用 agent 自建 Issue 被过滤或重复创建 | Intake 无法进入流程或重复工单 | D14 选官方 `chat-intake` SourceKind/操作者身份路径；不使用 agent 自建 Issue @ 自己；确定性确认 token + receipt + 幂等键/预搜索对账 |
| 通知规则改动导致重要事项漏报 | 人工响应延迟 | 高优先级白名单（失败/阻塞/提问）；代理指标与回归测试；级别/静默可配置；灰度发布 |
| Git 网络故障不可完全消除、Worker git/gh 与宿主行为不同 | Worker prepare/交付失败 | 4.2a/4.2b 分线设计；超时/错误分类/重试/退避/幂等；4.4 Git Data API fallback；健康条目与告警 |
| 自动清理误删用户代码/分支 | 数据丢失 | D17 prepare 契约 + 7.1 安全前置检查；dry-run；未提交/untracked 打包或拒绝；运行中绝不清理；保护分支/fork |
| 保留/归档破坏消息幂等或审计 | 重复入队/审计缺失 | D13 定义 tombstone/去重窗口与审计保留边界；11.4 迁移/归档测试；outbox receipts 不可静默删除 |
| 备份遗漏 DSH profile/Session 日志导致恢复不完整 | 恢复失败/审计丢失 | S-9/D11 明确清单与一致快照；11.2 干净 profile 恢复校验；升级前最小备份 + 回滚演练 |
| 验收不可测量/测试过载或不稳定 | 无法证明完成、CI 慢/flaky | §8.1 量化护栏；12.1b 快慢分层、flake 策略与基准工件；每切片失败复现用例；阈值变更评审 |
| 外部依赖/团队容量假设不成立 | 阶段延期 | Phase 0A Spike 时间盒与 fallback；不承诺固定日期；启动时确认实际人数重排；共享文件接口先冻结 |

## 11. 变更控制与跟踪

- **单一依赖来源**：§6.1 切片依赖总表为唯一权威；新增/修改切片先改总表，再同步阶段表与 Epic 描述；避免图/矩阵漂移。
- **切片跟踪**：在路线图附带或单独跟踪文件维护切片级 checklist；`BACKLOG.md` 仅在对应 Epic 的总验收满足后才勾选整个条目，避免中途误勾选。
- **任务级计划**：每个切片进入实施前编写 `docs/superpowers/plans/YYYY-MM-DD-<slice>.md`，包含精确文件、接口、失败测试、验证命令与提交步骤；`L` 级切片必须先拆子任务；计划需引用对应决策 D 编号与 §8.1 验收护栏。
- **Definition of Done（每切片）**：
  - 失败复现/回归测试通过；`pnpm check` 通过；涉及共享文本时 `tests/model-surface.spec.ts` 预算通过。
  - 涉及持久化结构：schema 迁移、升级前备份/回滚测试、旧数据兼容验证。
  - 涉及模块/测试新增：更新 `docs/007-architecture.md` 模块表和测试表；涉及领域规则/提示词：更新 `docs/001/003/004` 并评审。
  - 涉及 UI/文案：面板双语与 glossary 更新；涉及安全/外部写：审计字段与权限测试；涉及运维：健康条目/诊断文档更新。
- **决策记录**：D1–D22 定稿后更新 §4 状态与结论；重大变更（范围、顺序、存储布局、安全边界、领域模型）需评审并记录在对应设计文档或计划中。
- **里程碑评审**：每个 Phase 准出条件满足后再进入下一 Phase；Phase 内可并行但不得跳过硬依赖/决策门。

## 12. 下一步

1. 复审本文档（v2），确认切片总表、决策登记表与阶段门。
2. 启动 Phase 0A：指定各决策 owner，按时间盒执行 S-1 至 S-9 与 13.1a；先产出 D1/D2/D3/D4/D5/D6/D7/D10/D11/D12 证据与 fallback。
3. 在 Phase 0A 结论基础上编写 Phase 0B/Phase 1 首批任务级计划（11.1a、2.1a 等），并为每个切片配 §8.1 量化验收测试。
4. 按 §11 更新跟踪与文档；任何阶段门/决策变化先更新决策登记表与切片总表再实施。
