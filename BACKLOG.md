# 待完善清单 / Backlog

记录 dsh-superagent 后续需要完善的能力。按优先级从高到低排列；完成一项后勾选并保留设计决策记录。

> 实施结果与验证见 [docs/superpowers/specs/2026-12-20-implementation-results.md](docs/superpowers/specs/2026-12-20-implementation-results.md)。

## 1. [高] 主 Session 长时间运行与上下文治理

- [x] **解决长时间运行导致主 Session 上下文超出模型限制的问题**
  - **背景**：主 Session 是常驻的单个 LLM Session，会持续累积 Candidate Cards、Worker Reports、Follow-up 通知、Policy 变更和后台任务事件。虽然当前已配置 DSH 的 `compaction-basic` 与 `tool-result-pruner`（超过阈值裁剪旧工具结果），并且 Worker 上下文与主 Session 隔离、后续事件可通过 Subscription 直通 Worker，但长期运行仍可能遇到上下文窗口上限、压缩后细节丢失、路由质量下降或决策重复。
  - **目标**：让主 Session 在长期运行、高事件量下保持稳定的上下文占用和路由质量，不因上下文过长而失败、丢失关键状态或产生错误路由。
  - **当前已有机制**：
    - Worker 上下文隔离：完整实现/调查过程留在 Worker，只向 Router 发送简洁报告和必要事件。
    - Subscription 直通：已订阅 Thread 的后续事件直接到达 Worker，减少 Router 转发量。
    - Inline & Spill：上下文默认只保留摘要与对象 ID，长内容截断并保留续读入口。
    - 链式召回：Trigger / Thread / Ticket / Worker / Correlation 以 ID 组成引用图，通过 `orchestrator_read` / `orchestrator_eval_read` 按需逐跳召回。
    - DSH 自动压缩与工具结果裁剪；底层 SQLite 与 Session 日志仍保留完整记录。
  - **需要进一步设计的问题**：
    - 主 Session 的长期记忆分层：哪些内容必须常驻上下文，哪些只保存索引并按需召回，哪些应归档或遗忘。
    - 上下文预算与触发策略：按 token / 轮次 / 事件数主动总结、分段压缩或重建上下文，避免被动触发 compaction。
    - 压缩后的信息保真度：保留未决候选、活跃 Ticket、人工约束、停止指令、Policy 版本等关键状态，避免摘要丢失关键事实。
    - 避免重复决策：压缩前后如何校验已处理 Trigger、已创建 Ticket 和已发送回复，防止重复接单或依赖过期摘要。
    - 长程记忆检索：按需检索历史 Trigger / Thread / Decision / Ticket，处理跨天、跨月任务引用。
    - 监控与可观测性：暴露上下文使用率、压缩次数、召回失败、重复决策等指标，异常时告警或在面板提示。
    - 压力测试与回归基准：模拟长会话、突发批量 Trigger、大量 Worker Reports，验证路由正确率、延迟和上下文上限。
  - **采用方案（已确定）**：**短期方案 A + 目标方案 B**
    - **设计原则**：把“权威状态”和“模型可见上下文”分离；数据库/事件日志负责事实，主 Session 只持有有界工作集；上下文从权威状态渲染生成，旧历史经 checkpoint 化并按需通过引用召回，必要时轮换物理 Session 但保持逻辑 Router 不变。
    - **方案 A：轻量增强（先行实施）**
      - 增加显式上下文预算管理：按 token / 轮次 / 事件数监控，达到阈值时主动总结、分段压缩或重建上下文，不等待被动 compaction。
      - 为 Trigger 候选注入设置单批上限，超出部分保留在持久队列，实现类似有界队列 / 背压的调度。
      - 将压缩摘要结构化，确保活跃 Ticket、未决候选、待人工回应、人工停止/约束、Policy 版本等关键状态不丢失。
      - 增加上下文使用率、压缩次数、召回失败、重复决策等可观测指标与面板提示。
    - **方案 B：权威状态投影 + Checkpoint / 纪元轮换（目标架构）**
      - 以 SQLite 与事件日志作为权威事实来源，主 Session 每轮看到的是从数据库生成的 **Router Context Snapshot**：
        - 当前活跃候选
        - 开放 Ticket 摘要
        - 待人工回答的问题
        - 人工停止/约束
        - Policy 版本与当前规则
        - 最近少量事件
        - 可供继续查询的对象 ID / 引用
      - 周期性生成结构化 checkpoint，归档旧历史，不再把完整 Session 对话历史常驻上下文。
      - 达到阈值或按计划进行 **Router 纪元轮换（epoch rollover）**：
        - 新建物理 DSH Session，从 checkpoint + 当前权威状态恢复；
        - 逻辑 `masterId` / Router 身份保持不变，Worker Session 不受影响；
        - 旧 Session 保留为审计与链式召回来源，新 Session 只继承必要状态和对象引用。
      - 所有路由决策前对照数据库校验 Trigger / Ticket ID，保证幂等，避免压缩或轮换后重复接单、重复回复或依赖过期摘要。
      - 云备份 / 恢复时，checkpoint 与数据库作为可重建 Router 状态的边界，Session 日志用于审计与深挖。
    - **借鉴思想**：虚拟内存 / Working Set（只换入活跃工作集）、页面置换 / 分代 GC（热数据与冷数据分层）、WAL / Checkpoint / Event Sourcing / CQRS（事件日志为事实，上下文为投影）、多级缓存（L1 当前批次 / L2 摘要索引 / L3 完整存储）、微内核与服务拆分（记忆整理可作为独立服务 / Session）、队列背压（限制单轮注入量）、句柄 / 指针（传 ID 与摘要，按需读取完整内容）。
    - **验证与验收**：
      - 强制小上下文窗口下回放长事件流，验证不超限、不重复决策、不丢失人工约束与待办。
      - 长会话 / 高事件量 soak test，检查压缩次数、上下文使用率、延迟和路由正确率。
      - 检查点恢复与纪元轮换后，Ticket / Subscription / Worker 状态连续，旧决策可追溯。
  - **参考**：官方文章《Super-agent 设计探索》第 3.3 节（Inline & Spill / 链式召回）、第 7.2 节（Router 批处理）和第 8.1 节（长程记忆与 Router 扩展性）；当前实现配置见 `cordis.patch.yml`（`compaction-basic`、`tool-result-pruner`）及 `prompts/dispatch.md` 中的压缩后检查提醒。

## 2. [高] 多项目支持与工作区隔离

- [x] **支持在单个部署内管理多个项目（Workspace 隔离）**
  - **背景**：当前原型假定一个部署只有一个 `stateDir`、一个 GitHub Source、一个 `masterId` / 主 Session，因此一个实例只能维护一个 GitHub 仓库。维护多个仓库需要启动多个独立 DSH profile / 进程 / 端口 / 面板。
  - **目标**：在同一个运行时和插件部署内支持多个相互隔离的 Workspace；每个 Workspace 代表一个泛化项目，而不仅是代码仓库。
  - **项目范围**：项目可以是 GitHub 仓库，也可以是电商店铺 / 商品运营、学习计划、知识管理、客服、个人事务等领域；领域差异由 Source、Executor、Channel、技能和提示词配置承载，核心领域模型保持通用。
  - **隔离边界**：
    - 每个 Workspace 拥有独立的上下文与主 Session / Router、Trigger / Thread / Ticket / Decision 数据、Policy 与允许名单、Sources 配置、Worker 执行环境与目录、并发配额。
    - 默认禁止 Workspace 之间的上下文和授权泄漏；跨 Workspace 协作以后通过显式共享或 A2A 机制设计。
  - **运行形态**：
    - 一个 DSH 插件进程 / 一个统一管理面板，支持创建、切换、归档 Workspace。
    - 共享进程管理、模型连接、Web 服务、监控与运维；Worker 池可在全局限额和 Workspace 配额之间调度。
    - 面板聚合所有 Workspace 中需要人工处理的事项，同时按 Workspace 隔离详情视图。
  - **需要进一步设计的问题**：
    - Workspace 数据模型与命名、stateDir / SQLite 隔离方式及现有单仓库状态的迁移路径。
    - 每个 Workspace 是否强制独立主 Session / Router；共享 Router 或跨 Workspace 记忆的边界与风险。
    - 多领域 Workspace 的配置方式：SourceKind / Executor / Channel / 技能 / 提示词模板的继承与覆盖。
    - 凭据、账号、外部平台权限和文件系统访问的隔离策略。
    - 全局并发限制与 Workspace 级 `maxWorkers` 配额。
    - Workspace 生命周期：创建、导入/导出、暂停、归档、删除与恢复。
    - 后续跨 Workspace 协作（A2A）和共享知识的开放问题（参考官方文章第 8.3 节）。
  - **相关设计方向**：将“逻辑实例 / 项目隔离边界”和“进程 / 部署边界”解耦；不要为每个项目都启动一套独立 DSH 进程和面板。
  - **参考**：官方文章《Super-agent 设计探索》第 8.3 节（上下文边界与 A2A）；当前代码中的 `masterId` 单例、`stateDir` 文件锁和单仓库 Setup 配置。

## 3. [高] 自然语言需求入口（Chat Intake）

- [x] **支持用户通过普通对话澄清需求并自动创建 Issue / Trigger**
  - **背景**：当前需求只能通过 Source（GitHub / Feishu 等）进入。用户希望像普通对话一样和 Agent 聊天，由 Agent 了解需求、澄清范围与验收标准，并自动创建 GitHub Issue 或 Trigger；此前误选内部“dsh-superagent 主 Session”预设直接对话，导致 Agent 自己用 bash 实现需求而没有进入 Ticket / Worker 流程。
  - **目标**：提供独立的 intake 对话入口；用户在自然语言对话中描述需求后，Agent 先澄清并总结，确认后自动创建符合规范的 GitHub Issue（包含 `@agent` 请求）或直接生成 Trigger；后续仍走 `Source → Trigger → Eval → Ticket → Worker` 的正常授权与执行流程。
  - **设计方向（待定）**：
    - **方案 A（最小改动）**：普通 DSH 对话会话 + intake skill / prompt，使用允许名单内的发起账号（如 `luweiyabo`）执行 `gh issue create`，Issue 正文包含 `@luweiyabo-bot`；现有 GitHub Source 轮询到后进入正常流程。
    - **方案 B（产品化）**：增加 Web / DSH Chat Source 或管理面板 intake 页面，对话消息直接生成 Trigger，或在确认后自动创建 Issue；需要新增 Source / API / UI / 权限设计。
    - **方案 C**：启用 Feishu Source 作为聊天入口；但 Feishu 当前是可选且关闭的，且不会自动写 GitHub Issue。
  - **需要进一步设计的问题**：
    - intake 使用哪个账号/身份发起，如何保证在 Source 允许名单内并保留审计。
    - 何时算“确认”：是否需要结构化确认框或显式确认语句，避免误建 Issue。
    - 防重复创建：同一对话/需求重复确认时如何幂等，避免多个 Issue / Ticket。
    - intake 与 Workspace 的关系：不同项目的 intake 入口如何选择目标仓库 / Workspace。
    - 对话历史保存与隐私边界；是否复用 `docs/006-deployment.md` 的 Source 概念，而不是让用户直接操作主 Session。
    - 非 GitHub 项目如何由 intake 生成对应 Source 事件或工单。
  - **验收标准**：
    - 用户可以在普通对话中描述需求、回答澄清问题，确认后自动创建 GitHub Issue 或 Trigger。
    - 后续正常出现主 Session 路由、Ticket、Worker 与 PR；不需要用户手写 Issue。
    - intake 不伪装成主 Session，不绕过 Policy / 允许名单，不重复创建任务。
  - **参考**：历史对话中关于“主 Session 模式”的误用分析；`docs/001-domain.md`（Source / Trigger）；`docs/006-deployment.md` 的 Try it 流程；当前 GitHub Source 的 `observeIssues` / `@mention` 行为。

## 4. [高] GitHub 连接、权限与通知可靠性

- [x] **提升 GitHub 网络、通知权限与 API 访问的可靠性和可诊断性**
  - **背景**：本次实际运行中遇到两类问题：`github.com` DNS / 网络间歇不可达或 TLS 失败，导致 Worker 的 `git fetch` / `git push` 挂起、超时，prepare 多次失败，最终通过 GitHub API 创建提交和 PR；同时 `luweiyabo-bot` 的 gh token 缺少 `notifications` scope，`/notifications` 返回空，只能通过 `observeIssues` / `observePulls` / `observeComments` 接收全仓库事件。后者会增加事件量、噪音和 API 配额消耗。
  - **目标**：让部署在真实网络环境中可靠完成 clone / fetch / push / PR；Setup 能检测权限和连通性并给出可操作诊断；通知权限正常时优先使用通知流，而不是依赖 receive-all；对外部 API 失败具备重试、退避、清晰错误和必要 fallback。
  - **设计方向**：
    - Setup 检查 agent 账号的 GitHub token scope（如 `notifications`、`repo`、`workflow`）及 push 权限；缺少时在面板明确提示如何刷新授权，而不是静默退化。
    - 为 git fetch / push / GitHub API 操作增加超时、错误分类、有限重试和退避；网络异常时快速失败并给出可诊断输出，避免任务无限挂起。
    - 支持通过受控环境配置代理 / DNS / `http.curloptResolve` 等网络容错方式，不把临时 workaround 写进全局用户配置；保留 worker-gitconfig 隔离。
    - 当 git push 不可用时，研究标准化的 GitHub Git Data API fallback 路径，并保持 commit author、branch、PR 关联一致。
    - GitHub Source 的 observe / notifications 模式明确记录在面板；提供 API rate limit 监控、ETag/since 检查、失败阈值与健康状态。
  - **需要进一步设计的问题**：
    - token scope 检测是否需要额外 API 调用，如何兼容不同 gh 配置 / 企业 GitHub。
    - 网络故障时哪些操作可以安全重试，哪些外部副作用必须用幂等键避免重复提交。
    - GitHub API fallback 的审计与一致性：本地 worktree、远端 branch、PR 和 worker 恢复如何对齐。
    - 代理 / 自定义 DNS 配置的作用域（部署级、worker 级、Workspace 级）与凭据安全。
  - **验收标准**：
    - 缺少 notifications scope 时 Setup 或面板给出明确提示，用户可按指引恢复通知模式。
    - git 网络异常不会无限挂起，能重试或在记录失败原因后明确失败/降级。
    - GitHub API / 通知轮询有健康状态和失败计数；不会因 observe-all 无意中产生过量噪音或配额问题。
  - **参考**：本次 Issue #7 / PR #8 的实际故障记录；`docs/006-deployment.md` 的 GitHub 账号与 Setup 说明；`gh-agent auth refresh -h github.com -s notifications`；`docs/003-execution.md` 的 prepare / failure recovery 说明。

## 5. [高] 安全、凭据与权限隔离

- [x] **建立 Workspace / Worker 级安全边界，防止凭据泄露与提示词注入扩大影响**
  - **背景**：当前 Worker preset 和主 Session preset 都以 `danger-full-access` 和操作者 OS 用户身份运行；文档明确说明账号 wrapper 默认只选择凭据，并不隔离进程，Worker 可以通过路径执行程序、读取用户 home 目录和本地凭据。外部 Issue / PR 评论 / 文档 / IM 消息可能包含提示词注入；官方文章第 8.4 节也指出云端 Agent Loop 接入外部环境与端侧凭据的风险。
  - **目标**：以最小权限运行 Agent；凭据不进入模型上下文；不同 Workspace / Source 的账号与权限隔离；外部内容不能改变 Policy、越权执行或获取敏感数据；关键行为可审计。
  - **设计方向（待定）**：
    - 为 Worker 提供独立 OS 用户、容器或沙箱，限制可读路径、可执行命令、网络访问和挂载目录。
    - 凭据通过受控 wrapper / credential proxy / 临时 token 注入，模型只看到工具能力而不接触 secret；禁止环境变量 / 文件内容直接进入上下文。
    - 每个 Workspace / Source 绑定明确的账号与权限范围，避免共享全局个人凭据。
    - 对 GitHub / Feishu / 文档等外部输入做不可信内容标记，强化 Policy 与 Mandate 检查，防止提示词注入改变授权或泄露上下文。
    - 记录高风险操作（外部写入、凭据调用、命令执行、跨 Workspace 访问）的审计日志并在面板可查。
  - **需要进一步设计的问题**：
    - Workspace 间文件系统和网络隔离级别：进程内逻辑隔离 vs 一 Workspace 一 OS 用户/容器。
    - 凭据代理方案与现有 gh / lark-cli wrapper 的兼容性；如何支持本地私有服务与内网资源。
    - 安全操作是否需要人工确认（例如首次访问新域名、修改系统配置、批量删除）。
    - 提示词注入的威胁模型、红队测试与防护边界；安全与可用性的取舍。
    - 日志脱敏与隐私保留策略。
  - **验收标准**：
    - Worker 无法读取与其 Ticket / Workspace 无关的用户凭据或敏感目录。
    - 外部内容中的恶意指令不能绕过 Policy / 允许名单，也不能让 Agent 泄露 secret。
    - 每个 Workspace 的账号、权限和操作范围可验证；高风险操作有审计记录。
  - **参考**：`docs/006-deployment.md` 的 Permissions and isolation；`docs/000-philosophy.md` 的 Responsibility；官方文章《Super-agent 设计探索》第 8.4 节（安全与隐私）。

## 6. [中] Worker 工作区可见性（避免污染 DSH 项目列表）

- [x] **避免每个 Ticket 的 Worker 目录在 DSH 中显示为独立项目，污染用户工作区**
  - **现象**：Worker 执行任务后，DSH 的项目 / 工作区列表中出现类似 `update-readme-en-bfb52a1c2dd2` 的新项目；随着 Ticket 增多，项目列表会不断膨胀，污染用户自己的工作区列表。
  - **根因**：Worker Session 按 Ticket 在 `<stateDir>/work/<worktree_name>` 下创建独立目录，`Sessions.ensure` 为该目录调用 `ctx.workspaceRegistry.create(cwd)`（`src/app/sessions.ts:142`），DSH 将其作为普通 Workspace/项目持久化到全局 workspace 列表（如 `~/.dsh/storages/workspace.json`）。当前没有隐藏、归档或清理机制。
  - **目标**：Worker 的隔离目录和 Session 仍可运行、可追溯、可在 Superagent 面板中查看，但**不应作为独立项目出现在用户 DSH 项目列表中**；历史 Ticket 结束后应自动从可见工作区列表移除或归档。
  - **设计方向（待定）**：
    - Worker Workspace 使用 DSH 的内部 / 隐藏 Workspace 机制，或在 DSH 工作区模型中支持“不显示在用户项目列表”的子工作区 / 临时工作区。
    - 将所有 Worker 归入一个统一的内部执行工作区（例如 `<stateDir>/work` 或 Superagent 专属隐藏工作区），并在 Superagent 面板的 Execution / Ticket 页面中提供进入对应 Worker Session 的入口。
    - Ticket 结束、停止或归档后，自动清理或归档对应 Worker Workspace 在 DSH 项目列表中的注册项；是否删除目录、分支或 worktree 按保留策略单独处理，避免误删用户改动。
    - 提供一次性迁移 / 清理已有历史 Worker Workspace 记录的能力，例如当前已产生的 `update-readme-en-bfb52a1c2dd2` 及以后同类条目。
    - 面板展示 Worker Session 状态和链接，而不是依赖 DSH 侧边栏项目列表暴露 Worker。
  - **需要进一步设计的问题**：
    - DSH `workspaceRegistry` 是否支持隐藏 / 内部 / 归档标记；若不支持，需要在 DSH 侧扩展还是由插件管理并在展示层过滤。
    - 清理工作区的时机与保留周期：Ticket 结束、PR 合并/关闭、失败/阻塞后长期保留，或用户手动归档。
    - Worker 目录 / worktree 仍在磁盘上时，如何避免被误显示为普通项目，同时保证恢复（Recovery Note）和历史审计可用。
    - 与多 Workspace 项目隔离方案的接口：长期来看，每个 Superagent Workspace 应拥有自己的工作区命名空间，而不是把每个 Ticket 暴露成 DSH 项目。
  - **验收标准**：
    - 完成多个 Ticket 后，用户 DSH 项目列表只出现预期的用户项目 / Superagent 工作区，不出现每个 Ticket 的 worktree 名称。
    - Supervisor 面板中仍可查看并打开 Worker Session 及其状态。
    - 已有历史 Worker 工作区可清理；清理不影响 Ticket 记录、Session 日志和已生成 PR。
  - **参考**：`src/app/sessions.ts` 的 `Sessions.ensure`（`workspaceRegistry.create(cwd)`）、`docs/003-execution.md` 的 Ticket 目录与 prepare 命令、`docs/006-deployment.md` 的 `stateDir` / `work` 目录说明，以及 DSH workspace storage（`~/.dsh/storages/workspace.json`）。

## 7. [中] Worker 目录、worktree 与分支生命周期清理

- [x] **建立 Ticket 完成/失败/停止后的 Worker 目录、git worktree、分支与归档清理策略**
  - **背景**：每个 Ticket 会在 `<stateDir>/work/<worktree_name>` 下创建独立目录，典型 prepare 命令会创建 git worktree 与 `agent/<name>` 分支；Ticket 结束、PR 合并或失败后，目录、worktree、分支、临时文件和 Session 历史会长期保留，导致磁盘占用、git 分支/工作树膨胀、状态难以管理。
  - **目标**：在不破坏审计、恢复和用户代码的前提下，自动归档或清理已结束 Ticket 的执行现场；清理策略可配置、可观察，并保留 PR / commit / 日志 / Ticket 关联。
  - **设计方向（待定）**：
    - 在 Ticket 结束（merged / closed / dropped / stopped / failed）后根据保留期触发生命周期流程：mark archived → 隐藏无活动工作区 → 删除 worktree 与目录 → 清理分支（仅安全时）。
    - 清理前检查：无运行中的 Assignment、无未提交改动（或先打包备份）、PR 已关闭/合并或明确允许强制清理、不触碰用户主仓库。
    - 提供 dry-run、手动归档 / 保留 / 删除操作与保留期配置；后台 janitor 任务、启动时扫描孤立目录。
    - 历史审计保留 Ticket 报告、Session 日志与变更摘要；大目录可压缩归档而非直接删除。
  - **需要进一步设计的问题**：
    - 清理策略与恢复（Recovery Note）冲突时如何处理：失败/阻塞 Ticket 长时间保留，还是允许用户手动恢复现场？
    - 未提交改动、untracked 文件、用户手动放入目录的文件如何保护。
    - 分支清理边界：PR 合并后可删本地分支，但要考虑 fork / 保护分支 / 远端分支。
    - 磁盘配额、清理告警与手动干预入口。
  - **验收标准**：
    - 已结束且超过保留期的 Ticket 对应 worktree / 目录 / 本地分支按策略清理，磁盘不再无限增长。
    - 清理不影响 Ticket、Session 日志、已生成 PR、审计与恢复能力；运行中的 Worker 绝不被清理。
    - 支持历史遗留 Worker 目录的一次性清理与报告。
  - **参考**：`docs/003-execution.md` 的 Ticket 目录、prepare 命令、Restart / 失败恢复；`src/app/execution-environment.ts` 的 `executionRoot`；`docs/006-deployment.md` 的 `stateDir` / `work` 说明。

## 8. [中] 资源配额、成本与可观测性

- [x] **增加全局/Workspace 配额、模型成本与运行指标的可观测性**
  - **背景**：当前并发仅由全局 `maxWorkers`（当前 3）控制，模型侧只有 `RetryHealth` 检测 model-budget 等待；缺少 Workspace 级配额、公平调度、token / 成本统计、上下文使用率、压缩次数、任务延迟、失败原因等指标。
  - **目标**：为多 Workspace、长期运行提供可控的资源治理与可观测性：限制并发和 token / 成本预算，避免单个 Workspace 或任务饿死其他任务，并能在面板与告警中发现问题。
  - **设计方向（待定）**：
    - 资源调度：全局并发上限 + 每 Workspace 配额 / 权重 / 优先级；有界队列、公平调度和必要时背压。
    - 模型使用统计：按 Workspace / Ticket / Session 记录 token 输入输出、模型、耗时、估算成本；设置预算和超额告警/暂停策略。
    - 运行指标：上下文使用率、压缩次数、召回失败、重复决策、Worker 启动/完成/失败/阻塞时长、队列等待时间、GitHub API 使用率。
    - 面板概览和健康条目展示异常；可选导出 Prometheus / OpenTelemetry 指标。
  - **需要进一步设计的问题**：
    - 成本归因模型与不同 provider 定价差异；预算按天/任务/Workspace 如何配置。
    - 配额硬限制 vs 软告警；超出后暂停、排队还是降级模型。
    - 指标采样与隐私，避免把敏感内容写入日志 / 监控。
    - 多 Workspace 调度是否共享 Worker 池，以及优先级和公平性策略。
  - **验收标准**：
    - 可查看每个 Workspace / Ticket 的并发、token、成本、耗时和失败指标；超限有明确告警或策略行为。
    - 单个 Workspace 大量任务不会饿死其他 Workspace；全局资源可配置、可观测。
  - **参考**：官方文章第 7.2 节（Router 批处理）和第 8.1 节（扩展性）；`src/app/retry-health.ts`；`docs/006-deployment.md` 的 Settings / health 说明。

## 9. [中] Watchdog 与任务级自愈

- [x] **增加任务进展监控、异常检测与自动恢复/告警机制**
  - **背景**：当前原型已有 HealthBoard、失败重试、备份/恢复和重启时的 Recovery Note，但没有官方文章第 6 节描述的外部 Watchdog Session；Worker 可能卡死、无效循环、长时间无实质进展或方向偏离而仅靠基础设施健康检查无法发现。
  - **目标**：同时监控基础设施存活与任务进展；自动检测异常并在安全范围内重试、暂停或通知人工；持续追查外部偶发故障直至恢复，并保留审计记录。
  - **设计方向（待定）**：
    - 外部 Watchdog 服务 / 定时 Session：检查各 Worker 最后报告时间、工具调用模式、token/轮次消耗、是否反复失败或偏离 Ticket 范围。
    - 异常策略：超时无进展 → 发送状态询问 / 提醒 / 暂停或重试；重复循环或越权 → 停止并记录；基础设施错误 → 退避重查。
    - 提供人工可读的故障报告和面板入口；支持在线修正提示词、暂停 Source 或调整规则。
    - 避免误杀长任务：区分合法的长命令/后台 Job、等待人工问题与真正的停滞。
  - **需要进一步设计的问题**：
    - Watchdog 自身权限和上下文边界，避免成为新的全局瓶颈或安全风险。
    - 判定阈值如何按任务类型/Workspace 配置；如何验证自动干预不会破坏外部副作用。
    - Watchdog 自动修复与人工确认的边界；与管理员 / 操作者通知渠道。
  - **验收标准**：
    - 模拟 Worker 卡死、循环、长时间无报告、网络故障时，Watchdog 能检测并按策略告警或恢复。
    - 正常运行不被误干预；所有自动干预和恢复有记录可查。
  - **参考**：官方文章《Super-agent 设计探索》第 6 节（Watchdog）；`docs/003-execution.md` 的 Failure and recovery / Restart；HealthBoard / 健康条目实现。

## 10. [中] 非代码领域泛化

- [x] **支持电商、学习等非代码项目作为一等 Workspace 领域**
  - **背景**：核心领域模型（Source / Trigger / Thread / Eval / Ticket / Assignment / Executor / Channel）是通用的，但当前内置 Source、Executor 与交付流程强绑定 GitHub / git / PR / CI / 代码仓库；README 也明确当前原型是面向一个 GitHub 仓库的 coding agent。
  - **目标**：让不同领域通过配置和插件扩展接入，而不是只能写代码：例如电商订单/售后/商品运营、学习计划与资料整理、知识管理、客服等；Workspace 可选择领域模板，拥有对应 Source、Executor、Channel、技能与验收规范。
  - **设计方向（待定）**：
    - 将 Executor 抽象为可插拔执行器 / 工具集，支持非代码领域的操作与验证（例如调用电商 API、更新文档、生成学习任务、发送邮件等）。
    - 定义通用的交付物（artifact）与验收标准，不默认要求 PR / commit；Channel 支持对应领域的返回方式。
    - 提供领域 Workspace 模板 / 配置 schema / 技能与提示词包，以及示例项目（电商、学习、知识管理）。
    - SourceKind 扩展契约（`docs/008-cookbook.md`）与领域 Executor / Channel / Policy 配合。
  - **需要进一步设计的问题**：
    - 抽象 Executor 接口与 DSH Session 的关系：仍然由 DSH Session 驱动但挂载不同工具/技能，还是支持非 DSH 执行器。
    - 非代码任务如何定义“ready”“验证”“交付”，如何记录证据与风险。
    - 领域操作的外部权限、写操作确认与幂等策略。
    - 面板与术语如何避免默认假设“仓库 / PR”；国际化与领域化文案。
  - **验收标准**：
    - 至少完成一个非代码领域 Workspace 的端到端示例：Source 事件 → Ticket → Worker 执行 → 验证 → 向原信道交付结果。
    - 该流程不依赖 git / GitHub PR 作为唯一交付路径，Policy / 权限 / 审计仍有效。
  - **参考**：官方文章第 1、2、4、8 节；`docs/001-domain.md` 的通用领域模型；`docs/008-cookbook.md` 的新增 Source 指南；README 当前单仓库 coding agent 定位。

## 11. [中] 部署运维与数据生命周期

- [x] **完善备份恢复、版本迁移、升级兼容与运行状态管理**
  - **背景**：当前部署依赖单个 `stateDir`（SQLite、Session 日志、worktrees、worker shims）、profile 配置与 `scripts/dsh-superagent` 管理脚本；升级前需要手动备份数据库，数据库迁移后旧版本不能打开；多 Workspace 和长期运行会进一步增加数据生命周期管理复杂度。
  - **目标**：提供可验证的备份/恢复、升级迁移、回滚/兼容检查、磁盘与状态健康管理；让运维操作可重复、可审计，不依赖手工记忆。
  - **设计方向（待定）**：
    - 自动/按需备份 `orchestrator.sqlite`、配置、必要的 Session 元数据；提供恢复命令并在干净 profile 上验证。
    - 多 Workspace 存储布局（目录、SQLite 命名空间或分库）与旧单仓库状态迁移路径；迁移前检查、迁移后校验、失败回滚。
    - 启动/升级兼容性检查：版本、迁移 schema、profile / preset 配置、锁文件、端口冲突、磁盘空间；健康检查扩展。
    - 数据保留与归档策略（配合 Worker 清理和上下文 checkpoint），将归档与热数据分离并支持恢复。
  - **需要进一步设计的问题**：
    - 备份一致性与频率：SQLite 热备份、Session 日志和 worktree 是否需要在同一快照内。
    - 加密、权限、异地备份与隐私合规。
    - 多 Workspace 下如何做到单 Workspace 备份/恢复而不影响其他 Workspace。
    - 升级失败时的自动回滚边界与人工介入流程。
  - **验收标准**：
    - 支持从一个备份在干净环境恢复完整部署，并在面板/健康检查中验证正常。
    - 数据库与状态结构变更具备迁移测试和回滚/备份保护。
    - 磁盘使用、数据库大小、WAL/日志、锁状态、端口和来源健康可观测并有告警。
  - **参考**：`docs/006-deployment.md` 的 Upgrade / Deployment / Troubleshooting；`scripts/dsh-superagent`；`src/app/store.ts` / `src/app/migration.ts`。

## 12. [中] 测试与回归基准

- [x] **建立覆盖长期运行、隔离、安全与故障场景的自动化回归基准**
  - **背景**：现有单元与集成测试覆盖较好（当前约 59 个文件 / 1197 项测试），端到端也通过真实 Issue #7 / PR #8 验证，但仍缺少长期运行、多 Workspace 隔离、上下文上限、网络故障、Worker 清理、UI 误选 preset 等自动化回归与压力基准。
  - **目标**：把这次讨论和实际运行中暴露的问题固化为可自动执行、可比较的测试与 benchmark，避免后续迭代回归。
  - **设计方向（待定）**：
    - 上下文治理测试：确定性事件回放、强制小上下文窗口、强制 compaction / checkpoint / epoch rollover，验证不超限、不重复决策、不丢失关键状态。
    - 多 Workspace 隔离测试：不同项目的数据 / Policy / 凭据 / 队列 / 配额互不泄漏；迁移与兼容测试。
    - 故障注入：GitHub DNS/TLS 超时、API 限流、git push 失败、网络断开、模型失败重试、Worker 卡死 / 循环。
    - 生命周期与 UI 测试：Worker 目录 / workspace 隐藏与清理、internal preset 不显示、面板查看 Worker、通知去重。
    - 真实 GitHub 沙箱端到端测试与长时 soak test，记录延迟、成功率、上下文使用和资源成本基线。
  - **需要进一步设计的问题**：
    - 如何平衡真实 GitHub 测试成本 / 噪音与 mock 测试的覆盖度；测试仓库清理策略。
    - 哪些指标作为回归门禁，阈值如何维护。
    - 确定性回放与时间/网络依赖的隔离方式。
  - **验收标准**：
    - 一条命令可运行核心回归套件，覆盖上述关键场景并在 CI 中稳定运行。
    - 新功能或修复必须附带对应失败复现用例或回归测试；基准结果可比较、可追踪。
  - **参考**：`tests/` 现有测试结构；`docs/006-deployment.md` 的验证流程；本次 Issue #7 / PR #8 端到端与 GitHub 网络 / 通知问题记录。

## 13. [中] Agent Preset 可见性与误选防护

- [x] **在 DSH 界面中隐藏供 dsh-superagent 内部使用的两个 Agent Preset**
  - **现象**：DSH 的 Agent preset 选择器中会出现“dsh-superagent 主 Session”和“dsh-superagent 执行器”。`docs/006-deployment.md` 明确说明它们仅供 dsh-superagent 内部创建 Session 使用，不应由用户在个人 Session 中手动选择；用户误选后会把普通对话 Session 当成 Superagent 使用（主 Session 预设不会注入 superagent 的 Router 提示词和 `orchestrator_*` 工具，也不会创建 Ticket / Worker；Worker 预设同理）。
  - **当前限制（已验证）**：DSH `0.3.0-rc.4` 中 `@deepseek-ai/dsh-agent-preset` 的 `Config` 字段只有 `id`、`name`、`description`、`order`、`plugins`，没有 `hidden`、`internal`、`selectable` 等隐藏标记；registry 的 `list()` / `listRoster()` 返回全部健康 preset，客户端 `presetOptions()` 只过滤 `broken` 的项。`cordis.patch.yml` 注释也已经说明“A preset row has no setting that hides it from the preset picker”。因此**当前仅通过 cordis.patch.yml 配置无法隐藏**。
  - **目标**：
    - 用户端 Agent preset 选择器、新建 Session / 设置页面等面向用户的选择入口不显示这两个内部 preset；
    - dsh-superagent 仍可按 id 程序化创建、选择、恢复 `dsh-superagent-router` / `dsh-superagent-worker` Session；
    - 已有使用这两个 preset 的 Session 仍能正常恢复，不出现 `agent-preset/not-found`；
    - 插件管理器 / 调试诊断中可以看到它们是内部 preset，或至少在说明中标注“仅供插件使用”。
  - **方案方向**：
    - **首选（DSH 上游支持）**：在 `@deepseek-ai/dsh-agent-preset` 声明与 `AgentPresetRow` / roster 协议中增加内部/隐藏元数据（例如 `internal: true` 或 `hidden: true` / `selectable: false`），客户端选择器与管理页面只在用户手动选择入口过滤它们，registry 仍保留定义供程序化创建与恢复使用。
    - **临时缓解（若上游短期无法改动）**：由 dsh-superagent 提供客户端 UI 过滤，或在 DSH 客户端 preset picker 扩展点过滤这两个 id；这只能降低误选概率，不能替代 DSH 层面的能力。
    - **不建议**：直接删除这两个 preset 行或让它们变为未注册——会导致已有 Worker / 主 Session 恢复失败（`agent-preset/not-found`），并破坏 dsh-superagent 创建 Session 的能力。
  - **需要进一步设计的问题**：
    - 隐藏元数据是每个 preset 的声明属性，还是由 profile / plugin 配置控制？是否允许用户显式打开“显示内部 preset”作为高级选项。
    - 隐藏是否只影响 UI picker，还是也影响插件列表 / preset 管理页 / 远程 API `list`？建议保留 API 完整列表供 Host/插件使用，但 UI 默认过滤。
    - 用户误选后如何提示并恢复：如果已经误建了普通 Session，是否在描述/名称/提示中明确提示“不供手动选择”；dsh-superagent 是否需要在面板中提示并允许迁移。
  - **验收标准**：
    - 在 DSH Web UI 的新建 Session / preset 选择器中看不到这两个内部 preset（默认看不到，除非显式开启高级显示）。
    - 创建新的主 Session 和 Worker Session 仍成功，重启后可恢复。
    - 用户无法从普通对话入口误选它们，但 dsh-superagent 内部调用不受影响。
  - **参考**：`docs/006-deployment.md` 的 Agent presets 说明、`cordis.patch.yml` 中两个 preset 声明及注释、DSH `@deepseek-ai/dsh-agent-preset` 与 `dsh-agent-preset-registry`、`dsh-client-ui-agent-preset` 源码。

## 14. [中] 主 Session / Worker Session 查看入口

- [x] **在 Superagent 面板中提供主 Session 与 Worker Session 的查看、打开与状态入口**
  - **背景**：隐藏内部 preset 和 Worker 工作区后，DSH 项目 / 会话列表将不再适合作为访问 Worker Session 的入口；当前面板已有“打开主 Session”入口，但 Worker Session 的查看、状态、日志、恢复与跳转还需要统一体验，用户不应依赖 DSH 项目列表寻找 Worker。
  - **目标**：Superagent 面板的 Execution / Ticket 详情中可以清楚查看 Worker Session 的状态、最近报告、关联目录并安全地打开其会话；主 Session 也提供稳定入口。打开/查看不产生新的 DSH 用户项目、不污染工作区。
  - **设计方向（待定）**：
    - 复用现有 `openMaster` / session 打开能力，为 Worker Session 提供一致的按钮 / 深链接；显示 Session ID、状态、所用模型、最后活动时间、上下文/运行状态。
    - 若 DSH 打开 worker 会话会在侧边栏产生额外入口，提供受控查看方式（只读转写 / 嵌入查看 / 内部 session 打开）并默认不提升为用户项目。
    - 面板展示 Ticket 与 Worker Session、worktree 目录、PR 的关联关系；失败/阻塞时直达恢复/重试操作。
    - 权限与审计：普通用户可见范围、是否允许手动向主 Session / Worker 发消息需要明确。
  - **需要进一步设计的问题**：
    - dsh-superagent 的 DSH 面板与 DSH 自带会话界面如何分工，避免用户误以为 Worker 是可自由操作的个人会话。
    - Worker Session 打开方式是复用 DSH session UI 还是提供内嵌 transcript viewer；如何保持 hidden workspace 关系。
    - 打开已归档/删除目录后的 Worker Session 如何处理。
  - **验收标准**：
    - 用户可在 Superagent 面板中找到并打开主 Session 和任意 Worker Session；无需依赖 DSH 项目列表。
    - 查看/打开操作不新增用户可见的 DSH 项目，不误导用户把内部 Session 当普通需求入口。
  - **参考**：`src/client/app.tsx` 的 `openMaster`；`src/app/resources.ts` 的 transcript / session 资源；`docs/005-panel.md` 的 Ticket 详情与 Execution 视图。

## 15. [中] 通知打扰控制

- [x] **减少任务过程中的重复 / 非必要通知，只保留需要人工处理的信息和结果**
  - **背景**：任务过程中 GitHub 上可能产生确认、进度评论、PR 引用、结果评论和交叉引用通知；用户此前已经遇到 bot 的 Issue / Commit / PR 活动触发大量 GitHub 邮件的问题，需要手动调整通知偏好和退订线程。系统侧也可以减少不必要的消息量和重复提醒。
  - **目标**：保持“尽量少占用人的注意力”原则：只发送需要人工决策、可验收结果或真实阻塞的信息；避免重复进度、重复结果和无意义交叉提醒；尊重不同 Source 信道的通知能力和用户偏好。
  - **设计方向（待定）**：
    - 合并确认 / 结果展示，避免重复汇报同一里程碑；不因 CI / review 通知重复提醒，除非需要人工处理。
    - 为 Source / Workspace 增加通知频率或静默策略（例如仅结果、仅需要人工、正常）；保留失败/阻塞/提问的高优先级通知。
    - 对 GitHub 等平台提供通知配置引导（Watch / Email 选项 / Unsubscribe 说明），但系统侧不依赖用户手动退订来保证基本可用性。
    - 面板集中呈现所有需人工处理事项；可选摘要 / 批处理通知。
  - **需要进一步设计的问题**：
    - 确认回复（acknowledgement）是否所有场景必须发送，如何兼顾请求方知道已接单与低打扰。
    - 邮件 / IM 通知偏好属于用户账号设置，系统能控制与不能控制的边界。
    - 多 Workspace / 多 Source 下的通知聚合、静默时段和升级策略。
  - **验收标准**：
    - 一个普通任务不会产生重复或无行动价值的通知；需要人工处理时能及时触达。
    - 用户可按 Source / Workspace 配置通知级别；GitHub 邮件噪音明显降低。
  - **参考**：`docs/000-philosophy.md` 的注意力原则；`prompts/team/communication.md` 的沟通规范；`prompts/dispatch.md` 的通知与去重规则；本次关于 GitHub 邮件通知的历史对话。
