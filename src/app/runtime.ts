/** Application composition root and lifecycle manager for dsh-superagent, in legacy single-project or project-cell mode. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-api-settings-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { chmodSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, UserError, key, reasonText, runningAssignment, ticketStage, type EngineForSettings, type OutboundMessage, type ReceiveResult, type Ticket, type Trigger }
  from '../core/index.ts'
import { allowedSender, policyVersion, settingsPolicy, type Settings as PolicySettings, type SettingsBlock } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, FeishuBot, Machine, Probe } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import { agentVariables, withoutDirectory, workerBin } from '../infra/environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage } from '../executor/dsh.ts'
import { masterSessionId, projectOfSession } from './session-ids.ts'
import { ticketCard, triggerCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, failureNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { BindingConflictError } from './entry-bindings.ts'
import { ProjectSetup, type ProjectCapabilities, type ProjectSetupResult } from './project-setup.ts'
import { isValidProjectId, type ProjectRecord } from './projects.ts'
import type { WorkerScheduler } from './worker-scheduler.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { projectOperatorId } from './operator.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, entryTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'
import { WorkspaceManager, type WorkspaceRecord } from './workspaces.ts'
import { ContextGovernor, type ContextCheckpoint, type ContextRollover, type ContextSession, type ContextSnapshot,
  type ContextSnapshotInput } from './context-governance.ts'
import { ChatIntake, type IntakeConfirmResult, type IntakeProposal, type IntakeSession } from './intake.ts'
import { createChatIntakeKind, SOURCE as CHAT_INTAKE_SOURCE } from '../sources/chat-intake.ts'
import { SecurityService } from './security.ts'
import { NotificationService } from './notifications.ts'
import { MetricsService } from './metrics.ts'
import { WatchdogService, type WatchdogFinding } from './watchdog.ts'
import { OpsService } from './ops.ts'
import { CleanupService, archiveWorkerDshSession, bootstrapGuard } from './cleanup.ts'
import { SessionViewService, type OpenSessionResult, type SessionSummary, type TranscriptView } from './session-view.ts'
import { GithubDiagnosticsService } from './github-diagnostics.ts'
import { createManualKind, manualTrigger, MANUAL_SOURCE } from '../sources/manual.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()
const CONTEXT_BUDGET_TOKENS = 16000

/** Options that turn a `Runtime` into one project's isolated cell inside a shared host. */
export interface ProjectCellOptions {
  project: ProjectRecord
  hostStateDir: string
  /** Register the legacy project HTTP routes for this cell; shared hosts leave this off and serve host/project routes.
   * HTTP registration is done only when this is true. */
  registerHttp?: boolean
  host: {
    hostStateDir: string
    scheduler: WorkerScheduler
    setup: { probe: Probe; install?: () => Promise<void> }
    ensureProjectEnvironment: (project: ProjectRecord, options?: { settings?: PolicySettings; capabilities?: ProjectCapabilities }) => Promise<void>
    /** Aligns repository and Feishu entry bindings with persisted settings and the resolved bot at cell startup. */
    syncProjectBindings?: (projectId: string, settings: PolicySettings, feishuBot: FeishuBot | undefined) => void | Promise<void>
    /** Current registry status of the project; omitted by direct callers, which fall back to `project.status`. */
    projectStatus?: () => ProjectRecord['status']
    /** Current authoritative repository from the host registry. */
    repository?: () => string | undefined
    /** Validates and reserves host-level entry bindings for a candidate project settings save before it is persisted. */
    validateSourceSave?: (projectId: string, block: SettingsBlock, current: PolicySettings, candidate: PolicySettings,
      feishuBot: FeishuBot | undefined) => void | Promise<void>
    /** Validates host-level invariants of a candidate project settings save, such as non-overlapping execution roots. */
    validateProjectSettings?: (projectId: string, block: SettingsBlock, current: PolicySettings, candidate: PolicySettings) => void | Promise<void>
    /** Clears a pending source-save reservation when validation, an account check, staleness or a no-op rejects the save. */
    settingsNotSaved?: (projectId: string, block: SettingsBlock) => void
    /** Commits reserved bindings and refreshes ingress/environment after a project settings block was persisted. */
    projectSettingsChanged?: (projectId: string, block: SettingsBlock, before: PolicySettings, after: PolicySettings) => void | Promise<void>
    /** Serializes host-level settings saves from validation through binding commit. */
    serializeSettingsSave?: <T>(work: () => Promise<T>) => Promise<T>
    /** Host-owned DSH project chat Session manager hooks (absent on legacy Runtime fixtures). */
    dshSessions?: {
      claimRequest(sessionId: string): Promise<{ messageId: string; text: string } | undefined>
      checkLease(sessionId: string): void
      runWithLease<T>(sessionId: string, work: () => T | Promise<T>, signal?: AbortSignal): Promise<T>
      ensureBrain(projectId: string): Promise<void>
    }
  }
}

/** Setup contract shared by legacy `Setup` and per-project capability setup. */
interface RuntimeSetup {
  readonly problem?: SetupProblem
  readonly feishuProblem?: SetupProblem
  readonly deployment: Deployment
  readonly commandEnvironment: Record<string, string | undefined>
  /** Resolved per-project CLI and bot capabilities after setup ran, when in project-cell mode. */
  readonly capabilities?: ProjectCapabilities
  configured(): boolean
  run(settings: PolicySettings): Promise<boolean>
  check(): void
  restart(): void
  checkAccounts(block: SettingsBlock, settings: PolicySettings): Promise<void>
  blockCommands(blocked: readonly string[]): Promise<void>
  restore(): void
  /** Resolves the Feishu bot capability for candidate settings without requiring a cell reload. */
  resolveFeishuBot?(settings: PolicySettings): Promise<FeishuBot | undefined>
}

interface ProjectCellSetupOptions {
  hostStateDir: string
  project: ProjectRecord
  probe: Probe
  machine: Machine
  reload: () => void
  /** Authoritative repository from the host registry at cell creation. */
  repository?: string
}

/**
 * Adapts per-project `ProjectSetup` capability resolution to the runtime setup contract without touching global
 * process state; account changes and setup checks schedule the cell reload callback instead of a plugin restart.
 */
class ProjectCellSetup implements RuntimeSetup {
  problem?: SetupProblem
  feishuProblem?: SetupProblem
  private readonly setup: ProjectSetup
  private result?: ProjectSetupResult
  private feishuInput?: string
  constructor(private readonly options: ProjectCellSetupOptions) {
    this.setup = new ProjectSetup({ hostStateDir: options.hostStateDir, project: options.project, probe: options.probe,
      ...(options.repository !== undefined ? { repository: options.repository } : {}) })
  }
  configured(): boolean { return this.result?.configured === true }
  get capabilities(): ProjectCapabilities | undefined { return this.result?.capabilities }
  get deployment(): Deployment {
    if (!this.result) throw new Error('dsh-superagent is waiting for setup: setup has not run')
    const { github, feishu } = this.result.capabilities
    return {
      ...this.options.machine,
      repository: github?.repository ?? this.options.repository ?? this.options.project.repository ?? '',
      github: { cli: github?.cli ?? '', login: github?.login ?? '', noreply: github?.noreply ?? '' },
      ...(feishu ? { feishu } : {}),
    }
  }
  /** Host command environment with agent git variables applied and the worker shim directory excluded from PATH. */
  get commandEnvironment(): Record<string, string | undefined> {
    return {
      ...agentVariables(this.options.hostStateDir),
      PATH: withoutDirectory(process.env.PATH ?? '', workerBin(this.options.hostStateDir)),
    }
  }
  private feishuCli(settings: PolicySettings): string {
    const entry = settings.sources.feishu
    if (!entry || entry.enabled === false) return ''
    return typeof entry.config.cli === 'string' ? entry.config.cli.trim() : ''
  }
  async run(settings: PolicySettings): Promise<boolean> {
    const result = this.result = await this.setup.run(settings)
    this.feishuInput = this.feishuCli(settings)
    this.problem = result.problem
    this.feishuProblem = result.feishuProblem
    return result.configured
  }
  async resolveFeishuBot(settings: PolicySettings): Promise<FeishuBot | undefined> {
    const cli = this.feishuCli(settings)
    if (!cli) return undefined
    if (this.feishuInput === cli && this.result?.capabilities.feishu) return this.result.capabilities.feishu
    return this.setup.resolveFeishuBot(settings)
  }
  /** Refuses a setup check while healthy, as legacy Setup does; otherwise schedules a cell reload. */
  check(): void {
    if (this.configured() && !this.feishuProblem) throw new UserError('setupComplete')
    this.options.reload()
  }
  restart(): void { this.options.reload() }
  async checkAccounts(block: SettingsBlock, settings: PolicySettings): Promise<void> {
    await this.setup.checkAccounts(block, settings)
  }
  async blockCommands(_blocked: readonly string[]): Promise<void> {
    // Project command shims come from ProjectEnvironmentStore; a cell never rewrites host shims or the process environment.
  }
  restore(): void { /* Cells never apply or restore the host process environment. */ }
}

/** Read-only workspace view for a project cell; workspaces are managed by the shared host registry. */
function cellWorkspaces(project: ProjectRecord, stateDir: string, hostStateDir: string): WorkspaceManager {
  const record: WorkspaceRecord = {
    id: project.id, name: project.name, status: project.status, stateDir,
    createdAt: project.createdAt, updatedAt: project.updatedAt,
    ...(project.archivedAt !== undefined ? { archivedAt: project.archivedAt } : {}),
    ...(project.maxWorkers !== undefined ? { maxWorkers: project.maxWorkers } : {}),
    ...(project.metadata !== undefined ? { metadata: structuredClone(project.metadata) } : {}),
  }
  const clone = () => structuredClone(record)
  const unsupported = (): never => { throw new Error('Workspaces are managed by the host project registry') }
  return {
    stateDir: hostStateDir,
    list: () => [clone()],
    get: (id: string) => id === project.id ? clone() : undefined,
    active: () => clone(),
    pathOf: (id: string) => { if (id !== project.id) throw new Error(`Unknown workspace: ${id}`); return stateDir },
    create: unsupported, update: unsupported, remove: unsupported, switch: unsupported,
    pause: unsupported, resume: unsupported, archive: unsupported, restore: unsupported,
    exportWorkspace: unsupported, importWorkspace: unsupported,
  } as unknown as WorkspaceManager
}

/**
 * Composition root of one dsh-superagent instance that connects `Store`, setup, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * In legacy no-options mode it serves the synthetic `default` project with WorkspaceManager, legacy Setup, global environment handling, and HTTP routes, keeping single-project behavior intact.
 * In project-cell mode (`options` supplied by `HostRuntime`) it owns only `<hostStateDir>/projects/<projectId>`, bypasses WorkspaceManager and global env mutation, uses `ProjectSetup` capabilities and project-scoped `OpsService`, and installs sessions/executor/effects/passes even without GitHub.
 * Also owns governance services (context budget/checkpoints/epochs, chat intake, security audit, metrics/watchdog, backup/cleanup operations, Session views), exposes a `SourceHost` object directly, locks its state directory before opening SQLite, and coordinates startup and graceful shutdown.
 */
export class Runtime implements SourceHost {
  /** Metadata of the project this runtime serves (legacy mode serves the synthetic `default` project). */
  readonly project: ProjectRecord
  readonly ctx: Context
  readonly store: Store
  readonly setup: RuntimeSetup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  /** Host-level workspace registry rooted at the plugin's configured stateDir. */
  readonly workspaces: WorkspaceManager
  /** Context snapshot/checkpoint/epoch governance for the main Session. */
  readonly contextGovernor: ContextGovernor
  /** Application-layer secret redaction, untrusted marking, and audit log. */
  readonly security: SecurityService
  /** Per-source/workspace notification policy, dedupe, quiet hours, and proxy metrics. */
  readonly notifications: NotificationService
  /** Metrics, usage/cost accounting, and quota checks. */
  readonly metrics: MetricsService
  /** Ticket progress anomaly detection and safe self-healing actions. */
  readonly watchdog: WatchdogService
  /** Backup, restore, diagnostics, and upgrade checks. */
  readonly ops: OpsService
  /** Worker directory/worktree/branch cleanup and DSH workspace guards. */
  readonly cleanup: CleanupService
  /** Session metadata projection and transcript access for the panel. */
  readonly sessionView: SessionViewService
  /** GitHub token scope, notification mode, and connection diagnostics. */
  readonly githubDiagnostics: GithubDiagnosticsService
  /** Logical Router identity that stays stable across physical Session epochs. */
  readonly logicalMasterId: string
  /** Effective runtime machine; its stateDir is the active workspace's or project's isolated state directory. */
  readonly machine: Machine
  private readonly restart: () => void
  private readonly cellMode: boolean
  private readonly options?: ProjectCellOptions
  private readonly scheduler?: WorkerScheduler
  private readonly projectStatus?: () => ProjectRecord['status']
  private reloadTimer?: ReturnType<typeof setTimeout>
  private reloadPending = false
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, inputMachine: Machine, restart: () => void, options?: ProjectCellOptions) {
    const runtime = this
    this.ctx = ctx
    this.restart = restart
    const cellOptions = options
    this.cellMode = cellOptions !== undefined
    this.options = cellOptions
    this.scheduler = cellOptions?.host.scheduler
    this.project = cellOptions
      ? structuredClone(cellOptions.project)
      : { id: 'default', name: 'Default', status: 'active', createdAt: now(), updatedAt: now() }
    let hostStateDir: string
    let workspaces: WorkspaceManager
    let machine: Machine
    if (cellOptions) {
      if (!isValidProjectId(this.project.id)) throw new Error(`Invalid project id: ${this.project.id}`)
      hostStateDir = resolve(cellOptions.hostStateDir)
      machine = { ...inputMachine, stateDir: join(hostStateDir, 'projects', this.project.id) }
      this.machine = machine
      workspaces = this.workspaces = cellWorkspaces(this.project, machine.stateDir, hostStateDir)
      this.projectStatus = cellOptions.host.projectStatus ?? (() => this.project.status)
    } else {
      // Resolve the active Superagent Workspace; its isolated stateDir holds this runtime's database and execution files.
      hostStateDir = inputMachine.stateDir
      workspaces = this.workspaces = new WorkspaceManager({ stateDir: hostStateDir })
      const activeWorkspace = workspaces.active()
      machine = activeWorkspace.stateDir === inputMachine.stateDir ? inputMachine : { ...inputMachine, stateDir: activeWorkspace.stateDir }
      this.machine = machine
    }
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    if (cellOptions) { try { chmodSync(machine.stateDir, 0o700) } catch { /* Best effort on filesystems without POSIX modes. */ } }
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const setup = this.setup = cellOptions
        ? new ProjectCellSetup({ hostStateDir, project: this.project, probe: cellOptions.host.setup.probe, machine,
          repository: cellOptions.host.repository?.() ?? this.project.repository, reload: () => { this.scheduleReload() } })
        : new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const storedMasterId = store.get(KV.runtime.masterId)
      const logicalMasterId = this.project.id === 'default'
        ? storedMasterId ?? `orchestrator-${key(machine.stateDir)}`
        : storedMasterId && projectOfSession(storedMasterId) === this.project.id
          ? storedMasterId
          : masterSessionId(this.project.id, 1, 'primary')
      store.set(KV.runtime.masterId, logicalMasterId)
      this.logicalMasterId = logicalMasterId
      const governor = this.contextGovernor = new ContextGovernor({ kv: store, logicalMasterId, budgetTokens: CONTEXT_BUDGET_TOKENS,
        ...(this.project.id === 'default' ? {} : { physicalSessionIdForEpoch: (epoch: number) => masterSessionId(this.project.id, epoch, 'primary') }) })
      const security = this.security = new SecurityService({ kv: store })
      const metrics = this.metrics = new MetricsService({ kv: store })
      const notifications = this.notifications = new NotificationService({ kv: store })
      // Record provider-reported token usage from managed DSH Sessions only; non-orchestrator user Sessions are ignored.
      const disposeUsage = ctx.on('session/event', (session, event) => {
        if (event.type !== 'assistant/message' || !event.data.usage) return
        const sessionId = String(session.id)
        if (!runtime.sessions.isManagedSession(sessionId)) return
        const ticketId = runtime.sessions.ticketForSession(sessionId)
        try {
          metrics.recordUsage({ sessionId, ...(ticketId ? { ticketId } : {}), inputTokens: event.data.usage.inputTokens,
            outputTokens: event.data.usage.outputTokens, at: now() })
        } catch { /* Usage accounting must not break Session events. */ }
      })
      if (typeof disposeUsage === 'function') this.disposers.push(disposeUsage)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      // Register built-in governance/non-code Source kinds at startup so persisted replies and policy rows resolve after restart.
      sources.register(createChatIntakeKind(store))
      sources.register(createManualKind({ kv: store }))
      for (const name of [CHAT_INTAKE_SOURCE, MANUAL_SOURCE]) {
        try { sources.healthEntries([name]).get(name)?.set({ state: 'ready', detail: `${name} ready`, at: now() }) } catch { /* best effort */ }
      }
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands,
        get masterId() { return runtime.masterId }, projectId: this.project.id,
        sessionIdForTicket: ticketId => runtime.sessions.sessionIdForTicket(ticketId),
        resolveSessionId: id => runtime.sessions.resolveSessionId(id),
        context: ctx, promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link,
        governance: { snapshot: () => runtime.snapshotContext(), session: () => runtime.contextGovernor.session(),
          checkpoints: () => runtime.contextGovernor.checkpoints(), pendingCandidates: () => runtime.contextGovernor.pendingCandidates() } }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'),
        get masterId() { return runtime.masterId }, projectId: this.project.id, projectCell: this.cellMode,
        lifetime: this.lifetime,
        closing: () => this.closing(), environment,
        tools: (agent, ticket, role) => ticket ? executorTools(this.toolHost, ticket)
          : role === 'entry' || (role === 'primary' && this.cellMode) ? entryTools(this.toolHost, agent) : mainTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, audit: event => { security.audit(event) }, requestPass: () => { this.passes.request() },
        ...(cellOptions ? {
          reloadCell: () => { this.scheduleReload() },
          validateSettings: async (block, current, candidate) => {
            if (block === 'source:github') {
              const authoritative = cellOptions.host.repository?.() ?? this.project.repository
              if (authoritative) {
                const repositoryOf = (settings: PolicySettings) =>
                  String((settings.sources.github?.config as Record<string, unknown> | undefined)?.repository ?? '').trim()
                const requested = repositoryOf(candidate)
                const stored = repositoryOf(current)
                // A project Source may repeat the registry-owned repository (new projects start with an empty field) or
                // keep its stored value, but can never switch to another repository from Source settings.
                if (requested !== stored && requested !== ''
                  && requested.toLowerCase() !== authoritative.trim().toLowerCase()) {
                  throw new UserError('repositoryReadOnly', { repository: authoritative })
                }
              }
            }
            const bot = block === 'source:feishu' ? await this.setup.resolveFeishuBot?.(candidate) : undefined
            try {
              await cellOptions.host.validateSourceSave?.(this.project.id, block, current, candidate, bot)
              await cellOptions.host.validateProjectSettings?.(this.project.id, block, current, candidate)
            } catch (error) {
              if (error instanceof BindingConflictError) {
                throw new UserError('bindingConflict', { detail: error.message.replace(/^Entry binding conflict:\s*/i, '') })
              }
              if (error instanceof Error && /overlap/i.test(error.message)) {
                throw new UserError('environmentOverlap', { detail: error.message })
              }
              throw error
            }
          },
          settingsNotSaved: block => { cellOptions.host.settingsNotSaved?.(this.project.id, block) },
          settingsSaved: (block, before, after) => cellOptions.host.projectSettingsChanged?.(this.project.id, block, before, after),
          ...(cellOptions.host.serializeSettingsSave ? { serializeSettingsSave: cellOptions.host.serializeSettingsSave } : {}),
        } : {}) })
      // In cell mode the shared host scheduler enforces the registry project and host global limits; legacy mode retains local limits.
      const maxWorkers = cellOptions ? undefined : () => {
        const base = store.settings().executor.maxWorkers
        const quota = metrics.quotaConfig()
        const workspace = workspaces.active().id
        const workspaceLimit = quota?.workspaceQuotas?.[workspace]?.maxWorkers ?? workspaces.get(workspace)?.maxWorkers
        return Math.min(base, quota?.globalMaxWorkers ?? base, workspaceLimit ?? base)
      }
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger), projectId: this.project.id,
        ...(cellOptions ? { scheduler: cellOptions.host.scheduler } : {}), ...(maxWorkers ? { maxWorkers } : {}) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(runtime.masterId, id, text, 'steer'), governor,
        candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused(),
        notification: notifications, metrics, workspace: () => workspaces.active().id,
        redact: text => security.config().redactLogs ? security.redact(text) : text })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          try { metrics.counter('domain.events', { type: event.type }) } catch { /* Observability must not break domain commands. */ }
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
          if (event.type === 'ticket.failed') {
            const ticket = store.tickets.get(event.data.ticketId)
            const trigger = ticket ? store.triggers.get(ticket.origin.triggerId) : undefined
            const notice = ticket ? failureNotice(ticket, trigger, event.data.assignmentId, event.data.summary) : undefined
            if (notice) outbox.send(notice)
          }
          if (event.type === 'ticket.ended') runtime.scheduleWorkerArchive(event.data.ticketId)
        } })
      const watchdog = this.watchdog = new WatchdogService({ store: store as never,
        requestStatus: ticketId => {
          if (runtime.engine.requestStatus(ticketId)) return true
          const sessionId = runtime.sessions.sessionIdForTicket(ticketId)
          const agent = ctx.agents.get(sessionId as SessionId)
          if (!agent || agent.status !== 'running') return false
          void sessions.prompt(sessionId, `watchdog:${ticketId}:${now()}`, 'Status check from watchdog: report current progress or blocker.', 'steer').catch(() => {})
          return true
        },
        pauseTicket: (ticketId, reason) => { try { runtime.engine.stopTicket(ticketId, reason) } catch { /* best effort */ } },
        audit: event => {
          try {
            const detail = event.detail as { action?: string; ticketId?: string } | undefined
            security.audit({ action: event.action, subject: event.subject, outcome: 'ok', detail: event.detail })
            if (event.action === 'watchdog.action.after' && detail?.action === 'notify_person') {
              sessions.notify(`watchdog:${String(event.subject ?? 'finding')}:${now()}`, { watchdog: detail },
                `Watchdog attention needed for ${String(event.subject ?? 'orchestrator')}`)
            }
          } catch { /* best effort */ }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      let lastWatchdogScan = 0
      const evaluateDue = () => {
        engine.evaluateDue()
        evals.set(evalsHealth(store))
        const at = Date.now()
        if (at - lastWatchdogScan >= 60_000) {
          lastWatchdogScan = at
          try {
            const findings = watchdog.scan()
            const snapshot = runtime.snapshotContext()
            metrics.gauge('tickets.open', store.tickets.open().length)
            metrics.gauge('watchdog.findings', findings.length)
            metrics.gauge('context.usageRatio', snapshot.usageRatio)
            if (snapshot.compactRecommended) {
              const checkpoint = runtime.contextGovernor.checkpoint(runtime.contextSnapshotInput(), 'budget-threshold')
              sessions.notify('context-compact', { checkpoint_id: checkpoint.id, snapshot: { epoch: checkpoint.snapshot.epoch,
                estimated_tokens: checkpoint.snapshot.estimatedTokens, budget_tokens: checkpoint.snapshot.budgetTokens,
                active_tickets: checkpoint.snapshot.activeTickets.length, human_constraints: checkpoint.snapshot.humanConstraints } },
                `Router context checkpoint ${checkpoint.id} reached compaction threshold`)
            }
            const digest = notifications.pendingDigest()
            if (digest.length) {
              const batch = notifications.flushDigest()
              sessions.notify('notification-digest', { digest: batch }, `Notification digest: ${batch.count} suppressed notification(s)`)
            }
            if (findings.length) security.audit({ action: 'watchdog.scan', outcome: 'ok', detail: { findings: findings.map(item => item.id) } })
          } catch { /* Watchdog and context governance must not break passes. */ }
        }
      }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime,
        // A project cell keeps local flows alive even with a blocking GitHub capability problem; only registry status gates passes.
        configured: () => cellOptions ? (this.projectStatus?.() ?? this.project.status) === 'active' : setup.configured(),
        closing: () => this.closing(),
        ...(cellOptions?.host.dshSessions ? { beforePass: () => runtime.closing() || !runtime.needsBrain()
          ? undefined : cellOptions.host.dshSessions!.ensureBrain(runtime.project.id) } : {}) })
      this.ops = new OpsService({ stateDir: cellOptions ? machine.stateDir : hostStateDir,
        databasePath: join(machine.stateDir, 'orchestrator.sqlite'), store: { db: store.db }, kv: store })
      this.cleanup = new CleanupService({ store: store as never, stateDir: machine.stateDir,
        get executionRoot() { return runtime.executionRoot() } })
      this.sessionView = new SessionViewService({ store: { tickets: store.tickets, get: store.get.bind(store) } as never,
        ctx: ctx as never, masterId: logicalMasterId, governor, projectId: this.project.id,
        resolver: {
          resolve: id => runtime.sessions.resolveSessionId(id),
          sessionIdForTicket: ticketId => runtime.sessions.sessionIdForTicket(ticketId),
          ticketForSession: id => runtime.sessions.ticketForSession(id),
          isManaged: id => runtime.sessions.isManagedSession(id),
          roleOf: id => runtime.sessions.sessionRole(id),
        } })
      this.githubDiagnostics = new GithubDiagnosticsService({ commands: () => runtime.commands, settings: () => runtime.store.settings(),
        configured: () => runtime.setup.configured(),
        get repository() { return runtime.setup.configured() ? runtime.setup.deployment.repository : undefined } })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
      const dshSessions = cellOptions?.host.dshSessions
      const checkLease = (sessionId: string): void => { if (dshSessions) dshSessions.checkLease(sessionId) }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } },
        project: {
          projectId: this.project.id,
          store,
          operatorId: () => projectOperatorId(runtime.store.settings()),
          claimRequest: sessionId => dshSessions ? dshSessions.claimRequest(sessionId) : Promise.resolve(undefined),
          submitTrigger: trigger => passes.receive(trigger),
          card: (trigger, disposition) => triggerCard(trigger, disposition),
        },
        checkLease,
        ...(dshSessions ? { runWithLease: <T>(sessionId: string, work: () => T | Promise<T>, signal?: AbortSignal) =>
          dshSessions.runWithLease(sessionId, work, signal) } : {}) }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  /** Current physical DSH Session ID of the main Session (the logical Router ID stays stable across epochs). */
  get masterId(): string { return this.contextGovernor ? this.contextGovernor.session().physicalSessionId : this.logicalMasterId }
  /** Whether the cell has queued work that needs a live brain Session before a pass runs. */
  private needsBrain(): boolean {
    return this.effects.hasPending() || this.store.threads.active().length > 0
      || this.store.tickets.open().some(ticket => ticket.undelivered.length > 0)
  }
  /** Pending outbound dsh replies currently held because their target DSH Session is unavailable/archived. */
  heldReplies(): { id: string; sessionId: string; thread: string; text: string; kind: string }[] {
    return this.store.receipts.waiting().filter(receipt => receipt.channel.source === 'dsh' && receipt.held !== undefined).map(receipt => ({
      id: receipt.id, sessionId: receipt.channel.address.sessionId ?? '', thread: receipt.channel.thread,
      text: receipt.text, kind: receipt.kind,
    }))
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  /** Builds the bounded Router context input from authoritative SQLite state. */
  contextSnapshotInput(): ContextSnapshotInput {
    const settings = this.store.settings()
    const open = this.store.tickets.open()
    const activeThreads = this.store.threads.active().filter(thread => thread.evaluating)
    const markUntrusted = this.security.config().untrustedMarking
    const humanConstraints = open.flatMap(ticket => ticket.inputs
      .flatMap(input => input.kind === 'note' && input.text
        ? [markUntrusted ? this.security.markUntrusted('ticket-note', `ticket ${ticket.id}: ${input.text}`) : `ticket ${ticket.id}: ${input.text}`]
        : []))
    return {
      openTickets: open.map(ticket => ({ id: ticket.id, title: ticket.title, stage: ticketStage(ticket).stage, updatedAt: ticket.updatedAt,
        ...ticket.attention ? { attention: ticket.attention.question } : {} })),
      pendingQuestions: open.filter(ticket => ticket.attention).map(ticket => ({ ticketId: ticket.id,
        question: ticket.attention!.question, updatedAt: ticket.updatedAt })),
      humanConstraints,
      activeCandidates: activeThreads.map(thread => ({ thread: thread.key, triggerIds: thread.evaluating!.triggerIds,
        deadline: thread.evaluating!.deadline })),
      policyVersion: policyVersion(settings),
      recentEvents: this.store.read.recentDecisions(0, 10).map(decision => ({ id: decision.id, kind: decision.kind,
        thread: decision.threadKey, at: decision.at })),
      references: [...open.map(ticket => `ticket/${ticket.id}`), ...activeThreads.map(thread => `thread/${thread.key}`)],
    }
  }
  snapshotContext(): ContextSnapshot { return this.contextGovernor.snapshot(this.contextSnapshotInput()) }
  checkpointContext(reason = 'manual'): ContextCheckpoint { return this.contextGovernor.checkpoint(this.contextSnapshotInput(), reason) }
  /** Rotates the physical main Session while preserving the logical Router identity and restores it from the current snapshot. */
  async rolloverMasterSession(nextPhysicalId?: string): Promise<ContextRollover & { session: ContextSession }> {
    if (this.cellMode) {
      throw new Error('Project cell Session rollover is managed by the brain lease handoff; use ensurePrimarySession, ensureFallback or projectSessions.handoff')
    }
    const before = this.contextGovernor.session()
    const expected = this.project.id === 'default'
      ? `${before.logicalMasterId}-e${before.epoch + 1}`
      : masterSessionId(this.project.id, before.epoch + 1, 'primary')
    if (nextPhysicalId !== undefined && nextPhysicalId !== expected) {
      throw new Error(`nextPhysicalId must be ${expected}`)
    }
    const checkpoint = this.checkpointContext('pre-rollover')
    const result = this.contextGovernor.rollover(nextPhysicalId)
    const session = this.contextGovernor.session()
    try {
      await this.sessions.ensure(session.physicalSessionId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
      const restored = this.contextGovernor.latestSnapshot() ?? checkpoint.snapshot
      await this.sessions.prompt(session.physicalSessionId, key('rollover-context', session.physicalSessionId, String(session.epoch)),
        JSON.stringify({ kind: 'router_context_restored', checkpoint_id: checkpoint.id, snapshot: { epoch: restored.epoch,
          policy_version: restored.policyVersion, active_tickets: restored.activeTickets, pending_questions: restored.pendingQuestions,
          human_constraints: restored.humanConstraints, recent_events: restored.recentEvents, references: restored.references } }), 'queue')
    } catch (error) {
      this.contextGovernor.restoreSession(before)
      throw error
    }
    try {
      const old = this.ctx.agents.get(result.from as SessionId)
      old?.cancel({ kind: 'user' }, { keepInbox: true })
      const registry = (this.ctx as unknown as { workspaceRegistry?: { archiveSession?: (id: string, options?: { stopActivity?: boolean }) => Promise<void> } }).workspaceRegistry
      if (registry?.archiveSession) await registry.archiveSession(result.from, { stopActivity: true }).catch(() => {})
    } catch { /* Best-effort retirement of the previous physical Session. */ }
    try { this.security.audit({ action: 'context.rollover', subject: session.logicalMasterId, outcome: 'ok', detail: result }) } catch { /* best effort */ }
    return { ...result, session }
  }
  private ensureChatIntakeRegistered(): void {
    if (this.sources.kind(CHAT_INTAKE_SOURCE)) return
    this.sources.register(createChatIntakeKind(this.store))
    try { this.sources.healthEntries([CHAT_INTAKE_SOURCE]).get(CHAT_INTAKE_SOURCE)?.set({ state: 'ready', detail: 'Chat Intake ready', at: now() }) } catch { /* best effort */ }
  }
  /** Creates a stateless view of the Chat Intake state with the configured operator identity. */
  intakeService(): ChatIntake {
    this.ensureChatIntakeRegistered()
    const config = this.sources.instance<{ operatorId?: string }>(CHAT_INTAKE_SOURCE)?.config
    const operatorId = typeof config?.operatorId === 'string' && config.operatorId.trim() ? config.operatorId.trim() : 'local-operator'
    return new ChatIntake({ kv: this.store, operatorId, submit: trigger => this.passes.receive(trigger) })
  }
  /** Ensures a Source policy allows `actorId`, saving a new policy revision when needed. */
  private async ensurePolicyAllowed(source: string, actorId: string): Promise<boolean> {
    const settings = this.store.settings()
    const current = settings.policy.sources[source] ?? { allowed: [], admission: {} }
    if (current.allowed.some(entry => entry.id.toLowerCase() === actorId.toLowerCase())) return true
    const policy = { ...settings.policy, sources: { ...settings.policy.sources, [source]: { ...current,
      allowed: [...current.allowed, { id: actorId }] } } }
    await this.settings.save('policy', policy, this.store.blockRevision('policy'), 'panel')
    return true
  }
  /** Configures the Chat Intake operator, registers its Source kind, and optionally allows that operator in Policy. */
  async configureIntake(input: { operatorId?: string; allowOperator?: boolean }): Promise<{ operatorId: string; allowed: boolean }> {
    this.ensureChatIntakeRegistered()
    const current = this.sources.instance<{ operatorId?: string }>(CHAT_INTAKE_SOURCE)?.config
    const operatorId = (input.operatorId?.trim() || (typeof current?.operatorId === 'string' ? current.operatorId : '') || 'local-operator')
    await this.settings.save(`source:${CHAT_INTAKE_SOURCE}`, { enabled: true, config: { ...(current ?? {}), operatorId } },
      this.store.blockRevision(`source:${CHAT_INTAKE_SOURCE}`), 'panel')
    if (input.allowOperator === true) await this.ensurePolicyAllowed(CHAT_INTAKE_SOURCE, operatorId)
    const allowed = this.store.settings().policy.sources[CHAT_INTAKE_SOURCE]?.allowed
      .some(entry => entry.id.toLowerCase() === operatorId.toLowerCase()) === true
    try { this.security.audit({ action: 'intake.configure', subject: operatorId, outcome: 'ok', detail: { allowed } }) } catch { /* best effort */ }
    return { operatorId, allowed }
  }
  private ensureManualRegistered(): void {
    if (this.sources.kind(MANUAL_SOURCE)) return
    this.sources.register(createManualKind({ kv: this.store }))
    try { this.sources.healthEntries([MANUAL_SOURCE]).get(MANUAL_SOURCE)?.set({ state: 'ready', detail: 'Manual source ready', at: now() }) } catch { /* best effort */ }
  }
  /** Configures a manual/non-code domain operator and optionally adds the actor to the manual Source allow list. */
  async configureManual(input: { actorId: string; allowActor?: boolean }): Promise<{ actorId: string; allowed: boolean }> {
    this.ensureManualRegistered()
    const actorId = input.actorId.trim()
    if (!actorId) throw new Error('actorId must not be empty')
    const configured = () => this.store.settings().policy.sources[MANUAL_SOURCE]?.allowed
      .some(entry => entry.id.toLowerCase() === actorId.toLowerCase()) === true
    const allowed = input.allowActor === true ? await this.ensurePolicyAllowed(MANUAL_SOURCE, actorId) : configured()
    try { this.security.audit({ action: 'manual.configure', subject: actorId, outcome: 'ok', detail: { allowed } }) } catch { /* best effort */ }
    return { actorId, allowed }
  }
  /** Submits a manual/non-code domain request as a human Trigger through the normal Policy and Engine path. */
  async submitManual(input: { text: string; actorId: string; thread?: string; workspace?: string; url?: string; allowActor?: boolean }):
    Promise<{ triggerId: string; result: ReceiveResult }> {
    this.ensureManualRegistered()
    if (input.allowActor === true) await this.configureManual({ actorId: input.actorId, allowActor: true })
    const trigger = manualTrigger({ text: input.text, actorId: input.actorId, ...(input.thread ? { thread: input.thread } : {}),
      ...(input.workspace ? { workspace: input.workspace } : {}), ...(input.url ? { url: input.url } : {}) })
    const result = this.passes.receive(trigger)
    try { this.security.audit({ action: 'manual.submit', subject: trigger.id, outcome: result === 'filtered' ? 'denied' : 'ok',
      detail: { actorId: input.actorId, result } }) } catch { /* best effort */ }
    return { triggerId: trigger.id, result }
  }
  /** Outbound messages stored by the manual Source channel. */
  manualMessages(): OutboundMessage[] {
    return this.store.keys('manual:outbound:').flatMap(name => { const item = this.store.get<OutboundMessage>(name); return item ? [item] : [] })
  }
  /** Outbound replies stored by the Chat Intake channel, optionally filtered to one intake session. */
  intakeOutbox(sessionId?: string): OutboundMessage[] {
    return this.store.keys('intake-outbox:').flatMap(name => {
      const item = this.store.get<OutboundMessage>(name)
      if (!item) return []
      if (sessionId && item.channel.thread !== `chat-intake:${sessionId}` && item.channel.address.sessionId !== sessionId) return []
      return [item]
    })
  }
  /** Switches the active Superagent Workspace and schedules a plugin restart so its isolated state is loaded. */
  switchWorkspace(id: string): { workspace: WorkspaceRecord; restarting: true } {
    const workspace = this.workspaces.switch(id)
    try { this.security.audit({ action: 'workspace.switch', subject: workspace.id, outcome: 'ok' }) } catch { /* best effort */ }
    setTimeout(this.restart, 0)
    return { workspace, restarting: true }
  }
  /** Applies a workspace lifecycle action, restarting when the active workspace is paused or archived. */
  workspaceAction(id: string, action: 'pause' | 'resume' | 'archive' | 'restore'):
    { workspace: WorkspaceRecord; restarting: boolean } {
    const wasActive = this.workspaces.active().id === id
    const workspace = action === 'pause' ? this.workspaces.pause(id) : action === 'resume' ? this.workspaces.resume(id)
      : action === 'archive' ? this.workspaces.archive(id) : this.workspaces.restore(id)
    const restarting = wasActive && (action === 'archive' || action === 'pause')
    if (restarting) setTimeout(this.restart, 0)
    try { this.security.audit({ action: `workspace.${action}`, subject: id, outcome: 'ok' }) } catch { /* best effort */ }
    return { workspace, restarting }
  }
  /** Archives an ended ticket's worker Session after executor stop has settled, retrying briefly while it is active. */
  private scheduleWorkerArchive(ticketId: string): void {
    const sessionId = this.sessions.sessionIdForTicket(ticketId)
    const attempt = async (remaining: number): Promise<void> => {
      const agent = this.ctx.agents.get(sessionId as SessionId)
      if (agent && agent.status !== 'idle' && remaining > 0) {
        await new Promise<void>(resolve => { const timer = setTimeout(resolve, 50); timer.unref?.() })
        return attempt(remaining - 1)
      }
      await archiveWorkerDshSession(this.ctx as never, sessionId).catch(() => {})
    }
    queueMicrotask(() => { void attempt(5).catch(() => {}) })
  }
  /**
   * Whether this cell still has active work that must prevent hibernate/unload: any managed Agent not idle (master,
   * worker or entry Session), pending/running effects, an open Ticket with a running Assignment, or active/queued
   * scheduler leases for this project.
   */
  hasActiveWork(): boolean {
    const agents = this.ctx.agents as unknown as { get(id: string): Agent | undefined; list?: () => Agent[]; values?: () => Iterable<Agent> }
    if (agents.list) {
      for (const agent of agents.list()) {
        if (agent.status !== 'idle' && this.isManagedRuntimeSession(String(agent.id))) return true
      }
    } else if (agents.values) {
      for (const agent of agents.values()) {
        if (agent.status !== 'idle' && this.isManagedRuntimeSession(String(agent.id))) return true
      }
    } else {
      for (const id of this.sessions.knownSessionIds()) {
        const agent = agents.get(id)
        if (agent && agent.status !== 'idle') return true
      }
    }
    if (this.effects.hasPending()) return true
    if (this.store.tickets.open().some(ticket => runningAssignment(ticket) !== undefined)) return true
    if (this.scheduler && (this.scheduler.active(this.project.id) > 0 || this.scheduler.queued(this.project.id) > 0)) return true
    return false
  }
  /** Whether an agent belongs to this runtime's master/logical Sessions or persisted managed Session roles. */
  private isManagedRuntimeSession(sessionId: string): boolean {
    return sessionId === this.masterId || sessionId === this.logicalMasterId || this.sessions.isManagedSession(sessionId)
  }
  /** Effective execution directory root for Worker directories and DSH workspace guards. */
  executionRoot(): string { return this.store.settings().executor.directory || join(this.machine.stateDir, 'work') }
  /** Archives/removes DSH Workspace registrations for Worker directories via the DSH API. */
  async cleanupWorkerWorkspaces(dryRun: boolean): Promise<string[]> {
    const list = await bootstrapGuard(this.ctx as never, this.executionRoot(), { dryRun, projectId: this.project.id,
      isWorkerSession: sessionId => this.sessions.sessionRole(sessionId) === 'worker' })
    try { this.security.audit({ action: 'cleanup.workerWorkspaces', outcome: 'ok', detail: { dryRun, ids: list } }) } catch { /* best effort */ }
    return list
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean {
    if (this.cellMode) return (this.projectStatus?.() ?? this.project.status) !== 'active' || this.store.settings().paused
    return !this.setup.configured() || this.store.settings().paused
  }
  /** Coalesces cell-mode reload requests into one deferred callback so account saves never tear down a cell twice. */
  private scheduleReload(): void {
    if (this.reloadPending || this.closingFlag) return
    this.reloadPending = true
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined
      this.reloadPending = false
      if (!this.closingFlag) this.restart()
    }, 0)
  }
  private async initialize(): Promise<void> {
    const cellOptions = this.options
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI; cells opt in explicitly.
    if (!cellOptions || cellOptions.registerHttp === true) this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    const configured = await this.setup.run(this.store.settings())
    if (cellOptions) {
      const settings = this.store.settings()
      await cellOptions.host.ensureProjectEnvironment(this.project, {
        settings,
        ...(this.setup.capabilities ? { capabilities: this.setup.capabilities } : {}),
      })
      await cellOptions.host.syncProjectBindings?.(this.project.id, settings, this.setup.capabilities?.feishu)
    }
    if (!configured && !cellOptions) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    // Reconcile candidate admission slots left by a crash; pending assessment effects re-admit themselves.
    for (const evalId of this.contextGovernor.pendingCandidates()) this.contextGovernor.releaseCandidate(evalId)
    if (!this.cellMode) {
      await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    } else {
      // Project cells keep their visible primary/fallback Sessions lazy: adopt already-live persisted Sessions only, and
      // let ensurePrimarySession or ensureBrain create the first physical brain when needed.
      const state = this.store.get<{ primary?: string; fallback?: string; entries?: string[]; roles?: Record<string, string> }>(KV.dsh.sessions)
      const live = new Set([state?.primary, state?.fallback, ...(state?.entries ?? []), ...Object.keys(state?.roles ?? {})])
      for (const id of live) {
        if (!id) continue
        const agent = this.ctx.agents.get(id as SessionId)
        if (agent) await this.sessions.adopt(agent)
      }
    }
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    void bootstrapGuard(this.ctx as never, this.executionRoot(), { projectId: this.project.id }).catch(() => { /* startup guard is best effort */ })
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    if (configured) this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
    else this.runtimeHealth.set({ state: 'paused', detail: this.setup.problem?.detail ?? 'Waiting for the deployment check', at: now() })
  }
  /** Returns the management HTTP host surface backed by this runtime's services and current state. */
  httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, ready, sourceLinks,
      get masterId() { return runtime.masterId },
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      projectId: runtime.project.id,
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.modelController.catalog(),
      workspaces: this.workspaces, contextGovernor: this.contextGovernor, security: this.security, notifications: this.notifications,
      metrics: this.metrics, watchdog: this.watchdog, ops: this.ops, cleanup: this.cleanup, sessionView: this.sessionView,
      githubDiagnostics: this.githubDiagnostics,
      contextSnapshotInput: () => runtime.contextSnapshotInput(), snapshotContext: () => runtime.snapshotContext(),
      checkpointContext: reason => runtime.checkpointContext(reason), rolloverMasterSession: next => runtime.rolloverMasterSession(next),
      heldReplies: () => runtime.heldReplies(),
      intakeService: () => runtime.intakeService(), intakeOutbox: sessionId => runtime.intakeOutbox(sessionId),
      configureIntake: input => runtime.configureIntake(input),
      configureManual: input => runtime.configureManual(input), submitManual: input => runtime.submitManual(input),
      manualMessages: () => runtime.manualMessages(), switchWorkspace: id => runtime.switchWorkspace(id),
      workspaceAction: (id, action) => runtime.workspaceAction(id, action), cleanupWorkerWorkspaces: dryRun => runtime.cleanupWorkerWorkspaces(dryRun) }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true
    if (this.reloadTimer) { clearTimeout(this.reloadTimer); this.reloadTimer = undefined }
    this.reloadPending = false
    const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.assessor.stop()
      const ids = new Set([this.masterId, ...this.sessions.knownSessionIds(),
        ...this.store.tickets.list().map(ticket => this.sessions.sessionIdForTicket(ticket.id))])
      const agents = [...ids].map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
