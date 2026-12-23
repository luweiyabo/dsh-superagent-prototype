# dsh-superagent 多项目并行与多入口共享状态设计

| 项目 | 内容 |
| --- | --- |
| 文档类型 | 功能 / 架构设计 |
| 状态 | 草案，待评审 |
| 日期 | 2026-12-22 |
| 适用代码 | 当前 `dsh-superagent` 原型（DSH dev 依赖 `0.3.0-rc.4`） |
| 后续文档 | 评审通过后另写 `docs/superpowers/plans/` 下的任务级实施计划 |

## 1. 背景与目标

当前实现以“单部署、单 stateDir、单 SQLite、单 masterId、单 GitHub 仓库”为前提。第 2 项优化加入了多 Workspace 注册表和生命周期，但运行形态是“单 active Workspace + 切换时重启插件”，无法并行运行多个项目；第 3 项 Chat Intake 也只是一个内部 API/SourceKind，没有成为用户可直接使用的项目会话入口。

用户的核心需求：

1. **项目是独立运行单元**：每个项目对应一个本地文件夹（可选关联一个 GitHub 仓库），拥有自己的主 Session、任务状态、Policy、Prompt、入口配置和 Worker 配额。
2. **同一项目多入口共享状态**：DSH 对话、GitHub Issue、飞书（以及未来微信等）只是同一项目的不同入口，必须落到同一份权威任务状态上，不能重复建单、看不到彼此状态或互相冲突。
3. **不同项目可同时运行**：例如在 DSH 中同时打开 `~/proj/dsh-whale-pet` 和 `~/proj/dsh-superagent-prototype` 的项目主 Session，两边可以同时对话、同时执行任务，互不干扰。
4. **DSH 对话入口**：在 DSH 中打开一个启用了 Superagent 的项目，至少有一个可见的项目主 Session 对话；用户不介意同一项目有多个会话，但至少有一个可用入口。
5. **资源可控**：共享 DSH 进程、端口、面板、模型连接和入口基础设施，不按项目复制整个 DSH 进程或整套控制面。

## 2. 非目标与反目标

**非目标（本期不做）：**

- 多用户认证 / RBAC；仍为单操作者本机 loopback 管理边界。
- OS 级沙箱、独立 OS 用户、容器或凭据代理；本期仍是应用层隔离，Worker 仍以操作者 OS 用户运行。
- 微信入口的实际实现；本期只保证入口适配器/SourceKind 扩展契约，微信留作后续新增入口。
- 跨项目协作、共享记忆或 A2A；不同项目默认完全隔离。
- 多机/分布式部署、跨设备同步、CRDT/离线合并。
- 每个项目独立 DSH profile/进程/端口；这是未来可选的进程隔离升级路径，不是本期目标。
- 重写现有 15 项治理能力；它们按项目作用域复用。

**反目标（失败形态）：**

- 为了“多项目”而复制整套 Runtime 控制面、每个项目各起一个飞书 consumer 或每个项目修改全局 `process.env`。
- 同一项目多个入口各自建一个互不知情的主 Session，导致重复建单或状态分叉。
- 同一项目内多个 Session 都能绕过 Engine 直接修改任务状态。
- 把 `~/.dsh/state/superagent` 当作项目目录或让 DSH 把它显示成项目工作区。
- 破坏现有单项目数据或 15 项治理回归。

## 3. 现状与关键约束

| 主题 | 现状与证据 | 对设计的影响 |
| --- | --- | --- |
| 单实例 Runtime | `src/app/runtime.ts` 的 `Runtime` 构造时锁 `machine.stateDir`、打开 `<stateDir>/orchestrator.sqlite`，注册一次 HTTP 路由、Source 插件和全局 DSH 事件监听 | 需要拆出宿主控制面与项目 Cell，不能简单创建多个 `Runtime` 共享同一个 `ctx` 而不处理事件/路由/工具作用域 |
| Workspace 切换 | `src/app/workspaces.ts` 与 `switchWorkspace`/`workspaceAction` 通过隔离 stateDir + 插件重启切换 active Workspace | 新模型移除“单 active Workspace”概念，所有 active 项目可同时存在；旧 Workspace 注册表需要迁移 |
| 主 Session | `Sessions.ensure` 自动创建隐藏 `ROUTER_PRESET` 主 Session，ID 由 `masterId` 派生；`ContextGovernor` 已有 logical master id、physical epoch、checkpoint/rollover | 可复用为项目级“逻辑主 Session / 可替换物理 brain”；但需要把主 Session 放到项目 DSH 工作区并允许用户打开 |
| DSH Session/Workspace | `sessionController.create({ cwd })` 创建 session-owned 目录会话，不自动加入 DSH Workspace（侧栏会落到 Ungrouped）；只有传 `workspaceId` 或调用 `workspace.attachSession(sessionId)` 才成为项目工作区成员；`create` 在请求 ID 不可复用（非 blank/已归档/不在该 Workspace）时返回新分配的 `session-*` ID，必须消费返回的 `sessionId` | 项目主/入口 Session 必须解析或创建 `rootPath` 对应的 DSH Workspace，并用 `workspaceId` 创建或 `attachSession`；不能假设请求的确定性 ID 一定被采用，必须持久化返回的实际 ID；恢复归档会话需先 `unarchiveSession` |
| DSH Session ID | `SessionId` 是 DSH 全局 catalog 身份；`ticketId = key('ticket', evaluation.id)`，`workerSessionId(ticketId)` 为 `worker-<ticketId>`；GitHub issue Trigger ID 不含仓库名 | 多项目必须给 DSH Session ID（master/primary/fallback/entry/worker）加项目命名空间，避免不同项目同 issue 号/同 ticket ID 冲突；旧 default 格式保留兼容 |
| DSH shell 环境 | DSH 的 model-driven shell 没有 per-session 环境变量接口；`dsh-subprocess` 会剥离 ambient `DSH_*` 和凭据型变量；现有插件只能通过全局 `process.env`/shim 约束 Worker | 不能用全局 `process.env` 绑定项目身份；Worker shell 工具需由插件包装，在命令中显式注入非敏感项目标识（如 `SUPERAGENT_PROJECT_ID`），dispatcher 校验标识与解析出的 cwd 项目一致，否则失败关闭；宿主侧命令使用绝对 CLI/显式 env |
| Preset | `cordis.patch.yml` 定义隐藏的 `dsh-superagent-router` 和 `dsh-superagent-worker`；`hideInternalPresets` 过滤用户 preset 列表 | 需要一个可见的“项目对话”模式（新 preset），同时保留隐藏内部 preset 供无头 brain/Worker 使用 |
| Source 插件 | GitHub/Feishu 插件 `inject = ['orchestrator']`，向单一 `SourceHost` 注册 kind 并在 `apply` 中启动轮询/事件循环；Feishu `event consume` 是常驻子进程，当前约 48 MB/进程 | 多项目不能每个项目各起一个 Feishu consumer；需要共享入口路由或按 bot 复用；GitHub 轮询可每项目独立但要共享凭据/限流协调 |
| 进程环境 | `Setup` 通过 `applyEnvironment` 修改全局 `process.env`（`PATH`、`GIT_CONFIG_GLOBAL` 等），shim/gitconfig 固定在单一 `stateDir`；每个 Cell 构造 `Setup` 并调用 `setup.run()` | 必须拆分 `Setup`：宿主启动时安装一次 host dispatcher/gitconfig 并应用/恢复全局 env；Cell 只做项目账号/能力探测，使用绝对 CLI 和显式 subprocess env，不修改全局 `process.env`，项目账号变化只重载对应 Cell/入口 |
| 非代码项目 | 现有 `resolveDeployment` 强制要求 GitHub repository 与 agent CLI，失败后 `Runtime.initialize` 提前返回，不安装 sessions/executor/effects/passes | 新项目 Cell 的部署能力（GitHub、Feishu、Manual/DSH）必须相互独立且可缺省；无 GitHub 的本地项目仍能初始化会话/Worker/入口，仅禁用 GitHub 能力并显示对应健康 |
| 持久化 | 单 SQLite schema 11；状态、KV、effect 队列、ticket、thread 等都在同一 DB | 每项目独立 SQLite 保持“单写者”与隔离；宿主只保留项目注册表/共享运维数据 |
| 管理 API/面板 | `/orchestrator/api/*` 目前是单项目无前缀路由；面板通过 `x-orchestrator-request: 1` 调用 | 需要宿主级 + 项目级 API 命名空间和面板项目选择/聚合视图 |
| 资源基线 | 单 DSH 进程 RSS 约 427 MB（峰值约 670 MB）；当前 DB 300 KB + WAL 约 4 MB；主 Session 日志压缩约 640 KB；空闲 Runtime 本身很轻 | 共享控制面后，空闲项目开销很小；主要成本是常驻 Session、飞书 consumer、活跃 Worker 和 worktree |

## 4. 方案选择

### 4.1 考虑过的方案

| 方案 | 做法 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- | --- |
| A. 每项目独立 DSH profile/进程 | 每个项目一套 DSH 实例、端口和插件 | 隔离强、复用现有单项目 Runtime | 多套 Web UI/端口/profile，无法在同一 DSH 侧栏同时看到项目会话，运维分散 | 不选；保留为未来进程隔离升级方向 |
| B. 单 Runtime 内按项目分命名空间 | 一个主 Session/Engine，数据按 projectId 分区 | 实现最省事 | 单主 Session 上下文/单写者队列会串项目和阻塞，无法满足并行与项目独立主 Session | 不选 |
| C. 每项目完整 Runtime 单进程副本 | 每个项目复制一份完整 Runtime/控制面/入口 | 隔离清晰、并行直接 | 重复 HTTP/Source/Setup/Feishu consumer/缓存，资源浪费，单进程内多套插件循环难管理 | 作为基础但需重构 |
| D. 共享内核 + 项目 Actor/Cell + 多前端/可休眠 brain | 共享控制面；项目 Cell 单写者状态机；DSH 会话是前端/可替换 brain；共享 Worker 池和入口适配器 | 同时满足并行、隔离、多入口共享状态、资源可控、可渐进升级进程隔离 | 需要重构控制面/Cell 边界、DSH 会话绑定和入口路由 | **采用** |

### 4.2 选定方案

采用 **方案 D（方案 1 + 方案 3 思想）**：

- **共享控制面**：项目注册表、DSH Session/工具桥接、入口适配器（DSH/GitHub/飞书/未来微信）、共享调度器与 Worker 池、配额、模型连接、管理面板/HTTP、宿主级运维。
- **项目 Cell（Actor）**：每个项目有独立权威状态（SQLite/事件日志）、单写者命令邮箱、Engine 状态机、Policy/Prompt/Settings、Worker 执行上下文，以及可休眠/可替换的逻辑主 Session。
- **DSH 多前端 + 可休眠 brain**：项目对话 Session 是用户可见入口；项目主 Session 的逻辑身份与物理 DSH Session 解耦，可 checkpoint/rollover、可无头运行、可在用户打开时恢复为可见 Session；同一项目允许多个 DSH 对话 Session，但只有项目 Cell 是权威状态机。

## 5. 总体架构

```text
DSH UI / DSH Session / GitHub / Feishu / 未来微信
              │  入口适配器：鉴权、标准化、幂等键
              ▼
        共享控制面（Host Kernel）
  项目注册表 · 入口路由 · DSH 桥接 · 共享调度器 · 配额
  共享 Worker 池 · 模型网关 · 面板/API · 宿主运维
              │  按 projectId 投递命令/事件（项目内串行）
      ┌───────┼───────┐
      ▼       ▼       ▼
  Project A  Project B  Project C
  项目 Cell：单写者邮箱、SQLite、Engine、Policy/Prompt、
            逻辑主 Session + checkpoint、Worker 执行上下文
      └───────┴───────┘
        共享 Worker 池（全局上限 + 项目配额/权重）
```

并发不变量：

1. **项目间并行**：不同项目 Cell 独立运行、独立 SQLite、独立主 Session 上下文和队列，互不阻塞。
2. **项目内单写者**：同一项目的所有入口命令、设置变更、brain lease 交接和主 Session 工具命令都经项目 Cell 的显式串行命令邮箱（Promise 队列）与 SQLite 事务处理；Engine 仍以数据库事务和 Trigger disposition 做幂等校验。LLM 回合本身可异步，但提交状态变更/决策必须通过该邮箱与 lease 校验。
3. **状态共享靠权威状态机，不靠共享 Session 实例**：多个 DSH Session 或多个入口看到同一项目状态，是因为它们都向同一 Cell 提交命令、读取同一项目状态；重复命令返回幂等结果。
4. **入口绑定显式**：每个入口事件必须解析到唯一 `projectId`；无法解析或冲突时拒绝/告警，不猜测。

## 6. 项目模型与存储布局

### 6.1 项目定义

一个项目（Project）包含：

- `id`：稳定 slug（`^[a-z0-9][a-z0-9-]*$`），全局唯一。
- `name`：显示名。
- `rootPath`：规范化的本地项目目录（canonical path），作为本地文件夹项目和 DSH Workspace 绑定主键；仅 legacy 迁移且尚未绑定的项目可暂时为空，绑定前不能创建新的 DSH 项目对话 Session。
- `repository`：可选关联的 GitHub `owner/name`；一个非 archived 项目最多绑定一个仓库，且同一仓库（大小写不敏感规范化）同时只能绑定一个非 archived 项目（避免 GitHub 事件歧义）。
- `status`：`active` / `paused` / `archived`。
- `maxWorkers`、`weight`、`metadata`、时间戳。
- 项目自己的 SQLite 中的配置：统一 `operatorId` 设置、Sources（GitHub/飞书/Chat Intake/Manual/DSH）、Policy、Prompts、Executor/Settings、上下文治理、安全/通知/指标/Watchdog/Cleanup/Ops 等。`operatorId` 是项目 Settings 的显式字段（默认 `local-operator`，迁移时从旧 Chat Intake config 继承）；更新 `operatorId` 时在同一事务内同步 `dsh` Source 的允许名单并写审计，Chat Intake/Manual 默认使用同一身份。

纯 GitHub 项目可以没有用户本地仓库：为其分配 `<hostStateDir>/projects/<id>/repo` 作为托管 checkout；本地文件夹项目可以不关联 GitHub（非代码领域）。GitHub、Feishu、DSH/Manual 能力独立解析：没有 GitHub 配置的项目仍能完成 Cell 初始化、运行 DSH/Manual/飞书入口，只是 GitHub Source 处于未配置/禁用状态并报告健康，不得因缺少 GitHub 仓库而阻止整个 Cell 启动。

### 6.2 目录布局

```text
~/.dsh/state/superagent/                 # 宿主根（保持现有路径）
  projects.json                          # 项目注册表（version 1）
  worker-bin/                            # 宿主级 dispatcher shims（gh/lark-cli/blocked）
  worker-gitconfig                       # 宿主级 git config（includeIf/credential dispatcher）
  backups/                               # 宿主/项目备份与 manifest
  restore/                               # 隔离恢复目录
  projects/
    <project-id>/
      orchestrator.sqlite                # 项目独立 DB（WAL）
      work/                              # 项目默认执行根/工单目录
      env.json                           # 项目执行环境配置（CLI 路径/blocked/executor root 等，0600）
      (可选的 project-specific 配置/日志)

~/proj/dsh-superagent-prototype/         # 项目本地文件夹，仍是 DSH 工作区
```

规则：

- 宿主根不再作为项目目录，也不再有主 Session 挂在“superagent”伪工作区下。
- 项目状态不放入项目仓库内部（避免污染 git、只读仓库、纯 GitHub 项目和清理逻辑）。
- 项目对话 Session 创建时解析或创建 `rootPath` 对应的 DSH Workspace，并用 `workspaceId` 创建或 `attachSession` 加入；不能只传 `cwd`（那样会落到 Ungrouped），也不能为宿主 stateDir 创建 DSH Workspace。
- 项目 `rootPath`、`executionRoot`（默认 `<projectStateDir>/work`，或 `executor.directory` 覆盖）以及托管 checkout 路径在所有非 archived 项目之间不得相互重叠或嵌套（canonical path 按路径组件比较，`/proj/a` 与 `/proj/ab` 不冲突）；创建/更新项目或执行目录时必须拒绝跨项目重叠，避免 dispatcher/gitconfig 歧义。

### 6.3 项目注册表

宿主 `projects.json`：

```json
{
  "version": 1,
  "projects": [
    {
      "id": "dsh-whale-pet",
      "name": "dsh-whale-pet",
      "rootPath": "/home/ice/proj/dsh-whale-pet",
      "repository": "luweiyabo/dsh-whale-pet",
      "status": "active",
      "maxWorkers": 2,
      "createdAt": "...",
      "updatedAt": "..."
    }
  ]
}
```

- 创建项目时校验/规范化 `rootPath`，可选自动探测 git remote 填充 `repository`（需用户确认或可编辑）。
- 创建/切换不再重启插件；Cell 按需加载。
- 旧 `workspaces.json` 迁移为项目记录（见第 14 节）。

**权威数据归属（避免宿主注册表与项目 DB 重复冲突）：**

| 数据 | 权威位置 | 说明 |
| --- | --- | --- |
| 项目 id、name、rootPath、status、repository 绑定、maxWorkers、weight | 宿主 `projects.json` | 宿主调度/入口路由/唯一性校验无需加载项目 DB 即可判断；项目 API 更新时写注册表并同步/刷新项目 Cell；repository 大小写不敏感唯一 |
| `globalMaxWorkers`、全局预算周期/软限制 | 宿主 `host-config.json` | 由宿主配额 API 管理；所有项目共享 |
| 入口绑定表（GitHub repo、飞书 resolved bot/chat/DM/catch-all、DSH session -> project） | 宿主绑定存储（与 `projects.json` 同目录，原子 claim/release） | 保存项目设置、归档/恢复/删除时原子校验并更新；不能只从各项目 DB 临时推导，避免并发保存绕过冲突检查 |
| `operatorId`、GitHub CLI/允许名单/轮询参数、Feishu 配置、Policy、Prompts、Executor 设置、通知/安全/上下文/指标 token 预算/usage | 项目 DB | `operatorId` 更新事务内同步 `dsh` 允许名单；GitHub Source 的 `repository` 由宿主注册表注入并只读，项目设置 API 拒绝写入/修改 `repository`；旧项目 DB 中 `executor.maxWorkers` 仅作迁移来源，运行时以注册表 `maxWorkers` 为准 |
| 项目调度权重/配额覆盖 | 宿主注册表（`maxWorkers`/`weight`）与项目 DB（tokenBudget 等非全局字段） | 共享调度器读取注册表；项目级 API 校验字段归属；变更立即调用 scheduler.refresh/pump |

## 7. 项目 Cell（Actor）设计

每个项目 Cell 拥有：

- 项目 `Store`（独立 SQLite）与现有领域仓库。
- `Engine`、`Effects`、`Passes`、`MasterAssessor`、`Outbox`、`DshExecutor` 的项目作用域实例。
- `Settings`、`Prompts`、`SourceRegistry`（或共享 SourceKind 注册表 + 项目配置实例）、`Policy`。
- 项目治理服务：ContextGovernor、Security、Notifications、Metrics、Watchdog、Cleanup、Ops、SessionView、GithubDiagnostics。
- 逻辑主 Session 身份、checkpoint、epoch 映射；物理 brain Session 的加载/休眠。
- 项目级命令邮箱：显式 `enqueue<T>(work: () => T | Promise<T>): Promise<T>` 串行队列；所有入口命令（接收 Trigger、确认提案、路由决策、状态查询、设置变更、brain lease 交接、主 Session 工具命令）进入队列，在事务中执行；同一项目的命令不并发修改状态。异步 LLM 回合不占用整个队列，但所有状态变更/决策通过邮箱与 lease token 校验。

Cell 生命周期：

- **lazy load**：宿主安装 DSH 级监听器，在 `agent/created`、`session/created`、`user/message` 等事件到达时按 session cwd/workspace 解析 `ProjectRegistry.matchRoot`，先 `ensureCell` 再装饰/捕获消息；项目首次被打开、有入口事件或任务时加载；不要求启动时加载所有项目。DSH 重启或 Cell 卸载后打开项目会话也必须自动重新加载并装饰。
- **hibernate**：无活跃/运行中的 Session turn、无活跃 Ticket、无待处理 Effect、无未完成 lease 交接且超过空闲阈值时，可卸载物理 brain Session 并关闭/释放内存；DSH 没有“会话关闭”状态，不能以“UI 标签页关闭”作为休眠条件；权威状态仍在 SQLite/checkpoint，下次事件或打开时恢复。休眠期间宿主级 DSH/入口监听器保持运行以捕获并唤醒项目。
- **pause**：项目暂停期间**保留**其对仓库/飞书 chat 的独占入口绑定（避免恢复时冲突）；共享入口仍把事件写入该项目 DB/队列但不评估、不分派、不发送出站（与现有 `settings.paused` 语义一致）。恢复后继续处理积压。
- **archive**：停止 Cell、从宿主绑定存储**释放**入口绑定（其他 active 项目可重新绑定）、从 dispatcher/gitconfig 索引移除该项目；事件不再进入归档项目（丢弃并记录日志/健康）。恢复时重新校验并申请绑定，若已被占用则恢复失败/保持 paused 并提示冲突。保留文件和 DB。HTTP 对 archived 项目只返回只读摘要或 409，不能为处理请求而 `ensureCell` 启动归档 Cell。
- **删除**：仅允许 paused/archived；停止/卸载 Cell、移除注册表与入口绑定、从 dispatcher 索引移除，保留磁盘文件（除非显式 purge）。
- **两级暂停**：项目注册表 `status` 控制 Cell 生命周期和入口路由（active/paused/archived）；项目 DB 的 `settings.paused` 仍控制评估/分派/出站闸门（Sources 仍记录 Trigger）。两者独立：active + `settings.paused` 时入口仍可记录，paused 状态时 Cell 不处理。
- **error boundary**：单个 Cell 命令失败只记录该项目健康/错误，不使宿主崩溃；Cell 加载失败可重试，其他项目不受影响。

## 8. 主 Session 与 DSH 入口

### 8.1 Preset 与 Session 角色

- 保留隐藏内部 preset：`dsh-superagent-router`（无头 fallback brain）、`dsh-superagent-worker`（Worker）。
- 新增**可见** preset：`dsh-superagent-project`（名称如“Superagent 项目对话”），用于项目对话 Session；仍隐藏前两个内部 preset。
- 每个项目有一个**逻辑主 Session**（沿用 `logicalMasterId` + epoch + checkpoint），但**逻辑主身份与当前物理 brain Session 分离**：项目 DB/KV 持久化 brain lease `{ projectId, logicalMasterId, activeSessionId, role: 'primary' | 'fallback', epoch, leaseToken }`。物理 brain 有两种形态：
  1. **可见项目主 Session（primary）**：解析/创建 `rootPath` 对应的 DSH Workspace（`workspaceRegistry.resolveByPath`/`create`），用 `workspaceId` 创建或 `attachSession` 加入项目工作区；preset = `dsh-superagent-project`；用户可直接对话。
  2. **无头 fallback brain**：preset = `dsh-superagent-router` 的内部 Session，在 primary 被归档/删除/无法恢复时由 Cell 自动启用。
- 项目 Cell 在 `ensurePrimary` 时先查询已有主 Session：存在则恢复/复用；已归档则 `unarchiveSession` 后复用；不存在/不可恢复才创建新 Session。`sessionController.create` 可能返回不同于请求 ID 的 `session-*` ID（请求 ID 非 blank/已归档/不在 Workspace 时），必须消费并持久化返回的 `sessionId`，不能假设确定性 ID 一定生效。
- 用户额外创建的 `dsh-superagent-project` 会话是 **entry session**：只提交请求/查询状态，不接收候选卡、不直接改任务状态。同一时刻只有一个 primary brain；不要求把任意 entry session 提升为 primary（本期不做任意提升，主 Session 由 Cell 管理）。
- **preset 角色感知**：`Sessions.install` 的预设纠正逻辑必须按角色判断：visible primary/entry 保持 `dsh-superagent-project`，fallback brain 保持 `dsh-superagent-router`，Worker 保持 `dsh-superagent-worker`；不能因 `sessionId === masterId` 把可见项目主 Session 改回隐藏 router preset。
- **primary 可用性定义**：DSH 没有“关闭”状态；只要主 Session 仍在 catalog 且未被归档/删除，即使 UI 标签页关闭或 agent 被休眠卸载，它仍是 primary，事件到达时可按需加载/恢复。只有主 Session 被归档、删除或无法恢复时，Cell 才自动创建/启用隐藏无头 fallback brain，保证后台 Trigger 不阻塞（不需要等用户手动调用）。
- **brain lease 与交接状态机**：所有主 Session 工具（`orchestrator_route`/`orchestrator_request`/`orchestrator_eval_decide`/`orchestrator_reply` 等）在执行状态变更前，必须在项目邮箱内校验调用 Session ID 等于当前 `activeSessionId` 且 leaseToken/epoch 匹配；旧 brain 的工具调用被拒绝（stale lease）。交接顺序固定为：冻结新 brain 工作 → 取消/排空并等待旧 agent 结束（`cancel` + `whenIdle`/drain）→ 写 checkpoint → 在项目邮箱内提交新 lease/epoch → 激活新 brain；交接期间到达的 Trigger 留在队列，不并发处理。`ContextGovernor` 需增加显式的“切换活动物理 Session”能力（或扩展 rollover 接受指定目标 Session），保持 `logicalMasterId`/checkpoint 不变；不能依赖现有只接受连续 epoch 名称的 rollover 校验。
- **接管与恢复**：用户再次“打开项目主 Session”时，若原可见 Session 可恢复则直接恢复原会话与 transcript；若已归档/删除则创建新的物理 epoch Session，并从最新 ContextGovernor checkpoint/权威状态注入恢复快照，随后在项目邮箱内把 primary lease 交回可见 Session，旧 fallback brain 停止/归档。`HostRuntime` 暴露 `ensurePrimarySession(projectId)` 与 `ensureFallback(projectId)`；legacy 未绑定 `rootPath` 的项目调用 `ensurePrimarySession` 必须拒绝并提示先绑定目录，不能以宿主 stateDir 创建项目会话。

### 8.2 DSH 对话触发任务

主 Session 直接对话时：

- **操作者身份与授权**：每个项目有一个统一的本地操作者身份 `operatorId`（项目 Settings 的显式字段，默认 `local-operator`；Chat Intake 与 Manual 默认共用同一身份）。DSH 入口新增 `dsh` SourceKind/Policy 部分，包含允许名单；项目创建/启用时以及旧项目迁移时，显式把当前 `operatorId` 加入 `dsh` 允许名单并写审计，使本地 DSH 入口开箱可用。之后若从允许名单移除该身份，DSH 请求会被正常 Policy 过滤；修改 `operatorId` 必须在同一事务内同步 `dsh` 允许名单并写审计，避免身份与名单不一致；DSH 消息的 actor 始终是该 `operatorId`，不能由消息内容伪造。
- 普通问答/状态查询：Router 可直接回复，不强制建 Trigger。
- 需要分派工作的请求：Router 调用新增工具 `orchestrator_request`（名称可在实施计划中确定），由插件把当前 DSH 用户消息转为项目内的 **human direct Trigger**（source `dsh`，threads = `[{ source:'dsh', id: sessionId }]`，actor = 项目 `operatorId`，幂等键由 `projectId + sessionId + DSH message id/seq` 派生），返回 candidate card；Router 再用既有 `orchestrator_route` / 评估流程处理。
- **消息关联**：插件监听项目对话 Session 的 `user/message` / `turn/start` 事件，记录当前 turn 的触发消息 `(sessionId, messageId, seq)` 及历史映射；`orchestrator_request` 优先从工具执行上下文获取当前消息/回合，否则认领当前 turn 的消息，不能简单取“最新未认领消息”。重复调用（同一消息/回合）返回同一 Trigger/已有 disposition；如果工具调用时没有可关联的用户消息则拒绝并说明原因。需要测试排队/steer 多条消息、重试与 handoff 场景。
- 非 primary 的 entry session 只注册 `orchestrator_request`、`orchestrator_read` 等受限工具，不注册路由决策工具；`SessionsHost` 增加显式 Session 角色（`primary`/`entry`/`fallback`/`worker`）以生成对应工具集。entry session 的消息同样转为 Trigger，回复通过 `dsh` channel 回到原 Session。

### 8.3 出站回复到 DSH

新增 `dsh` Source/Channel 适配器：

- Channel address 指向 DSH `sessionId`（以及可选的原消息/线程 ID）。
- Outbox 的 acknowledgement/answer/result 等消息通过 `Sessions.prompt`（或 `inject`）幂等投递到目标 DSH Session，以 Superagent 消息形式出现在该会话中。
- 如果目标 Session 已归档/可恢复但当前不可用，`dsh` Channel 返回“暂挂（held/waiting）”而不是 `gone`：Outbox 保留 pending receipt，项目面板可查看；`ensurePrimary`/unarchive 恢复该 Session 时按 messageId 幂等重放。只有目标被明确永久删除/无法恢复时才返回 `gone`；不能把归档误判为永久丢弃。
- `dsh` 入口与 Feishu/GitHub 共用同一 Outbox/通知策略/去重/脱敏。

### 8.4 会话 ID 命名空间

- 所有由 Superagent 管理的 DSH Session ID 必须包含项目作用域且可从 ID 反查项目；集中定义格式与解析函数，例如：
  - legacy/default 兼容：`orchestrator-<key(stateDir)>`、`worker-<ticketId>`；
  - 非 default 项目：`superagent-<projectId>-primary-<epoch>`、`superagent-<projectId>-fallback-<epoch>`、`superagent-<projectId>-entry-<uuid>`、`worker-<projectId>-<ticketId>`。
- 实际 Session ID 以 DSH `create`/`resolveAgent` 返回为准并持久化在项目 KV；命名空间前缀只用于归属/防冲突，不假设 DSH 一定采用请求 ID。
- 项目内部 Trigger/Ticket/Thread ID 可保持现有算法（各项目 DB 独立）；但任何进入 DSH 全局 catalog 的 ID 必须带项目前缀/hash。
- Session 查看/打开/转录 API、`Sessions` 装饰/usage 过滤、`SessionView`、`Cleanup`、`Resources`、`views` 等全部改为项目作用域解析；旧 ID 在 legacy/default 项目保留兼容，不能仅靠 `startsWith('worker-')` 判断归属。

## 9. 多入口与状态共享

### 9.1 入口适配器

入口统一转换为项目命令信封：

```text
{ projectId, source, actor, thread, externalId, idempotencyKey, payload }
```

- 入口适配器负责鉴权/允许名单初筛、标准化、去重键和路由到项目 Cell。
- 共享控制面维护**宿主级原子入口绑定存储**：GitHub repo -> project、Feishu resolved bot/chat/DM/catch-all -> project、DSH session -> project。绑定通过原子 claim/release 更新，并在项目创建/更新、`Settings.save`、归档/恢复/删除时校验；不能仅在各项目 DB 保存后由路由临时推导，否则并发保存可能绕过冲突检查。
- 未绑定或冲突的事件拒绝并记录健康/审计；绝不默认广播到所有项目；事件派发时再次检查目标项目状态（active/paused 才记录；archived 丢弃并记录）。

### 9.2 GitHub

- 每个项目独立配置仓库/允许名单/轮询参数；同一非 archived 项目最多一个仓库，同一仓库（大小写不敏感规范化 `owner/name`）同时只绑定一个非 archived 项目。
- `projects.json` 的 `repository` 是唯一权威；Cell 的 Deployment/Commands/GitHub Source 从注册表注入 repository；项目 Source 设置 API/面板拒绝写入或修改 `repository`（只读镜像也不可绕过）。注册表更新 repository 时立即重载/重建该项目的 GitHub 轮询与 Commands，并写审计。
- 共享控制面可复用现有 GitHub Source 轮询逻辑，但按项目配置/游标写入各自项目 DB；凭据/CLI 通过项目环境解析，限流状态可宿主级协调。
- Issue/PR/评论事件进入对应项目 Trigger 流程；不同仓库同 issue 号因项目 DB 隔离和 DSH Session ID 命名空间不会冲突。

### 9.3 飞书

- 共享控制面按**解析后的机器人身份 `(appId, botId)` + canonical CLI** 复用单个 `lark-cli event consume` 子进程（不再每项目一个；两个不同 CLI wrapper 指向同一 bot 也只启动一个 consumer），宿主缓存解析后的 bot 元数据用于解析事件。
- 一个飞书群/chat 只能绑定一个非 archived 项目；显式 chat 与 `otherChats: 'mentions'` 通配绑定都必须建模并原子校验：同一 bot 上多个通配绑定或显式 chat 与通配重叠导致歧义时拒绝保存/恢复并提示冲突，显式 chat 优先于通配。
- 私聊：如果同一 resolved bot 被多个非 archived 项目启用 `directMessages`，必须在宿主 bot 配置中显式指定该 bot 的默认项目或为项目使用独立 bot；存在歧义时拒绝路由并提示配置，不随机选项目。
- 历史回填/线程轮询/聊天名刷新也按项目配置与游标运行；共享 consumer 的启动/停止由 bot 路由引用计数管理；项目配置/状态变化、归档/恢复/删除时重新计算绑定并启停 consumer。
- 未来微信入口通过相同 SourceKind/适配器契约接入；本期不实现微信。

### 9.4 状态共享与冲突避免

- 同一项目所有入口共享一个项目 DB 和 Engine；Trigger disposition、Decision、Ticket 状态、Outbox 去重均为唯一事实。
- 重复确认、重复入口事件、多个 Session 同时提交：由项目邮箱串行化 + DB 唯一/幂等键 + Engine 事务校验共同保证至多一个有效结果。
- 主 Session 的上下文是权威状态的投影/缓存（checkpoint + 最近事件），不是唯一事实来源；重建/轮换 brain 不会丢任务状态。

## 10. 并发与调度

- **项目间并发**：每个项目 Cell 独立运行；项目 A 的主 Session 模型调用、Worker、清理、备份不阻塞项目 B。
- **项目内串行**：项目命令邮箱和 SQLite 事务保证单写者；LLM 回合可异步等待，但不并发提交冲突决策。
- **共享 Worker 池**：
  - 宿主级调度器持有全局 `maxWorkers`，按项目 `maxWorkers`/权重/配额发放槽位，采用公平队列（轮转/加权）避免饿死；`scheduler.refresh()/pump()` 在配额/项目变更时立即唤醒等待者，暂停/归档/删除项目时取消其等待者。
  - 槽位 lease 必须覆盖 Worker 的**完整活跃生命周期**（从 launch/wake 预留槽位到 Worker turn/后台工作/交接结束释放），与 `WorkerSlots`/`running`/idle/stop 路径集成；不能只在 `launchQueued` 的 `finally` 释放，否则 A 的 launch 返回后 B 会提前启动；launch、wake、human follow-up、retry 都必须获取共享槽位。
  - 每个 Assignment 带 `projectId`；Worker Session 在项目执行根下创建，使用项目 Prompt/工具/环境；Worker 结束/失败清理只作用于所属项目。
  - 配额仍复用现有 `metrics/quota` 与项目 `maxWorkers`；全局硬上限优先。
- **共享模型/连接**：DSH `llm`/`modelController` 仍共享；项目角色模型配置存于项目 DB。
- **资源控制**：懒加载项目 Cell、空闲休眠 brain Session、按项目有界缓存、飞书 consumer 按 bot 复用、共享 Worker 池、项目级 worktree 清理与备份保留。

## 11. 执行环境与凭据

**部署前提**：沿用现有部署文档的**独立 DSH profile/进程**要求（Superagent 专用 profile；不承诺与日常非 Superagent 会话共享同一 profile）。宿主级 shim/gitconfig 仍在该 profile 内安装一次；如果未来要在日常 profile 中共存，需要另行设计 per-session/per-subprocess 环境隔离，本期不做。

现有单项目 Setup 通过修改 `process.env` 写 `PATH`/`GIT_CONFIG_GLOBAL`，且每个 Cell 构造 `Setup` 调用 `setup.run()`；多项目必须拆分 Setup 与部署能力：

- **宿主 Setup 安装器（一次）**：`HostRuntime` 启动时安装宿主 `worker-bin/`、`worker-gitconfig` 并应用 `PATH`/`GIT_CONFIG_GLOBAL`/凭据剥离变量一次，停止时恢复。Cell 构造路径绝不调用 `writeEnvironment`/`applyEnvironment` 修改全局 env。
- **项目能力解析（每 Cell）**：Cell 的 Setup 只解析该项目的部署能力（GitHub 可选、Feishu 可选、Manual/DSH 本地能力），不要求 GitHub 存在才初始化；使用绝对 CLI 路径和显式 subprocess env 构造项目 `Commands`；项目账号/配置变更只重载对应 Cell/入口，不重启整个插件（只有宿主级 env/配置变化才重启）。
- `worker-bin/gh`、`worker-bin/lark-cli` 与 blocked-command shims 是 **dispatcher**：根据 `SUPERAGENT_PROJECT_ID` 标识与命令 canonical cwd 映射项目 `env.json`，二者必须一致（cwd 映射到项目 root/executionRoot/managed checkout，且标识匹配），再 exec 对应项目的真实 CLI 或失败关闭（未知/不匹配/歧义 cwd 直接报错，不猜测）。blocked-command shim 名称取所有项目 blockedCommands 的并集，运行时按解析出的项目 `env.json` 判断是否阻断（允许的项目照常执行）。
- **Worker 身份注入**：`Sessions` 装饰 Worker 时包装 agent 作用域的 `bash`/`pwsh` shell 工具（调用继承的原工具并改写命令），在命令前显式设置 `SUPERAGENT_PROJECT_ID=<projectId>`（非 `DSH_*`/非敏感名，能穿过 DSH subprocess scrub）；如果 Worker `cd` 到另一个项目目录或未知目录，dispatcher 检测标识与 cwd 项目不匹配并失败关闭，不借用另一项目 CLI/凭据。
- 宿主 `worker-gitconfig` 为每个项目的 `rootPath`、`executionRoot` 与托管 checkout 生成 `includeIf` 片段；项目之间 root/executionRoot 不得重叠/嵌套（按路径组件比较）；git credential helper 使用宿主级 dispatcher 脚本，同样校验 `SUPERAGENT_PROJECT_ID` 与 git 仓库/工作树路径归属，不匹配失败关闭；每项目片段包含 agent 账号、URL 重写和 LFS 配置。linked worktree 的 gitdir 路径也必须能映射回所属项目。
- 项目执行目录 `work/` 默认在项目 stateDir 下；`executor.directory` 若指向外部目录，必须规范化并在创建/更新/启动时校验不与其它项目的 root/executionRoot 重叠，dispatcher/gitconfig 同样覆盖该目录；归档/删除项目时从 dispatch 索引和 gitconfig 移除。
- 边界：这是应用层隔离与默认路径防护，不是 OS 沙箱；Worker 仍可访问操作者用户权限下的文件。

## 12. 管理 API 与面板

- 宿主级 API：
  - `GET/POST /orchestrator/api/projects`、`GET/PATCH/DELETE /orchestrator/api/projects/:id`、`POST /orchestrator/api/projects/:id/action`（pause/resume/archive/restore；open-main-session 在 Task 10 主 Session 能力实现后提供）。
  - `GET /orchestrator/api/state` 返回宿主健康 + 项目列表/摘要，并保留旧版 `setup`/`load`/`masterId` 等兼容字段（指向 legacy/default 项目或空态）供现有脚本/面板过渡；`GET /orchestrator/api/ops` 宿主运维；`GET/PUT /orchestrator/api/metrics/quota` 管理 `globalMaxWorkers`、预算周期/软限制等宿主级调度配置；全局指标聚合。
  - 项目级 `PUT /projects/:id/metrics/quota` 只能修改项目 token 预算/权重等项目字段，不能修改全局 `globalMaxWorkers`；项目 `maxWorkers`/`weight` 通过项目记录（宿主注册表）更新并立即调用 scheduler.refresh/pump。
- 项目级 API：
  - 在 `/orchestrator/api/projects/:id/...` 下镜像现有项目路由（state/threads/tickets/decisions/settings/sources/context/metrics/notifications/watchdog/cleanup/intake/manual/security/sessions/github diagnostics/ops 等）。
  - 路由必须状态感知：active 项目可 ensureCell；paused 项目可加载但受暂停闸门；archived 项目只返回只读摘要或 409，绝不因 GET/action 启动归档 Cell/入口。项目 ID 路径参数严格按注册表正则校验并编码；host/project 路由统一强制 loopback host + same-origin + `x-orchestrator-request: 1`。
  - 现有无前缀 `/orchestrator/api/...` 作为兼容别名映射到 legacy 默认项目（或迁移期单项目），避免现有脚本/测试立即失效；面板改用项目作用域 API。legacy `/workspaces` 路由不得让多个 Cell 共用 `WorkspaceManager`；旧 Workspace API 映射/弃用行为在实施计划中明确。
- 面板：
  - 项目列表/创建/绑定本地目录与仓库/启停/归档/删除。
  - 项目切换后展示该项目 Overview/Threads/Tickets/Sources/Policy/Prompts/Operations；宿主级展示所有项目健康与聚合指标。
  - 每个项目有“打开项目主 Session / 新建项目对话 Session”入口；Operations 中显示项目作用域上下文/备份/清理/安全/通知等。
  - 项目摘要/健康/错误/审计输出必须脱敏，不返回 `env.json`/凭据/secret 字段。
- 现有 `scripts/dsh-superagent status` 展示宿主与项目健康摘要，并保持 `tests/service-script.spec.ts` 兼容（可更新脚本与测试但必须覆盖 legacy/新 host 状态两种形状）。

## 13. 生命周期、运维、备份与可观测性

- **创建项目**：校验路径/仓库/入口绑定唯一性与重叠 -> 建目录/初始 DB -> 写入注册表与绑定存储 -> 不重启；Cell 按需加载；项目创建/初始化钩子显式写入 `operatorId` 与 `dsh` 允许名单、项目 env 并写审计。
- **暂停/恢复**：只影响该项目 Cell；恢复后重新加载并继续处理持久化队列。
- **归档/恢复**：归档停止 Cell/入口、释放绑定、从 dispatch 索引移除并保留文件；恢复时重新校验绑定/路径冲突后重新加载；默认不能删除有活跃任务的项目。
- **删除**：仅允许非 active 的 paused/archived 项目；停止/卸载 Cell、移除注册与绑定、从 dispatch 索引移除并保留磁盘文件（与现有安全规则一致），或提供显式 purge 操作。
- **项目级运维隔离**：Cell 的 `WorkspaceManager` 必须移除/旁路（项目由宿主注册表管理），Cell `OpsService` 的备份目录/stateFiles/恢复目录限定在项目 stateDir（或宿主分配的项目子目录），不能共享宿主 `backups/`/`restore/` 造成冲突或备份宿主文件。
- **备份/恢复**：宿主注册表 + `host-config.json` + 绑定存储 + 每个项目 DB 分别一致性备份（通过项目活跃 DB 连接 `VACUUM INTO`/checkpoint，协调项目写入）；扩展 `BackupManifest` 支持多项目条目（项目 ID 按注册表正则校验、文件名仅安全 basename、拒绝 `..`/绝对路径/符号链接逃逸；使用 `realpath`/`lstat` 校验恢复目标）；备份文件/目录 0700/0600；恢复限制在 `<hostStateDir>/restore/<id>/`，不覆盖 live DB；dry-run 不创建目录（与现有 ops 语义一致）。可支持单项目备份/恢复，不要求同时备份所有项目 worktree/Session 日志（沿用现有边界并文档说明）。
- **迁移**：每个项目 DB 独立 schema/迁移；启动/加载时按项目执行迁移，失败隔离到该项目；升级前备份宿主根与项目 DB。迁移本身加宿主锁、使用 journal/staging 与校验和，详见第 14 节。
- **健康/指标**：宿主健康汇总 + 每个项目独立健康（runtime/evals/assessment/models/sources 等）；项目指标加 `projectId` 标签，宿主聚合可查询；Watchdog/Cleanup/ContextGovernor 按项目运行，宿主级任务负责聚合/调度。
- **审计**：安全审计按项目 DB 记录并带 `projectId`；宿主级记录项目创建/切换/删除等操作。

## 14. 兼容与迁移

- 旧 `workspaces.json`（version 1）和宿主根旧单项目状态：
  - 新版本首次启动在宿主锁保护下检测旧状态；先做**一致性备份**（对每个旧 SQLite 使用 `VACUUM INTO` 或关闭后 checkpoint/copy，包含 WAL/SHM 状态、`workspaces.json`、`ops-config.json`、旧 `worker-bin`/`worker-gitconfig` 与所有非 default Workspace 的 DB/state；写 manifest 与校验和，报告备份目录）。
  - 使用 **journal/staging + 原子 rename** 执行迁移：先在临时/staging 区域准备目标项目目录与 DB/配置，完成每个项目 DB 的 schema 检查/迁移、settings 更新（`dsh` 允许名单、`operatorId`、audit）和 `executor.directory` 改写，再原子替换/写入；`projects.json`/绑定存储最后写入。中途失败可按 journal 回滚或幂等恢复，重复调用不会跳过未完成迁移；迁移完成前不得让 `HostRuntime` 以空注册表启动。
  - 旧 `default` 状态迁入 `projects/default/`；对旧 default 和**每个非 default Workspace**，若 `executor.directory` 为空则改写为旧 `<oldStateDir>/work` 路径并保持 `work/` 原地/对应路径，避免破坏已存在 Ticket 的绝对执行目录；每个旧 Workspace DB 都执行 `operatorId`/`dsh` 允许名单/审计迁移，不能只处理 default。
  - legacy 项目默认 `rootPath` 可能未绑定（旧主 Session cwd 是宿主 stateDir）：用户需在面板/API 为其设置真实项目目录或新建项目；在绑定前不创建新的 DSH 项目对话 Session，但现有 GitHub/飞书入口和数据保持可用；旧 DSH 主 Session 保留可访问，新项目对话 Session 创建后旧 Session 可归档，避免“superagent”伪工作区继续作为主入口。
  - 旧 `workspaces.json` 中非 default Workspace 转为项目记录（已有独立 stateDir 路径规范化到 `projects/<id>`），绑定信息保留/提示补全；legacy 项目 ID 必须校验正则并防止路径/符号链接逃逸；缺失的 workspace 目录在迁移报告中警告而不是让 rename 崩溃。
  - `maxWorkers` 迁移优先级明确：项目注册表 `maxWorkers = min(旧 executor.maxWorkers, 旧 metrics:quota.workspaceQuotas[workspace].maxWorkers)`（存在项取最小/最严格值）；`globalMaxWorkers` 迁到宿主 `host-config.json`（多旧 Workspace 冲突取最小值并在报告中列出）；旧 GitHub Source 的 `repository` 迁移为注册表绑定；旧 `chat-intake` config 的 `operatorId` 迁移为项目 Settings `operatorId` 并同步 `dsh` 允许名单，写审计。
- 现有 15 项 BACKLOG 功能的配置/API 行为在项目作用域内保持；旧无前缀 API 在迁移期映射到 legacy 项目。
- 现有隐藏 preset 行为保留；新增可见项目 preset 不改变 `DSH_SUPERAGENT_SHOW_INTERNAL_PRESETS` 诊断开关语义。
- 旧测试尽量保持通过；新增多项目/并发/入口/迁移回归测试。

## 15. 验收标准

1. **双项目并行**：创建/绑定两个本地项目，各打开项目主 Session，同时对话并分派任务；两边 Worker 并行执行，DB/Ticket/Session/Policy/Prompt/执行目录互不干扰；暂停/归档项目 A 不影响项目 B。
2. **多入口共享状态**：同一项目从 DSH 对话、GitHub、飞书分别进入请求；状态在项目内共享，重复/并发入口不会创建重复 Ticket；从 DSH 发起的请求结果能回到 DSH，从飞书发起的能回到飞书。
3. **DSH 入口体验**：在 DSH 项目工作区中可见项目主 Session（至少一个）；用户在其中聊天可触发任务分派；关闭/归档该 Session 后后台 trigger 仍可由无头 fallback brain 处理；重新打开可恢复/接管且不丢状态；同一项目可创建额外 entry Session 且不冲突。
4. **入口绑定安全**：同一 GitHub 仓库不能同时绑定两个 active 项目；同一飞书 chat 不能同时绑定两个 active 项目；未绑定/歧义事件被拒绝并可见；不同项目同 issue 号/同 ticket 不产生 DSH Session ID 冲突。
5. **执行环境隔离**：Worker 在项目 A 执行目录运行 `gh`/`lark-cli`/git 时命中项目 A 的 CLI/凭据/gitconfig；项目 B 同理；Worker `cd` 到另一项目/未知目录时 dispatcher 因 `SUPERAGENT_PROJECT_ID` 与 cwd 不匹配而失败关闭；项目 root/executionRoot 不重叠；不修改全局 `process.env` 为某项目专用值；无 GitHub 的本地项目仍可初始化并运行 DSH/Manual/飞书入口。
6. **资源行为**：飞书同一 resolved bot 只有一个 `event consume` 进程；空闲项目可休眠/卸载且重开/事件可自动唤醒；共享 Worker 池遵守全局与项目配额，配额变更立即唤醒等待者；不按项目复制整套控制面。
7. **迁移与回归**：旧单项目 DB/Workspace 状态（含 WAL、非 default Workspace、在途 Ticket 路径）迁移后数据可读/可继续，中途失败可恢复；`pnpm check` 全部通过；现有 15 项治理回归不退化；新增多项目并发、入口幂等、环境 dispatcher、迁移、DSH 入口、归档出站重放与并发 handoff 测试。

## 16. 留给实施计划明确的事项

- 新工具名/提示词文本与 `tests/model-surface.spec.ts` 字符预算的适配（需要压缩/合并现有提示词）。
- `dsh-superagent-project` preset 的具体插件清单（复用 router/standard 的哪些能力，确保用户可见 Session 工具权限合理）。
- 旧状态迁移的精确 journal/staging 文件格式与 legacy 项目绑定 UI 流程。
- 项目级 API 路径/兼容别名细节，以及面板分页/聚合指标的具体展示。
- 飞书多项目私聊路由的配置 UI 细节（宿主 bot 默认项目/独立 bot 二选一；默认项目配置的存储与 API 形状）。
- 宿主 `host-config.json` / 项目注册表 / 入口绑定存储与项目 DB 同步的具体事务顺序与失败回滚。
- `ContextGovernor` 切换活动物理 Session（primary/fallback）的接口形状与 checkpoint 注入细节（需保持 logicalMasterId/epoch 语义与现有 rollover 测试兼容）。
- DSH shell 工具包装（agent 作用域 `bash`/`pwsh` 包装注入 `SUPERAGENT_PROJECT_ID`）与 DSH 0.3.0-rc.4 tool scope/shadow 语义的兼容性验证。
