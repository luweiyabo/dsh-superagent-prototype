# dsh-superagent 优化路线图：设计说明与实施计划

| 项目 | 内容 |
| --- | --- |
| 文档类型 | 总体规划 / 设计说明（Roadmap Design） |
| 状态 | 草案，待评审 |
| 日期 | 2026-12-20 |
| 输入 | [BACKLOG.md](../../../BACKLOG.md) 的 15 项待优化问题 |
| 适用代码 | 当前 `dsh-superagent` 原型（DSH `0.3.0-rc.4`，schema 11） |
| 后续文档 | 每个 Epic 进入实施前，另写同目录 `docs/superpowers/plans/` 下的任务级实施计划 |

## 1. 背景与目标

`BACKLOG.md` 记录了 15 项待完善能力，覆盖长期运行上下文治理、多项目隔离、自然语言入口、GitHub 可靠性、安全、Worker 生命周期、资源与可观测性、自愈、非代码领域、部署运维、测试、界面误选防护、Session 查看入口和通知打扰控制。

这些条目不是 15 个可任意排序的独立需求：当前代码以“单部署、单 `stateDir`、单 SQLite、单 `masterId`、单 GitHub 仓库”为前提（`src/app/runtime.ts`、`src/deployment.ts`、`src/app/sessions.ts`），多项能力共享这一前提，也存在跨条目的机制复用（指标、迁移、测试、Workspace、上下文投影）。

本路线图的目标：

1. 明确各条目的依赖关系、关键路径和可并行工作。
2. 把大条目拆成可独立交付、可独立验证的切片，减少一次性大改的风险。
3. 标出必须先完成的架构决策与上游能力确认，避免返工。
4. 给出分阶段顺序、验收口径和持续回归策略。
5. 作为后续逐 Epic 编写任务级实施计划的母文档。

## 2. 范围与非目标

### 2.1 范围

- 覆盖 `BACKLOG.md` 全部 15 项，并给出每项的切片、依赖、建议阶段与验收标准。
- 给出跨条目的基础层拆分：Workspace 基座、指标基础、迁移框架、测试设施、安全基础。
- 给出决策登记表（Decision Register）与阶段准出条件（Exit Criteria）。

### 2.2 非目标

- 本文不写具体代码实现的任务级 TDD 步骤；每个 Epic 在决策门通过后，按 `writing-plans` 规范单独编写任务级计划。
- 本文不改变现有领域模型的核心规则（`docs/001-domain.md`）、授权规则（`docs/002-authorization.md`）和架构依赖规则（`docs/007-architecture.md`），除非某条目明确提出并评审通过。
- 本文不承诺 DSH 上游改动的时间表；所有依赖上游的能力都给出本地缓解方案或外部依赖标记。

## 3. 约束与设计原则

### 3.1 现有架构约束

- **单一状态目录与单库**：`Runtime` 构造时锁住 `machine.stateDir` 并打开 `<stateDir>/orchestrator.sqlite`；第二个进程会被目录锁阻止。
- **单身份**：逻辑主 Session 的 `masterId` 来自 `KV.runtime.masterId`，缺失时由 `stateDir` 派生；Worker Session ID 由 Ticket ID 派生。
- **架构依赖方向**：`src/core` 不做 I/O；`src/sources` 不导入 `src/app`；面板只从宿主侧导入类型与白名单纯值；每类状态只有一个写入者（`docs/007-architecture.md`）。
- **持久化迁移**：当前 schema 11，只能自动迁移 schema 10；新版本数据库不能被旧版本打开，回滚依赖升级前备份。
- **DSH 版本**：当前锁定 `@deepseek-ai/*` `0.3.0-rc.4`；preset 配置目前没有隐藏字段；`workspaceRegistry.create(cwd)` 会把每个 Worker 目录登记为用户可见项目。
- **运行权限**：当前 Router / Worker preset 均为 `danger-full-access`，以操作者 OS 用户运行。
- **验证命令**：`pnpm check` 执行 typecheck、全量测试与构建；现有测试和文档一致性测试（如 `tests/docs.spec.ts`、`tests/class-docs.spec.ts`）必须保持通过。

### 3.2 实施原则

1. **先基座、后产品化**：大条目（尤其 #2）先交付能解除阻塞的基础切片，再交付面板、生命周期等产品化切片。
2. **每个切片可独立合入**：切片必须自带测试、兼容/迁移和可回滚路径；不把多个大条目绑成一个超大 PR。
3. **权威状态与模型上下文分离**：长程状态以 SQLite/事件日志为事实来源，主 Session 上下文是可重建投影（#1）。
4. **先定义作用域再放数据**：多 Workspace 改造前先定存储布局与作用域规则，避免后续迁移多次重写。
5. **外部依赖尽早暴露**：DSH 上游能力（preset 隐藏、Workspace 隐藏、沙箱）先做 Spike/协调，不阻塞其他路径。
6. **测试随功能交付**：#12 的测试基础设施先建，场景套件随各 Epic 落地；每个修复/功能必须带失败复现用例。
7. **安全与隔离前置**：凭据卫生、不可信外部内容标记、审计日志在开放更多外部写能力（#3、#10）前完成基础部分。
8. **默认向后兼容**：已有 Session 可恢复、已有 Ticket/日志/PR 可追溯；涉及持久化结构的改动必须走迁移框架并保留回滚保护。

## 4. 决策登记表（Decision Register）

以下决策在对应阶段开工前必须定稿；状态为“待定”的项是前置 Spike 或设计评审的产物。

| 编号 | 决策 | 建议方向 | 影响的条目 | 状态 / 决策门 |
| --- | --- | --- | --- | --- |
| D1 | Workspace 存储布局 | **推荐**：每个 Workspace 独立状态目录与 SQLite；另设 Host 级注册/聚合库保存 Workspace 列表、全局配额和面板聚合索引。备选：单库加 `workspace_id` 维度 | #2、#7、#8、#11、#14 | 待定；Phase 0 设计评审（#2A 开工前） |
| D2 | 多 Workspace 运行时形态 | 拆分为全局 Host（Web、模型连接、Source 插件、共享进程/调度）+ 每 Workspace 独立 CoreRuntime 实例 | #2、#3B、#5D、#8B、#10、#11B、#14 | 待定；与 D1 一起评审 |
| D3 | DSH 隐藏 Workspace 能力 | 优先推动 DSH `workspaceRegistry` 增加 hidden/internal/archive，或支持共享 Workspace 下子目录 Session cwd；本地先做统一内部工作区与历史清理 | #6、#14 | 待上游确认；Phase 0 Spike |
| D4 | DSH Agent Preset 隐藏元数据 | 上游在 `@deepseek-ai/dsh-agent-preset` 与 roster/UI 增加 `internal`/`hidden`/`selectable`；本地做客户端过滤缓解，不删除 preset 行 | #13、#14 | 待上游确认；Phase 0 启动协调 |
| D5 | Worker 沙箱机制 | 在独立 OS 用户、容器、DSH subprocess 级沙箱三者中选型，并验证与现有 `runAsWorker`/shim/credential wrapper 的兼容性 | #5C、#7、#10 | 待定；Phase 0 Spike |
| D6 | 逻辑 Router 与物理 Session 映射 | 保持逻辑 `masterId` 不变，新增物理 Session 纪元（epoch）映射；checkpoint 记录权威状态快照与对象引用 | #1.4、#11、#14 | 待定；#1 设计阶段定稿 |
| D7 | Executor / Artifact / Channel 通用抽象 | 在 #2 重构期同步剥离通用模块中的 GitHub/Feishu 特例，定义可插拔 Executor/Artifact/Verification 契约 | #10、#3C | 待定；#10A 设计阶段定稿 |
| D8 | 通知分级与偏好模型 | 定义 acknowledgement/answer/result/attention/progress 类别及按 Workspace/Source 的级别配置 | #15、#3、#9 | 待定；#15A 开工前定稿 |
| D9 | Git Data API fallback 范围 | 仅 push 不可用时降级；保持 author/branch/PR/worktree 一致并记录审计 | #4C | 待定；#4A/#4B 完成后评估 |

## 5. 依赖关系

### 5.1 依赖图

```mermaid
flowchart LR
  subgraph Base[基础层]
    W2A["#2A Workspace 基座"]
    M8A["#8A 指标基础"]
    MIG["#11A 迁移与升级检查"]
    TEST["#12A 测试基础设施"]
    SEC["#5A/5B 安全基础"]
  end

  W2A --> C1["#1 上下文治理"]
  W2A --> W6["#6 Worker 工作区隐藏"]
  W2A --> W7["#7 清理生命周期"]
  W2A --> W8B["#8B 配额与成本"]
  W2A --> W10["#10 非代码域"]
  W2A --> W11B["#11B 多 Workspace 运维"]
  W2A --> S5D["#5D 每 Workspace 凭据/权限"]
  W2A --> W2D["#2D 面板与 API"]
  MIG --> W2A
  MIG --> W11B
  M8A --> C1
  M8A --> W9["#9 Watchdog"]
  M8A --> W8B
  M8A --> W11C["#11C 保留与容量可观测"]
  M8A --> N15["#15 通知控制"]

  T13["#13 Preset 隐藏"] --> W14["#14 Session 查看入口"]
  W6 --> W14
  C1 --> W14
  C1 --> MIG2["#1 checkpoint/epoch 存储"]
  MIG --> MIG2
  W6 --> W7
  W11C --> W7

  G4["#4 GitHub 可靠性"] --> I3["#3A Intake 最小版"]
  G4 --> W9
  G4 --> N15
  T13 --> I3
  SEC --> I3
  SEC --> W10
  W2D --> I3B["#3B Intake 产品化"]
  W2A --> W7
  W2A --> W11B

  TEST -.-> C1
  TEST -.-> W2A
  TEST -.-> G4
  TEST -.-> W6
  TEST -.-> W7
  TEST -.-> W10
```

说明：实线为硬依赖或强前置；虚线为测试基础设施对各项的持续支撑。

### 5.2 关键路径与依赖枢纽

1. **#2A Workspace 基座 → #1 上下文治理 → #14 Session 入口**
   - #1 的上下文投影、checkpoint、epoch 轮换必须按 Workspace 作用域存储；否则 #2 落地后要二次迁移。
   - #14 需要 #1 的逻辑主 Session ↔ 物理 Session 映射，以及 #6/#13 提供的隐藏能力与入口替代。
2. **#2A → #6 Worker 工作区隐藏 → #7 清理生命周期 → #11C 保留与容量**
   - #6 依赖 DSH Workspace 能力（D3）；#7 的清理必须建立在统一内部工作区根目录和 Workspace 命名空间上。
   - #11C 的归档/保留策略与 #1 checkpoint、#7 清理共享同一数据生命周期边界。
3. **#8A 指标基础 → #9 Watchdog / #8B 配额 / #15 通知度量 / #11C 健康**
   - #8A 是横向依赖，应尽早交付最小可用版本，后续功能只接入指标而不各自造轮子。
4. **#4 GitHub 可靠性 → #3A Intake / #9 / #15**
   - #3 需要通过 GitHub CLI/Issue 创建入口，依赖 #4A 的权限诊断与 #4B 的超时/重试韧性。
   - #15 的 GitHub 通知模式与噪音治理依赖 #4A/#4C 的 scope 检测与观察流状态。
5. **#5 安全 → #3、#10**
   - 在开放对话式外部写入（#3）和非代码领域操作（#10）前，必须先有不可信内容防护、凭据卫生和审计基础。

### 5.3 可独立提前推进的工作

| 工作 | 原因 |
| --- | --- |
| #13 Preset 可见性 | 仅涉及 DSH preset 元数据/客户端过滤，不依赖其他条目 |
| #4A/#4B GitHub 权限诊断与网络韧性 | 集中在 Setup/Commands/git 配置/Source，独立性强 |
| #12A 测试基础设施 | 无业务前置，越早做收益越大 |
| #8A 指标基础 | 只新增采集/展示骨架，不改核心领域规则 |
| #5A/#5B 外部内容防护与凭据卫生 | 可先基于现有单部署结构落地 |
| #1.1 幂等校验与有界候选注入 | 可先于 Workspace 重构落地，收益直接 |
| #15A 通知去重/合并规则 | 单部署版可先做，配置化后置 |

## 6. 总体实施策略

### 6.1 切片规则

- 每个 Epic 拆成 2–6 个切片（编号如 `1.1`、`2.3`），每个切片是一个可独立验收、可独立合入的工作单元。
- 切片完成必须满足：对应测试通过、`pnpm check` 通过、涉及持久化结构的变更带迁移/回滚保护、文档与面板文案同步、`BACKLOG.md` 勾选并记录设计决策。
- 涉及迁移的切片（#2A、#11A、#1.3/#1.4、#7、#11B）必须提前约定 schema 版本推进与兼容窗口。
- 新增外部写能力或后台自动动作的切片（#9、#3、#10、#7 自动删除）必须带幂等、审计与开关/降级路径。

### 6.2 Epic 依赖矩阵

| # | 条目 | 硬依赖 | 软依赖 / 协同 | 外部依赖 |
| --- | --- | --- | --- | --- |
| 1 | 主 Session 上下文治理 | #2A（1.2+）、#8A、#11A | #12、#1.1 可先行 | DSH compaction 机制现状 |
| 2 | 多 Workspace 隔离 | #11A（迁移框架） | #5D、#8B、#12 | 无 |
| 3 | 自然语言需求入口 | #13、#4A、#5A（3.1）；#2D（3.2）；#10（3.3） | #15 | 无 |
| 4 | GitHub 可靠性 | 无（4A/4B）；#4A/#4B（4C） | #8A、#15、#9 | gh token/scope 行为、GitHub API |
| 5 | 安全与权限隔离 | #2A/#2C（5D）；D5（5C） | #8A、#12 | DSH subprocess/沙箱能力 |
| 6 | Worker 工作区可见性 | #2A、D3 | #14、#12 | DSH workspaceRegistry 能力 |
| 7 | Worker 生命周期清理 | #6、#2A | #11C、#8A、#5 | 无 |
| 8 | 资源配额与可观测性 | #2A（8B）、#8A 无前置（8A） | #1、#4、#7、#9、#11、#15 | 无 |
| 9 | Watchdog 与自愈 | #8A、#5A、#4B | #8B、#7、#15 | 无 |
| 10 | 非代码领域泛化 | #2B/#2C、#5C/#5D | #3、#12、D7 | 外部领域 API（如电商） |
| 11 | 部署运维与数据生命周期 | #2A（11B）、#11A（始终） | #1、#7、#8A | 无 |
| 12 | 测试与回归基准 | 无 | 贯穿全部 | 真实 GitHub 沙箱（可选） |
| 13 | Preset 可见性与误选防护 | 无 | #14、#3 | DSH 上游（D4） |
| 14 | Session 查看入口 | #13、#6、#1.4、#8A | #5D（权限） | DSH 会话打开/侧边栏行为 |
| 15 | 通知打扰控制 | #4A（通知模式）、#2A（配置化） | #8A、#1.2、#3 | GitHub 通知设置（仅引导） |

## 7. 分阶段路线图

### Phase 0：决策 Spike + 独立快赢（约 1–2 周）

**目标**：用最小成本关闭不确定性、交付不依赖主路径的快速收益、搭好后续复用的基础。

| 切片 | 内容 | 依赖 | 交付物 / 验收 |
| --- | --- | --- | --- |
| S-13 | #13 上游协调 + 本地缓解 + 提示文案 | 无 | DSH 改造方案/排期结论；客户端选择器过滤或明确的降级说明；测试覆盖 |
| S-6-spike | 确认 DSH `workspaceRegistry` 隐藏/归档能力与 Session cwd 限制 | 无 | Spike 结论文档，决定 #6 走原生隐藏、共享工作区还是等待上游 |
| S-5-spike | Worker 沙箱机制选型验证 | 无 | OS 用户/容器/DSH 沙箱对比结论（D5） |
| 4.1 / 4.2 | Setup token scope/push 权限诊断；git/gh 超时、重试、退避、网络配置作用域 | 无 | 缺 notifications scope 有明确提示；网络故障不无限挂起、错误可诊断 |
| 12.1 | 测试基础设施（fake clock、事件回放、故障注入、soak runner） | 无 | 可运行的测试工具模块与 CI 基线 |
| 8.1 | 指标基础层骨架 | 无 | 统一指标采集/存储/健康概览接口，至少接入 1–2 个现有指标 |
| 15.1 | 通知去重与合并规则（单部署版） | 无 | 普通任务不产生重复/无行动价值通知的回归测试 |
| D1/D2/D6 | #2A 存储与运行时设计评审 | 无 | 通过评审的 #2A 设计文档与迁移方案 |

**Phase 0 准出条件**：
- D1/D2/D3/D4/D5 的结论或明确的外部等待标记。
- #4A/#4B、#12A、#8A、#13 最小实现合入且 `pnpm check` 通过。
- 后续每个 Epic 的任务级计划模板和跟踪方式确定。

### Phase 1：架构底座

**目标**：把单部署前提改为 Workspace 作用域，建立迁移与安全基础，使后续功能不必二次返工。

| 切片 | 内容 | 依赖 |
| --- | --- | --- |
| 2.1 | Workspace 数据模型与存储布局（按 D1）；旧状态迁移为 default Workspace | Phase 0 设计评审、11.1 |
| 2.2 | Runtime 拆分：全局 Host + 每 Workspace CoreRuntime 工厂 | 2.1、D2 |
| 11.1 | 迁移框架与启动/升级检查（schema 版本、回滚保护、配置/锁/磁盘检查） | 与 2.1 同步 |
| 5.1 / 5.2 | 不可信外部内容标记与防护；凭据卫生、日志脱敏、审计基础 | 无（可与 2.x 并行） |
| 2.3 | Source/Settings/Prompts/Policy/Execution 环境按 Workspace 作用域绑定 | 2.2、5.4 接口约定 |
| 1.1 | 幂等校验 + 有界候选注入（可提前到 Phase 0/1 并行） | 无硬依赖 |

**Phase 1 准出条件**：
- 默认 Workspace 迁移完成，旧数据可读、旧 Session 可恢复，单 Workspace 行为不回归。
- 第二个 Workspace 可在测试中独立创建、运行、暂停，数据/队列/健康互不串扰。
- schema 升级有迁移测试与升级前备份/回滚验证。

### Phase 2：核心运行可靠性

**目标**：解决主 Session 长期运行风险、Worker 项目污染、清理与 Session 入口，形成单部署/多 Workspace 均可长期运行的基本面。

| 切片 | 内容 | 依赖 |
| --- | --- | --- |
| 1.2 | Router Context Snapshot + 预算管理 + 结构化压缩 | 2.1/2.2、8.1、11.1 |
| 1.3 | Checkpoint、归档与链式召回 | 1.2、11.1 |
| 1.4 | Epoch 轮换（逻辑 masterId ↔ 物理 Session 映射） | 1.3、2.2 |
| 1.5 | 上下文指标、压力测试与长会话 soak | 1.2–1.4、8.1、12.1 |
| 6.1 | DSH 能力结论落地；统一内部执行工作区 | 2.1、Phase 0 Spike、D3 |
| 6.2 | 隐藏/归档 Worker 工作区；历史 `workspace.json` 条目清理 | 6.1 |
| 7.1 | 清理元数据与安全前置检查、dry-run/手动归档 | 6.1、2.1 |
| 7.2 | 保留期 Janitor、目录/worktree/分支清理、孤儿扫描 | 7.1、11.1、8.1 |
| 14.1 | Session 元数据投影（Worker 与逻辑主 Session） | 6.2、1.4、8.1 |
| 14.2 | 面板入口（只读查看/受控打开） | 14.1、#13 |
| 3.1 | Chat Intake 最小版（单 Workspace） | #13、4.1、5.1、5.2 |
| 15.2 | 按 Workspace/Source 的通知级别、静默与摘要 | 15.1、4.1、2.2 |
| 2.4 | Workspace 管理 API 与面板切换/聚合待人工事项 | 2.2、2.3 |

**Phase 2 准出条件**：
- 强制小上下文窗口下回放长事件流：不超限、不重复决策、不丢人工约束与待办。
- 完成多个 Ticket 后用户 DSH 项目列表不出现 Worker worktree；面板可查看/打开主 Session 与 Worker Session。
- 已结束且超保留期的 Ticket 可按策略清理，运行中的 Worker 绝不清理；支持 dry-run 与历史遗留清理报告。
- Intake 单 Workspace 端到端可用，不绕过 Policy，不重复创建 Issue。

### Phase 3：运维、自治与领域泛化

**目标**：在多 Workspace 基础上补齐资源治理、自动恢复、非代码领域、运维生命周期和产品化入口。

| 切片 | 内容 | 依赖 |
| --- | --- | --- |
| 8.2 | 模型用量、token、耗时、估算成本与预算策略 | 8.1、2.2 |
| 8.3 | 全局 + Workspace 配额、公平调度、背压 | 8.1、2.2 |
| 8.4 | 全量运行指标、面板异常展示、可选 Prometheus/OTel 导出 | 8.2/8.3、1.2、4.3 |
| 11.2 | 在线备份/恢复（SQLite + 配置 + Session 元数据）与干净环境校验 | 11.1、2.1 |
| 11.3 | 单 Workspace 导入/导出/备份恢复/迁移 | 2.5、11.2 |
| 11.4 | 保留归档、热冷分离、容量与 WAL/锁/端口健康告警 | 1.3、7.2、8.1 |
| 9.1 | Watchdog 进展信号与异常判定（先告警模式） | 8.1、4.2 |
| 9.2 | 分级干预动作（询问/暂停/停止/重试）、审计与误杀保护 | 9.1、5.1、8.3 |
| 9.3 | Watchdog 服务化/面板报告/人工入口 | 9.2 |
| 5.3 | Worker 沙箱落地（按 D5） | Phase 0 Spike、2.2 |
| 5.4 | 每 Workspace 账号/权限绑定 + 审计查询面板 | 2.3、5.2、8.1 |
| 4.3 | GitHub rate limit/ETag/失败阈值/健康与 observe 模式可视化 | 4.1、8.1 |
| 4.4 | Git Data API fallback（push 不可用时） | 4.2、D9 |
| 10.1 | 剥离通用模块 GitHub/Feishu 特例，定义 Executor/Artifact/Channel 契约 | D7，可与 Phase 1 并行 |
| 10.2 | Workspace 领域模板 + 第一个非代码领域端到端 Pilot | 2.2/2.3、5.4、10.1、12.1 |
| 10.3 | 非代码写操作权限/确认/幂等、领域化文案、第二个领域验证 | 10.2、5.3 |
| 3.2 | Chat Intake 产品化（Web/Chat Source 或面板入口） | 2.4、5.4、3.1 |
| 3.3 | 非 GitHub 领域 Intake/Trigger 入口 | 3.2、10.2 |

**Phase 3 准出条件**：
- 单个 Workspace 大量任务不饿死其他 Workspace；全局与 Workspace 配额可配置、可观测、可告警。
- 模拟 Worker 卡死/循环/无进展/网络故障时 Watchdog 能按策略告警或恢复，正常任务不被误干预，所有动作有记录。
- 至少一个非代码领域 Workspace 完成端到端闭环，不依赖 git/PR 作为唯一交付路径，Policy/权限/审计仍有效。
- 可从备份在干净环境恢复完整部署并通过健康检查；升级失败可回滚；容量与健康异常可见。

## 8. Epic 拆分与验收标准

以下每个条目的切片编号与路线图一致。每个切片进入实施前需写任务级实施计划。

### #1 主 Session 长时间运行与上下文治理

**目标**：主 Session 在长期运行、高事件量下保持稳定的上下文占用和路由质量。

- **1.1 幂等校验与有界候选注入**
  - `Engine.decide` / `attach` 对 Trigger、Ticket ID 做权威校验；重复决策检测与记录。
  - Eval/Assessment 候选注入设单批上限，超出部分保留在持久队列（类似背压调度）。
  - 依赖：无硬依赖。验收：重复 Trigger 不重复建单/回复；突发批量 Trigger 不一次性灌入主 Session。
- **1.2 Router Context Snapshot 与预算管理**
  - 从 SQLite 渲染有界工作集：活跃候选、开放 Ticket 摘要、待人工问题、人工停止/约束、Policy 版本与当前规则、最近少量事件、可查询对象 ID/引用。
  - 按 token / 轮次 / 事件数监控使用率，达到阈值主动总结/分段压缩/重建，不等待被动 compaction。
  - 压缩摘要结构化，保留关键状态。
  - 依赖：2.1/2.2、8.1、11.1。
- **1.3 Checkpoint 与链式召回**
  - 周期性生成结构化 checkpoint，归档旧历史；按需检索历史 Trigger/Thread/Decision/Ticket（跨天/跨月）。
  - 依赖：1.2、11.1。
- **1.4 Epoch 轮换**
  - 逻辑 `masterId` / Router 身份不变；新建物理 DSH Session 从 checkpoint + 当前权威状态恢复；旧 Session 保留审计与召回；Worker Session 不受影响。
  - 依赖：1.3、2.2、D6。
- **1.5 可观测、压力测试与验收**
  - 指标：上下文使用率、压缩次数、召回失败、重复决策（接入 8.1）。
  - 测试：强制小上下文回放、长会话/高事件量 soak、checkpoint 恢复与 epoch 轮换后的状态连续性。
  - 依赖：1.2–1.4、12.1。
- **总验收**：小窗口下不超限、不重复决策、不丢人工约束与待办；轮换后 Ticket/Subscription/Worker 状态连续、旧决策可追溯。

### #2 多项目支持与工作区隔离

**目标**：单运行时/插件部署内支持多个相互隔离的 Workspace（泛化项目，不仅是代码仓库）。

- **2.1 数据模型与存储布局**
  - Workspace 实体、命名、生命周期状态；按 D1 落地状态目录/SQLite/Host 注册库；锁与备份边界；旧单仓库状态迁移为 default Workspace。
  - 依赖：11.1、D1 评审。
- **2.2 Runtime 拆分**
  - 全局 Host：进程管理、模型连接、Web 服务、监控运维、Source 插件宿主、全局调度入口。
  - 每 Workspace CoreRuntime：Store/Engine/Effects/Passes/Sessions/Executor/Assessor/Outbox/Health/设置作用域。
  - 生命周期：创建、加载、暂停、归档、删除、恢复；崩溃后恢复顺序明确。
  - 依赖：2.1、D2 评审。
- **2.3 配置、Source 与执行环境作用域**
  - Settings/Prompts/Policy/允许名单/Source 实例/KV/Effect 队列/Health 命名空间按 Workspace 隔离。
  - `executionRoot`、worker shim、账号探测、目录与凭据按 Workspace 绑定。
  - 依赖：2.2、5.4 接口。
- **2.4 管理 API 与面板**
  - API/路由带 Workspace 作用域与鉴权；面板支持 Workspace 创建、切换、归档；聚合所有 Workspace 的待人工事项，详情视图隔离。
  - 依赖：2.2、2.3。
- **2.5 Workspace 生命周期与迁移**
  - 导入/导出、单 Workspace 备份恢复（11.3）、暂停、归档、删除、恢复；旧状态迁移前检查/后校验/回滚。
  - 依赖：2.1–2.4、11.2。
- **2.6 全局与 Workspace 配额接口**
  - 为 8.3 提供挂点，保证全局并发限制与 Workspace 配额可组合。
  - 依赖：2.2。
- **总验收**：两 Workspace 数据/Policy/凭据/队列/配额/上下文互不泄漏；旧单仓库状态无损迁移；默认禁止跨 Workspace 上下文与授权泄漏。

### #3 自然语言需求入口（Chat Intake）

**目标**：用户在普通对话中澄清需求，确认后自动创建 GitHub Issue 或 Trigger，后续走正常授权与执行流程。

- **3.1 最小版（单 Workspace）**
  - 独立 intake 对话入口（prompt/skill/工具），不伪装主 Session；澄清 → 结构化总结 → 显式确认 → 用允许名单账号 `gh issue create`（正文含 `@bot`）或生成 Trigger。
  - 幂等防重复创建；保留审计；不绕过 Policy / 允许名单。
  - 依赖：#13、4.1、5.1、5.2。
- **3.2 产品化入口**
  - 新增 Web/Chat SourceKind 或面板 intake API；确认状态机、去重、对话历史保存与隐私边界、目标 Workspace/仓库选择。
  - 依赖：2.4、5.4、3.1。
- **3.3 非 GitHub 领域入口**
  - 按领域 Workspace/模板生成对应 Source 事件或工单。
  - 依赖：3.2、10.2。
- **总验收**：普通对话可完成需求澄清并自动创建 Issue/Trigger；后续正常产生主 Session 路由、Ticket、Worker 与 PR；不绕过 Policy，不重复创建任务。

### #4 GitHub 连接、权限与通知可靠性

**目标**：真实网络环境下可靠完成 clone/fetch/push/PR；Setup 可诊断权限与连通性；通知/API 有健康状态。

- **4.1 Setup 权限与模式诊断**
  - 检测 token scopes（`notifications`、`repo`、`workflow`）与 push 权限；缺失时面板明确提示 `gh-agent auth refresh -h github.com -s notifications` 等指引。
  - 明确记录当前是 notifications 模式还是 observe-all，并提示噪音/配额影响。
  - 验收：缺 scope 时 Setup/面板给出可操作诊断。
- **4.2 网络韧性与受控配置**
  - `Commands`/git/gh 操作超时、错误分类、有限重试、指数退避、幂等键；网络异常快速失败并可诊断。
  - 代理/DNS/`http.curloptResolve` 等配置作用域明确（部署级/Worker 级/Workspace 级），保留 worker-gitconfig 隔离，不写全局用户配置。
  - 验收：DNS/TLS/超时不无限挂起；外部副作用不因重试重复提交。
- **4.3 GitHub Source 健康与配额**
  - rate limit 监控、ETag/since 检查、失败阈值、健康条目、观察流去重与降噪。
  - 依赖：4.1、8.1。
- **4.4 Git Data API fallback**
  - git push 不可用时通过 GitHub API 创建 commit/branch/PR，保持 commit author、branch、PR 关联、本地 worktree/远端/worktree 恢复一致，并记录审计。
  - 依赖：4.2、D9。
- **总验收**：缺 notifications scope 有明确引导且通知模式可恢复；网络故障可重试或明确失败/降级；GitHub API/通知轮询有健康与失败计数，避免 observe-all 产生过量噪音或配额消耗。

### #5 安全、凭据与权限隔离

**目标**：最小权限运行 Agent；凭据不进入模型上下文；外部内容不能改变授权或泄露敏感数据；关键行为可审计。

- **5.1 威胁模型与外部内容防护**
  - GitHub/Feishu/文档/IM 等外部输入标记为不可信；Policy/Mandate 在写操作前复核；提示词注入红队用例。
  - 验收：恶意指令不能绕过 Policy/允许名单，不能让 Agent 泄露 secret。
- **5.2 凭据卫生与审计基础**
  - 凭据仅通过 wrapper/credential proxy/临时 token 注入；禁止环境变量/文件内容进入上下文与日志；日志脱敏；高风险操作（外部写入、凭据调用、命令执行、跨 Workspace 访问）审计记录。
  - 验收：上下文/日志/报告中不出现凭据；高风险操作可查询。
- **5.3 Worker 沙箱**
  - 按 D5 落地独立 OS 用户/容器/沙箱，限制可读路径、可执行命令、网络访问、挂载目录；评估 `danger-full-access` 降级与高风险操作人工确认。
  - 依赖：D5 Spike、2.2。
  - 验收：Worker 无法读取与 Ticket/Workspace 无关的用户凭据或敏感目录。
- **5.4 Workspace 级账号权限绑定**
  - 每 Workspace/Source 绑定明确账号与权限范围，避免共享全局个人凭据；审计日志面板可查。
  - 依赖：2.3、5.2、8.1。
- **总验收**：Workspace 账号/权限/操作范围可验证；外部恶意内容无法越权；高风险操作有审计；Worker 隔离边界可测试。

### #6 Worker 工作区可见性

**目标**：Worker 目录与 Session 仍可运行、可追溯、可在面板查看，但不出现在用户 DSH 项目列表。

- **6.1 DSH 能力确认与统一内部工作区**
  - 依据 D3 结论：原生隐藏 Workspace，或共享 Workspace 下子目录 Session cwd，或上游扩展；否则统一内部执行根目录（每 Workspace 一个）并替代逐 Ticket `workspaceRegistry.create(cwd)`。
  - Worker Session 仍按 Ticket 隔离目录，可追溯、可恢复。
  - 依赖：2.1、Phase 0 Spike。
- **6.2 隐藏/归档与历史清理**
  - Ticket 结束/停止/归档后自动从可见工作区列表移除或归档注册项；提供一次性清理历史 `workspace.json` 中 Worker 条目的命令，不删除 Ticket、Session 日志、PR 或用户改动。
  - 依赖：6.1。
- **6.3 验收测试**
  - 多个 Ticket 完成后用户项目列表只出现预期的用户项目/Superagent 工作区。
  - 依赖：12.1。
- **总验收**：DSH 项目列表不被 Ticket worktree 污染；Superagent 面板仍可查看并打开 Worker Session；历史条目可清理且不影响审计与 PR。

### #7 Worker 目录、worktree 与分支生命周期清理

**目标**：Ticket 结束/失败/停止后按可配置策略归档或清理执行现场，同时保留审计、恢复能力与用户代码安全。

- **7.1 清理元数据与安全前置检查**
  - 记录 Ticket 的 worktree/repo/branch/目录及清理状态；清理前检查：无运行 Assignment、无未提交/untracked 改动（或先打包备份）、PR 状态合适、不触碰用户主仓库。
  - 明确与恢复（Recovery Note）冲突时的规则；支持 dry-run。
  - 依赖：6.1、2.1。
- **7.2 保留期与 Janitor**
  - 可配置保留期；流程：mark archived → 隐藏无活动工作区 → 删除 worktree 与目录 → 仅安全时删本地分支；支持手动归档/保留/删除、启动扫描孤儿目录、大目录压缩归档。
  - 后台任务走 Effects/Passes，幂等可观察；运行中的 Worker 绝不清理。
  - 依赖：7.1、11.1、8.1。
- **7.3 历史遗留清理**
  - 一次性清理/归档历史 Worker 目录与报告，联动 11.4 保留归档与容量指标。
  - 依赖：7.2、11.4。
- **总验收**：超保留期且已结束 Ticket 的目录/worktree/分支按策略清理，磁盘不再无限增长；清理不影响 Ticket、Session 日志、PR、审计与恢复能力；支持历史遗留清理。

### #8 资源配额、成本与可观测性

**目标**：限制并发与 token/成本预算，避免单个 Workspace/任务饿死其他任务，并让资源与运行问题在面板/告警中可见。

- **8.1 指标基础层**
  - 统一 counter/gauge/histogram，按 Workspace/Ticket/Session 维度；存储/聚合；接入 HealthBoard 与概览。
  - 供 #1、#4、#7、#9、#11、#15 复用。
- **8.2 模型用量与成本**
  - 记录每 Workspace/Ticket/Session 的 token 输入输出、模型、耗时、估算成本；预算、超额告警/暂停策略；成本归因。
- **8.3 配额与公平调度**
  - 全局 `maxWorkers` + 每 Workspace 配额/权重/优先级；有界队列、公平调度、背压；改造 `WorkerSlots` 与 Effects 调度。
  - 依赖：2.2、8.1。
- **8.4 运行指标与导出**
  - 上下文使用率、压缩次数、召回失败、重复决策、Worker 启动/完成/失败/阻塞时长、队列等待、GitHub API 使用率；面板健康展示；可选 Prometheus/OpenTelemetry 导出。
- **总验收**：可查看每个 Workspace/Ticket 的并发、token、成本、耗时和失败指标；超限有明确策略；单个 Workspace 大量任务不饿死其他 Workspace。

### #9 Watchdog 与任务级自愈

**目标**：同时监控基础设施存活与任务进展，自动检测异常并在安全范围内重试、暂停或通知人工，保留审计。

- **9.1 进展信号与异常判定**
  - 从 Session 事件、工具调用、报告、Assignment 状态提取最后进展时间、轮次/token 消耗、重复模式、范围偏离特征；区分合法长任务/后台 Job/等待人工。
  - 阈值按任务类型/Workspace 配置；先只告警/建议。
  - 依赖：8.1、4.2、执行器事件/报告现状。
- **9.2 分级干预**
  - 超时无进展 → 状态询问/提醒/暂停/重试；重复循环或越权 → 停止并记录；基础设施错误 → 退避追查。
  - 自动干预幂等、带审计、防误杀与冷却；与人工确认边界明确。
  - 依赖：9.1、5.1、8.3。
- **9.3 服务化与面板**
  - 外部 Watchdog 服务/定时 Session 或 Pass；人工可读故障报告与面板入口（在线修正提示词、暂停 Source、调整规则）；与 #7 停止/清理联动。
  - 依赖：9.2。
- **总验收**：模拟 Worker 卡死、循环、长时间无报告、网络故障时能检测并按策略告警或恢复；正常运行不被误干预；所有自动干预和恢复有记录可查。

### #10 非代码领域泛化

**目标**：电商、学习、知识管理、客服等领域可作为一等 Workspace 领域，通过配置和插件扩展接入，不默认依赖 git/PR/CI。

- **10.1 通用架构解耦**
  - 清理 `docs/007-architecture.md` 的 Source-specific dependencies：Outbox 的 Feishu 字数限制、links/cards/resources 的 GitHub/Feishu 直读、Runtime 的 `pullEndNotices`、Executor 的 PR 绑定、MasterAssessor 仓库读取、内置 skills/Setup 字段硬绑定等。
  - 定义可插拔 Executor、Artifact（交付物）、Verification（验收）、Channel 契约。
  - 依赖：D7；纯重构可提前与 Phase 1 并行。
- **10.2 Workspace 领域模板与首个 Pilot**
  - 领域模板/配置 schema：Source、Executor、Channel、技能、提示词、Policy、验收规则的继承与覆盖。
  - 至少一个非代码领域端到端示例：Source 事件 → Trigger → Eval → Ticket → Worker 执行 → 验证 → 原信道交付（如学习计划/知识管理；电商用可控 API 环境）。
  - 依赖：2.2/2.3、5.4、10.1、12.1。
- **10.3 领域安全与产品化**
  - 非代码写操作的权限、确认与幂等策略；面板与术语避免默认“仓库/PR”；第二个领域验证通用性；示例项目/文档。
  - 依赖：10.2、5.3。
- **总验收**：至少一个非代码领域 Workspace 端到端可用，不依赖 git/GitHub PR 作为唯一交付路径，Policy/权限/审计仍有效。

### #11 部署运维与数据生命周期

**目标**：提供可验证的备份/恢复、升级迁移、回滚/兼容检查、磁盘与状态健康管理。

- **11.1 迁移框架与启动/升级检查**
  - schema/版本/配置/preset/锁/端口/磁盘检查；迁移事务、失败回滚、升级前强制备份；扩展迁移测试与兼容窗口。
  - 与 #2A 的 schema 变更同步；验收：升级失败数据库保持原状且可回滚。
- **11.2 备份与恢复**
  - 自动/按需备份 `orchestrator.sqlite`（在线备份含 WAL 处理）、配置、必要 Session 元数据；恢复命令与干净 profile 校验；健康检查验证。
  - 先做单部署版；单 Workspace 备份/恢复在 11.3。
- **11.3 多 Workspace 存储迁移与导入导出**
  - 旧单仓库状态 → default Workspace 迁移前检查、后校验、失败回滚；单 Workspace 导入/导出/恢复不影响其他 Workspace。
  - 依赖：2.1–2.5、11.2。
- **11.4 保留归档与容量可观测**
  - 与 #1 checkpoint、#7 归档联动，热/冷数据分离并支持恢复；磁盘使用、数据库大小、WAL/日志、锁状态、端口、来源健康可观测并告警（接 8.1）。
  - 依赖：1.3、7.2、8.1。
- **总验收**：可从备份在干净环境恢复完整部署并验证正常；数据库/状态变更具备迁移测试与回滚/备份保护；容量与健康可观测、可告警。

### #12 测试与回归基准

**目标**：把长期运行、隔离、安全与故障场景固化为可自动执行、可比较的测试与 benchmark。

- **12.1 测试基础设施**
  - fake clock、确定性事件回放、强制小上下文窗口、故障注入（GitHub DNS/TLS 超时、API 限流、git push 失败、网络断开、模型失败/预算等待、Worker 卡死/循环）、DSH fake host/session、soak/benchmark runner、CI 门禁。
- **12.2 场景套件（随对应 Epic 交付）**
  - 上下文治理：回放、强制 compaction/checkpoint/epoch rollover、不重复决策、关键状态不丢失（#1）。
  - 多 Workspace 隔离：数据/Policy/凭据/队列/配额不泄漏；迁移与兼容（#2）。
  - 故障注入：网络/API/模型/Worker 异常（#4、#9）。
  - 生命周期与 UI：Worker 目录/workspace 隐藏与清理、internal preset 不显示、面板查看 Worker、通知去重（#6、#7、#13、#14、#15）。
  - 安全：提示词注入与红队用例、凭据不泄露（#5）。
  - 非代码领域 E2E 与可选真实 GitHub 沙箱定期运行（#10）。
- **12.3 回归门禁**
  - 一条命令运行核心回归套件；每个功能/修复附带失败复现用例；基准延迟、成功率、上下文使用、资源成本基线可比较、可追踪。
- **总验收**：核心回归套件在 CI 稳定运行并覆盖上述场景；基线结果版本化可比较。

### #13 Agent Preset 可见性与误选防护

**目标**：用户入口不显示两个内部 preset；dsh-superagent 仍可按 id 创建/恢复；已有 Session 可恢复。

- **13.1 上游方案**
  - 在 `@deepseek-ai/dsh-agent-preset` 声明与 registry/roster 协议增加内部/隐藏元数据（如 `internal: true` / `selectable: false`）；客户端选择器与管理页过滤，API/registry 保留。
  - 协调 DSH 版本升级与测试。
- **13.2 临时缓解**
  - 插件客户端扩展点过滤两个内部 id；已有文案/提示保持“仅供插件使用”。不删除 preset 行。
- **13.3 验收测试**
  - 新建 Session/设置页/preset picker 默认看不到；程序化创建与恢复成功；用户无法从普通对话误选；测试覆盖内部创建与恢复路径。
- **依赖**：无（外部依赖 DSH 上游 D4）；#14 的前置。

### #14 主 Session / Worker Session 查看入口

**目标**：面板中可查看、打开主 Session 与任意 Worker Session，不依赖 DSH 项目列表，不产生新的用户项目。

- **14.1 数据投影**
  - Ticket ↔ Worker Session（Session ID、状态、模型、最后活动、上下文/运行状态、目录、PR）；逻辑主 Session ↔ 当前 epoch 物理 Session；已归档/删除目录的 Worker 处理。
  - 依赖：6.2、1.4、8.1。
- **14.2 面板入口**
  - Ticket/Execution 页面提供 Worker Session 与稳定主 Session 入口；复用 `openMaster` / `navigation`；若打开会在侧边栏新增用户入口，则提供内嵌只读 transcript 或受控内部打开方式，默认不提升为用户项目。
  - 依赖：14.1、#13、D3。
- **14.3 权限与操作**
  - 明确普通用户可见范围与手动发送消息权限；失败/阻塞直达恢复/重试；打开操作审计（可接 5.4）。
- **总验收**：用户无需 DSH 项目列表即可找到并打开主 Session 与任意 Worker Session；查看/打开不新增用户可见 DSH 项目，不误导为普通需求入口。

### #15 通知打扰控制

**目标**：只发送需要人工决策、可验收结果或真实阻塞的信息，减少重复与无行动价值通知。

- **15.1 去重与合并（先做）**
  - 按 acknowledgement/answer/result/attention/progress 分类；合并确认/结果；避免重复进度、重复结果、无意义交叉提醒和纯 CI/review 噪音；保留失败/阻塞/提问高优先级通知。
  - 依赖：D8；可在 Phase 0 先落地单部署规则。
- **15.2 配置与信道适配**
  - 按 Source/Workspace 配置通知频率或静默策略（仅结果/仅需人工/正常/静默时段/摘要批处理）；GitHub Watch/Email/Unsubscribe 配置引导，但系统侧不依赖用户手动退订。
  - 面板集中呈现所有需人工处理事项。
  - 依赖：15.1、4.1、2.2。
- **15.3 度量与验收**
  - 通知量/重复率/人工响应时长指标（接 8.1）；GitHub 邮件噪音明显降低；正常任务不产生重复或无行动价值通知。
  - 依赖：15.2、8.1。
- **总验收**：普通任务无重复/无行动价值通知；需人工时及时触达；通知级别可按 Source/Workspace 配置；GitHub 邮件噪音明显降低。

## 9. 回归与基准测试矩阵

| 测试域 | 覆盖内容 | 主要归属 |
| --- | --- | --- |
| 领域与单元测试 | Engine/Policy/Store/Effects/Sources 现有规则不回归 | 全部切片 |
| 上下文治理 | 确定性事件回放、小上下文窗口、compaction/checkpoint/epoch rollover、重复决策 | #1 |
| 多 Workspace 隔离 | 数据/Policy/凭据/队列/配额/上下文不泄漏；旧状态迁移与回滚 | #2、#11 |
| GitHub 故障注入 | DNS/TLS 超时、API 限流、push 失败、重试/退避/幂等/降级 | #4 |
| 安全红队 | 提示词注入、凭据泄露、越权外部写入、跨 Workspace 访问 | #5 |
| Worker 生命周期/UI | 工作区隐藏与清理、preset 不可见、面板查看、通知去重 | #6、#7、#13、#14、#15 |
| Watchdog | 卡死/循环/无进展/网络故障检测与恢复、误杀防护、审计 | #9 |
| 非代码领域 E2E | Source→Ticket→Worker→验证→Channel 交付，不依赖 git/PR | #10 |
| 运维/恢复 | 备份→干净环境恢复、升级失败回滚、容量/健康检查 | #11 |
| 压力/soak | 长会话、突发 Trigger、大量 Worker Report、多 Workspace 并发 | #1、#2、#8、#12 |
| 真实 GitHub 沙箱 | 低频端到端 Issue/PR 流程与清理策略 | #12（可选定期） |

门禁规则：
- 任意切片合入前必须通过 `pnpm check`。
- 涉及对应领域的切片必须新增或更新场景测试；无失败用例不修复复杂缺陷。
- 基准阈值与结果版本化记录，阈值变更需在计划文档中说明原因。

## 10. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| DSH 上游不支持 preset 隐藏/Workspace 隐藏 | #13、#6、#14 周期延后 | Phase 0 立即协调；本地客户端过滤与统一内部工作区缓解；不删除 preset、不破坏恢复 |
| #2 Workspace 重构范围蔓延 | 阻塞主路径、引入回归 | 严格拆出 2.1/2.2 基础切片；先默认单 Workspace 兼容；每步迁移与回滚；面板/生命周期后置 |
| 存储布局决策错误导致二次迁移 | 数据迁移成本与风险 | D1/D2 评审定稿；schema 迁移框架先行；单 Workspace 导出/导入自测 |
| 上下文压缩/轮换丢失关键状态或重复决策 | 错误路由、重复接单/回复 | 权威状态与模型上下文分离；决策前数据库校验；结构化摘要；小窗口回放与 soak 测试 |
| Worker 沙箱与现有 wrapper/CLI 冲突 | Worker 无法运行或权限模型失效 | Phase 0 Spike 验证；保留 `runAsWorker`/shim 兼容层；分阶段收紧权限并保留审计 |
| 安全基础被功能开发越过 | 提示词注入/凭据泄露 | #3、#10 必须依赖 #5A/#5B 完成；写操作前 Policy/Mandate 复核；红队回归门禁 |
| 通知规则改动导致重要事项漏报 | 人工响应延迟 | 明确高优先级通知白名单（失败/阻塞/提问）；通知指标与回归测试；灰度/可配置 |
| Git 网络故障不可完全消除 | Worker prepare/交付失败 | 超时+重试+退避+可诊断输出；Git Data API fallback；健康条目与告警 |
| 测试/基准不足导致回归 | 长期运行缺陷复发 | #12A 先行；每切片带失败复现用例；CI 门禁与基线版本化 |
| 自动清理误删用户代码 | 数据丢失 | 清理前安全检查（运行中/未提交/untracked/PR 状态）；dry-run；打包备份；保留手动保护 |

## 11. 变更控制与跟踪

- **Epic 与切片跟踪**：每个切片完成后在 `BACKLOG.md` 对应条目的复选框/子任务处更新，并保留设计决策记录；`BACKLOG.md` 继续作为需求真源，本路线图作为顺序与拆分依据。
- **任务级计划**：每个切片进入实施前，按 `docs/superpowers/plans/YYYY-MM-DD-<slice>.md` 编写任务级计划，包含精确文件、接口、失败测试、验证命令与提交步骤；本文档不替代任务级计划。
- **决策记录**：D1–D9 定稿后更新第 4 节状态与结论；重大变更（范围、顺序、存储布局、安全边界）需评审并记录在对应计划或设计文档。
- **里程碑评审**：每个 Phase 准出条件满足后再进入下一 Phase；Phase 内可并行但不得跳过硬依赖。
- **兼容窗口**：每次 schema 变更记录支持迁移的最旧版本与升级前备份要求；破坏性升级必须提供回滚步骤。

## 12. 下一步

1. 评审并确认本文档的依赖顺序、切片划分与决策登记表。
2. 启动 Phase 0：
   - 启动 #13 上游协调与本地缓解；
   - 执行 #6、#5C 的 DSH 能力 Spike；
   - 完成 D1/D2 设计评审并产出 #2A 任务级计划；
   - 实施 4.1/4.2、12.1、8.1、15.1 的首批切片。
3. 每个切片完成后按第 11 节更新跟踪与文档，并在进入实现前编写任务级实施计划。
