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
| DSH Session ID | `SessionId` 是 DSH 全局 catalog 身份；`ticketId = key('ticket', evaluation.id)`，`workerSessionId(ticketId)` 为 `worker-<ticketId>`；GitHub issue Trigger ID 不含仓库名 | 多项目必须给 DSH Session ID（至少 worker/brain）加项目命名空间，避免不同项目同 issue 号/同 ticket ID 冲突 |
| Preset | `cordis.patch.yml` 定义隐藏的 `dsh-superagent-router` 和 `dsh-superagent-worker`；`hideInternalPresets` 过滤用户 preset 列表 | 需要一个可见的“项目对话”模式（新 preset），同时保留隐藏内部 preset 供无头 brain/Worker 使用 |
| Source 插件 | GitHub/Feishu 插件 `inject = ['orchestrator']`，向单一 `SourceHost` 注册 kind 并在 `apply` 中启动轮询/事件循环；Feishu `event consume` 是常驻子进程，当前约 48 MB/进程 | 多项目不能每个项目各起一个 Feishu consumer；需要共享入口路由或按 bot 复用；GitHub 轮询可每项目独立但要共享凭据/限流协调 |
| 进程环境 | `Setup` 通过 `applyEnvironment` 修改全局 `process.env`（`PATH`、`GIT_CONFIG_GLOBAL` 等），shim/gitconfig 固定在单一 `stateDir` | 多项目不能各自修改全局环境；需要宿主级 dispatcher（按 cwd 路由到项目 CLI/git 配置）或显式 per-subprocess env |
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
2. **项目内单写者**：同一项目的所有入口命令经项目 Cell 的串行邮箱/事务处理；Engine 仍以数据库事务和 Trigger disposition 做幂等校验。
3. **状态共享靠权威状态机，不靠共享 Session 实例**：多个 DSH Session 或多个入口看到同一项目状态，是因为它们都向同一 Cell 提交命令、读取同一项目状态；重复命令返回幂等结果。
4. **入口绑定显式**：每个入口事件必须解析到唯一 `projectId`；无法解析或冲突时拒绝/告警，不猜测。

## 6. 项目模型与存储布局

### 6.1 项目定义

一个项目（Project）包含：

- `id`：稳定 slug（`^[a-z0-9][a-z0-9-]*$`），全局唯一。
- `name`：显示名。
- `rootPath`：规范化的本地项目目录（canonical path），作为本地文件夹项目和 DSH Workspace 绑定主键。
- `repository`：可选关联的 GitHub `owner/name`；一个 active 项目最多绑定一个仓库，且同一仓库同时只能绑定一个 active 项目（避免 GitHub 事件歧义）。
- `status`：`active` / `paused` / `archived`。
- `maxWorkers`、`metadata`、时间戳。
- 项目自己的 SQLite 中的配置：Sources（GitHub/飞书/Chat Intake/Manual）、Policy、Prompts、Executor/Settings、上下文治理、安全/通知/指标/Watchdog/Cleanup/Ops 等。

纯 GitHub 项目可以没有用户本地仓库：为其分配 `<hostStateDir>/projects/<id>/repo` 作为托管 checkout；本地文件夹项目可以不关联 GitHub（非代码领域）。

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
- 项目对话 Session 的 `cwd` 指向 `rootPath`，因此 DSH 侧栏显示在对应项目工作区下。
- 同一规范路径只能注册一个 active 项目；嵌套路径允许但绑定解析取最长匹配，且必须在 UI/API 中明确显示匹配结果。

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
| 项目 id、name、rootPath、status、repository 绑定、maxWorkers、weight | 宿主 `projects.json` | 宿主调度/入口路由/唯一性校验无需加载项目 DB 即可判断；项目 API 更新时写注册表并同步/刷新项目 Cell |
| `globalMaxWorkers`、全局预算周期/软限制 | 宿主 `host-config.json` | 由宿主配额 API 管理；所有项目共享 |
| GitHub Source 的 CLI、允许名单、轮询参数 | 项目 DB | `repository` 字段由宿主注册表提供并只读；项目 DB 中即使保留镜像也以注册表为准 |
| Policy、Prompts、Executor 设置、通知/安全/上下文/指标 token 预算/usage | 项目 DB | 项目作用域数据；旧项目 DB 中 `executor.maxWorkers` 仅作迁移来源，运行时以注册表 `maxWorkers` 为准 |
| 项目调度权重/配额覆盖 | 宿主注册表（`maxWorkers`/`weight`）与项目 DB（tokenBudget 等非全局字段） | 共享调度器读取注册表；项目级 API 校验字段归属 |

## 7. 项目 Cell（Actor）设计

每个项目 Cell 拥有：

- 项目 `Store`（独立 SQLite）与现有领域仓库。
- `Engine`、`Effects`、`Passes`、`MasterAssessor`、`Outbox`、`DshExecutor` 的项目作用域实例。
- `Settings`、`Prompts`、`SourceRegistry`（或共享 SourceKind 注册表 + 项目配置实例）、`Policy`。
- 项目治理服务：ContextGovernor、Security、Notifications、Metrics、Watchdog、Cleanup、Ops、SessionView、GithubDiagnostics。
- 逻辑主 Session 身份、checkpoint、epoch 映射；物理 brain Session 的加载/休眠。
- 项目级命令邮箱：所有入口命令（接收 Trigger、确认提案、路由决策、状态查询、设置变更等）进入串行队列，在事务中执行；同一项目的命令不并发修改状态。

Cell 生命周期：

- **lazy load**：项目首次被打开、有入口事件或任务时加载；不要求启动时加载所有项目。
- **hibernate**：无活跃 Ticket、无待处理 Effect、无打开的 DSH 对话 Session 且超过空闲阈值时，可卸载物理 brain Session 并关闭/释放内存；权威状态仍在 SQLite/checkpoint，下次事件或打开时恢复。
- **pause**：项目暂停期间**保留**其对仓库/飞书 chat 的独占入口绑定（避免恢复时冲突）；共享入口仍把事件写入该项目 DB/队列但不评估、不分派、不发送出站（与现有 `settings.paused` 语义一致）。恢复后继续处理积压。
- **archive**：停止 Cell、**释放**入口绑定（其他 active 项目可重新绑定）；事件不再进入归档项目（丢弃并记录日志/健康）。恢复时重新校验并申请绑定，若已被占用则恢复失败/保持 paused 并提示冲突。保留文件和 DB。
- **删除**：仅允许 paused/archived；移除注册表与入口绑定，保留磁盘文件（除非显式 purge）。
- **两级暂停**：项目注册表 `status` 控制 Cell 生命周期和入口路由（active/paused/archived）；项目 DB 的 `settings.paused` 仍控制评估/分派/出站闸门（Sources 仍记录 Trigger）。两者独立：active + `settings.paused` 时入口仍可记录，paused 状态时 Cell 不处理。
- **error boundary**：单个 Cell 命令失败只记录该项目健康/错误，不使宿主崩溃；Cell 加载失败可重试，其他项目不受影响。

## 8. 主 Session 与 DSH 入口

### 8.1 Preset 与 Session 角色

- 保留隐藏内部 preset：`dsh-superagent-router`（无头 fallback brain）、`dsh-superagent-worker`（Worker）。
- 新增**可见** preset：`dsh-superagent-project`（名称如“Superagent 项目对话”），用于项目对话 Session；仍隐藏前两个内部 preset。
- 每个项目有一个**逻辑主 Session**（沿用 `logicalMasterId` + epoch + checkpoint/rollover）。物理实现有两种形态：
  1. **可见项目主 Session**：cwd = 项目 `rootPath`，preset = `dsh-superagent-project`，出现在项目 DSH 工作区；用户可直接对话。
  2. **无头 fallback brain**：preset = `dsh-superagent-router` 的内部 Session，在用户关闭/归档可见 Session 或需要后台处理时运行。
- 每个项目由 Cell 维护一个**确定性的逻辑主 Session**（`logicalMasterId` + epoch），并自动创建/恢复一个对应的可见项目主 Session（cwd = `rootPath`，preset = `dsh-superagent-project`，确定性 ID 带项目作用域）。它是默认的 **primary brain**；用户可从面板“打开项目主 Session”或 DSH 侧栏打开它。
- 用户额外创建的 `dsh-superagent-project` 会话是 **entry session**：只提交请求/查询状态，不接收候选卡、不直接改任务状态。同一时刻只有一个 primary brain；不要求把任意 entry session 提升为 primary（本期不做任意提升，主 Session 由 Cell 管理）。
- **primary 可用性定义**：DSH 没有“关闭”状态；只要主 Session 仍在 catalog 且未被归档/删除，即使 UI 标签页关闭或 agent 被休眠卸载，它仍是 primary，事件到达时可按需加载/恢复。只有主 Session 被归档、删除或无法恢复时，Cell 才创建/启用隐藏无头 fallback brain（`dsh-superagent-router`）继续处理，保证后台 Trigger 不阻塞。
- **接管与恢复**：用户再次“打开项目主 Session”时，若原可见 Session 可恢复则直接恢复原会话与 transcript；若已归档/删除则创建新的物理 epoch Session，并从最新 ContextGovernor checkpoint/权威状态注入恢复快照（复用现有 rollover 机制），随后把 primary lease 交回可见 Session，旧 fallback brain 停止/归档。交接期间项目 Cell 串行邮箱保证不会并发处理同一批决策。

### 8.2 DSH 对话触发任务

主 Session 直接对话时：

- **操作者身份与授权**：每个项目有一个统一的本地操作者身份 `operatorId`（项目 Settings 中配置，默认 `local-operator`；与 Chat Intake 的 `operatorId` 统一为同一项目设置）。DSH 入口新增 `dsh` SourceKind/Policy 部分，包含允许名单；项目创建/启用时以及旧项目迁移时，显式把当前 `operatorId` 加入 `dsh` 允许名单并写审计，使本地 DSH 入口开箱可用。之后若从允许名单移除该身份，DSH 请求会被正常 Policy 过滤；DSH 消息的 actor 始终是该 `operatorId`，不能由消息内容伪造。
- 普通问答/状态查询：Router 可直接回复，不强制建 Trigger。
- 需要分派工作的请求：Router 调用新增工具 `orchestrator_request`（名称可在实施计划中确定），由插件把当前 DSH 用户消息转为项目内的 **human direct Trigger**（source `dsh`，thread = DSH Session ID，actor = 项目 `operatorId`，幂等键由 `projectId + sessionId + DSH message id/seq` 派生），返回 candidate card；Router 再用既有 `orchestrator_route` / 评估流程处理。
- 插件监听项目对话 Session 的 `user/message` 事件，持久化未认领消息映射；`orchestrator_request` 认领当前消息并创建 Trigger，重复调用返回同一 Trigger/已有 disposition，不重复建单。
- 非 primary 的 entry session 只注册 `orchestrator_request`、`orchestrator_read` 等受限工具，不注册路由决策工具；其消息同样转为 Trigger，回复通过 `dsh` channel 回到原 Session。

### 8.3 出站回复到 DSH

新增 `dsh` Source/Channel 适配器：

- Channel address 指向 DSH `sessionId`（以及可选的原消息/线程 ID）。
- Outbox 的 acknowledgement/answer/result 等消息通过 `Sessions.prompt`（或 `inject`）幂等投递到目标 DSH Session，以 Superagent 消息形式出现在该会话中。
- 如果目标 Session 已归档/不存在，消息保留在 outbox/项目中，可在项目面板查看；重新打开对应 Session 或新 Session 时可读取。
- `dsh` 入口与 Feishu/GitHub 共用同一 Outbox/通知策略/去重/脱敏。

### 8.4 会话 ID 命名空间

- 所有由 Superagent 管理的 DSH Session ID 必须包含项目作用域，例如 `superagent-<projectId>-master-<epoch>`、`worker-<projectId>-<ticketId>`（具体格式实施时定，但必须保证跨项目不冲突且能从 Session ID 反查项目）。
- 项目内部 Trigger/Ticket/Thread ID 可保持现有算法（各项目 DB 独立）；但任何进入 DSH 全局 catalog 的 ID 必须带项目前缀/hash。
- Session 查看/打开/转录 API 需要项目作用域；`ticketOfSession` / `workerSessionId` 等解析函数改为支持项目命名空间并保留旧 ID 迁移兼容。

## 9. 多入口与状态共享

### 9.1 入口适配器

入口统一转换为项目命令信封：

```text
{ projectId, source, actor, thread, externalId, idempotencyKey, payload }
```

- 入口适配器负责鉴权/允许名单初筛、标准化、去重键和路由到项目 Cell。
- 共享控制面维护入口绑定表：GitHub repo -> project、Feishu bot/chat/DM -> project、DSH session -> project。
- 未绑定或冲突的事件拒绝并记录健康/审计；绝不默认广播到所有项目。

### 9.2 GitHub

- 每个项目独立配置仓库/允许名单/轮询参数；同一 active 项目最多一个仓库，同一仓库同时只绑定一个 active 项目。
- 共享控制面可复用现有 GitHub Source 轮询逻辑，但按项目配置/游标写入各自项目 DB；凭据/CLI 通过项目环境解析，限流状态可宿主级协调。
- Issue/PR/评论事件进入对应项目 Trigger 流程；不同仓库同 issue 号因项目 DB 隔离和 DSH Session ID 命名空间不会冲突。

### 9.3 飞书

- 共享控制面按 **bot/CLI 配置** 复用单个 `lark-cli event consume` 子进程（不再每项目一个），并将事件按 `(botId, chatId)` 路由到项目。
- 一个飞书群/chat 只能绑定一个 active 项目；保存项目配置时校验冲突。
- 私聊：如果同一 bot 被多个项目启用，必须显式指定该 bot 的默认项目或为项目使用独立 bot；存在歧义时拒绝路由并提示配置，不随机选项目。
- 历史回填/线程轮询/聊天名刷新也按项目配置与游标运行；共享 consumer 的启动/停止由 bot 路由引用计数管理。
- 未来微信入口通过相同 SourceKind/适配器契约接入；本期不实现微信。

### 9.4 状态共享与冲突避免

- 同一项目所有入口共享一个项目 DB 和 Engine；Trigger disposition、Decision、Ticket 状态、Outbox 去重均为唯一事实。
- 重复确认、重复入口事件、多个 Session 同时提交：由项目邮箱串行化 + DB 唯一/幂等键 + Engine 事务校验共同保证至多一个有效结果。
- 主 Session 的上下文是权威状态的投影/缓存（checkpoint + 最近事件），不是唯一事实来源；重建/轮换 brain 不会丢任务状态。

## 10. 并发与调度

- **项目间并发**：每个项目 Cell 独立运行；项目 A 的主 Session 模型调用、Worker、清理、备份不阻塞项目 B。
- **项目内串行**：项目命令邮箱和 SQLite 事务保证单写者；LLM 回合可异步等待，但不并发提交冲突决策。
- **共享 Worker 池**：
  - 宿主级调度器持有全局 `maxWorkers`，按项目 `maxWorkers`/权重/配额发放槽位，采用公平队列（轮转/加权）避免饿死。
  - 每个 Assignment 带 `projectId`；Worker Session 在项目执行根下创建，使用项目 Prompt/工具/环境；Worker 结束/失败清理只作用于所属项目。
  - 配额仍复用现有 `metrics/quota` 与项目 `maxWorkers`；全局硬上限优先。
- **共享模型/连接**：DSH `llm`/`modelController` 仍共享；项目角色模型配置存于项目 DB。
- **资源控制**：懒加载项目 Cell、空闲休眠 brain Session、按项目有界缓存、飞书 consumer 按 bot 复用、共享 Worker 池、项目级 worktree 清理与备份保留。

## 11. 执行环境与凭据

**部署前提**：沿用现有部署文档的**独立 DSH profile/进程**要求（Superagent 专用 profile；不承诺与日常非 Superagent 会话共享同一 profile）。宿主级 shim/gitconfig 仍在该 profile 内安装一次；如果未来要在日常 profile 中共存，需要另行设计 per-session/per-subprocess 环境隔离，本期不做。

现有单项目 Setup 通过修改 `process.env` 写 `PATH`/`GIT_CONFIG_GLOBAL`，多项目不能继续这样做：

- 宿主启动时安装一次宿主级环境：`PATH` 前置宿主 `worker-bin/`，`GIT_CONFIG_GLOBAL` 指向宿主 `worker-gitconfig`，并保留现有凭据剥离/git 安全变量。
- `worker-bin/gh`、`worker-bin/lark-cli` 与 blocked-command shims 是 **dispatcher**：根据命令工作目录（canonical cwd，映射项目 root/执行根）查找项目 `env.json`，再 exec 对应项目的真实 CLI 或失败关闭（未知/歧义 cwd 直接报错，不猜测）。
- 宿主 `worker-gitconfig` 通过 `includeIf "gitdir:<project-root>/**"` 和/或 credential helper dispatcher 按仓库路径选择项目 git 配置；每个项目生成独立 gitconfig/credential helper 片段，包含 agent 账号和 LFS 配置。
- 宿主侧 `Commands`/Setup 探测为每个项目构造独立命令对象，使用绝对 CLI 路径和显式 subprocess env，不修改全局 `process.env`；项目账号/配置变更只重载对应 Cell/入口，不重启整个插件。
- 项目执行目录 `work/` 默认在项目 stateDir 下；`executor.directory` 若指向外部目录，dispatcher 也必须能按该目录映射回项目，且启动时校验不与其它项目重叠/冲突。
- 边界：这是应用层隔离与默认路径防护，不是 OS 沙箱；Worker 仍可访问操作者用户权限下的文件。

## 12. 管理 API 与面板

- 宿主级 API：
  - `GET/POST /orchestrator/api/projects`、`GET/PATCH/DELETE /orchestrator/api/projects/:id`、`POST /orchestrator/api/projects/:id/action`（pause/resume/archive/restore/open-main-session 等）。
  - `GET /orchestrator/api/state` 返回宿主健康 + 项目列表/摘要；`GET /orchestrator/api/ops` 宿主运维；`GET/PUT /orchestrator/api/metrics/quota`（或等价宿主配额路由）管理 `globalMaxWorkers`、预算周期/软限制等宿主级调度配置；全局指标聚合。
  - 项目级 `PUT /projects/:id/metrics/quota` 只能修改项目 token 预算/权重等项目字段，不能修改全局 `globalMaxWorkers`；项目 `maxWorkers`/`weight` 通过项目记录（宿主注册表）更新并立即作用于共享调度器。
- 项目级 API：
  - 在 `/orchestrator/api/projects/:id/...` 下镜像现有项目路由（state/threads/tickets/decisions/settings/sources/context/metrics/notifications/watchdog/cleanup/intake/manual/security/sessions/github diagnostics/ops 等）。
  - 现有无前缀 `/orchestrator/api/...` 作为兼容别名映射到 legacy 默认项目（或迁移期单项目），避免现有脚本/测试立即失效；面板改用项目作用域 API。
- 面板：
  - 项目列表/创建/绑定本地目录与仓库/启停/归档/删除。
  - 项目切换后展示该项目 Overview/Threads/Tickets/Sources/Policy/Prompts/Operations；宿主级展示所有项目健康与聚合指标。
  - 每个项目有“打开项目主 Session / 新建项目对话 Session”入口；Operations 中显示项目作用域上下文/备份/清理/安全/通知等。
- 现有 `scripts/dsh-superagent status` 展示宿主与项目健康摘要。

## 13. 生命周期、运维、备份与可观测性

- **创建项目**：校验路径/仓库唯一性 -> 建目录/初始 DB -> 写入注册表 -> 不重启；Cell 按需加载。
- **暂停/恢复**：只影响该项目 Cell；恢复后重新加载并继续处理持久化队列。
- **归档/恢复**：归档停止 Cell/入口并保留文件；恢复后重新加载；默认不能删除有活跃任务的项目。
- **删除**：仅允许非 active 的 paused/archived 项目；移除注册并保留磁盘文件（与现有安全规则一致），或提供显式 purge 操作。
- **备份/恢复**：宿主注册表 + 每个项目 DB 分别一致性备份（复用 `VACUUM INTO`/checkpoint）；manifest 列出项目 ID/文件名防路径穿越；恢复限制在 `<hostStateDir>/restore/<id>/`，不覆盖 live DB。可支持单项目备份/恢复，不要求同时备份所有项目 worktree/Session 日志（沿用现有边界并文档说明）。
- **迁移**：每个项目 DB 独立 schema/迁移；启动/加载时按项目执行迁移，失败隔离到该项目；升级前备份宿主根与项目 DB。
- **健康/指标**：宿主健康汇总 + 每个项目独立健康（runtime/evals/assessment/models/sources 等）；项目指标加 `projectId` 标签，宿主聚合可查询；Watchdog/Cleanup/ContextGovernor 按项目运行，宿主级任务负责聚合/调度。
- **审计**：安全审计按项目 DB 记录并带 `projectId`；宿主级记录项目创建/切换/删除等操作。

## 14. 兼容与迁移

- 旧 `workspaces.json`（version 1）和宿主根旧单项目状态：
  - 新版本首次启动检测旧状态，在备份后建立 `projects.json` 与 legacy 项目记录；旧 `default` 状态迁入 `projects/default/`（DB/WAL/worker 配置等；`work/` 可按现有 `executor.directory` 保持原路径避免移动大目录/破坏 ticket 绝对路径）。
  - legacy 项目默认 `rootPath` 可能未绑定（旧主 Session cwd 是宿主 stateDir）：用户需在面板/API 为其设置真实项目目录或新建项目；在绑定前不创建新的 DSH 项目对话 Session，但现有 GitHub/飞书入口和数据保持可用。
  - 旧 `workspaces.json` 中非 default Workspace 转为项目记录（已有独立 stateDir 路径规范化到 `projects/<id>`），绑定信息保留/提示补全。
  - 旧 DSH 主 Session 保留可访问；新项目对话 Session 创建后旧 Session 可归档，避免“superagent”伪工作区继续作为主入口。
  - 旧项目 DB 的 `executor.maxWorkers` / `metrics:quota` 中 `maxWorkers` 迁移到项目注册表；`globalMaxWorkers` 迁移到宿主 `host-config.json`（若多旧 Workspace 冲突，取最严格/最小值并在迁移报告中列出）；旧 GitHub Source 的 `repository` 迁移为注册表绑定；迁移时把项目 `operatorId` 加入新的 `dsh` Source 允许名单并写审计。
- 现有 15 项 BACKLOG 功能的配置/API 行为在项目作用域内保持；旧无前缀 API 在迁移期映射到 legacy 项目。
- 现有隐藏 preset 行为保留；新增可见项目 preset 不改变 `DSH_SUPERAGENT_SHOW_INTERNAL_PRESETS` 诊断开关语义。
- 旧测试尽量保持通过；新增多项目/并发/入口/迁移回归测试。

## 15. 验收标准

1. **双项目并行**：创建/绑定两个本地项目，各打开项目主 Session，同时对话并分派任务；两边 Worker 并行执行，DB/Ticket/Session/Policy/Prompt/执行目录互不干扰；暂停/归档项目 A 不影响项目 B。
2. **多入口共享状态**：同一项目从 DSH 对话、GitHub、飞书分别进入请求；状态在项目内共享，重复/并发入口不会创建重复 Ticket；从 DSH 发起的请求结果能回到 DSH，从飞书发起的能回到飞书。
3. **DSH 入口体验**：在 DSH 项目工作区中可见项目主 Session（至少一个）；用户在其中聊天可触发任务分派；关闭/归档该 Session 后后台 trigger 仍可由无头 fallback brain 处理；重新打开可恢复/接管且不丢状态；同一项目可创建额外 entry Session 且不冲突。
4. **入口绑定安全**：同一 GitHub 仓库不能同时绑定两个 active 项目；同一飞书 chat 不能同时绑定两个 active 项目；未绑定/歧义事件被拒绝并可见；不同项目同 issue 号/同 ticket 不产生 DSH Session ID 冲突。
5. **执行环境隔离**：Worker 在项目 A 执行目录运行 `gh`/`lark-cli`/git 时命中项目 A 的 CLI/凭据/gitconfig；项目 B 同理；未知或歧义 cwd 失败关闭；不修改全局 `process.env` 为某项目专用值。
6. **资源行为**：飞书同一 bot 只有一个 `event consume` 进程；空闲项目可休眠/卸载；共享 Worker 池遵守全局与项目配额；不按项目复制整套控制面。
7. **迁移与回归**：旧单项目 DB/Workspace 状态迁移后数据可读/可继续；`pnpm check` 全部通过；现有 15 项治理回归不退化；新增多项目并发、入口幂等、环境 dispatcher、迁移与 DSH 入口测试。

## 16. 留给实施计划明确的事项

- 新工具名/提示词文本与 `tests/model-surface.spec.ts` 字符预算的适配（需要压缩/合并现有提示词）。
- DSH `user/message` 事件与工具调用上下文的关联方式（需在实施前确认 DSH API 可提供消息 ID/序号；若不可用，用 session 事件序列建立稳定映射）。
- `dsh-superagent-project` preset 的具体插件清单（复用 router/standard 的哪些能力，确保用户可见 Session 工具权限合理）。
- 旧状态迁移的精确文件移动/保留策略与 legacy 项目绑定 UI 流程。
- 项目级 API 路径/兼容别名细节，以及面板分页/聚合指标的具体展示。
- 飞书多项目私聊路由的配置 UI 细节（默认项目/独立 bot 二选一）。
- 宿主 `host-config.json` / 项目注册表与项目 DB 同步的具体实现形式（事务顺序、失败回滚）。
