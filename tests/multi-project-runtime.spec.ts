/** HostRuntime and project-cell isolation, lifecycle, environment, and local-flow tests. */
import { Context } from '@deepseek-ai/cordis'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Trigger } from '../src/core/index.ts'
import { HostRuntime } from '../src/app/host.ts'
import { ProjectEnvironmentStore } from '../src/app/project-env.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SCHEMA_VERSION, Store } from '../src/app/store.ts'
import { ROUTER_PRESET, WORKER_PRESET } from '../src/app/sessions.ts'
import { workerSessionId } from '../src/app/session-ids.ts'
import { githubKind } from '../src/sources/github.ts'
import { testMachine } from './fixtures/deployment.ts'
import { startHostRuntime, startRuntime, type HostRuntimeHost } from './fixtures/host.ts'

// Host/worker scheduling assertions can exceed 5s under a parallel full-suite run.
vi.setConfig({ testTimeout: 15_000 })
const NOW = '2026-01-01T00:00:00.000Z'

function manual(id: string, text: string): Trigger {
  return { id, source: 'manual', threads: [{ source: 'manual', id }], actor: { source: 'manual', id: 'alice' },
    human: true, addressed: 'direct', at: NOW, text, meta: {} }
}
/** Allows the manual Source for Alice and returns the cell's settings helper. */
function allowManual(cell: { store: Store }): void {
  const settings = cell.store.settings()
  cell.store.saveSettings({ ...settings, policy: { ...settings.policy,
    sources: { ...settings.policy.sources, manual: { allowed: [{ id: 'alice', name: 'Alice' }], admission: {} } } } })
}
/** Accepts one manual trigger in `cell` through the main Session's routing tool and returns its ticket and namespaced worker Session id. */
async function acceptManual(h: HostRuntimeHost, cell: { masterId: string; project: { id: string }; receive(trigger: Trigger): unknown; idle(): Promise<void>; store: Store },
  id: string): Promise<{ ticketId: string; sessionId: string }> {
  cell.receive(manual(id, `request ${id}`))
  await cell.idle()
  const routed = await h.runTool(cell.masterId, 'orchestrator_route', {
    decisions: [{ kind: 'accept', trigger_id: id, title: `Fix ${id}`, worktree_name: `fix-${id}`, acknowledgement: '收到。' }],
  }) as { results: { ticket?: { ticket_id: string } }[] }
  await cell.idle()
  const ticketId = routed.results[0]?.ticket?.ticket_id
  expect(ticketId).toBeTruthy()
  return { ticketId: ticketId!, sessionId: workerSessionId(ticketId!, cell.project.id) }
}
/** Ends one agent turn in the fixture, announcing the idle transition DSH would emit. */
function idleAgent(h: HostRuntimeHost, sessionId: string): void {
  const agent = h.agents.get(sessionId)
  if (!agent) throw new Error(`Unknown agent: ${sessionId}`)
  agent.status = 'idle'
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
}

describe('HostRuntime project cells', () => {
  let h: HostRuntimeHost | undefined
  afterEach(async () => { await h?.stop(); h = undefined })

  it('isolates two project cells and unloads archived cells without mutating host PATH', async () => {
    h = await startHostRuntime()
    const a = h.registry.create({ name: 'Alpha', rootPath: h.dir('alpha') })
    const b = h.registry.create({ name: 'Beta', rootPath: h.dir('beta') })
    const ca = await h.host.ensureCell(a.id)
    const cb = await h.host.ensureCell(b.id)
    expect(ca.project.id).toBe(a.id)
    expect(cb.project.id).toBe(b.id)
    expect(ca.masterId).not.toBe(cb.masterId)
    expect(ca.store).not.toBe(cb.store)
    ca.receive(manual('ta', 'alpha request'))
    cb.receive(manual('tb', 'beta request'))
    await ca.idle()
    await cb.idle()
    expect(ca.store.triggers.get('ta')).toBeTruthy()
    expect(cb.store.triggers.get('tb')).toBeTruthy()
    expect(ca.store.triggers.get('tb')).toBeUndefined()
    expect(cb.store.triggers.get('ta')).toBeUndefined()
    // The same trigger id in each cell is isolated by the separate project databases.
    ca.receive(manual('shared', 'alpha shared'))
    cb.receive(manual('shared', 'beta shared'))
    await ca.idle()
    await cb.idle()
    expect(ca.store.triggers.get('shared')?.text).toBe('alpha shared')
    expect(cb.store.triggers.get('shared')?.text).toBe('beta shared')

    const projectDir = h.registry.stateDirOf(a.id)
    expect(existsSync(join(projectDir, 'orchestrator.sqlite'))).toBe(true)
    expect(existsSync(join(projectDir, 'env.json'))).toBe(true)
    expect(existsSync(join(projectDir, 'workspaces.json'))).toBe(false)

    await h.host.projectAction(a.id, 'archive')
    expect(h.host.cell(a.id)).toBeUndefined()
    expect(existsSync(join(projectDir, 'env.json'))).toBe(false)
    expect(await h.host.ensureCell(b.id)).toBe(cb)
    expect(process.env.PATH).toBe(h.originalPath)
  })

  it('initializes a non-code project with sessions, executor and effects and runs local entries with project-scoped ops', async () => {
    h = await startHostRuntime()
    const project = h.registry.create({ name: 'Local Docs', rootPath: h.dir('docs') })
    const cell = await h.host.ensureCell(project.id)
    expect(cell.configured()).toBe(true)
    expect(cell.setupProblem).toBeUndefined()
    expect(cell.sessions).toBeDefined()
    expect(cell.executor).toBeDefined()
    expect(cell.effects).toBeDefined()
    // Cell startup keeps the physical brain lazy: no hidden primary Session is created before work arrives.
    expect(h.agents.size).toBe(0)
    expect(h.agents.has(cell.masterId)).toBe(false)
    const settings = cell.store.settings()
    cell.store.saveSettings({ ...settings, policy: { ...settings.policy,
      sources: { ...settings.policy.sources, manual: { allowed: [{ id: 'alice' }], admission: {} } } } })
    cell.receive(manual('local-1', '整理本周笔记'))
    await cell.idle()
    expect(cell.store.triggers.get('local-1')).toBeTruthy()
    expect(h.sessionHeaders.get(cell.masterId)).toMatchObject({
      cwd: h.registry.stateDirOf(project.id), agentPreset: ROUTER_PRESET,
    })
    const routed = await h.runTool(cell.masterId, 'orchestrator_route', {
      decisions: [{ kind: 'accept', trigger_id: 'local-1', title: '整理笔记', worktree_name: 'study-notes', acknowledgement: '好的' }],
    }) as { results: { ticket?: { ticket_id: string } }[] }
    await cell.idle()
    const ticketId = routed.results[0]?.ticket?.ticket_id
    expect(ticketId).toBeTruthy()
    const ticket = cell.store.tickets.get(ticketId!)!
    expect(ticket.execution?.directory).toContain(join(h.registry.stateDirOf(project.id), 'work'))

    const backup = cell.ops.backup('project-test')
    expect(backup.path.startsWith(join(h.registry.stateDirOf(project.id), 'backups'))).toBe(true)
    expect(existsSync(join(h.directory, 'backups'))).toBe(false)
  })

  it('reports the DSH project chat source as ready once a project cell is loaded', async () => {
    h = await startHostRuntime()
    const project = h.registry.create({ name: 'DSH Ready', rootPath: h.dir('dsh-ready') })
    const cell = await h.host.ensureCell(project.id)
    expect(cell.health.dsh).toMatchObject({ state: 'ready' })
    const response = await h.api('GET', `projects/${project.id}/sources`)
    expect(response.status).toBe(200)
    const sources = response.body as unknown as { id: string; state: string }[]
    expect(sources.find(source => source.id === 'dsh')).toMatchObject({ state: 'ready' })
  })

  it('records a blocking project setup problem without crashing the host or blocking local flows', async () => {
    h = await startHostRuntime()
    const project = h.registry.create({ name: 'Broken GitHub', rootPath: h.dir('broken') })
    const dbPath = join(h.registry.stateDirOf(project.id), 'orchestrator.sqlite')
    const seeded = new Store(dbPath)
    const before = seeded.settings()
    seeded.saveSettings(SettingsSchema.parse({ ...before, sources: {
      github: { enabled: true, config: { repository: 'acme/widgets', cli: '/missing/gh' } },
      manual: { enabled: true, config: {} },
    }, policy: { ...before.policy, sources: { ...before.policy.sources, manual: { allowed: [{ id: 'alice' }], admission: {} } } } }))
    seeded.close()

    const cell = await h.host.ensureCell(project.id)
    expect(cell.configured()).toBe(false)
    expect(cell.setupProblem?.place).toBe('github')
    expect(cell.masterId).toBeTruthy()
    expect(cell.health.runtime?.state).toBe('paused')
    cell.receive(manual('local-ok', '整理笔记'))
    await cell.idle()
    expect(cell.store.triggers.get('local-ok')).toBeTruthy()
    const routed = await h.runTool(cell.masterId, 'orchestrator_route', {
      decisions: [{ kind: 'accept', trigger_id: 'local-ok', title: '整理', worktree_name: 'study-notes', acknowledgement: '好' }],
    }) as { results: { ticket?: { ticket_id: string } }[] }
    await cell.idle()
    expect(routed.results[0]?.ticket?.ticket_id).toBeTruthy()
  })

  it('rejects restore when an archived project execution root overlaps an active project and stays archived', async () => {
    h = await startHostRuntime()
    const active = h.registry.create({ name: 'Active Overlap', rootPath: h.dir('active-overlap') })
    await h.host.ensureCell(active.id)
    const archived = h.registry.create({ name: 'Archived Overlap', rootPath: h.dir('archived-overlap') })
    await h.host.ensureCell(archived.id)
    await h.host.projectAction(archived.id, 'archive')
    const seeded = new Store(join(h.registry.stateDirOf(archived.id), 'orchestrator.sqlite'))
    try {
      const current = seeded.settings()
      seeded.saveSettings(SettingsSchema.parse({ ...current,
        executor: { ...current.executor, directory: join(active.rootPath!, 'overlap-work') } }))
    } finally { seeded.close() }
    await expect(h.host.projectAction(archived.id, 'restore')).rejects.toThrow(/overlap|cannot restore/i)
    expect(h.registry.get(archived.id)?.status).toBe('archived')
    expect(h.host.cell(archived.id)).toBeUndefined()
    expect(h.host.entryBindings.list().filter(binding => binding.projectId === archived.id)).toEqual([])
    expect(existsSync(join(h.registry.stateDirOf(archived.id), 'env.json'))).toBe(false)
  })

  it('rolls a failed restore bootstrap back to archived and releases claimed bindings', async () => {
    h = await startHostRuntime()
    const project = h.registry.create({ name: 'Restore Fail', rootPath: h.dir('restore-fail'), repository: 'acme/restore-fail' })
    await h.host.ensureCell(project.id)
    await h.host.projectAction(project.id, 'archive')
    expect(h.host.entryBindings.find('github-repo', 'acme/restore-fail')).toBeUndefined()
    const environments = (h.host as unknown as { environments: ProjectEnvironmentStore }).environments
    const write = vi.spyOn(environments, 'write').mockRejectedValueOnce(new Error('env write failed'))
    await expect(h.host.projectAction(project.id, 'restore')).rejects.toThrow(/cannot restore.*env write failed/i)
    write.mockRestore()
    expect(h.registry.get(project.id)?.status).toBe('archived')
    expect(h.host.cell(project.id)).toBeUndefined()
    expect(h.host.entryBindings.find('github-repo', 'acme/restore-fail')).toBeUndefined()
    expect(existsSync(join(h.registry.stateDirOf(project.id), 'env.json'))).toBe(false)
    const restored = await h.host.projectAction(project.id, 'restore')
    expect(restored.status).toBe('paused')
    expect(h.host.entryBindings.find('github-repo', 'acme/restore-fail')).toBe(project.id)
    expect(existsSync(join(h.registry.stateDirOf(project.id), 'env.json'))).toBe(true)
  })

  it('reconciles and removes stale archived project environment entries at startup', async () => {
    const first = await startHostRuntime({ keepDirectory: true })
    const directory = first.directory
    const project = first.registry.create({ name: 'Archived Env', rootPath: first.dir('archived-env') })
    await first.host.ensureCell(project.id)
    expect(existsSync(join(first.registry.stateDirOf(project.id), 'env.json'))).toBe(true)
    // Simulate a pre-fix archived registry record whose environment entry was never removed.
    first.registry.action(project.id, 'archive')
    await first.stop()
    const second = await startHostRuntime({ directory, keepDirectory: true })
    h = second
    try {
      expect(existsSync(join(second.registry.stateDirOf(project.id), 'env.json'))).toBe(false)
      expect(new ProjectEnvironmentStore({ hostStateDir: directory }).list().map(entry => entry.projectId)).not.toContain(project.id)
    } finally {
      await second.stop()
      h = undefined
      rmSync(directory, { recursive: true, force: true })
    }
  }, 15_000)

  it('refuses ensureCell for archived projects and restores them paused without auto-loading', async () => {
    h = await startHostRuntime()
    const project = h.registry.create({ name: 'Archive Me', rootPath: h.dir('archive-me') })
    await h.host.ensureCell(project.id)
    const archived = await h.host.projectAction(project.id, 'archive')
    expect(archived.status).toBe('archived')
    expect(h.host.cell(project.id)).toBeUndefined()
    await expect(h.host.ensureCell(project.id)).rejects.toThrow(/archived/i)
    expect(existsSync(join(h.registry.stateDirOf(project.id), 'env.json'))).toBe(false)

    const restored = await h.host.projectAction(project.id, 'restore')
    expect(restored.status).toBe('paused')
    expect(h.host.cell(project.id)).toBeUndefined()
    const cell = await h.host.ensureCell(project.id)
    expect(cell.project.id).toBe(project.id)
    expect(cell.configured()).toBe(true)
  })

  it('pauses and resumes a loaded cell through the project gate', async () => {
    h = await startHostRuntime()
    const project = h.registry.create({ name: 'Paused', rootPath: h.dir('paused') })
    const cell = await h.host.ensureCell(project.id)
    const settings = cell.store.settings()
    cell.store.saveSettings({ ...settings, policy: { ...settings.policy,
      sources: { ...settings.policy.sources, manual: { allowed: [{ id: 'alice' }], admission: {} } } } })

    const paused = await h.host.projectAction(project.id, 'pause')
    expect(paused.status).toBe('paused')
    expect(h.host.cell(project.id)).toBe(cell)
    cell.receive(manual('paused-trigger', 'wait'))
    await cell.idle()
    expect(cell.store.triggers.get('paused-trigger')).toBeTruthy()
    expect(cell.store.threads.get('manual:paused-trigger')?.evaluating).toBeUndefined()

    const resumed = await h.host.projectAction(project.id, 'resume')
    expect(resumed.status).toBe('active')
    expect(h.host.cell(project.id)).toBe(cell)
    await cell.idle()
    expect(cell.store.threads.get('manual:paused-trigger')?.evaluating).toBeDefined()
  })

  it('isolates a cell load failure, releases its partial resources, and keeps other cells running', async () => {
    h = await startHostRuntime()
    const bad = h.registry.create({ name: 'Bad', rootPath: h.dir('bad') })
    const good = h.registry.create({ name: 'Good', rootPath: h.dir('good') })
    const goodCell = await h.host.ensureCell(good.id)
    const dbPath = join(h.registry.stateDirOf(bad.id), 'orchestrator.sqlite')
    const seeded = new Store(dbPath)
    seeded.set(KV.store.schema, 99)
    seeded.close()

    await expect(h.host.ensureCell(bad.id)).rejects.toThrow('Unsupported orchestrator database version 99')
    expect(h.host.cell(bad.id)).toBeUndefined()
    expect(await h.host.ensureCell(good.id)).toBe(goodCell)
    // The failed cell released its database handle and state lock, so fixing the database allows a later load.
    const raw = new DatabaseSync(dbPath)
    raw.prepare("UPDATE kv SET value=? WHERE key='schema'").run(String(SCHEMA_VERSION))
    raw.close()
    const recovered = await h.host.ensureCell(bad.id)
    expect(recovered.project.id).toBe(bad.id)
  })

  it('unloads and reloads a project cell while preserving its database', async () => {
    h = await startHostRuntime()
    const project = h.registry.create({ name: 'Reload', rootPath: h.dir('reload') })
    const first = await h.host.ensureCell(project.id)
    first.receive(manual('persist', 'keep me'))
    await first.idle()
    const masterId = first.masterId
    for (const agent of h.agents.values()) agent.status = 'idle'
    await h.host.unloadCell(project.id)
    expect(h.host.cell(project.id)).toBeUndefined()
    expect(existsSync(join(h.registry.stateDirOf(project.id), 'orchestrator.sqlite'))).toBe(true)

    const second = await h.host.ensureCell(project.id)
    expect(second).not.toBe(first)
    expect(second.store).not.toBe(first.store)
    expect(second.store.triggers.get('persist')).toBeTruthy()
    expect(second.masterId).toBe(masterId)
  })

  it('reloads a cell once when a setup-read source account changes', async () => {
    h = await startHostRuntime()
    h.host.sources.register(githubKind)
    const project = h.registry.create({ name: 'Reloading Accounts', rootPath: h.dir('reload-account') })
    const cell = await h.host.ensureCell(project.id)
    const settings = cell.store.settings()
    cell.store.saveSettings(SettingsSchema.parse({ ...settings, sources: {
      ...settings.sources, github: { enabled: false, config: { repository: '', cli: '' } },
    } }))
    const block = cell.settings.block('source:github')
    const unload = vi.spyOn(h.host, 'unloadCell')
    const result = await cell.settings.save('source:github', { enabled: false, config: { repository: '', cli: '/opt/new-gh' } },
      block.revision, 'panel')
    expect(result.restarting).toBe(true)
    await vi.waitFor(() => { expect(h!.host.cell(project.id)).not.toBe(cell) })
    const fresh = h.host.cell(project.id)!
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(unload).toHaveBeenCalledTimes(1)
    expect(h.host.cell(project.id)).toBe(fresh)
  })

  it('force-reloads an active cell when a setup-read settings block changes', async () => {
    h = await startHostRuntime()
    h.host.sources.register(githubKind)
    const project = h.registry.create({ name: 'Reloading Active', rootPath: h.dir('reload-active') })
    const cell = await h.host.ensureCell(project.id)
    allowManual(cell)
    const accepted = await acceptManual(h, cell, 'reload-active')
    expect(cell.hasActiveWork()).toBe(true)
    expect(h.agents.get(accepted.sessionId)?.status).toBe('running')
    const settings = cell.store.settings()
    cell.store.saveSettings(SettingsSchema.parse({ ...settings, sources: {
      ...settings.sources, github: { enabled: false, config: { repository: '', cli: '' } },
    } }))
    const block = cell.settings.block('source:github')
    const unload = vi.spyOn(h.host, 'unloadCell')
    const result = await cell.settings.save('source:github', { enabled: false, config: { repository: '', cli: '/opt/new-gh' } },
      block.revision, 'panel')
    expect(result.restarting).toBe(true)
    await vi.waitFor(() => { expect(h!.host.cell(project.id)).not.toBe(cell) })
    const fresh = h.host.cell(project.id)!
    await vi.waitFor(() => expect(fresh.store.settings().sources.github?.config.cli).toBe('/opt/new-gh'))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(unload).not.toHaveBeenCalled()
    expect(h.host.cell(project.id)).toBe(fresh)
  })

  it('installs host environment once, keeps cell operations from changing it, and restores it on stop', async () => {
    const keys = ['PATH', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_TERMINAL_PROMPT',
      'GH_TOKEN', 'GITHUB_TOKEN', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS',
      'GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL'] as const
    const snapshot = () => Object.fromEntries(keys.map(name => [name, process.env[name]]))
    const baseline = snapshot()
    h = await startHostRuntime()
    const workerBinDir = join(realpathSync(h.directory), 'worker-bin')
    expect(process.env.PATH).toBe([workerBinDir, baseline.PATH].join(delimiter))
    expect(process.env.GIT_CONFIG_GLOBAL).toBe(join(realpathSync(h.directory), 'worker-gitconfig'))
    expect(h.originalPath).toBe(process.env.PATH)

    const project = h.registry.create({ name: 'Env', rootPath: h.dir('env') })
    const cell = await h.host.ensureCell(project.id)
    const block = cell.settings.block('executor')
    await cell.settings.save('executor', { ...block.value as Record<string, unknown>, blockedCommands: ['curl'] }, block.revision, 'panel')
    expect(process.env.PATH).toBe(h.originalPath)
    expect(process.env.GIT_CONFIG_GLOBAL).toBe(join(realpathSync(h.directory), 'worker-gitconfig'))

    await h.stop()
    h = undefined
    expect(snapshot()).toEqual(baseline)
  })

  it('exposes host and cell command environments with the worker shim directory removed from PATH', async () => {
    const baselinePath = process.env.PATH ?? ''
    h = await startHostRuntime()
    const host = h
    const workerBinDir = join(realpathSync(host.directory), 'worker-bin')
    const hostGitConfig = join(realpathSync(host.directory), 'worker-gitconfig')
    expect(process.env.PATH).toBe([workerBinDir, baselinePath].join(delimiter))

    const hostEnv = host.host.commandEnvironment()
    expect(hostEnv.PATH).toBe(baselinePath)
    expect(hostEnv.PATH?.split(delimiter)).not.toContain(workerBinDir)
    expect(hostEnv.GIT_CONFIG_GLOBAL).toBe(hostGitConfig)
    expect(hostEnv.GIT_CONFIG_NOSYSTEM).toBe('1')

    const project = host.registry.create({ name: 'Command Env', rootPath: host.dir('command-env') })
    const cell = await host.host.ensureCell(project.id)
    const cellEnv = cell.setup.commandEnvironment
    expect(cellEnv.PATH).toBe(baselinePath)
    expect(cellEnv.PATH?.split(delimiter)).not.toContain(workerBinDir)
    expect(cellEnv.GIT_CONFIG_GLOBAL).toBe(hostGitConfig)
    expect(cellEnv.GIT_CONFIG_NOSYSTEM).toBe('1')
    // Building cell command environments never mutates the host process environment.
    expect(process.env.PATH).toBe([workerBinDir, baselinePath].join(delimiter))
  })

  it('accepts host source registrations before any cell and routes context to a loaded default cell', async () => {
    h = await startHostRuntime()
    expect(h.host.cells.size).toBe(0)
    expect(h.host.sources.register(githubKind)).toEqual(expect.any(Function))
    expect(() => h!.host.context({ kind: 'github', health: ['github'] })).toThrow(/default project cell/i)
    const project = h.registry.create({ id: 'default', name: 'Default', rootPath: h.dir('default-project') })
    const cell = await h.host.ensureCell(project.id)
    expect(cell.sources.kind('github')).toBeDefined()
    expect(h.host.context({ kind: 'github', health: ['github'] }).configured()).toBe(true)
  })

  it('migrates legacy state before ready and eagerly loads the default project cell', async () => {
    h = await startHostRuntime({ seed: directory => {
      writeFileSync(join(directory, 'workspaces.json'), JSON.stringify({ version: 1, activeId: 'default',
        workspaces: [{ id: 'default', name: 'Default', status: 'active', stateDir: directory, createdAt: NOW, updatedAt: NOW }] }))
      new Store(join(directory, 'orchestrator.sqlite')).close()
    } })
    expect(h.registry.get('default')).toMatchObject({ id: 'default', status: 'active' })
    const cell = h.host.cell('default')
    expect(cell).toBeDefined()
    expect(cell!.store).toBeDefined()
    expect(h.registry.stateDirOf('default')).toContain(join('projects', 'default'))
    expect(existsSync(join(h.directory, 'orchestrator.sqlite'))).toBe(false)
  })

  it('rejects ready when legacy migration fails instead of starting with an empty registry', async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'orchestrator-host-migration-')))
    writeFileSync(join(directory, 'workspaces.json'), '{not json')
    const host = new HostRuntime(new Context(), testMachine({ stateDir: directory }), vi.fn<() => void>())
    try {
      await expect(host.ready).rejects.toThrow(/Invalid workspace registry/i)
      expect(() => host.registry).toThrow(/not ready/i)
      expect(host.configured()).toBe(false)
    } finally {
      await host.stop()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('shares the global worker limit across projects and starts the waiting project promptly once the active worker ends', async () => {
    h = await startHostRuntime()
    h.host.hostConfig.update({ globalMaxWorkers: 1 })
    const a = h.registry.create({ name: 'Alpha Workers', rootPath: h.dir('alpha-workers') })
    const b = h.registry.create({ name: 'Beta Workers', rootPath: h.dir('beta-workers') })
    const ca = await h.host.ensureCell(a.id), cb = await h.host.ensureCell(b.id)
    allowManual(ca); allowManual(cb)
    const wa = await acceptManual(h, ca, 'alpha-shared')
    expect(h.agents.get(wa.sessionId)?.status).toBe('running')
    expect(h.host.scheduler.active(a.id)).toBe(1)
    // Background work keeps A's slot past launchQueued's finally.
    const job = h.jobs.run(wa.sessionId)
    const wb = await acceptManual(h, cb, 'beta-shared')
    expect(cb.store.tickets.get(wb.ticketId)!.assignments[0]!.state).toBe('pending')
    expect(h.host.scheduler.queued(b.id)).toBe(1)
    expect(cb.hasActiveWork()).toBe(true)
    expect(h.agents.has(wb.sessionId)).toBe(false)

    const agentA = h.agents.get(wa.sessionId)!
    agentA.status = 'idle'
    h.ctx.emit('agent/status', { agent: agentA, status: 'idle' } as never)
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(h.host.scheduler.active(a.id)).toBe(1)
    expect(h.agents.has(wb.sessionId)).toBe(false)

    h.jobs.end(job)
    await vi.waitFor(() => expect(h!.agents.get(wa.sessionId)!.status).toBe('running'))
    await new Promise(resolve => setTimeout(resolve, 5))
    const again = h.agents.get(wa.sessionId)!
    again.status = 'idle'
    const started = Date.now()
    h.ctx.emit('agent/status', { agent: again, status: 'idle' } as never)
    await vi.waitFor(() => expect(h!.agents.get(wb.sessionId)?.status).toBe('running'), { timeout: 1500 })
    expect(Date.now() - started).toBeLessThan(2500)
    expect(h.host.scheduler.active(b.id)).toBe(1)
    expect(cb.store.tickets.get(wb.ticketId)!.assignments[0]!.state).toBe('running')
  })

  it('wakes a waiting project when host config raises the global worker limit through scheduler refresh', async () => {
    h = await startHostRuntime()
    h.host.hostConfig.update({ globalMaxWorkers: 1 })
    const a = h.registry.create({ name: 'Alpha Limit', rootPath: h.dir('alpha-limit') })
    const b = h.registry.create({ name: 'Beta Limit', rootPath: h.dir('beta-limit') })
    const ca = await h.host.ensureCell(a.id), cb = await h.host.ensureCell(b.id)
    allowManual(ca); allowManual(cb)
    const wa = await acceptManual(h, ca, 'alpha-limit')
    const wb = await acceptManual(h, cb, 'beta-limit')
    expect(h.agents.get(wa.sessionId)?.status).toBe('running')
    expect(h.agents.has(wb.sessionId)).toBe(false)
    expect(h.host.scheduler.queued(b.id)).toBe(1)

    h.host.hostConfig.update({ globalMaxWorkers: 2 })
    h.host.scheduler.refresh()
    await vi.waitFor(() => expect(h!.agents.get(wb.sessionId)?.status).toBe('running'))
    expect(h.agents.get(wa.sessionId)?.status).toBe('running')
    expect(h.host.scheduler.active()).toBe(2)
    expect(h.host.scheduler.queued(b.id)).toBe(0)
  })

  it('namespaces worker Sessions per project, decorates only the owning project session, and wraps worker shell tools', async () => {
    h = await startHostRuntime()
    h.host.hostConfig.update({ globalMaxWorkers: 2 })
    const a = h.registry.create({ name: 'Alpha Sessions', rootPath: h.dir('alpha-sessions') })
    const b = h.registry.create({ name: 'Beta Sessions', rootPath: h.dir('beta-sessions') })
    const ca = await h.host.ensureCell(a.id), cb = await h.host.ensureCell(b.id)
    allowManual(ca)
    const first = await acceptManual(h, ca, 'alpha-session')
    const sharedTicketId = first.ticketId
    // Seed the same ticket id into B's own database and an existing worker agent in each project's namespace.
    const stored = ca.store.tickets.get(sharedTicketId)!
    const sharedTicket = { ...structuredClone(stored), execution: stored.execution ? { ...stored.execution,
      directory: join(h.registry.stateDirOf(b.id), 'work', stored.execution.name) } : undefined }
    cb.store.tickets.save(sharedTicket)
    const workerA = workerSessionId(sharedTicketId, a.id)
    const workerB = workerSessionId(sharedTicketId, b.id)
    expect(workerA).not.toBe(workerB)
    expect(first.sessionId).toBe(workerA)
    await h.controller.create({ sessionId: workerB, cwd: b.rootPath, agentPreset: WORKER_PRESET })
    await h.emitAgentCreated(workerB)

    expect(ca.sessions.sessionRole(workerA)).toBe('worker')
    expect(cb.sessions.sessionRole(workerB)).toBe('worker')
    expect(ca.sessions.sessionRole(workerB)).toBeUndefined()
    expect(cb.sessions.sessionRole(workerA)).toBeUndefined()
    expect(h.tools.get(workerA)?.has('orchestrator_report')).toBe(true)
    expect(h.tools.get(workerB)?.has('orchestrator_report')).toBe(true)
    expect(h.tools.has(`worker-${sharedTicketId}`)).toBe(false)

    await h.runTool(workerA, 'bash', { command: 'echo alpha' })
    await h.runTool(workerB, 'pwsh', { command: 'Write-Host beta' })
    expect(h.shellCalls).toEqual([
      { sessionId: workerA, tool: 'bash', args: { command: `export SUPERAGENT_PROJECT_ID='${a.id}'; echo alpha` } },
      { sessionId: workerB, tool: 'pwsh', args: { command: `$env:SUPERAGENT_PROJECT_ID='${b.id}'; Write-Host beta` } },
    ])
  })

  it('reloads an unloaded cell on a DSH Session event and decorates the existing Session', async () => {
    h = await startHostRuntime()
    const project = h.registry.create({ name: 'Reload Session', rootPath: h.dir('reload-session') })
    const cell = await h.host.ensureCell(project.id)
    allowManual(cell)
    const accepted = await acceptManual(h, cell, 'reload-session')
    const agent = h.agents.get(accepted.sessionId)!
    expect(h.tools.get(accepted.sessionId)?.has('orchestrator_report')).toBe(true)
    // End the active work before unloading; the ticket and DSH Session persist.
    cell.engine.stopTicket(accepted.ticketId, 'test teardown')
    await cell.idle()
    idleAgent(h, accepted.sessionId)
    idleAgent(h, cell.masterId)
    await vi.waitFor(() => expect(cell.executor.activeCount()).toBe(0))
    await h.host.unloadCell(project.id)
    expect(h.host.cell(project.id)).toBeUndefined()
    expect(h.tools.get(accepted.sessionId)?.has('orchestrator_report')).not.toBe(true)

    await h.emitAgentCreated(accepted.sessionId)
    await vi.waitFor(() => expect(h!.host.cell(project.id)).toBeDefined())
    const reloaded = h.host.cell(project.id)!
    await vi.waitFor(() => expect(h!.tools.get(accepted.sessionId)?.has('orchestrator_report')).toBe(true))
    expect(reloaded.store.tickets.get(accepted.ticketId)).toBeDefined()
    expect(reloaded.sessions.sessionRole(accepted.sessionId)).toBe('worker')

    // Opening an existing persisted Session through session/created also reloads and adopts its agent.
    await h.host.unloadCell(project.id)
    expect(h.host.cell(project.id)).toBeUndefined()
    h.emitSessionCreated(accepted.sessionId)
    await vi.waitFor(() => expect(h!.host.cell(project.id)).toBeDefined())
    await vi.waitFor(() => expect(h!.tools.get(accepted.sessionId)?.has('orchestrator_report')).toBe(true))
  })

  it('cancels waiters for a paused or archived project and restores them on resume', async () => {
    h = await startHostRuntime()
    h.host.hostConfig.update({ globalMaxWorkers: 1 })
    const a = h.registry.create({ name: 'Alpha Archive', rootPath: h.dir('alpha-archive') })
    const b = h.registry.create({ name: 'Beta Archive', rootPath: h.dir('beta-archive') })
    const ca = await h.host.ensureCell(a.id), cb = await h.host.ensureCell(b.id)
    allowManual(ca); allowManual(cb)
    const wa = await acceptManual(h, ca, 'alpha-archive')
    const wb = await acceptManual(h, cb, 'beta-archive')
    expect(h.agents.get(wa.sessionId)?.status).toBe('running')
    expect(h.host.scheduler.queued(b.id)).toBe(1)
    expect(h.agents.has(wb.sessionId)).toBe(false)

    await h.host.projectAction(b.id, 'pause')
    expect(h.host.scheduler.queued(b.id)).toBe(0)
    await h.host.projectAction(b.id, 'resume')
    await vi.waitFor(() => expect(h!.host.scheduler.queued(b.id)).toBe(1))

    expect(cb.hasActiveWork()).toBe(true)
    await h.host.projectAction(b.id, 'archive')
    expect(h.host.cell(b.id)).toBeUndefined()
    expect(h.host.scheduler.queued(b.id)).toBe(0)
    h.registry.remove(b.id)
    expect(h.host.scheduler.queued(b.id)).toBe(0)
    // Releasing A must not start the archived project's waiter.
    idleAgent(h, wa.sessionId)
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(h.agents.has(wb.sessionId)).toBe(false)
    expect(h.host.scheduler.active(b.id)).toBe(0)
  })

  it('reloads and adopts the primary chat Session after its cell unloads', async () => {
    h = await startHostRuntime()
    const project = h.registry.create({ name: 'Primary Reload', rootPath: h.dir('primary-reload') })
    const cell = await h.host.ensureCell(project.id)
    const primary = await h.host.ensurePrimarySession(project.id)
    await cell.idle()
    const masterId = primary.sessionId
    idleAgent(h, masterId)
    expect(cell.hasActiveWork()).toBe(false)
    expect(h.tools.get(masterId)?.has('orchestrator_request')).toBe(true)
    expect(h.tools.get(masterId)?.has('orchestrator_route')).not.toBe(true)
    await h.host.unloadCell(project.id)
    expect(h.host.cell(project.id)).toBeUndefined()
    expect(h.tools.get(masterId)?.has('orchestrator_request')).not.toBe(true)

    await h.emitAgentCreated(masterId)
    await vi.waitFor(() => expect(h!.host.cell(project.id)).toBeDefined())
    await vi.waitFor(() => expect(h!.tools.get(masterId)?.has('orchestrator_request')).toBe(true))
    expect(h.host.cell(project.id)!.sessions.sessionRole(masterId)).toBe('primary')

    idleAgent(h, masterId)
    await h.host.unloadCell(project.id)
    h.emitSessionCreated(masterId)
    await vi.waitFor(() => expect(h!.host.cell(project.id)).toBeDefined())
    await vi.waitFor(() => expect(h!.tools.get(masterId)?.has('orchestrator_request')).toBe(true))
  })

  it('waits on the scheduler for a direct worker turn without a reservation and releases it when idle', async () => {
    h = await startHostRuntime()
    h.host.hostConfig.update({ globalMaxWorkers: 1 })
    const a = h.registry.create({ name: 'Alpha Direct', rootPath: h.dir('alpha-direct') })
    const b = h.registry.create({ name: 'Beta Direct', rootPath: h.dir('beta-direct') })
    const ca = await h.host.ensureCell(a.id), cb = await h.host.ensureCell(b.id)
    allowManual(ca)
    const accepted = await acceptManual(h, ca, 'alpha-direct')
    const ticket = ca.store.tickets.get(accepted.ticketId)!
    const mirrored = { ...structuredClone(ticket), execution: ticket.execution ? { ...ticket.execution,
      directory: join(h.registry.stateDirOf(b.id), 'work', ticket.execution.name) } : undefined }
    cb.store.tickets.save(mirrored)
    const workerB = workerSessionId(accepted.ticketId, b.id)
    await h.controller.create({ sessionId: workerB, cwd: b.rootPath, agentPreset: WORKER_PRESET })
    await h.emitAgentCreated(workerB)
    expect(h.host.scheduler.active(a.id)).toBe(1)

    // A person starts a direct turn in B's visible worker Session while the sole global slot is held by A.
    const agentB = h.agents.get(workerB)!
    agentB.status = 'running'
    h.ctx.emit('agent/status', { agent: agentB, status: 'running' } as never)
    await vi.waitFor(() => expect(h!.host.scheduler.queued(b.id)).toBe(1))
    expect(h.host.scheduler.active(b.id)).toBe(0)

    // Releasing A grants the direct turn its lease; ending the turn releases it again.
    idleAgent(h, accepted.sessionId)
    await vi.waitFor(() => expect(h!.host.scheduler.active(b.id)).toBe(1))
    expect(h.host.scheduler.queued(b.id)).toBe(0)
    idleAgent(h, workerB)
    await vi.waitFor(() => expect(h!.host.scheduler.active(b.id)).toBe(0))
  })

  it('refuses unloadCell while active work remains and unloads once idle', async () => {
    h = await startHostRuntime()
    // Active hidden-brain turn.
    const p1 = h.registry.create({ name: 'Guard Turn', rootPath: h.dir('guard-turn') })
    const c1 = await h.host.ensureCell(p1.id)
    await h.host.ensurePrimarySession(p1.id)
    const brain = await h.host.ensureFallback(p1.id)
    await c1.idle()
    idleAgent(h, brain)
    expect(c1.hasActiveWork()).toBe(false)
    h.agents.get(brain)!.status = 'running'
    expect(c1.hasActiveWork()).toBe(true)
    await expect(h.host.unloadCell(p1.id)).rejects.toThrow(/active work remains/i)
    expect(h.host.cell(p1.id)).toBe(c1)
    idleAgent(h, brain)
    await c1.idle()
    await h.host.unloadCell(p1.id)
    expect(h.host.cell(p1.id)).toBeUndefined()

    // Pending effect.
    const p2 = h.registry.create({ name: 'Guard Effect', rootPath: h.dir('guard-effect') })
    const c2 = await h.host.ensureCell(p2.id)
    await c2.settings.pause(true, 'panel')
    c2.effects.enqueue('launch', 'blocked-unload', { ticketId: 'missing', assignmentId: 'missing' })
    expect(c2.hasActiveWork()).toBe(true)
    await expect(h.host.unloadCell(p2.id)).rejects.toThrow(/active work remains/i)
    expect(h.host.cell(p2.id)).toBe(c2)
    c2.effects.cancel('launch', 'blocked-unload')
    expect(c2.hasActiveWork()).toBe(false)
    await h.host.unloadCell(p2.id)
    expect(h.host.cell(p2.id)).toBeUndefined()

    // Active ticket, worker turn and scheduler lease.
    const p3 = h.registry.create({ name: 'Guard Ticket', rootPath: h.dir('guard-ticket') })
    const c3 = await h.host.ensureCell(p3.id)
    allowManual(c3)
    const accepted = await acceptManual(h, c3, 'guard-ticket')
    expect(c3.hasActiveWork()).toBe(true)
    expect(h.host.scheduler.active(p3.id)).toBe(1)
    await expect(h.host.unloadCell(p3.id)).rejects.toThrow(/active work remains/i)
    expect(h.host.cell(p3.id)).toBe(c3)
    c3.engine.stopTicket(accepted.ticketId, 'guard teardown')
    await c3.idle()
    idleAgent(h, c3.masterId)
    idleAgent(h, accepted.sessionId)
    await vi.waitFor(() => expect(c3.hasActiveWork()).toBe(false))
    await h.host.unloadCell(p3.id)
    expect(h.host.cell(p3.id)).toBeUndefined()
  })

  it('waits for an in-flight unload before constructing a replacement cell', async () => {
    h = await startHostRuntime()
    const project = h.registry.create({ name: 'Unload Race', rootPath: h.dir('unload-race') })
    const first = await h.host.ensureCell(project.id)
    const unloading = h.host.unloadCell(project.id)
    const second = await h.host.ensureCell(project.id)
    await unloading
    expect(second).not.toBe(first)
    expect(h.host.cell(project.id)).toBe(second)
    expect(second.project.id).toBe(project.id)
  })

  it('keeps legacy no-options Runtime behavior on the existing fixture', async () => {
    const legacy = await startRuntime()
    try {
      expect(legacy.runtime.project.id).toBe('default')
      expect(legacy.runtime.project.status).toBe('active')
      expect(legacy.runtime.machine.stateDir).toBe(legacy.directory)
      expect((await legacy.api('GET', 'state')).status).toBe(200)
    } finally { await legacy.stop() }
  })
})
