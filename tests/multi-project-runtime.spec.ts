/** HostRuntime and project-cell isolation, lifecycle, environment, and local-flow tests. */
import { Context } from '@deepseek-ai/cordis'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Trigger } from '../src/core/index.ts'
import { HostRuntime } from '../src/app/host.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SCHEMA_VERSION, Store } from '../src/app/store.ts'
import { ROUTER_PRESET } from '../src/app/sessions.ts'
import { githubKind } from '../src/sources/github.ts'
import { testMachine } from './fixtures/deployment.ts'
import { startHostRuntime, startRuntime, type HostRuntimeHost } from './fixtures/host.ts'

const NOW = '2026-01-01T00:00:00.000Z'

function manual(id: string, text: string): Trigger {
  return { id, source: 'manual', threads: [{ source: 'manual', id }], actor: { source: 'manual', id: 'alice' },
    human: true, addressed: 'direct', at: NOW, text, meta: {} }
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
    expect(h.sessionHeaders.get(cell.masterId)).toMatchObject({
      cwd: h.registry.stateDirOf(project.id), agentPreset: ROUTER_PRESET,
    })
    const settings = cell.store.settings()
    cell.store.saveSettings({ ...settings, policy: { ...settings.policy,
      sources: { ...settings.policy.sources, manual: { allowed: [{ id: 'alice' }], admission: {} } } } })
    cell.receive(manual('local-1', '整理本周笔记'))
    await cell.idle()
    expect(cell.store.triggers.get('local-1')).toBeTruthy()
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
