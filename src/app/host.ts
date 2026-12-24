/** Shared multi-project host runtime: registry, host configuration, project cells, scheduler, and host environment. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync, statSync, statfsSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { HealthBoard } from '../infra/health.ts'
import { agentVariables, withoutDirectory, workerBin } from '../infra/environment.ts'
import { OperatorIdSchema, SettingsSchema, type Settings } from '../policy.ts'
import type { SetupProblem } from '../setup.ts'
import { resolveFeishuCapability, workerProbe, type FeishuBot, type Machine, type Probe } from '../deployment.ts'
import { KV } from '../kv.ts'
import { EntryBindingStore, type EntryBindingInput } from './entry-bindings.ts'
import { HostConfigStore } from './host-config.ts'
import { DEFAULT_OPERATOR_ID, projectOperatorId, withDshOperator } from './operator.ts'
import { OpsService, type BackupRecord, type DiagnosticCheck, type DiskStatus, type RestoreResult } from './ops.ts'
import { migrateLegacyProjects } from './project-migration.ts'
import { ProjectEnvironmentStore } from './project-env.ts'
import { ProjectRegistry, type ProjectCreateInput, type ProjectPatch, type ProjectRecord } from './projects.ts'
import { installHostEnvironment, type ProjectCapabilities } from './project-setup.ts'
import { ProjectSessionManager } from './dsh-sessions.ts'
import { Runtime, type ProjectCellOptions } from './runtime.ts'
import { redactSecrets, redactValue, SecurityService } from './security.ts'
import { repairLegacyDshSessions } from './session-repair.ts'
import { Store } from './store.ts'
import { WorkerScheduler } from './worker-scheduler.ts'
import type { Health, SourceHost, SourceContext, SourceHostIngressProject } from '../sources/host.ts'
import type { SourceKind } from '../sources/kind.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { createDshKind, SOURCE as DSH_SOURCE } from '../sources/dsh.ts'
import { feishuKind } from '../sources/feishu.ts'
import { feishuBotKey } from '../sources/feishu-router.ts'

const HOST_STATE_FILES = ['projects.json', 'host-config.json', 'entry-bindings.json']

/**
 * Host-level composition root shared by every project. Its `ready` promise migrates legacy state before constructing the
 * project registry and host configuration, installs the shared worker dispatcher and process environment once, bootstraps
 * project operator/environment wiring, and loads the legacy/default project when present. It lazily creates one isolated
 * `Runtime` cell per project, keeps cells error-isolated on load/unload, gates paused projects, delegates project
 * lifecycle actions to the registry, provides redacted aggregated health/metrics/diagnostics and version 2 host
 * backup/verification/isolated restore, and exposes a temporary host-level `SourceHost` facade until shared source ingress
 * owns routing.
 */
export class HostRuntime extends Service implements SourceHost {
  readonly ready: Promise<void>
  /** Loaded project cells keyed by project id. */
  readonly cells: Map<string, Runtime>
  /** Shared worker-slot scheduler reading host and project limits from the live stores. */
  readonly scheduler: WorkerScheduler
  /** Temporary host-level source registry accepting plugin registrations even before any cell exists. */
  readonly sources: SourceRegistry
  /** Host-owned DSH project chat Session and fenced brain lease manager. */
  readonly projectSessions: ProjectSessionManager
  private readonly machine: Machine
  private readonly restart: () => void
  private readonly hostStopped = new AbortController()
  private readonly loading = new Map<string, Promise<Runtime>>()
  /** In-flight cell stops by project id; concurrent loads wait for the old cell to release its state lock first. */
  private readonly unloading = new Map<string, Promise<void>>()
  private readonly reloading = new Map<string, Promise<Runtime | undefined>>()
  private readonly hostKinds = new Map<string, SourceKind>()
  private readonly cellKindDisposers = new Map<string, Map<string, () => void>>()
  private readonly projectChangedListeners = new Set<() => void>()
  private readonly projectFeishuBots = new Map<string, FeishuBot | undefined>()
  private readonly pendingSourceSaves = new Map<string, { bindings: EntryBindingInput[]; bot: FeishuBot | undefined }>()
  private readonly cellContexts = new Map<string, { cell: Runtime; kinds: Map<string, SourceContext> }>()
  /**
   * Project cells explicitly unloaded/hibernated. Feishu ingress keeps them unloaded until a routed event wakes them;
   * pull-based GitHub ingress reloads a hibernated project whose GitHub Source is enabled so polling continues.
   */
  private readonly hibernated = new Set<string>()
  private settingsSaveQueue: Promise<void> = Promise.resolve()
  private readonly disposeAgentCreated: () => void
  private readonly disposeSessionCreated: () => void
  private registryStore?: ProjectRegistry
  private hostConfigStore?: HostConfigStore
  private bindingsStore?: EntryBindingStore
  private environments?: ProjectEnvironmentStore
  private hostOps?: OpsService
  private probe?: Probe
  private restoreEnvironment?: () => void
  private installPromise?: Promise<void>
  private readonly bootstrapPromises = new Map<string, Promise<void>>()
  private readonly bootstrapCompleted = new Set<string>()
  private readonly projectCapabilities = new Map<string, ProjectCapabilities | undefined>()
  private initialized = false
  private closing = false
  private stopping?: Promise<void>

  constructor(ctx: Context, machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    this.machine = machine
    this.restart = restart
    this.cells = new Map()
    const emptySettings = SettingsSchema.parse({})
    this.scheduler = new WorkerScheduler({
      globalMaxWorkers: () => this.hostConfigStore?.get().globalMaxWorkers ?? Number.POSITIVE_INFINITY,
      projectLimit: projectId => this.registryStore?.get(projectId)?.maxWorkers,
      projectWeight: projectId => this.registryStore?.get(projectId)?.weight,
    })
    this.sources = new SourceRegistry(() => emptySettings, new HealthBoard(), kind => {
      this.hostKinds.set(kind.kind, kind)
      for (const cell of this.cells.values()) this.attachKind(cell, kind as unknown as SourceKind)
      return () => {
        this.hostKinds.delete(kind.kind)
        for (const cell of this.cells.values()) this.detachKind(cell.project.id, kind.kind)
      }
    })
    this.projectSessions = new ProjectSessionManager({ context: ctx, host: this })
    this.sources.register(createDshKind({ deliver: (sessionId, message) => this.projectSessions.deliverToSession(sessionId, message) }))
    this.reportDshReady(this.sources)
    // Host-level DSH listeners stay active while cells hibernate/unload and lazily load/decorate the owning cell first.
    this.disposeAgentCreated = ctx.on('agent/created', async ({ agent }) => { await this.adoptAgent(agent); return undefined })
    this.disposeSessionCreated = ctx.on('session/created', session => this.loadSessionCell(session))
    this.ready = this.initialize()
  }

  /** The host project registry; available after `ready` resolves. */
  get registry(): ProjectRegistry {
    if (!this.registryStore) throw new Error('HostRuntime is not ready')
    return this.registryStore
  }

  /** The host-wide configuration store; available after `ready` resolves. */
  get hostConfig(): HostConfigStore {
    if (!this.hostConfigStore) throw new Error('HostRuntime is not ready')
    return this.hostConfigStore
  }

  /** Host-level machine configuration shared by project cells, before any project state directory is applied. */
  get hostMachine(): Machine { return this.machine }

  /** Host command environment with agent git variables applied and the worker shim directory excluded from PATH. */
  commandEnvironment(): Record<string, string | undefined> {
    const hostStateDir = this.environments?.hostStateDir ?? this.registryStore?.stateDir ?? resolve(this.machine.stateDir)
    return {
      ...agentVariables(hostStateDir),
      PATH: withoutDirectory(process.env.PATH ?? '', workerBin(hostStateDir)),
    }
  }

  /** Setup problem of the loaded legacy/default cell, if any. */
  get setupProblem(): SetupProblem | undefined { return this.cells.get('default')?.setupProblem }
  /** Feishu setup problem of the loaded legacy/default cell, if any. */
  get feishuProblem(): SetupProblem | undefined { return this.cells.get('default')?.feishuProblem }

  /** Host-level atomic entry bindings; available after `ready` resolves. */
  get entryBindings(): EntryBindingStore {
    if (!this.bindingsStore) throw new Error('HostRuntime is not ready')
    return this.bindingsStore
  }

  private async initialize(): Promise<void> {
    const stateDir = resolve(this.machine.stateDir)
    // Older builds appended DSH chat replies outside a turn/step; repair those stored logs before DSH UI or resume reads them.
    await repairLegacyDshSessions(this.ctx, join(stateDir, 'backups'))
      .catch(error => { this.ctx.logger.warn('dsh-superagent legacy DSH session repair failed: %s', String(error)) })
    // Migration must finish before the registry is constructed; a failure rejects ready instead of starting empty.
    await migrateLegacyProjects({ stateDir })
    this.registryStore = new ProjectRegistry({ stateDir, onChange: () => { this.registryChanged() } })
    this.hostConfigStore = new HostConfigStore({ stateDir, onChange: () => { this.scheduler.refresh() } })
    this.environments = new ProjectEnvironmentStore({ hostStateDir: stateDir })
    this.bindingsStore = new EntryBindingStore({ stateDir, onChange: () => { this.notifyProjectsChanged() } })
    this.hostOps = new OpsService({ stateDir, stateFiles: HOST_STATE_FILES })
    await this.reconcileArchivedEnvironments()
    this.reconcileRegistryBindings()
    await this.ensureHostEnvironment()
    const registered = this.registryStore.list()
    const ids = new Set(registered.map(project => project.id))
    for (const id of [...this.bootstrapCompleted]) if (!ids.has(id)) this.bootstrapCompleted.delete(id)
    await Promise.allSettled(registered.filter(project => project.status !== 'archived').map(project =>
      this.ensureProjectBootstrap(project).catch(error => {
        this.ctx.logger.warn('dsh-superagent could not bootstrap project %s: %s', project.id, String(error))
      })))
    this.initialized = true
    const legacy = this.registryStore.get('default')
    if (legacy && legacy.status !== 'archived') {
      try {
        await this.cellFor(legacy)
      } catch (error) {
        this.ctx.logger.warn('dsh-superagent could not load the default project cell: %s', String(error))
      }
    }
    this.notifyProjectsChanged()
  }

  /** Refreshes shared capacity, updates bindings and reloads cells whose registry repository changed. */
  private registryChanged(): void {
    this.scheduler.refresh()
    for (const cell of this.cells.values()) {
      const status = this.registryStore?.get(cell.project.id)?.status
      if (status === 'active') cell.executor.resumeWaiters()
      else cell.executor.cancelWaiters()
    }
    const registry = this.registryStore
    try { this.reconcileRegistryBindings() } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not reconcile entry bindings: %s', String(error))
    }
    if (registry) {
      const ids = new Set(registry.list().map(project => project.id))
      for (const id of [...this.bootstrapCompleted]) if (!ids.has(id)) this.bootstrapCompleted.delete(id)
      for (const project of registry.list()) {
        if (project.status === 'archived') continue
        if (this.bootstrapCompleted.has(project.id) || this.bootstrapPromises.has(project.id)) {
          const environment = this.environments?.list().find(item => item.projectId === project.id)
          if (environment && environment.rootPath !== project.rootPath) {
            void this.syncProjectEnvironment(project.id).catch(error => {
              this.ctx.logger.warn('dsh-superagent could not refresh the environment for project %s: %s', project.id, String(error))
            })
          }
          continue
        }
        void this.ensureProjectBootstrap(project).catch(error => {
          this.ctx.logger.warn('dsh-superagent could not bootstrap project %s: %s', project.id, String(error))
        })
      }
      for (const cell of [...this.cells.values()]) {
        const record = registry.get(cell.project.id)
        if (record && record.status !== 'archived' && record.repository !== cell.project.repository) {
          void this.reloadCell(cell.project.id).catch(error => {
            this.ctx.logger.warn('dsh-superagent could not reload project %s after a repository change: %s', cell.project.id, String(error))
          })
        }
      }
    }
    this.notifyProjectsChanged()
  }

  /** Removes environment, dispatcher index and gitconfig traces left by archived projects at startup. */
  private async reconcileArchivedEnvironments(): Promise<void> {
    const registry = this.registryStore, environments = this.environments
    if (!registry || !environments) return
    for (const project of registry.list()) {
      if (project.status !== 'archived') continue
      try { await environments.remove(project.id) } catch (error) {
        this.ctx.logger.warn('dsh-superagent could not remove the environment for archived project %s: %s', project.id, String(error))
      }
    }
  }

  /** Ensures the project database exists and has explicit operator identity, DSH allowlist, and environment wiring; coalesces concurrent runs. */
  private ensureProjectBootstrap(project: ProjectRecord, options: { ignoreCell?: boolean } = {}): Promise<void> {
    const existing = this.bootstrapPromises.get(project.id)
    if (existing) return existing
    const run = this.performProjectBootstrap(project, options.ignoreCell === true)
    this.bootstrapPromises.set(project.id, run)
    const cleanup = (): void => { if (this.bootstrapPromises.get(project.id) === run) this.bootstrapPromises.delete(project.id) }
    run.then(() => {
      this.bootstrapCompleted.add(project.id)
      cleanup()
    }, cleanup)
    return run
  }

  private async performProjectBootstrap(project: ProjectRecord, ignoreCell: boolean = false): Promise<void> {
    const registry = this.registryStore
    if (!registry) throw new Error('HostRuntime is not ready')
    const current = registry.get(project.id)
    if (!current) return
    const stateDir = registry.stateDirOf(project.id)
    const cell = ignoreCell ? undefined : this.cells.get(project.id)
    let settings: Settings
    let changed = false
    if (cell) {
      const result = this.bootstrapOperatorSettings(cell.store, current.id)
      settings = result.settings
      changed = result.changed
    } else {
      const store = new Store(join(stateDir, 'orchestrator.sqlite'))
      try {
        const result = this.bootstrapOperatorSettings(store, current.id)
        settings = result.settings
        changed = result.changed
      } finally {
        store.close()
      }
    }
    try { this.reconcileRegistryBindings() } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not reconcile entry bindings for project %s: %s', current.id, String(error))
    }
    if (changed || !existsSync(join(stateDir, 'env.json'))) {
      await this.ensureProjectEnvironment(current, { settings })
    }
  }

  /**
   * Writes an explicit operatorId and DSH allowlist entry once on first bootstrap with an audit event; a persisted
   * bootstrap marker makes later runs no-ops, so an operator intentionally removed from the allowlist stays removed
   * across restarts instead of being re-added.
   */
  private bootstrapOperatorSettings(store: Store, projectId: string): { settings: Settings; changed: boolean } {
    const settings = store.settings()
    const revision = store.get(KV.settings.revision)
    const raw = revision === undefined ? undefined : store.get(KV.settings.version(revision))?.settings as unknown as Record<string, unknown> | undefined
    const explicit = !!raw && typeof raw.operatorId === 'string' && raw.operatorId.trim().length > 0
    let operatorId: string
    if (explicit) {
      operatorId = String(raw!.operatorId).trim()
    } else {
      const rawSources = raw?.sources
      const chatIntake = rawSources && typeof rawSources === 'object' && !Array.isArray(rawSources)
        ? (rawSources as Record<string, unknown>)['chat-intake'] : undefined
      const rawConfig = chatIntake && typeof chatIntake === 'object' && !Array.isArray(chatIntake)
        ? (chatIntake as Record<string, unknown>).config : undefined
      const candidate = rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)
        ? (rawConfig as Record<string, unknown>).operatorId : undefined
      const parsed = OperatorIdSchema.safeParse(candidate)
      operatorId = parsed.success ? parsed.data : (projectOperatorId(settings) || DEFAULT_OPERATOR_ID)
    }
    const security = new SecurityService({ kv: store })
    const marker = store.get(KV.project.bootstrap)
    if (marker) {
      // Bootstrap already ran: never re-add an allowlist entry removed for the same operator. Only restore a dropped
      // DSH Source instance, or sync an explicit operator identity changed outside Settings.save (e.g. seeded data).
      const operatorChanged = explicit && marker.operatorId !== operatorId
      const sourceMissing = settings.sources.dsh === undefined
      if (!operatorChanged && !sourceMissing) return { settings, changed: false }
      const sources = sourceMissing ? { ...settings.sources, dsh: { enabled: true, config: {} } } : settings.sources
      const next = operatorChanged
        ? withDshOperator(SettingsSchema.parse({ ...settings, operatorId, sources }), operatorId)
        : SettingsSchema.parse({ ...settings, operatorId, sources })
      store.atomic(() => {
        store.saveSettings(next, { source: 'internal', policyVersion: '', policyChanged: false, notified: [] })
        if (operatorChanged) {
          security.audit({ action: 'dsh.bootstrap', subject: projectId, outcome: 'ok', detail: { projectId, operatorId } })
        }
        if (operatorChanged) store.set(KV.project.bootstrap, { operatorId, at: new Date().toISOString() })
      })
      return { settings: store.settings(), changed: true }
    }
    // Projects bootstrapped or migrated by an earlier version have no marker yet; their existing audit records prove
    // bootstrap already ran, so a removed allowlist entry must not be re-added on upgrade.
    const priorBootstrap = security.events({ action: 'dsh.bootstrap' }).length > 0
      || (explicit && security.events({ action: 'project.migrate' }).length > 0)
    const sourceMissing = settings.sources.dsh === undefined
    if (priorBootstrap) {
      const next = sourceMissing
        ? SettingsSchema.parse({ ...settings, operatorId, sources: { ...settings.sources, dsh: { enabled: true, config: {} } } })
        : settings
      store.atomic(() => {
        if (sourceMissing) store.saveSettings(next, { source: 'internal', policyVersion: '', policyChanged: false, notified: [] })
        store.set(KV.project.bootstrap, { operatorId, at: new Date().toISOString() })
      })
      return { settings: store.settings(), changed: sourceMissing }
    }
    const allowed = settings.policy.sources.dsh?.allowed.some(entry => entry.id.toLowerCase() === operatorId.toLowerCase()) === true
    if (explicit && allowed && !sourceMissing) {
      store.atomic(() => { store.set(KV.project.bootstrap, { operatorId, at: new Date().toISOString() }) })
      return { settings, changed: false }
    }
    const sources = sourceMissing ? { ...settings.sources, dsh: { enabled: true, config: {} } } : settings.sources
    const next = withDshOperator(SettingsSchema.parse({ ...settings, operatorId, sources }), operatorId)
    const shouldAudit = !explicit || !allowed
    store.atomic(() => {
      store.saveSettings(next, { source: 'internal', policyVersion: '', policyChanged: false, notified: [] })
      if (shouldAudit) {
        security.audit({ action: 'dsh.bootstrap', subject: projectId, outcome: 'ok', detail: { projectId, operatorId } })
      }
      store.set(KV.project.bootstrap, { operatorId, at: new Date().toISOString() })
    })
    return { settings: store.settings(), changed: true }
  }

  /** Keeps repository bindings in sync with the authoritative registry and releases archived/missing projects. */
  private reconcileRegistryBindings(): void {
    const registry = this.registryStore, store = this.bindingsStore
    if (!registry || !store) return
    const projects = new Map(registry.list().map(project => [project.id, project]))
    const stale = new Set(store.list().filter(binding => {
      const project = projects.get(binding.projectId)
      return !project || project.status === 'archived'
    }).map(binding => binding.projectId))
    for (const projectId of stale) {
      store.releaseProject(projectId)
      this.projectFeishuBots.delete(projectId)
    }
    for (const project of registry.list()) {
      if (project.status === 'archived') continue
      const existing = store.list().filter(binding => binding.projectId === project.id)
      const current = existing.find(binding => binding.kind === 'github-repo')?.key
      const desired = project.repository?.trim().toLowerCase()
      if (current === desired) continue
      const preserved: EntryBindingInput[] = existing.filter(binding => binding.kind !== 'github-repo')
        .map(binding => ({ kind: binding.kind, key: binding.key }))
      const next: EntryBindingInput[] = desired ? [...preserved, { kind: 'github-repo', key: desired }] : preserved
      try { store.claim(project.id, next) } catch (error) {
        this.ctx.logger.warn('dsh-superagent could not sync repository binding for project %s: %s', project.id, String(error))
      }
    }
  }

  /** Resolves the project owning a Session cwd from its canonical root, environment roots, or project state directory. */
  private projectForCwd(cwd: string): ProjectRecord | undefined {
    const matched = this.registryStore?.matchRoot(cwd)
    if (matched) return matched
    const environment = this.environments?.resolveByCwd(cwd)
    if (environment) return this.registryStore?.get(environment.projectId)
    return this.projectForStateDir(cwd)
  }

  /** Maps a primary/master Session's `<hostStateDir>/projects/<projectId>` cwd prefix back to its project. */
  private projectForStateDir(cwd: string): ProjectRecord | undefined {
    const registry = this.registryStore
    if (!registry) return undefined
    const canonical = (path: string): string => {
      try { return realpathSync(path) } catch { return resolve(path) }
    }
    const candidate = canonical(cwd)
    for (const project of registry.list()) {
      const dir = canonical(registry.stateDirOf(project.id))
      if (candidate === dir || candidate.startsWith(`${dir}${sep}`)) return project
    }
    return undefined
  }

  /** Reads a Session or Agent's recorded working directory. */
  private sessionCwd(value: { session?: { header?: { cwd?: unknown } }; header?: { cwd?: unknown } }): string | undefined {
    const cwd = value.session?.header?.cwd ?? value.header?.cwd
    return typeof cwd === 'string' && cwd ? cwd : undefined
  }

  /** Lazily loads the owning project cell and decorates an existing DSH agent before its turn starts. */
  private async adoptAgent(agent: Agent): Promise<void> {
    if (this.closing) return
    const cwd = this.sessionCwd(agent as unknown as { session?: { header?: { cwd?: unknown } } })
    if (!cwd) return
    if (!this.initialized) await this.ready.catch(() => undefined)
    if (!this.initialized || this.closing) return
    const project = this.projectForCwd(cwd)
    if (!project || project.status === 'archived') return
    // DSH dispatches agent/created serially and awaits every listener. During cell load/unload, awaiting the in-flight
    // transition here would deadlock (initialization or teardown can be waiting on this same Session creation).
    if (this.loading.has(project.id) || this.unloading.has(project.id)) {
      this.adoptAfterSettled(agent, project.id)
      return
    }
    try {
      const cell = await this.ensureCell(project.id)
      if (this.closing) return
      this.applySessionBinding(cell, agent.id, cwd)
      await cell.sessions.adopt(agent)
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not adopt Session %s for project %s: %s', agent.id, project.id, String(error))
    }
  }

  /** Schedules adoption without blocking serial agent/created while a cell load/unload settles, skipping hibernated cells. */
  private adoptAfterSettled(agent: Agent, projectId: string): void {
    const attempt = (): void => {
      if (this.closing) return
      const pending = this.loading.get(projectId) ?? this.unloading.get(projectId)
      if (pending) {
        void pending.then(() => { queueMicrotask(attempt) }, () => { queueMicrotask(attempt) })
        return
      }
      const project = this.registryStore?.get(projectId)
      if (!project || project.status === 'archived') return
      if (!this.cells.has(projectId) && this.hibernated.has(projectId)) return
      void this.adoptAgent(agent)
    }
    queueMicrotask(attempt)
  }

  /** Loads and decorates the owning cell when an existing DSH Session is opened or announced. */
  private async loadSessionCell(session: Session): Promise<void> {
    if (this.closing) return
    const cwd = this.sessionCwd(session)
    if (!cwd) return
    try {
      await this.ready
      if (!this.initialized || this.closing) return
      const project = this.projectForCwd(cwd)
      if (!project || project.status === 'archived') return
      const cell = await this.ensureCell(project.id)
      if (this.closing) return
      this.applySessionBinding(cell, String(session.id), cwd)
      const agent = this.ctx.agents.get(session.id)
      if (agent) await cell.sessions.adopt(agent)
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not load the cell for Session %s: %s', String(session.id), String(error))
    }
  }

  /** Applies the manager's persisted/resolved Session role to a cell before it decorates the Session. */
  private applySessionBinding(cell: Runtime, sessionId: string, cwd: string): void {
    try {
      const binding = this.projectSessions.bindSession(sessionId, cwd)
      const role = binding?.role ?? this.projectSessions.sessionRole(sessionId)
      if (role) cell.sessions.setSessionRole(sessionId, role)
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not bind DSH Session %s: %s', sessionId, String(error))
    }
  }

  /** Opens or creates a project's visible chat-only primary Session in its root Workspace and replays held replies. */
  ensurePrimarySession(projectId: string): Promise<{ sessionId: string; created: boolean }> {
    return this.projectSessions.ensurePrimary(projectId)
  }

  /** Creates or restores the hidden router-preset brain in the project state directory and leases the brain to it. */
  ensureFallback(projectId: string): Promise<string> {
    return this.projectSessions.ensureFallback(projectId)
  }

  private async ensureHostEnvironment(): Promise<void> {
    if (this.restoreEnvironment) return
    this.installPromise ??= this.installHostEnvironment()
    await this.installPromise
  }

  private async installHostEnvironment(): Promise<void> {
    const registry = this.registryStore
    if (!registry) throw new Error('HostRuntime is not ready')
    const installed = await installHostEnvironment({ hostStateDir: registry.stateDir, machine: this.machine })
    this.restoreEnvironment = installed.restore
    this.probe ??= workerProbe(this.ctx.subprocess, registry.stateDir, registry.stateDir, this.hostStopped.signal)
  }

  /** Reflects readiness and the legacy/default cell without throwing before `ready` resolves. */
  configured(): boolean {
    if (!this.initialized) return false
    const cell = this.cells.get('default')
    if (cell) return cell.configured()
    const legacy = this.registryStore?.get('default')
    if (legacy && legacy.status !== 'archived') return false
    return true
  }

  /** Returns the loaded cell for `projectId`, if any. */
  cell(projectId: string): Runtime | undefined { return this.cells.get(projectId) }

  /** Loads and returns the project's cell, refusing archived projects and coalescing concurrent loads. */
  async ensureCell(projectId: string): Promise<Runtime> {
    if (!this.initialized) await this.ready
    const registry = this.registryStore
    if (!registry) throw new Error('HostRuntime is not ready')
    const pendingReload = this.reloading.get(projectId)
    if (pendingReload) {
      await pendingReload.catch(() => undefined)
      const replaced = this.cells.get(projectId)
      if (replaced) return replaced
    }
    const existing = this.cells.get(projectId)
    if (existing) return existing
    const project = registry.get(projectId)
    if (!project) throw new Error(`Unknown project: ${projectId}`)
    if (project.status === 'archived') throw new Error(`Project is archived: ${projectId}`)
    return this.cellFor(project)
  }

  private async cellFor(project: ProjectRecord): Promise<Runtime> {
    const existing = this.cells.get(project.id)
    if (existing) return existing
    const inFlight = this.loading.get(project.id)
    if (inFlight) return inFlight
    const load = this.loadCell(project)
    this.loading.set(project.id, load)
    try {
      return await load
    } finally {
      if (this.loading.get(project.id) === load) this.loading.delete(project.id)
    }
  }

  private async loadCell(project: ProjectRecord, replacing?: Runtime): Promise<Runtime> {
    const registry = this.registryStore
    if (!registry) throw new Error('HostRuntime is not ready')
    if (this.closing) throw new Error('HostRuntime is stopping')
    const pendingUnload = this.unloading.get(project.id)
    if (pendingUnload) await pendingUnload.catch(() => { /* The replacement cell can still try to load. */ })
    if (this.closing) throw new Error('HostRuntime is stopping')
    const probe = this.probe
    if (!probe) throw new Error('Host environment is not installed')
    const pendingBootstrap = this.bootstrapPromises.get(project.id)
    if (pendingBootstrap) await pendingBootstrap
    // A bootstrap scheduled at creation may have finished before the cell starts; re-check persisted settings now.
    const refreshed = registry.get(project.id)
    if (refreshed && refreshed.status !== 'archived') await this.ensureProjectBootstrap(refreshed, { ignoreCell: replacing !== undefined })
    project = refreshed ?? project
    const hostStateDir = registry.stateDir
    const cellOptions: ProjectCellOptions = {
      project,
      hostStateDir,
      registerHttp: false,
      host: {
        hostStateDir,
        scheduler: this.scheduler,
        setup: { probe, install: () => this.ensureHostEnvironment() },
        ensureProjectEnvironment: (target, options) => this.ensureProjectEnvironment(target, options),
        syncProjectBindings: (projectId, settings, bot) => { this.syncProjectBindings(projectId, settings, bot) },
        projectStatus: () => this.registryStore?.get(project.id)?.status ?? 'archived',
        repository: () => this.registryStore?.get(project.id)?.repository ?? project.repository,
        validateSourceSave: async (projectId, block, current, candidate, bot) => {
          this.validateSourceSave(projectId, block, current, candidate, bot)
        },
        validateProjectSettings: (projectId, block, _current, candidate) => {
          if (block !== 'executor') return
          const registry = this.registryStore
          if (!registry) return
          this.validateProjectPaths(projectId, {
            executionRoot: candidate.executor.directory || join(registry.stateDirOf(projectId), 'work'),
          })
        },
        settingsNotSaved: (projectId, block) => {
          this.pendingSourceSaves.delete(this.pendingSourceKey(projectId, block))
        },
        projectSettingsChanged: (projectId, block, before, after) =>
          this.projectSettingsChanged(projectId, block, before, after),
        serializeSettingsSave: work => this.withSettingsSaveLock(work),
        dshSessions: {
          claimRequest: sessionId => this.projectSessions.claimRequest(sessionId),
          checkLease: sessionId => this.projectSessions.checkLease(sessionId),
          runWithLease: <T>(sessionId: string, work: () => T | Promise<T>, signal?: AbortSignal) =>
            this.projectSessions.runWithLease(sessionId, work, signal),
          ensureBrain: projectId => this.projectSessions.ensureBrain(projectId),
        },
      },
    }
    const machine: Machine = { ...this.machine, stateDir: registry.stateDirOf(project.id) }
    let cell: Runtime | undefined
    try {
      cell = new Runtime(this.ctx, machine, () => {
        void this.reloadCell(project.id).catch(error => {
          this.ctx.logger.warn('dsh-superagent could not reload project %s: %s', project.id, String(error))
        })
      }, cellOptions)
      for (const kind of this.hostKinds.values()) this.attachKind(cell, kind)
      await cell.ready
      this.reportDshReady(cell.sources)
      const current = this.registryStore?.get(project.id)
      if (!current || current.status === 'archived') throw new Error(`Project is archived: ${project.id}`)
      if (this.closing) throw new Error('HostRuntime is stopping')
      this.cells.set(project.id, cell)
      this.hibernated.delete(project.id)
      await this.projectSessions.migrateLegacyChat(project.id).catch(error => {
        this.ctx.logger.warn('dsh-superagent could not replace legacy project chat Session for %s: %s', project.id, String(error))
      })
      this.scheduler.refresh()
      this.notifyProjectsChanged()
      return cell
    } catch (error) {
      if (cell) {
        if (this.cells.get(project.id) === cell) this.cells.delete(project.id)
        this.cellContexts.delete(project.id)
        await cell.stop().catch(() => { /* Best effort cleanup of a partial cell. */ })
        this.disposeCellKinds(project.id)
      }
      if (replacing && this.cells.get(project.id) === replacing) this.cells.delete(project.id)
      throw error
    }
  }

  private readProjectSettings(projectId: string): Settings {
    const cell = this.cells.get(projectId)
    if (cell) return cell.store.settings()
    const registry = this.registryStore
    if (!registry) return SettingsSchema.parse({})
    const database = join(registry.stateDirOf(projectId), 'orchestrator.sqlite')
    if (!existsSync(database)) return SettingsSchema.parse({})
    let store: Store | undefined
    try {
      store = new Store(database)
      return store.settings()
    } catch {
      return SettingsSchema.parse({})
    } finally {
      try { store?.close() } catch { /* ignore */ }
    }
  }

  private async ensureProjectEnvironment(project: ProjectRecord,
    options: { settings?: Settings; capabilities?: ProjectCapabilities } = {}): Promise<void> {
    const environments = this.environments
    if (!environments) throw new Error('HostRuntime is not ready')
    const registry = this.registryStore
    if (!registry) throw new Error('HostRuntime is not ready')
    const settings = options.settings ?? this.cells.get(project.id)?.store.settings() ?? this.readProjectSettings(project.id)
    if (options.capabilities !== undefined) this.projectCapabilities.set(project.id, options.capabilities)
    const capabilities = options.capabilities ?? this.projectCapabilities.get(project.id)
    const projectStateDir = registry.stateDirOf(project.id)
    const feishuEntry = settings.sources.feishu
    const configuredFeishuCli = feishuEntry && feishuEntry.enabled !== false && typeof feishuEntry.config.cli === 'string'
      ? feishuEntry.config.cli.trim() : ''
    const feishuCli = capabilities?.feishu?.cli ?? (configuredFeishuCli || undefined)
    await environments.write({
      projectId: project.id,
      ...(project.rootPath !== undefined ? { rootPath: project.rootPath } : {}),
      executionRoot: settings.executor.directory || join(projectStateDir, 'work'),
      ...(capabilities?.github?.cli ? { githubCli: capabilities.github.cli } : {}),
      ...(capabilities?.github?.login ? { githubLogin: capabilities.github.login } : {}),
      ...(feishuCli ? { feishuCli } : {}),
      blockedCommands: settings.executor.blockedCommands,
      gitConfigPath: join(environments.hostStateDir, 'projects', project.id, 'gitconfig'),
      workerBinDir: join(environments.hostStateDir, 'worker-bin'),
      managedCheckout: join(environments.hostStateDir, 'projects', project.id, 'repo'),
    })
  }

  /** Keeps repository and Feishu entry bindings aligned with a project's persisted settings and resolved bot. */
  private syncProjectBindings(projectId: string, settings: Settings, bot: FeishuBot | undefined): void {
    const record = this.registryStore?.get(projectId)
    if (!record || record.status === 'archived') return
    const existing = this.entryBindings.list().filter(binding => binding.projectId === projectId)
    if (!bot) {
      const desired = record.repository?.trim().toLowerCase()
      const preserved = existing.filter(binding => binding.kind !== 'github-repo')
        .map(binding => ({ kind: binding.kind, key: binding.key }))
      const next: EntryBindingInput[] = desired ? [...preserved, { kind: 'github-repo', key: desired }] : preserved
      const keyOf = (binding: EntryBindingInput): string => `${binding.kind}\0${binding.key}`
      const currentKeys = existing.map(keyOf).sort()
      const nextKeys = next.map(keyOf).sort()
      const same = currentKeys.length === nextKeys.length && currentKeys.every((key, index) => key === nextKeys[index])
      if (!same) this.entryBindings.claim(projectId, next)
      return
    }
    const bindings = this.bindingsForSourceState(projectId, settings, bot)
    this.entryBindings.validate(projectId, bindings)
    const keyOf = (binding: EntryBindingInput): string => `${binding.kind}\0${binding.key}`
    const currentKeys = existing.map(keyOf).sort()
    const nextKeys = bindings.map(keyOf).sort()
    if (currentKeys.length === nextKeys.length && currentKeys.every((key, index) => key === nextKeys[index])) return
    this.entryBindings.claim(projectId, bindings)
  }

  /**
   * Stops and removes a project's cell while preserving its database for a later load.
   * Refuses while the cell has active turns, pending effects, active tickets or scheduler leases; internal forced
   * teardown (archive and host stop) uses `forceUnloadCell`.
   */
  async unloadCell(projectId: string, options: { keepCell?: boolean } = {}): Promise<void> {
    const loaded = this.cells.has(projectId)
    // Mark before stopping so an agent/created emitted during teardown does not wake the hibernated cell after unload.
    if (loaded && !options.keepCell && !this.cells.get(projectId)?.hasActiveWork()) this.hibernated.add(projectId)
    try {
      await this.unloadCellInternal(projectId, false, options.keepCell === true)
    } catch (error) {
      if (loaded && !options.keepCell) this.hibernated.delete(projectId)
      throw error
    }
  }

  /** Stops and removes a project's cell regardless of active work, for reload, archive and host shutdown. */
  private async forceUnloadCell(projectId: string): Promise<void> {
    const cell = this.cells.get(projectId)
    if (cell && !cell.hasActiveWork()) {
      await this.unloadCell(projectId)
      return
    }
    await this.unloadCellInternal(projectId, true)
  }

  private async unloadCellInternal(projectId: string, force: boolean, keepCell: boolean = false): Promise<void> {
    for (;;) {
      const inFlight = this.loading.get(projectId)
      if (inFlight) { await inFlight.catch(() => { /* A concurrent load may fail while unloading. */ }); continue }
      const pending = this.unloading.get(projectId)
      if (pending) { await pending.catch(() => { /* Wait for the earlier stop to release its state lock. */ }); continue }
      const cell = this.cells.get(projectId)
      if (!cell) return
      if (!force && cell.hasActiveWork()) throw new Error(`Cannot unload project ${projectId}: active work remains`)
      if (!keepCell) this.cells.delete(projectId)
      this.cellContexts.delete(projectId)
      cell.executor.cancelWaiters()
      const unload = (async () => {
        try {
          await cell.stop()
        } finally {
          this.disposeCellKinds(projectId)
          this.scheduler.refresh()
        }
      })()
      this.unloading.set(projectId, unload)
      try { await unload } finally { if (this.unloading.get(projectId) === unload) this.unloading.delete(projectId) }
      return
    }
  }

  /** Reloads one project cell from disk, coalescing concurrent reload requests. */
  reloadCell(projectId: string): Promise<Runtime | undefined> {
    const concurrent = this.reloading.get(projectId)
    if (concurrent) return concurrent
    const run = this.performReload(projectId).finally(() => {
      if (this.reloading.get(projectId) === run) this.reloading.delete(projectId)
    })
    this.reloading.set(projectId, run)
    return run
  }

  private async performReload(projectId: string): Promise<Runtime | undefined> {
    if (!this.initialized) await this.ready.catch(() => undefined)
    if (this.closing) return undefined
    const project = this.registryStore?.get(projectId)
    if (!project || project.status === 'archived') {
      await this.forceUnloadCell(projectId)
      return undefined
    }
    const existing = this.cells.get(projectId)
    if (existing) {
      // Keep the old cell addressable while stopping and building its replacement so callers never observe an empty gap.
      if (existing.hasActiveWork()) await this.unloadCellInternal(projectId, true, true)
      else await this.unloadCell(projectId, { keepCell: true })
    } else {
      await this.forceUnloadCell(projectId)
    }
    if (this.closing) {
      if (existing && this.cells.get(projectId) === existing) {
        this.cells.delete(projectId)
        this.cellContexts.delete(projectId)
        this.scheduler.refresh()
      }
      return undefined
    }
    const current = this.registryStore?.get(projectId)
    if (!current || current.status === 'archived') {
      if (existing && this.cells.get(projectId) === existing) {
        this.cells.delete(projectId)
        this.cellContexts.delete(projectId)
        this.disposeCellKinds(projectId)
        this.scheduler.refresh()
      } else {
        await this.forceUnloadCell(projectId)
      }
      return undefined
    }
    return this.loadCell(current, existing)
  }

  /** Serializes host-level registry, binding and settings mutations on the same queue as settings saves. */
  withHostLock<T>(work: () => Promise<T>): Promise<T> {
    return this.withSettingsSaveLock(work)
  }

  /** Creates a project and bootstraps its database/environment under the host mutation lock, rolling back on failure. */
  async createProject(input: ProjectCreateInput): Promise<ProjectRecord> {
    if (!this.initialized) await this.ready
    const registry = this.registryStore
    if (!registry) throw new Error('HostRuntime is not ready')
    return this.withSettingsSaveLock(async () => {
      const created = registry.create(input)
      try {
        await this.ensureProjectBootstrap(created)
        return created
      } catch (error) {
        this.bootstrapCompleted.delete(created.id)
        this.projectCapabilities.delete(created.id)
        try { this.entryBindings.releaseProject(created.id) } catch { /* Best effort rollback. */ }
        this.projectFeishuBots.delete(created.id)
        try {
          if (registry.get(created.id)?.status !== 'archived') registry.action(created.id, 'archive')
          await this.forceUnloadCell(created.id)
          if (this.environments) await this.environments.remove(created.id)
          if (registry.get(created.id)) registry.remove(created.id)
        } catch { /* Preserve the original bootstrap failure. */ }
        throw error
      }
    })
  }

  /** Validates repository bindings for a project patch against the current host entry bindings. */
  private validateRepositoryBinding(projectId: string, repository: string | undefined): void {
    const existing = this.entryBindings.list().filter(binding => binding.projectId === projectId && binding.kind !== 'github-repo')
      .map(binding => ({ kind: binding.kind, key: binding.key }))
    const desired = repository?.trim().toLowerCase()
    const next = desired ? [...existing, { kind: 'github-repo' as const, key: desired }] : existing
    this.entryBindings.validate(projectId, next)
  }

  /** Applies a project metadata patch under the host mutation lock, validating repository and root-path conflicts first. */
  async updateProject(projectId: string, patch: ProjectPatch): Promise<ProjectRecord> {
    if (!this.initialized) await this.ready
    const registry = this.registryStore
    if (!registry) throw new Error('HostRuntime is not ready')
    const current = registry.get(projectId)
    if (!current) throw new Error(`Unknown project: ${projectId}`)
    if (current.status === 'archived') throw new Error(`Project is archived: ${projectId}`)
    const hadCell = this.cells.has(projectId)
    const repositoryChanged = 'repository' in patch && patch.repository !== current.repository
    const updated = await this.withSettingsSaveLock(async () => {
      const latest = registry.get(projectId)
      if (!latest) throw new Error(`Unknown project: ${projectId}`)
      if (latest.status === 'archived') throw new Error(`Project is archived: ${projectId}`)
      if ('repository' in patch) this.validateRepositoryBinding(projectId, patch.repository)
      if ('rootPath' in patch && patch.rootPath !== undefined) this.validateProjectPaths(projectId, { rootPath: patch.rootPath })
      const next = registry.update(projectId, patch)
      if ('rootPath' in patch) await this.syncProjectEnvironment(projectId)
      return next
    })
    if (hadCell && repositoryChanged) await this.reloadCell(projectId)
    return updated
  }

  /** Removes a paused or archived project under the host mutation lock, closing its cell and releasing bindings/env. */
  async removeProject(projectId: string): Promise<ProjectRecord> {
    if (!this.initialized) await this.ready
    const registry = this.registryStore
    if (!registry) throw new Error('HostRuntime is not ready')
    return this.withSettingsSaveLock(async () => {
      const record = registry.get(projectId)
      if (!record) throw new Error(`Unknown project: ${projectId}`)
      if (record.status === 'active') throw new Error('Only paused or archived projects can be removed')
      if (record.status !== 'archived') await this.archiveProject(projectId)
      const removed = registry.remove(projectId)
      this.bootstrapCompleted.delete(projectId)
      this.projectCapabilities.delete(projectId)
      this.hibernated.delete(projectId)
      this.notifyProjectsChanged()
      return removed
    })
  }

  /** Applies a project lifecycle action under the host mutation lock; pause keeps the cell loaded under its pause gate, archive unloads and drops its env entry. */
  async projectAction(projectId: string, action: 'pause' | 'resume' | 'archive' | 'restore'): Promise<ProjectRecord> {
    if (!this.initialized) await this.ready
    const registry = this.registryStore
    if (!registry) throw new Error('HostRuntime is not ready')
    return this.withSettingsSaveLock(() => this.projectActionUnlocked(projectId, action))
  }

  private async archiveProject(projectId: string): Promise<ProjectRecord> {
    const registry = this.registryStore
    if (!registry) throw new Error('HostRuntime is not ready')
    const record = registry.action(projectId, 'archive')
    this.bootstrapCompleted.delete(projectId)
    this.projectCapabilities.delete(projectId)
    this.hibernated.delete(projectId)
    try { this.entryBindings.releaseProject(projectId); this.projectFeishuBots.delete(projectId) } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not release entry bindings for project %s: %s', projectId, String(error))
    }
    try {
      await this.forceUnloadCell(projectId)
    } finally {
      this.hibernated.delete(projectId)
      try { if (this.environments) await this.environments.remove(projectId) } catch (error) {
        this.ctx.logger.warn('dsh-superagent could not remove the environment for project %s: %s', projectId, String(error))
      }
      this.scheduler.refresh()
      this.notifyProjectsChanged()
    }
    return record
  }

  private async projectActionUnlocked(projectId: string, action: 'pause' | 'resume' | 'archive' | 'restore'): Promise<ProjectRecord> {
    const registry = this.registryStore
    if (!registry) throw new Error('HostRuntime is not ready')
    if (action === 'restore') {
      const existing = registry.get(projectId)
      if (existing && existing.status === 'archived') {
        const settings = this.readProjectSettings(projectId)
        let bot: FeishuBot | undefined
        try { bot = await this.resolveFeishuForSettings(settings) } catch (error) {
          throw new Error(`Cannot restore project ${projectId}: Feishu bot resolution failed: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error })
        }
        const bindings = this.bindingsForSourceState(projectId, settings, bot)
        const executionRoot = settings.executor.directory || join(registry.stateDirOf(projectId), 'work')
        let restored: ProjectRecord | undefined
        try {
          this.validateProjectPaths(projectId, {
            ...(existing.rootPath !== undefined ? { rootPath: existing.rootPath } : {}),
            executionRoot,
          })
          this.entryBindings.validate(projectId, bindings)
          restored = registry.action(projectId, action)
          this.entryBindings.claim(projectId, bindings)
          this.projectFeishuBots.set(projectId, bot)
          this.bootstrapCompleted.delete(projectId)
          await this.ensureProjectBootstrap(restored)
        } catch (error) {
          // Restore must fail closed: roll the registry status back to archived and release the claimed bindings/env.
          this.bootstrapCompleted.delete(projectId)
          this.projectCapabilities.delete(projectId)
          try { this.entryBindings?.releaseProject(projectId) } catch { /* Best effort rollback. */ }
          this.projectFeishuBots.delete(projectId)
          try {
            if (registry.get(projectId)?.status !== 'archived') registry.action(projectId, 'archive')
          } catch { /* Best effort rollback to archived. */ }
          try { if (this.environments) await this.environments.remove(projectId) } catch { /* Best effort rollback. */ }
          throw new Error(`Cannot restore project ${projectId}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
        }
        this.notifyProjectsChanged()
        return restored
      }
    }
    if (action === 'archive') return this.archiveProject(projectId)
    const record = registry.action(projectId, action)
    const cell = this.cells.get(projectId)
    if (cell) {
      cell.project.status = record.status
      cell.project.updatedAt = record.updatedAt
      if (record.archivedAt !== undefined) cell.project.archivedAt = record.archivedAt
      else delete cell.project.archivedAt
      if (action === 'pause') cell.executor.cancelWaiters()
      else if (action === 'resume') { cell.executor.resumeWaiters(); cell.passes.request() }
    }
    this.scheduler.refresh()
    return record
  }

  private async resolveFeishuForSettings(settings: Settings): Promise<FeishuBot | undefined> {
    const entry = settings.sources.feishu
    if (!entry || entry.enabled === false) return undefined
    const cli = typeof entry.config.cli === 'string' ? entry.config.cli.trim() : ''
    if (!cli) return undefined
    if (!this.probe) throw new Error('Host setup probe is unavailable')
    if (!this.registryStore) throw new Error('HostRuntime is not ready')
    const hostStateDir = this.registryStore.stateDir
    const path = withoutDirectory(process.env.PATH ?? '', workerBin(hostStateDir))
    return await resolveFeishuCapability({ cli, probe: this.probe, path, exclude: workerBin(hostStateDir) })
  }

  /** Serializes project settings saves on the host so validation, persistence and binding commit form one critical section. */
  private async withSettingsSaveLock<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.settingsSaveQueue
    let release!: () => void
    this.settingsSaveQueue = new Promise<void>(resolve => { release = resolve })
    await previous.catch(() => { /* Earlier save failures do not block later saves. */ })
    try { return await work() } finally { release() }
  }

  private pendingSourceKey(projectId: string, block: string): string {
    return `${projectId}\0${block}`
  }

  /** Full binding set for one project from its registry repository, settings Feishu config, resolved bot, and preserved DSH session bindings. */
  private bindingsForSourceState(projectId: string, settings: Settings, bot: FeishuBot | undefined): EntryBindingInput[] {
    const existing = this.bindingsStore?.list().filter(binding => binding.projectId === projectId) ?? []
    const bindings: EntryBindingInput[] = existing.filter(binding => binding.kind === 'dsh-session')
      .map(binding => ({ kind: binding.kind, key: binding.key }))
    const record = this.registryStore?.get(projectId)
    if (record?.repository) bindings.push({ kind: 'github-repo', key: record.repository.trim().toLowerCase() })
    if (bot) {
      const entry = settings.sources.feishu
      if (entry && entry.enabled !== false) {
        const parsed = feishuKind.schema.safeParse(entry.config)
        if (parsed.success) {
          const botKey = feishuBotKey(bot)
          for (const chat of parsed.data.chats) bindings.push({ kind: 'feishu-chat', key: `${botKey}:${chat.chatId}` })
          if (parsed.data.otherChats === 'mentions') bindings.push({ kind: 'feishu-wildcard', key: botKey })
          if (parsed.data.directMessages) bindings.push({ kind: 'feishu-dm', key: botKey })
        }
      }
    }
    return bindings
  }

  private validateSourceSave(projectId: string, block: string, _current: Settings, candidate: Settings, bot: FeishuBot | undefined): void {
    const record = this.registryStore?.get(projectId)
    if (!record || record.status === 'archived') return
    if (block === 'source:feishu') {
      const bindings = this.bindingsForSourceState(projectId, candidate, bot)
      this.entryBindings.validate(projectId, bindings)
      this.pendingSourceSaves.set(this.pendingSourceKey(projectId, block), { bindings, bot })
    }
  }

  private async projectSettingsChanged(projectId: string, block: string, _before: Settings, after: Settings): Promise<void> {
    const record = this.registryStore?.get(projectId)
    if (block === 'operator') {
      const cell = this.cells.get(projectId)
      if (cell) {
        const marker = cell.store.get(KV.project.bootstrap)
        if (marker) {
          cell.store.atomic(() => {
            cell.store.set(KV.project.bootstrap, { ...marker, operatorId: after.operatorId, at: new Date().toISOString() })
          })
        }
      }
    }
    if (block === 'source:feishu') {
      const key = this.pendingSourceKey(projectId, block)
      const pending = this.pendingSourceSaves.get(key)
      this.pendingSourceSaves.delete(key)
      if (!record || record.status === 'archived') return
      if (!pending) throw new Error(`Missing validated Feishu binding reservation for project ${projectId}`)
      // Never swallow a post-persist claim failure: the host save lock guarantees validation saw the final pre-state.
      this.entryBindings.claim(projectId, pending.bindings)
      this.projectFeishuBots.set(projectId, pending.bot)
    } else if (!record || record.status === 'archived') {
      return
    }
    if (block === 'source:feishu' || block === 'source:github') this.notifyProjectsChanged()
    if (record) {
      try {
        await this.ensureProjectEnvironment(record, { settings: after })
      } catch (error) {
        this.ctx.logger.warn('dsh-superagent could not refresh the environment for project %s: %s', projectId, String(error))
      }
    }
  }

  /** Temporary legacy SourceHost facade: delegates to the loaded default/legacy cell or fails clearly. */
  context(kind: { kind: string; health: readonly string[] }): SourceContext {
    const cell = this.cells.get('default')
    if (!cell) {
      throw new Error(`No default project cell is loaded; SourceHost.context(${kind.kind}) is unavailable until shared source ingress is configured`)
    }
    return cell.context(kind)
  }

  /** Non-archived and archived project summaries visible to shared source ingress plugins. */
  projects(): { id: string; status: string }[] {
    return this.registryStore?.list().map(project => ({ id: project.id, status: project.status })) ?? []
  }

  /**
   * Lightweight ingress descriptors for active/paused projects: registry status, parsed stored Source configurations and
   * resolved Feishu bot metadata, read without loading project cells. Feishu ingress keeps hibernated cells unloaded
   * until a routed event; GitHub ingress reloads hibernated projects with an enabled GitHub Source to keep polling.
   */
  async ingressProjects(): Promise<SourceHostIngressProject[]> {
    if (!this.initialized) await this.ready
    const registry = this.registryStore
    if (!registry) return []
    const result: SourceHostIngressProject[] = []
    for (const project of registry.list()) {
      if (project.status !== 'active' && project.status !== 'paused') continue
      const settings = this.readProjectSettings(project.id)
      const configs: Record<string, Record<string, unknown>> = {}
      for (const [kindId, entry] of Object.entries(settings.sources)) {
        if (entry.enabled === false) continue
        const kind = this.hostKinds.get(kindId)
        if (!kind) continue
        const parsed = kind.schema.safeParse(entry.config ?? {})
        if (parsed.success) configs[kindId] = parsed.data as Record<string, unknown>
      }
      let feishuBot: FeishuBot | undefined
      if (configs.feishu) {
        const cached = this.projectFeishuBots.get(project.id)
        if (cached) feishuBot = cached
        else {
          try { feishuBot = await this.resolveFeishuForSettings(settings) } catch { feishuBot = undefined }
          if (feishuBot) this.projectFeishuBots.set(project.id, feishuBot)
        }
      } else {
        this.projectFeishuBots.delete(project.id)
      }
      const loaded = this.cells.has(project.id)
      result.push({
        id: project.id, status: project.status, loaded,
        ...(this.hibernated.has(project.id) && !loaded ? { hibernated: true } : {}),
        configs,
        ...(feishuBot ? { feishuBot } : {}),
      })
    }
    return result
  }

  /** Returns one active or paused project cell's stable SourceContext, loading the cell when needed. */
  async contextFor(projectId: string, kind: { kind: string; health: readonly string[] }): Promise<SourceContext> {
    if (!this.initialized) await this.ready
    const registry = this.registryStore
    if (!registry) throw new Error('HostRuntime is not ready')
    const project = registry.get(projectId)
    if (!project) throw new Error(`Unknown project: ${projectId}`)
    if (project.status === 'archived') throw new Error(`Project is archived: ${projectId}`)
    const cell = await this.ensureCell(projectId)
    let cached = this.cellContexts.get(projectId)
    if (!cached || cached.cell !== cell) {
      cached = { cell, kinds: new Map() }
      this.cellContexts.set(projectId, cached)
    }
    let context = cached.kinds.get(kind.kind)
    if (!context) {
      context = cell.context(kind)
      cached.kinds.set(kind.kind, context)
    }
    return context
  }

  /** Subscribes to registry, settings and binding changes; returns an unsubscriber. */
  onProjectsChanged(listener: () => void): () => void {
    this.projectChangedListeners.add(listener)
    return () => { this.projectChangedListeners.delete(listener) }
  }

  /** Registers a Source kind on the host registry and attaches it to loaded and future project cells. */
  registerKind<C extends Record<string, unknown>>(kind: SourceKind<C>): () => void {
    return this.sources.register(kind)
  }

  /** Stored default direct-message project for a resolved Feishu bot key, when configured. */
  feishuDefault(botKey: string): string | undefined {
    return this.bindingsStore?.feishuDefault(botKey)
  }

  /** Every stored Feishu direct-message default project keyed by resolved bot key. */
  feishuDefaults(): Record<string, string> {
    return this.bindingsStore?.feishuDefaults() ?? {}
  }

  /** Sets or clears the default project receiving direct messages for one resolved Feishu bot key. */
  setFeishuDefault(botKey: string, projectId: string | undefined): { botKey: string; projectId: string | null; defaults: Record<string, string> } {
    if (!this.initialized) throw new Error('HostRuntime is not ready')
    if (projectId !== undefined) {
      const record = this.registryStore?.get(projectId)
      if (!record || record.status === 'archived') throw new Error(`Unknown project or archived: ${projectId}`)
    }
    this.entryBindings.setFeishuDefault(botKey, projectId)
    return { botKey: botKey.trim(), projectId: projectId ?? null, defaults: this.feishuDefaults() }
  }

  /** Host-level and per-project diagnostics with isolated host-file and per-project checks and redacted paths/details. */
  async diagnostics(): Promise<{ checks: DiagnosticCheck[]; projects: Record<string, unknown> }> {
    if (!this.initialized) await this.ready.catch(() => undefined)
    const registry = this.registryStore
    const stateDir = registry?.stateDir ?? resolve(this.machine.stateDir)
    const checks: DiagnosticCheck[] = []
    const projects: Record<string, unknown> = {}
    try {
      const stats = statSync(stateDir)
      if (!stats.isDirectory()) checks.push({ id: 'stateDir', state: 'error', detail: `State path is not a directory: ${stateDir}` })
      else {
        accessSync(stateDir, constants.W_OK)
        checks.push({ id: 'stateDir', state: 'ok', detail: `Host state directory is writable: ${stateDir}` })
      }
    } catch (error) {
      checks.push({ id: 'stateDir', state: 'error', detail: `Host state directory is not writable: ${error instanceof Error ? error.message : String(error)}` })
    }
    if (!registry) {
      checks.push({ id: 'registry', state: 'error', detail: 'Host project registry is unavailable' })
      checks.push({ id: 'projects', state: 'error', detail: 'Project diagnostics are unavailable' })
      return redactValue({ checks, projects })
    }
    let records: ProjectRecord[] | undefined
    try {
      records = registry.list()
      checks.push({ id: 'registry', state: 'ok', detail: `Project registry readable (${records.length} projects)` })
    } catch (error) {
      checks.push({ id: 'registry', state: 'error', detail: error instanceof Error ? error.message : String(error) })
    }
    try {
      const hostConfigFile = join(stateDir, 'host-config.json')
      if (existsSync(hostConfigFile)) {
        const stats = lstatSync(hostConfigFile)
        if (stats.isSymbolicLink() || !stats.isFile()) checks.push({ id: 'hostConfig', state: 'error', detail: 'Host configuration is not a regular file' })
        else {
          JSON.parse(readFileSync(hostConfigFile, 'utf8'))
          checks.push({ id: 'hostConfig', state: 'ok', detail: 'Host configuration readable' })
        }
      } else checks.push({ id: 'hostConfig', state: 'ok', detail: 'Host configuration uses defaults' })
    } catch (error) {
      checks.push({ id: 'hostConfig', state: 'error', detail: `Host configuration is unreadable: ${error instanceof Error ? error.message : String(error)}` })
    }
    try {
      const bindingsFile = join(stateDir, 'entry-bindings.json')
      if (existsSync(bindingsFile)) {
        const stats = lstatSync(bindingsFile)
        if (stats.isSymbolicLink() || !stats.isFile()) checks.push({ id: 'entryBindings', state: 'error', detail: 'Entry bindings are not a regular file' })
        else {
          JSON.parse(readFileSync(bindingsFile, 'utf8'))
          checks.push({ id: 'entryBindings', state: 'ok', detail: 'Host entry bindings readable' })
        }
      } else checks.push({ id: 'entryBindings', state: 'ok', detail: 'No host entry bindings stored yet' })
    } catch (error) {
      checks.push({ id: 'entryBindings', state: 'error', detail: `Host entry bindings are unreadable: ${error instanceof Error ? error.message : String(error)}` })
    }
    if (!records) {
      checks.push({ id: 'projects', state: 'error', detail: 'Project diagnostics are unavailable' })
      return redactValue({ checks, projects })
    }
    let errors = 0
    for (const project of records) {
      try {
        const cell = this.cells.get(project.id)
        const projectStateDir = registry.stateDirOf(project.id)
        const projectChecks = cell
          ? cell.ops.diagnostics().checks
          : new OpsService({ stateDir: projectStateDir, databasePath: join(projectStateDir, 'orchestrator.sqlite') }).diagnostics().checks
        if (projectChecks.some(check => check.state === 'error')) errors++
        projects[project.id] = {
          id: project.id, status: project.status, loaded: cell !== undefined, stateDir: projectStateDir,
          ...(project.rootPath !== undefined ? { rootPath: project.rootPath } : {}), checks: projectChecks,
        }
      } catch (error) {
        errors++
        projects[project.id] = {
          id: project.id, status: project.status, loaded: this.cells.has(project.id),
          checks: [{ id: 'project', state: 'error', detail: error instanceof Error ? error.message : String(error) }],
        }
      }
    }
    checks.push({
      id: 'projects',
      state: errors > 0 ? 'error' : 'ok',
      detail: errors > 0 ? `${errors} of ${records.length} projects report errors` : `${records.length} projects checked`,
    })
    return redactValue({ checks, projects })
  }

  /** Runs or joins the idempotent project bootstrap (operator/DSH settings, audit, bindings and environment). */
  async bootstrapProject(projectId: string): Promise<void> {
    if (!this.initialized) await this.ready
    const project = this.registry.get(projectId)
    if (!project) throw new Error(`Unknown project: ${projectId}`)
    await this.ensureProjectBootstrap(project)
  }

  /** Validates candidate project root/execution root paths against every other stored project environment without writing state. */
  validateProjectPaths(projectId: string, options: { rootPath?: string | undefined; executionRoot?: string | undefined } = {}): void {
    const registry = this.registryStore
    if (!registry || !this.environments) throw new Error('HostRuntime is not ready')
    const record = registry.get(projectId)
    if (!record) throw new Error(`Unknown project: ${projectId}`)
    const settings = this.readProjectSettings(projectId)
    const rootPath = 'rootPath' in options ? options.rootPath : record.rootPath
    const executionRoot = options.executionRoot ?? (settings.executor.directory || join(registry.stateDirOf(projectId), 'work'))
    this.environments.validate({
      projectId,
      ...(rootPath !== undefined ? { rootPath } : {}),
      executionRoot,
      managedCheckout: join(registry.stateDir, 'projects', projectId, 'repo'),
    })
  }

  /** Writes the current project environment (root, execution root, CLIs, blocked commands, managed checkout) and refreshes the host dispatcher. */
  async syncProjectEnvironment(projectId: string): Promise<void> {
    if (!this.initialized) await this.ready
    const project = this.registry.get(projectId)
    if (!project) throw new Error(`Unknown project: ${projectId}`)
    await this.ensureProjectEnvironment(project)
  }

  /** Lists host-level backups stored under `<hostStateDir>/backups/`. */
  backups(): BackupRecord[] {
    return this.hostOps?.backups() ?? []
  }

  /** Filesystem usage snapshot for the host state directory's volume. */
  diskStatus(): DiskStatus {
    const stateDir = this.registryStore?.stateDir ?? resolve(this.machine.stateDir)
    for (const candidate of [stateDir, resolve(stateDir, '..')]) {
      try {
        const stats = statfsSync(candidate)
        const total = Number(stats.blocks) * Number(stats.bsize)
        const free = Number(stats.bavail) * Number(stats.bsize)
        if (Number.isFinite(total) && Number.isFinite(free) && total > 0) {
          const freeRatio = free / total
          return { freeBytes: free, totalBytes: total, usedRatio: Math.max(0, Math.min(1, 1 - freeRatio)), lowDisk: freeRatio * 100 < 10 }
        }
      } catch { /* Try the parent directory. */ }
    }
    return { lowDisk: false }
  }

  /** Creates a consistent host backup of host state files and every registered project database/state; returns its version 2 record. */
  async backup(label?: string): Promise<BackupRecord> {
    if (!this.initialized) await this.ready
    if (!this.hostOps) throw new Error('HostRuntime is not ready')
    const registry = this.registry
    await Promise.allSettled([...this.loading.values()])
    const projects = registry.list().map(project => {
      const cell = this.cells.get(project.id)
      const stateDir = registry.stateDirOf(project.id)
      return {
        id: project.id,
        stateDir,
        databasePath: join(stateDir, 'orchestrator.sqlite'),
        ...(cell ? { live: { exec: (sql: string) => cell.store.db.exec(sql) } } : {}),
      }
    })
    return this.hostOps.backupHost({ ...(label ? { label } : {}), projects })
  }

  /** Verifies a host backup's manifest, files, checksums and project SQLite integrity. */
  async verifyBackup(id: string): Promise<{ ok: boolean; checks: DiagnosticCheck[] }> {
    if (!this.initialized) await this.ready
    if (!this.hostOps) throw new Error('HostRuntime is not ready')
    return this.hostOps.verifyBackup(id)
  }

  /** Restores a verified host backup into `<hostStateDir>/restore/<id>/`; dry-run is explicit and creates nothing. */
  async restoreBackup(id: string, options: { dryRun?: boolean; restoreDir?: string } = {}): Promise<RestoreResult> {
    if (!this.initialized) await this.ready
    if (!this.hostOps) throw new Error('HostRuntime is not ready')
    return this.hostOps.restoreBackup(id, {
      ...(options.restoreDir !== undefined ? { restoreDir: options.restoreDir } : {}),
      dryRun: options.dryRun === true,
    })
  }

  /** Aggregated host and per-project health entries (`projects.<id>.<entry>`) with secrets redacted and env files excluded. */
  health(): Record<string, Health> {
    const at = new Date().toISOString()
    const entries: Record<string, Health> = {}
    const state = !this.initialized ? 'starting' : this.configured() ? 'ready' : 'paused'
    entries.runtime = {
      state,
      detail: state === 'ready' ? 'Host is ready' : state === 'paused' ? 'Waiting for setup' : 'Host is starting',
      at,
    }
    const registry = this.registryStore
    if (!registry) return redactValue(entries)
    for (const project of registry.list()) {
      const cell = this.cells.get(project.id)
      if (cell) {
        for (const [name, health] of Object.entries(cell.health)) entries[`projects.${project.id}.${name}`] = health
        if (!Object.keys(cell.health).length) {
          entries[`projects.${project.id}.runtime`] = { state: 'starting', detail: 'Project cell is starting', at }
        }
      } else {
        entries[`projects.${project.id}`] = {
          state: project.status === 'paused' || project.status === 'archived' ? 'paused' : 'ready',
          detail: `Project is ${project.status}; cell not loaded`,
          at,
        }
      }
    }
    return redactValue(entries)
  }

  /** Aggregated per-project metrics with `projectId` labels and a global summary, with secrets redacted. */
  metrics(): { projects: Record<string, unknown>; global: unknown } {
    const registry = this.registryStore
    const records = registry?.list() ?? []
    const projects: Record<string, unknown> = {}
    const series: Array<Record<string, unknown>> = []
    const usageRecords: unknown[] = []
    let inputTokens = 0
    let outputTokens = 0
    let requests = 0
    let durationMs = 0
    let hasCost = false
    let estimatedCost = 0
    let estimated = false
    for (const project of records) {
      const cell = this.cells.get(project.id)
      const scheduler = {
        active: this.scheduler.active(project.id), queued: this.scheduler.queued(project.id),
        ...(project.maxWorkers !== undefined ? { maxWorkers: project.maxWorkers } : {}),
        ...(project.weight !== undefined ? { weight: project.weight } : {}),
      }
      if (cell) {
        const snapshot: Record<string, unknown> = {}
        for (const [key, entry] of Object.entries(cell.metrics.snapshot())) {
          const safeKey = redactSecrets(key)
          const labeled = { ...entry, labels: { ...(entry.labels ?? {}), projectId: project.id } }
          snapshot[safeKey] = labeled
          series.push({ projectId: project.id, key: safeKey, ...labeled })
        }
        const usage = cell.metrics.usageSummary()
        inputTokens += usage.inputTokens
        outputTokens += usage.outputTokens
        requests += usage.requests
        durationMs += usage.durationMs
        if (usage.estimatedCost !== undefined) { hasCost = true; estimatedCost += usage.estimatedCost }
        if (usage.estimated) estimated = true
        usageRecords.push(...usage.records)
        projects[project.id] = {
          projectId: project.id, status: project.status, loaded: true, snapshot, usage,
          quota: cell.metrics.quotaConfig() ?? {}, health: cell.metrics.health(), scheduler,
        }
      } else {
        projects[project.id] = {
          projectId: project.id, status: project.status, loaded: false, snapshot: {},
          usage: { records: [], inputTokens: 0, outputTokens: 0, requests: 0, durationMs: 0, estimated: false },
          quota: {}, health: { state: project.status === 'active' ? 'ready' : 'paused', detail: 'Cell is not loaded',
            series: 0, points: 0, usageRecords: 0, updatedAt: new Date().toISOString() },
          scheduler,
        }
      }
    }
    const hostConfig = this.hostConfigStore?.get() ?? { version: 1 }
    const global = {
      at: new Date().toISOString(),
      projectIds: records.map(project => project.id),
      counts: {
        registered: records.length,
        loaded: this.cells.size,
        active: records.filter(project => project.status === 'active').length,
        paused: records.filter(project => project.status === 'paused').length,
        archived: records.filter(project => project.status === 'archived').length,
      },
      scheduler: {
        active: this.scheduler.active(), queued: this.scheduler.queued(),
        ...(hostConfig.globalMaxWorkers !== undefined ? { maxWorkers: hostConfig.globalMaxWorkers } : {}),
      },
      quota: hostConfig,
      usage: {
        records: usageRecords, inputTokens, outputTokens, requests, durationMs,
        ...(hasCost ? { estimatedCost } : {}), estimated,
      },
      series,
    }
    return redactValue({ projects, global })
  }

  private notifyProjectsChanged(): void {
    for (const listener of [...this.projectChangedListeners]) {
      try { listener() } catch (error) {
        this.ctx.logger.warn('dsh-superagent project change listener failed: %s', String(error))
      }
    }
  }

  /** Marks the host-owned DSH project chat Source ready; its ingress is the host's Session listeners, not a polling loop. */
  private reportDshReady(sources: SourceRegistry): void {
    try { sources.healthEntries([DSH_SOURCE]).get(DSH_SOURCE)?.set({ state: 'ready', detail: 'DSH project chat ready', at: new Date().toISOString() }) }
    catch { /* Best-effort health update. */ }
  }

  private attachKind(cell: Runtime, kind: SourceKind): void {
    if (cell.sources.kind(kind.kind)) return
    try {
      const dispose = cell.sources.register(kind as never)
      let disposers = this.cellKindDisposers.get(cell.project.id)
      if (!disposers) {
        disposers = new Map()
        this.cellKindDisposers.set(cell.project.id, disposers)
      }
      disposers.set(kind.kind, dispose)
      this.cellContexts.delete(cell.project.id)
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not register source kind %s in project %s: %s', kind.kind, cell.project.id, String(error))
    }
  }

  private detachKind(projectId: string, kindId: string): void {
    const disposers = this.cellKindDisposers.get(projectId)
    const dispose = disposers?.get(kindId)
    if (!dispose) return
    disposers?.delete(kindId)
    this.cellContexts.delete(projectId)
    try { dispose() } catch { /* Best effort when a cell's source kind is already gone. */ }
  }

  private disposeCellKinds(projectId: string): void {
    this.cellContexts.delete(projectId)
    const disposers = this.cellKindDisposers.get(projectId)
    if (!disposers) return
    this.cellKindDisposers.delete(projectId)
    for (const dispose of disposers.values()) {
      try { dispose() } catch { /* Best effort cleanup of a stopped cell. */ }
    }
  }

  /** Stops every cell, restores the host process environment, and is safe to call repeatedly or concurrently. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }

  private async shutdown(): Promise<void> {
    this.closing = true
    this.hostStopped.abort()
    try {
      await this.ready.catch(() => undefined)
      await Promise.allSettled([...this.loading.values()].map(load => load.catch(() => undefined)))
      await Promise.allSettled([...this.cells.keys()].map(projectId => this.forceUnloadCell(projectId)))
      await Promise.allSettled([...this.unloading.values()].map(unload => unload.catch(() => undefined)))
      await Promise.allSettled([...this.reloading.values()].map(reload => reload.catch(() => undefined)))
    } finally {
      try { this.disposeAgentCreated() } catch { /* Best effort listener removal. */ }
      try { this.disposeSessionCreated() } catch { /* Best effort listener removal. */ }
      this.projectSessions.dispose()
      const restore = this.restoreEnvironment
      this.restoreEnvironment = undefined
      try { restore?.() } catch (error) { this.ctx.logger.warn('dsh-superagent could not restore the host environment: %s', String(error)) }
    }
  }
}
