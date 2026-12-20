# dsh-superagent BACKLOG 实施结果

| 项目 | 内容 |
| --- | --- |
| 日期 | 2026-12-20 |
| 范围 | `BACKLOG.md` 全部 15 项 |
| 验证 | `pnpm check`：typecheck、75 个测试文件 / 1321 项测试、插件与客户端构建全部通过 |

本轮实现以增量模块、HTTP API、面板 Operations 对话框与集成测试的方式接入现有原型，不改变原有单会话路由与现有测试基线。

## 结果总览

| # | 问题 | 实现结果 | 主要入口 / 文件 | 验证 |
| --- | --- | --- | --- | --- |
| 1 | 主 Session 上下文治理 | 上下文快照、预算估算、结构化 checkpoint、逻辑主 Session / 物理 Session epoch 轮换、候选卡背压、上下文资源读取与定期自动快照/压缩建议 | `src/app/context-governance.ts`、`src/app/runtime.ts`（`contextSnapshotInput`/`checkpointContext`/`rolloverMasterSession`）、`src/app/assessment.ts`、`src/app/resources.ts`（`context` 资源）、`GET/POST context*` API、Operations 面板 | `tests/context-governance.spec.ts`、`tests/operations-api.spec.ts`（含 rollover 与 `orchestrator_read context`） |
| 2 | 多项目 Workspace 隔离 | Superagent Workspace 注册表、独立 stateDir/SQLite、生命周期（创建/切换/暂停/归档/恢复/删除/导入导出）、切换后按隔离状态目录重启加载、Operations 面板管理 | `src/app/workspaces.ts`、`src/app/runtime.ts`（active workspace 解析、`switchWorkspace`/`workspaceAction`）、`GET/POST/DELETE workspaces*` API、Operations 面板 | `tests/workspaces.spec.ts`、`tests/operations-api.spec.ts` |
| 3 | 自然语言 Chat Intake | 操作者固定身份的 Clarify → Proposal → 确定性确认 → 幂等 Trigger 创建；重复确认返回 duplicate；Policy 拒绝/过滤/审计；Chat Intake SourceKind 与本地 outbox | `src/app/intake.ts`、`src/sources/chat-intake.ts`、`src/app/runtime.ts`（`intakeService`/`configureIntake`）、`GET/PUT/POST intake*` API、Operations 面板 | `tests/intake.spec.ts`、`tests/operations-api.spec.ts` |
| 4 | GitHub 连接与通知可靠性 | Token scope/响应头/限流/错误分类解析与诊断服务；observing/notifications 模式判定；可复用的有限重试与指数退避命令执行 | `src/app/github-diagnostics.ts`、`src/infra/commands.ts`（`runWithRetry`/`backoffDelay`/`isTransientCliError`）、`GET github/diagnostics` API、Operations 面板 | `tests/github-diagnostics.spec.ts`、`tests/commands-retry.spec.ts`、`tests/operations-api.spec.ts` |
| 5 | 安全、凭据与权限隔离（应用层） | Secret 脱敏（出站消息与外层工具）、不可信内容标记工具、错误脱敏、持久化受限审计日志、安全配置 API 与面板展示 | `src/app/security.ts`、`src/app/outbox.ts`（发送前脱敏）、Runtime 审计调用、`GET/PUT security*` API、Operations 面板 | `tests/security.spec.ts`、`tests/operations-api.spec.ts` |
| 6 | Worker 工作区可见性 | Session 创建优先使用 `cwd` 而非为每个 Ticket 注册 DSH Workspace（失败时兼容回退）；Ticket 结束归档 Worker Session；启动/API 时清理 Worker DSH Workspace 注册与 bootstrap 守卫；Session 列表不依赖 DSH 项目列表 | `src/app/sessions.ts`（`createSessionInDirectory`）、`src/app/cleanup.ts`、`src/app/runtime.ts`（结束归档、启动守卫、清理 API） | `tests/worker-visibility.spec.ts`、`tests/cleanup.spec.ts`、`tests/operations-api.spec.ts` |
| 7 | Worker 目录/worktree/分支清理 | 保留期计划、dry-run、按安全规则清理目录/worktree/仅安全本地 `agent/...` 分支、未提交/untracked/运行中拒绝、sidecar/`.git` metadata、孤儿目录、磁盘配额/剩余空间告警 | `src/app/cleanup.ts`、`GET cleanup` / `POST cleanup/plan|run|workspaces` / `PUT cleanup/config` API、Operations 面板 | `tests/cleanup.spec.ts`、`tests/operations-api.spec.ts` |
| 8 | 资源配额、成本与可观测性 | Counter/gauge/timing 持久化指标、DSH assistant usage 真实 token 采集与用量/成本汇总、全局/Workspace 配额检查与 Worker 槽位上限生效、通知计数、API/面板展示 | `src/app/metrics.ts`、`src/app/runtime.ts`（事件计数、usage 监听、`maxWorkers` 配额）、`GET metrics` / `PUT metrics/quota` API、Operations 面板 | `tests/metrics.spec.ts`、`tests/operations-api.spec.ts` |
| 9 | Watchdog 与任务级自愈 | 卡死/重复失败/无进展/孤儿 Assignment 检测、去重与冷却、持久化 findings、安全动作（状态询问请求、通知记录、禁止自动 stop）、审计、定期 pass 扫描与 API/面板 | `src/app/watchdog.ts`、`src/app/runtime.ts`（pass 扫描/审计/`requestStatus` 接入）、`GET watchdog` / `POST watchdog/scan|act|acknowledge` / `PUT watchdog/config` API、Operations 面板 | `tests/watchdog.spec.ts`、`tests/operations-api.spec.ts` |
| 10 | 非代码领域泛化 | 通用 Manual SourceKind、领域模板描述、显式人工 Trigger、KV 出站消息存储、Policy 允许名单接入、Runtime API/面板提交；可走正常 Source→Trigger→Eval→Ticket 流程 | `src/sources/manual.ts`、`src/app/runtime.ts`（`configureManual`/`submitManual`/`manualMessages`）、`POST manual/triggers` / `PUT manual/config` / `GET manual/messages` API、Operations 面板 | `tests/manual-source.spec.ts`、`tests/operations-api.spec.ts`（手动请求接受并创建 Ticket） |
| 11 | 部署运维与数据生命周期 | SQLite 一致性备份（`VACUUM INTO`/checkpoint fallback）、manifest、校验、隔离目录恢复、状态/磁盘/WAL/schema 诊断、升级兼容检查与备份保留策略 | `src/app/ops.ts`、`GET ops` / `POST ops/backup|backups/:id/verify|restore` / `GET ops/upgrade-check` API、Operations 面板 | `tests/ops.spec.ts`、`tests/operations-api.spec.ts` |
| 12 | 测试与回归基准 | 新增 16 个测试文件覆盖治理、安全、故障、清理、运维、通知、会话和 API 集成；新增 CI 工作流；全量 `pnpm check` 通过 | `tests/*.spec.ts`（新增）、`.github/workflows/ci.yml` | `pnpm check`：75 files / 1321 tests |
| 13 | Agent Preset 可见性与误选防护 | 运行时装饰 DSH agentPresets registry：用户列表/roster 隐藏两个内部 preset，同时保留按 id resolve/mount 与恢复；支持 `DSH_SUPERAGENT_SHOW_INTERNAL_PRESETS=1` 诊断 | `src/app/presets.ts`、`src/index.ts`、`docs/006-deployment.md` | `tests/presets.spec.ts`、`tests/index.spec.ts` |
| 14 | 主 Session / Worker Session 查看入口 | Session 元数据投影（主 Session 逻辑/物理 epoch、Worker 状态/模型/目录/最后活动）、受限只读 transcript、打开/兜底结果、Operations 面板 Session 列表与 Ticket 页“查看转录”按钮 | `src/app/session-view.ts`、`GET sessions` / `GET sessions/:id/transcript` / `GET sessions/:id/open` API、`src/client/operations.tsx`、`src/client/ticket.tsx` | `tests/session-view.spec.ts`、`tests/operations-api.spec.ts` |
| 15 | 通知打扰控制 | 通知级别（all/results/attention/silent）、Source/Workspace 覆盖、静默时段、messageId 去重、摘要队列、代理指标；出站消息接入策略与发送前脱敏 | `src/app/notifications.ts`、`src/app/outbox.ts`、`src/core/replies.ts`（purpose 传递）、`GET notifications` / `PUT notifications/config` API、Operations 面板 | `tests/notifications.spec.ts`、`tests/operations-api.spec.ts`（抑制 acknowledgement 与重复率指标） |

## 说明与边界

- Workspace 目前通过**隔离 stateDir + 受控重启切换**实现单部署内的多项目隔离与生命周期管理；同一进程内并发运行多个活跃 Workspace Runtime 仍属于后续扩展方向。
- 安全模块落地的是应用层脱敏、不可信内容标记工具、审计日志与配置；OS 级容器/独立用户沙箱仍依赖部署环境或 DSH 宿主能力。
- GitHub 重试原语与诊断已实现并测试；既有 GitHub Source 的轮询重试/退避语义保持不变，Worker 侧 git/gh 的自动重试仍应结合部署环境按需启用。
- 所有治理与运维 API 均沿用既有 loopback + same-origin + `x-orchestrator-request` 保护，默认单操作者本地运行。
