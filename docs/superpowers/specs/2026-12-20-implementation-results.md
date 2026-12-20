# dsh-superagent BACKLOG 实施结果

| 项目 | 内容 |
| --- | --- |
| 日期 | 2026-12-20 |
| 范围 | `BACKLOG.md` 全部 15 项 |
| 验证 | `pnpm check`：typecheck、75 个测试文件 / 1327 项测试、插件与客户端构建全部通过 |

本轮实现以增量模块、HTTP API、面板 Operations 对话框与集成测试的方式接入现有原型，不改变原有单会话路由与现有测试基线。

## 结果总览

| # | 问题 | 实现结果 | 主要入口 / 文件 | 验证 |
| --- | --- | --- | --- | --- |
| 1 | 主 Session 上下文治理 | 上下文快照、预算估算与有界裁剪、结构化 checkpoint、逻辑主 Session / 物理 Session epoch 轮换（校验下一物理 ID、向新 Session 注入恢复快照、取消/归档旧 Session、失败时回滚映射）、候选卡背压与启动清理、上下文资源读取与定期自动快照/压缩建议通知 | `src/app/context-governance.ts`、`src/app/runtime.ts`（`contextSnapshotInput`/`checkpointContext`/`rolloverMasterSession`）、`src/app/assessment.ts`、`src/app/resources.ts`（`context` 资源）、`GET/POST context*` API、Operations 面板 | `tests/context-governance.spec.ts`、`tests/operations-api.spec.ts`（含 rollover 成功、非法目标拒绝、创建失败回滚与 `orchestrator_read context`） |
| 2 | 多项目 Workspace 隔离 | Superagent Workspace 注册表、独立 stateDir/SQLite、生命周期（创建/切换/暂停/归档/恢复/删除/导入导出）、暂停/归档后 active 自动回退 default、加载时强制规范非 default 路径至 `<hostStateDir>/workspaces/<id>`、切换后按隔离状态目录重启加载、Operations 面板管理 | `src/app/workspaces.ts`、`src/app/runtime.ts`（active workspace 解析、`switchWorkspace`/`workspaceAction`）、`GET/POST/DELETE workspaces*` API、Operations 面板 | `tests/workspaces.spec.ts`、`tests/operations-api.spec.ts` |
| 3 | 自然语言 Chat Intake | 操作者固定身份的 Clarify → Proposal → 确定性确认 → 幂等 Trigger 创建；重复确认返回 duplicate；Policy 拒绝/过滤/审计；确认后的 Trigger 携带 channel；内置 SourceKind 启动时注册；会话归属校验与消息上限；本地 outbox API 与面板展示 | `src/app/intake.ts`、`src/sources/chat-intake.ts`、`src/app/runtime.ts`（`intakeService`/`intakeOutbox`/`configureIntake`）、`GET/PUT/POST intake*` API、Operations 面板 | `tests/intake.spec.ts`、`tests/operations-api.spec.ts`（含 channel、启动注册与 outbox） |
| 4 | GitHub 连接与通知可靠性 | Token scope/响应头/限流/错误分类解析与诊断服务；observing/notifications 模式判定；可复用的有限重试与指数退避命令执行 | `src/app/github-diagnostics.ts`、`src/infra/commands.ts`（`runWithRetry`/`backoffDelay`/`isTransientCliError`）、`GET github/diagnostics` API、Operations 面板 | `tests/github-diagnostics.spec.ts`、`tests/commands-retry.spec.ts`、`tests/operations-api.spec.ts` |
| 5 | 安全、凭据与权限隔离（应用层） | Secret 脱敏（出站消息受 `redactLogs` 开关控制）、不可信内容标记工具（按 `untrustedMarking` 标记 Ticket note 约束）、错误脱敏、持久化受限审计日志、安全配置 API 与面板展示 | `src/app/security.ts`、`src/app/outbox.ts`（发送前脱敏）、`src/app/runtime.ts`（审计与上下文标记）、`GET/PUT security*` API、Operations 面板 | `tests/security.spec.ts`、`tests/operations-api.spec.ts` |
| 6 | Worker 工作区可见性 | Session 创建优先使用 `cwd`，仅对 `cwd`/workspace 不兼容错误回退注册 DSH Workspace；Ticket 结束等 Worker idle 后归档 Worker Session；启动/API 时清理 Worker DSH Workspace 注册与 bootstrap 守卫，只归档 `worker-*` Session；Session 列表不依赖 DSH 项目列表 | `src/app/sessions.ts`（`createSessionInDirectory`）、`src/app/cleanup.ts`、`src/app/runtime.ts`（结束归档、启动守卫、清理 API） | `tests/worker-visibility.spec.ts`、`tests/cleanup.spec.ts`、`tests/operations-api.spec.ts` |
| 7 | Worker 目录/worktree/分支清理 | 保留期计划、dry-run、按安全规则清理目录/worktree/仅安全本地 `agent/...` 分支、未提交/untracked/ignored/运行中拒绝（配置不接受 `allowDirty` 或 `executionRoot`）、规范路径/symlink 校验、拒绝主仓库根目录或包含主仓库的目录、sidecar/`.git` metadata、孤儿目录、磁盘配额/剩余空间告警 | `src/app/cleanup.ts`、`GET cleanup` / `POST cleanup/plan|run|workspaces` / `PUT cleanup/config` API、Operations 面板 | `tests/cleanup.spec.ts`、`tests/operations-api.spec.ts` |
| 8 | 资源配额、成本与可观测性 | Counter/gauge/timing 持久化指标、仅采集本 Runtime 受管 Session 的 DSH assistant usage token（带释放）并汇总 token/请求/时长与调用方提供的 `estimatedCost`、全局/Workspace 配额检查、Worker 槽位上限同时考虑 settings/quota/Workspace `maxWorkers`、通知计数、API/面板展示 | `src/app/metrics.ts`、`src/app/runtime.ts`（事件计数、usage 监听、`maxWorkers` 配额）、`GET metrics` / `PUT metrics/quota` API、Operations 面板 | `tests/metrics.spec.ts`、`tests/operations-api.spec.ts` |
| 9 | Watchdog 与任务级自愈 | 卡死/重复失败/无进展/孤儿 Assignment 检测、去重与冷却、持久化 findings、安全动作接线（等待中 Worker 走 Engine 状态询问、运行中 Worker steer 状态询问、pause 调用 `engine.stopTicket`、notify_person 向主 Session 发 notice）、禁止自动 stop、审计、定期 pass 扫描与 API/面板 | `src/app/watchdog.ts`、`src/app/runtime.ts`（pass 扫描/审计/`requestStatus`/`pauseTicket` 接入）、`GET watchdog` / `POST watchdog/scan|act|acknowledge` / `PUT watchdog/config` API、Operations 面板 | `tests/watchdog.spec.ts`、`tests/operations-api.spec.ts` |
| 10 | 非代码领域泛化 | 通用 Manual SourceKind、领域模板描述、显式人工 Trigger（无显式时间也不重复）、KV 出站消息存储、显式 Policy 允许名单接入（`configureManual`/`submitManual` 仅在显式要求时加入允许名单）、Runtime API/面板提交；可走正常 Source→Trigger→Eval→Ticket 流程 | `src/sources/manual.ts`、`src/app/runtime.ts`（`configureManual`/`submitManual`/`manualMessages`）、`POST manual/triggers` / `PUT manual/config` / `GET manual/messages` API、Operations 面板 | `tests/manual-source.spec.ts`、`tests/operations-api.spec.ts`（显式授权与手动请求接受并创建 Ticket） |
| 11 | 部署运维与数据生命周期 | SQLite 一致性备份（`VACUUM INTO`/checkpoint fallback）、manifest（校验文件名防目录穿越）、校验、限定在 `<hostStateDir>/restore/` 内且不覆盖 live DB/state 的隔离目录恢复、宿主 stateDir/当前 Workspace DB/WAL/schema 诊断、升级兼容检查与备份保留策略；`workspaces.json`/`ops-config.json` 随备份复制 | `src/app/ops.ts`、`src/app/runtime.ts`（宿主 stateDir 与 active DB 路径）、`GET ops` / `POST ops/backup|backups/:id/verify|restore` / `GET ops/upgrade-check` API、Operations 面板 | `tests/ops.spec.ts`、`tests/operations-api.spec.ts` |
| 12 | 测试与回归基准 | 新增 16 个测试文件覆盖治理、安全、故障、清理、运维、通知、会话和 API 集成，并补充路径穿越、权限、通知优先级、rollover 与清理安全回归；新增 CI 工作流；全量 `pnpm check` 通过 | `tests/*.spec.ts`（新增与回归）、`.github/workflows/ci.yml` | `pnpm check`：75 files / 1327 tests |
| 13 | Agent Preset 可见性与误选防护 | 运行时装饰 DSH agentPresets registry：用户列表/roster 隐藏两个内部 preset，同时保留按 id resolve/mount 与恢复；支持 `DSH_SUPERAGENT_SHOW_INTERNAL_PRESETS=1` 诊断 | `src/app/presets.ts`、`src/index.ts`、`docs/006-deployment.md` | `tests/presets.spec.ts`、`tests/index.spec.ts` |
| 14 | 主 Session / Worker Session 查看入口 | Session 元数据投影（主 Session 逻辑/物理 epoch、Worker 状态/模型/目录/最后活动）、仅允许受管主 Session 或 `worker-*` Session 的受限只读 transcript/open 授权、打开/兜底结果、Operations 面板 Session 列表调用 open API（transcript 兜底）与 Ticket 页“查看转录”按钮 | `src/app/session-view.ts`、`GET sessions` / `GET sessions/:id/transcript` / `GET sessions/:id/open` API、`src/client/operations.tsx`、`src/client/ticket.tsx` | `tests/session-view.spec.ts`、`tests/operations-api.spec.ts` |
| 15 | 通知打扰控制 | 通知级别（all/results/attention/silent）、Source/Workspace 覆盖（Outbox 传入 active Workspace）、静默时段、高优先级 attention/failed/blocked 与 urgent 不受静默时段压制、messageId 去重、摘要队列并在 passes 中向主 Session 投递通知摘要、代理指标；被策略抑制的出站消息写 dropped receipt（`notificationPolicy`）并接入发送前脱敏 | `src/app/notifications.ts`、`src/app/outbox.ts`、`src/app/runtime.ts`（摘要投递）、`src/app/store.ts`/`src/client/locales.ts`（抑制原因）、`src/core/replies.ts`（purpose 传递）、`GET notifications` / `PUT notifications/config` API、Operations 面板 | `tests/notifications.spec.ts`、`tests/outbox.spec.ts`、`tests/operations-api.spec.ts`（抑制 acknowledgement、workspace 级别、摘要投递与重复率指标） |

## 说明与边界

- Workspace 目前通过**隔离 stateDir + 受控重启切换**实现单部署内的多项目隔离与生命周期管理；同一进程内并发运行多个活跃 Workspace Runtime 仍属于后续扩展方向。备份包含宿主 stateDir 下的数据库与 `workspaces.json`/`ops-config.json`，不包含 DSH profile 的 Session 日志、DSH workspace 注册存储或 Worker worktree；也不提供加密、异地归档或自动定时备份，恢复为手动复制到独立目录而非自动替换 live 数据库。
- 安全模块落地的是应用层脱敏、不可信内容标记工具、审计日志与配置；Linux/OS 级容器、独立用户或文件系统沙箱仍未接入，`danger-full-access` 的既有 Worker 运行方式未改变。
- GitHub 重试原语与诊断已实现并测试；既有 GitHub Source 的轮询重试/退避语义保持不变，Worker 侧 git/gh 的自动重试、Git Data API fallback 与代理/DNS 自动配置仍应结合部署环境按需接入，不能视为已实现完整网络容错闭环。
- 非代码 Manual Source 的请求构造与执行路径不调用 GitHub API、不依赖 PR；但 Runtime 的启动、Setup 与 Worker 执行仍沿用现有部署配置（GitHub/Feishu 凭据与 DSH 宿主环境），没有新增脱离 GitHub Setup 的独立部署模式，也没有接入外部工单/电商/知识库写接口。
- 指标采集 DSH 上报的输入/输出 token 并标注缺失估算；成本字段 `estimatedCost` 仅在调用方显式记录时聚合，Runtime 未内置 provider 定价/币种换算，也未实现硬性预算停机。配额检查提供软告警与 Worker 槽位约束。
- Watchdog 自动动作限制在状态询问、暂停（调用既有 stopTicket）与通知；`stop` 仍需人工决定，不会自动结束 Ticket。摘要通知与压缩建议通过主 Session notice/effect 投递，依赖正常运行的 pass 与未暂停状态。
- 清理默认 dry-run；只处理受控执行根（Execution settings 指定的目录或 `<stateDir>/work`）内已结束工单目录与孤儿目录，拒绝未提交/untracked/ignored、失败/阻塞保留项与主仓库相关路径；配置 API 不接受 `allowDirty`/`executionRoot` 覆盖。不会删除远端分支或用户手动目录。
- Session transcript/open 仅允许受管的主 Session 身份或 `worker-*` Session，并继续依赖既有 loopback + same-origin + `x-orchestrator-request` 保护；这是单操作者本地边界，不提供多用户 RBAC。被隐藏的 preset 仍可由内部按 id 恢复，`DSH_SUPERAGENT_SHOW_INTERNAL_PRESETS=1` 可诊断查看。
- 通知策略抑制的出站消息会留下 `dropped` receipt（原因 `notificationPolicy`）且不会重试；静默时段摘要依赖主 Session 投递。GitHub 账号侧的邮件/Watch 偏好仍需用户在 GitHub 设置中调整，系统侧只能控制自身评论与消息发送。
