/** Shared multi-project host runtime: registry, host configuration, project cells, scheduler, and host environment. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import { join, resolve } from 'node:path'
import { HealthBoard } from '../infra/health.ts'
import { SettingsSchema } from '../policy.ts'
import type { SetupProblem } from '../setup.ts'
import { workerProbe, type Machine, type Probe } from '../deployment.ts'
import { HostConfigStore } from './host-config.ts'
import { migrateLegacyProjects } from './project-migration.ts'
import { ProjectEnvironmentStore } from './project-env.ts'
import { ProjectRegistry, type ProjectRecord } from './projects.ts'
import { installHostEnvironment } from './project-setup.ts'
import { Runtime, type ProjectCellOptions } from './runtime.ts'
import { WorkerScheduler } from './worker-scheduler.ts'
import type { SourceHost, SourceContext } from '../sources/host.ts'
import type { SourceKind } from '../sources/kind.ts'
import { SourceRegistry } from '../sources/registry.ts'

/**
 * Host-level composition root shared by every project. Its `ready` promise migrates legacy state before constructing the
 * project registry and host configuration, installs the shared worker dispatcher and process environment once, and loads
 * the legacy/default project when present. It lazily creates one isolated `Runtime` cell per project, keeps cells error-
 * isolated on load/unload, gates paused projects, delegates project lifecycle actions to the registry, and exposes a
 * temporary host-level `SourceHost` facade until shared source ingress owns routing.
 */
export class HostRuntime extends Service implements SourceHost {
  readonly ready: Promise<void>
  /** Loaded project cells keyed by project id. */
  readonly cells: Map<string, Runtime>
  /** Shared worker-slot scheduler reading host and project limits from the live stores. */
  readonly scheduler: WorkerScheduler
  /** Temporary host-level source registry accepting plugin registrations even before any cell exists. */
  readonly sources: SourceRegistry
  private readonly machine: Machine
  private readonly restart: () => void
  private readonly hostStopped = new AbortController()
  private readonly loading = new Map<string, Promise<Runtime>>()
  private readonly reloading = new Map<string, Promise<Runtime | undefined>>()
  private readonly hostKinds = new Map<string, SourceKind>()
  private readonly cellKindDisposers = new Map<string, Map<string, () => void>>()
  private registryStore?: ProjectRegistry
  private hostConfigStore?: HostConfigStore
  private environments?: ProjectEnvironmentStore
  private probe?: Probe
  private restoreEnvironment?: () => void
  private installPromise?: Promise<void>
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

  /** Setup problem of the loaded legacy/default cell, if any. */
  get setupProblem(): SetupProblem | undefined { return this.cells.get('default')?.setupProblem }
  /** Feishu setup problem of the loaded legacy/default cell, if any. */
  get feishuProblem(): SetupProblem | undefined { return this.cells.get('default')?.feishuProblem }

  private async initialize(): Promise<void> {
    const stateDir = resolve(this.machine.stateDir)
    // Migration must finish before the registry is constructed; a failure rejects ready instead of starting empty.
    await migrateLegacyProjects({ stateDir })
    this.registryStore = new ProjectRegistry({ stateDir, onChange: () => { this.scheduler.refresh() } })
    this.hostConfigStore = new HostConfigStore({ stateDir, onChange: () => { this.scheduler.refresh() } })
    this.environments = new ProjectEnvironmentStore({ hostStateDir: stateDir })
    await this.ensureHostEnvironment()
    this.initialized = true
    const legacy = this.registryStore.get('default')
    if (legacy && legacy.status !== 'archived') {
      try {
        await this.cellFor(legacy)
      } catch (error) {
        this.ctx.logger.warn('dsh-superagent could not load the default project cell: %s', String(error))
      }
    }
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

  private async loadCell(project: ProjectRecord): Promise<Runtime> {
    const registry = this.registryStore
    if (!registry) throw new Error('HostRuntime is not ready')
    if (this.closing) throw new Error('HostRuntime is stopping')
    const probe = this.probe
    if (!probe) throw new Error('Host environment is not installed')
    const hostStateDir = registry.stateDir
    const cellOptions: ProjectCellOptions = {
      project,
      hostStateDir,
      registerHttp: false,
      host: {
        hostStateDir,
        scheduler: this.scheduler,
        setup: { probe, install: () => this.ensureHostEnvironment() },
        ensureProjectEnvironment: target => this.ensureProjectEnvironment(target),
        projectStatus: () => this.registryStore?.get(project.id)?.status ?? 'archived',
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
      const current = this.registryStore?.get(project.id)
      if (!current || current.status === 'archived') throw new Error(`Project is archived: ${project.id}`)
      if (this.closing) throw new Error('HostRuntime is stopping')
      this.cells.set(project.id, cell)
      this.scheduler.refresh()
      return cell
    } catch (error) {
      if (cell) {
        if (this.cells.get(project.id) === cell) this.cells.delete(project.id)
        await cell.stop().catch(() => { /* Best effort cleanup of a partial cell. */ })
        this.disposeCellKinds(project.id)
      }
      throw error
    }
  }

  private async ensureProjectEnvironment(project: ProjectRecord): Promise<void> {
    const environments = this.environments
    if (!environments) throw new Error('HostRuntime is not ready')
    if (environments.list().some(item => item.projectId === project.id)) return
    await environments.write({
      projectId: project.id,
      ...(project.rootPath !== undefined ? { rootPath: project.rootPath } : {}),
      executionRoot: join(environments.hostStateDir, 'projects', project.id, 'work'),
    })
  }

  /** Stops and removes a project's cell while preserving its database for a later load. */
  async unloadCell(projectId: string): Promise<void> {
    const inFlight = this.loading.get(projectId)
    if (inFlight) await inFlight.catch(() => { /* A concurrent load may fail while unloading. */ })
    const cell = this.cells.get(projectId)
    if (!cell) return
    this.cells.delete(projectId)
    try {
      await cell.stop()
    } finally {
      this.disposeCellKinds(projectId)
      this.scheduler.refresh()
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
      await this.unloadCell(projectId)
      return undefined
    }
    await this.unloadCell(projectId)
    if (this.closing) return undefined
    return this.ensureCell(projectId)
  }

  /** Applies a project lifecycle action; pause keeps the cell loaded under its pause gate, archive unloads and drops its env entry. */
  async projectAction(projectId: string, action: 'pause' | 'resume' | 'archive' | 'restore'): Promise<ProjectRecord> {
    if (!this.initialized) await this.ready
    const registry = this.registryStore
    if (!registry) throw new Error('HostRuntime is not ready')
    const record = registry.action(projectId, action)
    if (action === 'archive') {
      try {
        await this.unloadCell(projectId)
      } finally {
        if (this.environments) await this.environments.remove(projectId)
        this.scheduler.refresh()
      }
      return record
    }
    const cell = this.cells.get(projectId)
    if (cell) {
      cell.project.status = record.status
      cell.project.updatedAt = record.updatedAt
      if (record.archivedAt !== undefined) cell.project.archivedAt = record.archivedAt
      else delete cell.project.archivedAt
    }
    if (action === 'resume') cell?.passes.request()
    this.scheduler.refresh()
    return record
  }

  /** Temporary legacy SourceHost facade: delegates to the loaded default/legacy cell or fails clearly. */
  context(kind: { kind: string; health: readonly string[] }): SourceContext {
    const cell = this.cells.get('default')
    if (!cell) {
      throw new Error(`No default project cell is loaded; SourceHost.context(${kind.kind}) is unavailable until shared source ingress is configured`)
    }
    return cell.context(kind)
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
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not register source kind %s in project %s: %s', kind.kind, cell.project.id, String(error))
    }
  }

  private detachKind(projectId: string, kindId: string): void {
    const disposers = this.cellKindDisposers.get(projectId)
    const dispose = disposers?.get(kindId)
    if (!dispose) return
    disposers?.delete(kindId)
    try { dispose() } catch { /* Best effort when a cell's source kind is already gone. */ }
  }

  private disposeCellKinds(projectId: string): void {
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
      await Promise.allSettled([...this.cells.keys()].map(projectId => this.unloadCell(projectId)))
      await Promise.allSettled([...this.reloading.values()].map(reload => reload.catch(() => undefined)))
    } finally {
      const restore = this.restoreEnvironment
      this.restoreEnvironment = undefined
      try { restore?.() } catch (error) { this.ctx.logger.warn('dsh-superagent could not restore the host environment: %s', String(error)) }
    }
  }
}
