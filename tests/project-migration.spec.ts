import { createHash } from 'node:crypto'
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { HostConfigStore } from '../src/app/host-config.ts'
import { ProjectEnvironmentStore, writeHostDispatcher } from '../src/app/project-env.ts'
import { migrateLegacyProjects } from '../src/app/project-migration.ts'
import { ProjectRegistry } from '../src/app/projects.ts'
import { SecurityService } from '../src/app/security.ts'
import { Store } from '../src/app/store.ts'
import { SettingsSchema } from '../src/policy.ts'

const roots: string[] = []
const NOW = '2026-03-01T00:00:00.000Z'

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-migrate-'))
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
})

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function filesUnder(root: string, base = root): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const path = join(root, entry.name)
    if (entry.isDirectory()) return filesUnder(path, base)
    return [relative(base, path).split(sep).join('/')]
  })
}

function defaultWorkspace(state: string): Record<string, unknown> {
  return { id: 'default', name: 'Default', status: 'active', stateDir: state, createdAt: NOW, updatedAt: NOW }
}

function alphaWorkspace(state: string, status = 'paused'): Record<string, unknown> {
  return { id: 'alpha', name: 'Alpha', status, stateDir: join(state, 'workspaces', 'alpha'), createdAt: NOW, updatedAt: NOW }
}

function writeWorkspaces(state: string, workspaces: Array<Record<string, unknown>>): void {
  writeFileSync(join(state, 'workspaces.json'), JSON.stringify({ version: 1, activeId: 'default', workspaces }))
}

function createDefaultLegacyStore(state: string, options: { operatorId?: string; maxWorkers?: number; repository?: string } = {}): Store {
  const store = new Store(join(state, 'orchestrator.sqlite'))
  const current = store.settings()
  if (options.operatorId !== undefined || options.maxWorkers !== undefined || options.repository !== undefined) {
    store.saveSettings(SettingsSchema.parse({
      ...current,
      sources: {
        ...current.sources,
        ...(options.repository !== undefined ? { github: { enabled: true, config: { repository: options.repository, cli: '/bin/false' } } } : {}),
        ...(options.operatorId !== undefined ? { 'chat-intake': { enabled: true, config: { operatorId: options.operatorId } } } : {}),
      },
      executor: { ...current.executor, ...(options.maxWorkers !== undefined ? { maxWorkers: options.maxWorkers } : {}) },
    }))
  }
  return store
}

function createAlphaLegacyStore(
  state: string,
  options: { operatorId?: string; maxWorkers?: number; directory?: string; repository?: string } = {},
): Store {
  mkdirSync(join(state, 'workspaces', 'alpha'), { recursive: true })
  const store = new Store(join(state, 'workspaces', 'alpha', 'orchestrator.sqlite'))
  const current = store.settings()
  store.saveSettings(SettingsSchema.parse({
    ...current,
    sources: {
      ...current.sources,
      ...(options.repository !== undefined ? { github: { enabled: true, config: { repository: options.repository, cli: '/bin/false' } } } : {}),
      ...(options.operatorId !== undefined ? { 'chat-intake': { enabled: true, config: { operatorId: options.operatorId } } } : {}),
    },
    executor: {
      ...current.executor,
      ...(options.maxWorkers !== undefined ? { maxWorkers: options.maxWorkers } : {}),
      ...(options.directory !== undefined ? { directory: options.directory } : {}),
    },
  }))
  return store
}

describe('legacy project migration', () => {
  it('migrates default and non-default workspace state with backup, operator, quota, env and audit', async () => {
    const root = tempRoot()
    const state = join(root, 'state')
    mkdirSync(state)
    const outside = join(root, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'keep.txt'), 'keep')
    mkdirSync(join(state, 'work', 'ticket-1'), { recursive: true })
    mkdirSync(join(state, 'worker-bin'), { recursive: true })
    writeFileSync(join(state, 'worker-bin', 'gh'), '#!/bin/sh\necho legacy\n')
    writeFileSync(join(state, 'worker-gitconfig'), '[user]\n')
    writeFileSync(join(state, 'ops-config.json'), JSON.stringify({ maxBackups: 3 }))

    const store = new Store(join(state, 'orchestrator.sqlite'))
    try {
      store.saveSettings(SettingsSchema.parse({
        ...store.settings(),
        sources: {
          github: { enabled: true, config: { repository: 'acme/widgets', cli: '/bin/false' } },
          'chat-intake': { enabled: true, config: { operatorId: 'alice' } },
        },
        executor: { ...store.settings().executor, maxWorkers: 4 },
      }))
      store.set('metrics:quota', { globalMaxWorkers: 2, workspaceQuotas: { default: { maxWorkers: 3 } } })
    } finally {
      store.close()
    }
    writeWorkspaces(state, [defaultWorkspace(state), alphaWorkspace(state)])
    mkdirSync(join(state, 'workspaces', 'alpha', 'work', 'ticket-2'), { recursive: true })
    const alpha = createAlphaLegacyStore(state, { operatorId: 'bob', maxWorkers: 5 })
    alpha.close()

    const report = await migrateLegacyProjects({ stateDir: state, now: () => NOW })
    expect(report).toMatchObject({
      migrated: true,
      projects: ['default', 'alpha'],
      warnings: [],
    })
    expect(report.backupDir).toBeTruthy()

    const reg = new ProjectRegistry({ stateDir: state })
    expect(reg.get('default')).toMatchObject({ repository: 'acme/widgets', maxWorkers: 3, status: 'active' })
    expect(reg.get('default')?.rootPath).toBeUndefined()
    expect(reg.get('alpha')).toMatchObject({ name: 'Alpha', status: 'paused', maxWorkers: 5 })
    expect(new HostConfigStore({ stateDir: state }).get().globalMaxWorkers).toBe(2)
    expect(existsSync(join(state, 'projects', 'default', 'orchestrator.sqlite'))).toBe(true)
    expect(existsSync(join(state, 'orchestrator.sqlite'))).toBe(false)
    expect(existsSync(join(state, 'projects', 'alpha', 'orchestrator.sqlite'))).toBe(true)
    expect(existsSync(join(state, 'workspaces', 'alpha', 'orchestrator.sqlite'))).toBe(false)
    expect(existsSync(join(state, 'workspaces', 'alpha', 'work', 'ticket-2'))).toBe(true)
    expect(existsSync(join(state, 'work', 'ticket-1'))).toBe(true)

    const migrated = new Store(join(state, 'projects', 'default', 'orchestrator.sqlite'))
    try {
      expect(migrated.settings().operatorId).toBe('alice')
      expect(migrated.settings().policy.sources.dsh?.allowed).toEqual([{ id: 'alice' }])
      expect(migrated.settings().executor.directory).toBe(join(state, 'work'))
      expect(migrated.keys('security:audit:').length).toBeGreaterThan(0)
      const events = new SecurityService({ kv: migrated }).events({ action: 'project.migrate' })
      expect(events).toHaveLength(1)
      expect(events[0]?.detail).toMatchObject({ projectId: 'default', operatorId: 'alice' })
    } finally {
      migrated.close()
    }

    const alphaMigrated = new Store(join(state, 'projects', 'alpha', 'orchestrator.sqlite'))
    try {
      expect(alphaMigrated.settings().operatorId).toBe('bob')
      expect(alphaMigrated.settings().policy.sources.dsh?.allowed).toEqual([{ id: 'bob' }])
      expect(alphaMigrated.settings().executor.directory).toBe(join(state, 'workspaces', 'alpha', 'work'))
      expect(alphaMigrated.keys('security:audit:').length).toBeGreaterThan(0)
      const events = new SecurityService({ kv: alphaMigrated }).events({ action: 'project.migrate' })
      expect(events).toHaveLength(1)
      expect(events[0]?.detail).toMatchObject({ projectId: 'alpha', operatorId: 'bob' })
    } finally {
      alphaMigrated.close()
    }

    const environments = new ProjectEnvironmentStore({ hostStateDir: state })
    expect(environments.resolveByCwd(join(state, 'work'))).toMatchObject({
      projectId: 'default',
      executionRoot: join(state, 'work'),
      gitConfigPath: join(state, 'projects', 'default', 'gitconfig'),
      workerBinDir: join(state, 'worker-bin'),
    })
    expect(environments.resolveByCwd(join(state, 'workspaces', 'alpha', 'work'))).toMatchObject({
      projectId: 'alpha',
      executionRoot: join(state, 'workspaces', 'alpha', 'work'),
      gitConfigPath: join(state, 'projects', 'alpha', 'gitconfig'),
      workerBinDir: join(state, 'worker-bin'),
    })
    expect(existsSync(join(state, 'projects', 'default', 'env.json'))).toBe(true)
    expect(existsSync(join(state, 'projects', 'alpha', 'env.json'))).toBe(true)

    const backupDir = report.backupDir!
    expect(resolve(backupDir).startsWith(`${join(resolve(state), 'backups')}${sep}`)).toBe(true)
    expect(backupDir.split(sep).at(-1)).toMatch(/^legacy-/)
    const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8')) as {
      version: number; kind: string; createdAt: string; files: Array<{ path: string; sha256: string; bytes: number }>; checksums: Record<string, string>
    }
    expect(manifest).toMatchObject({ version: 1, kind: 'legacy-migration', createdAt: NOW })
    const backedUp = manifest.files.map(file => file.path)
    expect(backedUp).toEqual(expect.arrayContaining([
      'orchestrator.sqlite', 'workspaces.json', 'ops-config.json', 'worker-gitconfig', 'worker-bin/gh', 'workspaces/alpha/orchestrator.sqlite',
    ]))
    for (const file of manifest.files) {
      const content = readFileSync(join(backupDir, file.path))
      expect(createHash('sha256').update(content).digest('hex')).toBe(file.sha256)
      expect(file.bytes).toBe(content.length)
      expect(manifest.checksums[file.path]).toBe(file.sha256)
      expect(statSync(join(backupDir, file.path)).isFile()).toBe(true)
    }
    expect(filesUnder(backupDir).filter(file => file !== 'manifest.json').sort()).toEqual([...backedUp].sort())
    expect(readdirSync(outside)).toEqual(['keep.txt'])

    const again = await migrateLegacyProjects({ stateDir: state, now: () => NOW })
    expect(again).toEqual({ migrated: false, projects: ['default', 'alpha'], warnings: [] })
    expect(existsSync(join(state, '.migration-journal.json'))).toBe(false)
    expect(existsSync(join(state, '.migration-lock'))).toBe(false)
    expect(existsSync(join(state, '.migration-staging'))).toBe(false)
  })

  it('includes WAL-only recent writes in the backup and migrated project database', async () => {
    const root = tempRoot()
    const state = join(root, 'state')
    mkdirSync(state)
    const dbPath = join(state, 'orchestrator.sqlite')
    const init = new Store(dbPath)
    init.close()
    const writer = new DatabaseSync(dbPath)
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;')
    writer.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('wal-only', JSON.stringify('recent'))
    const copyDir = join(root, 'wal-copy')
    mkdirSync(copyDir)
    copyFileSync(dbPath, join(copyDir, 'orchestrator.sqlite'))
    copyFileSync(`${dbPath}-wal`, join(copyDir, 'orchestrator.sqlite-wal'))
    expect(readFileSync(join(copyDir, 'orchestrator.sqlite')).includes(Buffer.from('wal-only'))).toBe(false)
    writer.close()
    for (const name of readdirSync(state)) rmSync(join(state, name), { recursive: true, force: true })
    copyFileSync(join(copyDir, 'orchestrator.sqlite'), dbPath)
    copyFileSync(join(copyDir, 'orchestrator.sqlite-wal'), `${dbPath}-wal`)

    const report = await migrateLegacyProjects({ stateDir: state, now: () => NOW })
    expect(report.migrated).toBe(true)
    expect(report.projects).toEqual(['default'])
    expect(report.backupDir).toBeTruthy()
    const backup = new DatabaseSync(join(report.backupDir!, 'orchestrator.sqlite'), { readOnly: true })
    try {
      const row = backup.prepare('SELECT value FROM kv WHERE key = ?').get('wal-only') as { value?: string } | undefined
      expect(row?.value).toBe(JSON.stringify('recent'))
    } finally {
      backup.close()
    }
    const migrated = new Store(join(state, 'projects', 'default', 'orchestrator.sqlite'))
    try {
      expect(migrated.get<string>('wal-only')).toBe('recent')
    } finally {
      migrated.close()
    }
  })

  it('warns and still migrates a workspace whose legacy directory is missing', async () => {
    const root = tempRoot()
    const state = join(root, 'state')
    mkdirSync(state)
    const store = new Store(join(state, 'orchestrator.sqlite'))
    store.close()
    writeWorkspaces(state, [defaultWorkspace(state), alphaWorkspace(state)])

    const report = await migrateLegacyProjects({ stateDir: state, now: () => NOW })
    expect(report.migrated).toBe(true)
    expect(report.projects).toEqual(['default', 'alpha'])
    expect(report.warnings.join('\n')).toMatch(/alpha/)
    expect(report.warnings.join('\n')).toMatch(/missing/i)
    const reg = new ProjectRegistry({ stateDir: state })
    expect(reg.get('alpha')).toMatchObject({ name: 'Alpha', status: 'paused' })
    const alpha = new Store(join(state, 'projects', 'alpha', 'orchestrator.sqlite'))
    try {
      expect(alpha.settings().operatorId).toBe('local-operator')
      expect(alpha.settings().policy.sources.dsh?.allowed).toEqual([{ id: 'local-operator' }])
      expect(alpha.settings().executor.directory).toBe(join(state, 'workspaces', 'alpha', 'work'))
      expect(alpha.keys('security:audit:').length).toBeGreaterThan(0)
    } finally {
      alpha.close()
    }
    const environments = new ProjectEnvironmentStore({ hostStateDir: state })
    expect(environments.resolveByCwd(join(state, 'workspaces', 'alpha', 'work'))?.projectId).toBe('alpha')
  })

  it('leaves a recoverable journal when commit stops after staging and resumes idempotently', async () => {
    const root = tempRoot()
    const state = join(root, 'state')
    mkdirSync(state)
    const store = createDefaultLegacyStore(state, { operatorId: 'alice' })
    store.close()
    const alpha = createAlphaLegacyStore(state, { operatorId: 'bob', maxWorkers: 5 })
    alpha.close()
    writeWorkspaces(state, [defaultWorkspace(state), alphaWorkspace(state)])
    writeFileSync(join(state, 'projects'), 'blocked')

    await expect(migrateLegacyProjects({ stateDir: state, now: () => NOW })).rejects.toThrow()
    const journalPath = join(state, '.migration-journal.json')
    expect(existsSync(journalPath)).toBe(true)
    expect(existsSync(join(state, 'projects.json'))).toBe(false)
    expect(existsSync(join(state, 'orchestrator.sqlite'))).toBe(true)
    expect(existsSync(join(state, 'workspaces', 'alpha', 'orchestrator.sqlite'))).toBe(true)
    expect(existsSync(join(state, '.migration-lock'))).toBe(false)
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { backupDir: string; stagingDir: string }
    expect(existsSync(journal.backupDir)).toBe(true)
    expect(existsSync(journal.stagingDir)).toBe(true)

    rmSync(join(state, 'projects'), { force: true })
    const report = await migrateLegacyProjects({ stateDir: state, now: () => NOW })
    expect(report.migrated).toBe(true)
    expect(report.projects).toEqual(['default', 'alpha'])
    expect(report.backupDir).toBe(journal.backupDir)
    expect(existsSync(join(state, 'projects.json'))).toBe(true)
    expect(existsSync(join(state, '.migration-journal.json'))).toBe(false)
    expect(existsSync(join(state, 'orchestrator.sqlite'))).toBe(false)
    expect(existsSync(join(state, 'workspaces', 'alpha', 'orchestrator.sqlite'))).toBe(false)
    expect((await migrateLegacyProjects({ stateDir: state, now: () => NOW })).migrated).toBe(false)
  })

  it('resumes a partial rerun after some project directories were committed', async () => {
    const root = tempRoot()
    const state = join(root, 'state')
    mkdirSync(state)
    const store = createDefaultLegacyStore(state, { operatorId: 'alice' })
    store.close()
    const alpha = createAlphaLegacyStore(state, { operatorId: 'bob', maxWorkers: 5 })
    alpha.close()
    writeWorkspaces(state, [defaultWorkspace(state), alphaWorkspace(state)])
    mkdirSync(join(state, 'projects'))
    writeFileSync(join(state, 'projects', 'alpha'), 'blocked')

    await expect(migrateLegacyProjects({ stateDir: state, now: () => NOW })).rejects.toThrow()
    expect(existsSync(join(state, '.migration-journal.json'))).toBe(true)
    expect(existsSync(join(state, 'projects', 'default', 'orchestrator.sqlite'))).toBe(true)
    expect(existsSync(join(state, 'orchestrator.sqlite'))).toBe(true)
    expect(existsSync(join(state, 'workspaces', 'alpha', 'orchestrator.sqlite'))).toBe(true)
    expect(existsSync(join(state, '.migration-lock'))).toBe(false)

    rmSync(join(state, 'projects', 'alpha'), { force: true })
    const report = await migrateLegacyProjects({ stateDir: state, now: () => NOW })
    expect(report.migrated).toBe(true)
    expect(report.projects).toEqual(['default', 'alpha'])
    expect(existsSync(join(state, 'orchestrator.sqlite'))).toBe(false)
    expect(existsSync(join(state, 'workspaces', 'alpha', 'orchestrator.sqlite'))).toBe(false)
    expect(existsSync(join(state, 'projects', 'alpha', 'orchestrator.sqlite'))).toBe(true)
    expect(existsSync(join(state, '.migration-journal.json'))).toBe(false)
    const migrated = new Store(join(state, 'projects', 'default', 'orchestrator.sqlite'))
    try {
      expect(migrated.settings().operatorId).toBe('alice')
      expect(new SecurityService({ kv: migrated }).events({ action: 'project.migrate' })).toHaveLength(1)
    } finally {
      migrated.close()
    }
    expect((await migrateLegacyProjects({ stateDir: state, now: () => NOW })).migrated).toBe(false)
  })

  it('takes the strictest maxWorkers, reports globalMaxWorkers conflicts, and preserves custom executor directories', async () => {
    const root = tempRoot()
    const state = join(root, 'state')
    mkdirSync(state)
    const customDirectory = join(root, 'custom-beta')
    mkdirSync(customDirectory)
    const def = createDefaultLegacyStore(state, { maxWorkers: 4 })
    def.set('metrics:quota', { globalMaxWorkers: 5, workspaceQuotas: { default: { maxWorkers: 3 } } })
    def.close()
    const alpha = createAlphaLegacyStore(state, { maxWorkers: 5 })
    alpha.set('metrics:quota', { globalMaxWorkers: 2, workspaceQuotas: { alpha: { maxWorkers: 2 } } })
    alpha.close()
    mkdirSync(join(state, 'workspaces', 'beta'), { recursive: true })
    const beta = new Store(join(state, 'workspaces', 'beta', 'orchestrator.sqlite'))
    const betaSettings = beta.settings()
    beta.saveSettings(SettingsSchema.parse({
      ...betaSettings,
      executor: { ...betaSettings.executor, maxWorkers: 6, directory: customDirectory },
    }))
    beta.close()
    writeWorkspaces(state, [
      defaultWorkspace(state),
      alphaWorkspace(state, 'active'),
      { id: 'beta', name: 'Beta', status: 'active', stateDir: join(state, 'workspaces', 'beta'), createdAt: NOW, updatedAt: NOW },
    ])

    const report = await migrateLegacyProjects({ stateDir: state, now: () => NOW })
    expect(report.migrated).toBe(true)
    expect(report.projects).toEqual(['default', 'alpha', 'beta'])
    expect(report.warnings.join('\n')).toMatch(/globalMaxWorkers/)
    expect(new HostConfigStore({ stateDir: state }).get().globalMaxWorkers).toBe(2)
    const reg = new ProjectRegistry({ stateDir: state })
    expect(reg.get('default')?.maxWorkers).toBe(3)
    expect(reg.get('alpha')?.maxWorkers).toBe(2)
    expect(reg.get('beta')?.maxWorkers).toBe(6)
    const migratedBeta = new Store(join(state, 'projects', 'beta', 'orchestrator.sqlite'))
    try {
      expect(migratedBeta.settings().executor.directory).toBe(customDirectory)
    } finally {
      migratedBeta.close()
    }
    const environments = new ProjectEnvironmentStore({ hostStateDir: state })
    expect(environments.resolveByCwd(customDirectory)).toMatchObject({ projectId: 'beta', executionRoot: customDirectory })
  })

  it('rejects invalid project ids and symlink escapes without writing outside the state directory', async () => {
    const root = tempRoot()
    const outside = join(root, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'keep.txt'), 'keep')

    const state1 = join(root, 'state1')
    mkdirSync(state1)
    writeWorkspaces(state1, [
      defaultWorkspace(state1),
      { id: '../evil', name: 'Evil', status: 'active', stateDir: join(state1, 'workspaces', '../evil'), createdAt: NOW, updatedAt: NOW },
    ])
    await expect(migrateLegacyProjects({ stateDir: state1, now: () => NOW })).rejects.toThrow(/Invalid workspace id|Invalid project id/)
    expect(existsSync(join(state1, 'projects.json'))).toBe(false)
    expect(existsSync(join(root, 'evil'))).toBe(false)
    expect(existsSync(join(state1, '.migration-lock'))).toBe(false)

    const state2 = join(root, 'state2')
    mkdirSync(join(state2, 'workspaces'), { recursive: true })
    const link2 = join(state2, 'workspaces', 'alpha')
    symlinkSync(outside, link2)
    writeWorkspaces(state2, [defaultWorkspace(state2), alphaWorkspace(state2)])
    await expect(migrateLegacyProjects({ stateDir: state2, now: () => NOW })).rejects.toThrow(/symbolic link|symlink/i)
    expect(readdirSync(outside)).toEqual(['keep.txt'])
    expect(existsSync(join(state2, 'projects', 'alpha'))).toBe(false)
    expect(existsSync(join(state2, '.migration-lock'))).toBe(false)
    unlinkSync(link2)

    const state3 = join(root, 'state3')
    mkdirSync(state3)
    const legacy = new Store(join(state3, 'orchestrator.sqlite'))
    legacy.close()
    const link3 = join(state3, 'projects')
    symlinkSync(outside, link3)
    await expect(migrateLegacyProjects({ stateDir: state3, now: () => NOW })).rejects.toThrow(/symbolic link|symlink/i)
    expect(readdirSync(outside)).toEqual(['keep.txt'])
    expect(existsSync(join(state3, '.migration-lock'))).toBe(false)
    unlinkSync(link3)
  })

  it('skips archived legacy workspaces in environments so active projects can reuse their paths', async () => {
    const root = tempRoot()
    const state = join(root, 'state')
    mkdirSync(state)
    const archivedRoot = join(root, 'archived-root')
    mkdirSync(archivedRoot)
    const archivedWork = join(root, 'archived-work')
    mkdirSync(archivedWork)
    const def = createDefaultLegacyStore(state, { operatorId: 'alice' })
    def.close()
    mkdirSync(join(state, 'workspaces', 'old'), { recursive: true })
    const old = new Store(join(state, 'workspaces', 'old', 'orchestrator.sqlite'))
    try {
      const current = old.settings()
      old.saveSettings(SettingsSchema.parse({ ...current, executor: { ...current.executor, directory: archivedWork } }))
    } finally { old.close() }
    writeWorkspaces(state, [defaultWorkspace(state), {
      id: 'old', name: 'Old', status: 'archived', rootPath: archivedRoot,
      stateDir: join(state, 'workspaces', 'old'), createdAt: NOW, updatedAt: NOW,
    }])

    const report = await migrateLegacyProjects({ stateDir: state, now: () => NOW })
    expect(report.migrated).toBe(true)
    expect(report.projects).toEqual(['default', 'old'])
    expect(existsSync(join(state, 'projects', 'old', 'env.json'))).toBe(false)
    expect(existsSync(join(state, 'projects', 'old', 'gitconfig'))).toBe(false)
    const environments = new ProjectEnvironmentStore({ hostStateDir: state })
    expect(environments.list().map(entry => entry.projectId)).toEqual(['default'])
    expect(environments.resolveByCwd(archivedRoot)).toBeUndefined()
    expect(environments.resolveByCwd(archivedWork)).toBeUndefined()
    await writeHostDispatcher({ hostStateDir: state })
    const gitConfig = readFileSync(join(state, 'worker-gitconfig'), 'utf8')
    expect(gitConfig).not.toContain(archivedRoot)
    expect(gitConfig).not.toContain(archivedWork)

    const registry = new ProjectRegistry({ stateDir: state })
    const reused = registry.create({ name: 'Reused Root', rootPath: archivedRoot })
    await environments.write({
      projectId: reused.id, rootPath: archivedRoot, executionRoot: archivedWork,
      gitConfigPath: join(state, 'projects', reused.id, 'gitconfig'), workerBinDir: join(state, 'worker-bin'),
    })
    expect(environments.resolveByCwd(archivedWork)?.projectId).toBe(reused.id)
  })

  it('rolls back a deterministic environment overlap failure so the legacy state can be retried cleanly', async () => {
    const root = tempRoot()
    const state = join(root, 'state')
    mkdirSync(state)
    const overlapDirectory = join(root, 'shared-work')
    mkdirSync(overlapDirectory)
    const def = createDefaultLegacyStore(state, { operatorId: 'alice' })
    try {
      const current = def.settings()
      def.saveSettings(SettingsSchema.parse({ ...current, executor: { ...current.executor, directory: overlapDirectory } }))
    } finally { def.close() }
    const alpha = createAlphaLegacyStore(state, { operatorId: 'bob', directory: overlapDirectory })
    alpha.close()
    writeWorkspaces(state, [defaultWorkspace(state), alphaWorkspace(state, 'active')])

    await expect(migrateLegacyProjects({ stateDir: state, now: () => NOW })).rejects.toThrow(/overlap/i)
    expect(existsSync(join(state, '.migration-journal.json'))).toBe(false)
    expect(existsSync(join(state, 'projects', 'default'))).toBe(false)
    expect(existsSync(join(state, 'projects', 'alpha'))).toBe(false)
    expect(existsSync(join(state, 'orchestrator.sqlite'))).toBe(true)
    expect(existsSync(join(state, 'workspaces', 'alpha', 'orchestrator.sqlite'))).toBe(true)

    const fixedDirectory = join(root, 'alpha-fixed-work')
    mkdirSync(fixedDirectory)
    const alphaFix = new Store(join(state, 'workspaces', 'alpha', 'orchestrator.sqlite'))
    try {
      const current = alphaFix.settings()
      alphaFix.saveSettings(SettingsSchema.parse({ ...current, executor: { ...current.executor, directory: fixedDirectory } }))
    } finally { alphaFix.close() }
    const report = await migrateLegacyProjects({ stateDir: state, now: () => NOW })
    expect(report.migrated).toBe(true)
    expect(report.projects).toEqual(['default', 'alpha'])
    expect(existsSync(join(state, 'projects', 'alpha', 'env.json'))).toBe(true)
    expect(existsSync(join(state, 'projects', 'default', 'env.json'))).toBe(true)
  })

  it('returns migrated false with empty lists when no legacy state exists', async () => {
    const root = tempRoot()
    const state = join(root, 'state')
    mkdirSync(state)
    expect(await migrateLegacyProjects({ stateDir: state, now: () => NOW })).toEqual({ migrated: false, projects: [], warnings: [] })
    expect(readdirSync(state)).toEqual([])
    expect(await migrateLegacyProjects({ stateDir: join(root, 'absent'), now: () => NOW })).toEqual({ migrated: false, projects: [], warnings: [] })
  })
})
