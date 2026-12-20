/** Operational diagnostics, consistent backups, verification, isolated restore, retention, and upgrade checks. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OpsService, type OpsStore } from '../src/app/ops.ts'
import { SCHEMA_VERSION, Store } from '../src/app/store.ts'
import type { KVLike } from '../src/app/metrics.ts'

function memoryKV(): KVLike {
  const data = new Map<string, string>()
  return {
    get: <V>(key: string): V | undefined => {
      const raw = data.get(key)
      return raw === undefined ? undefined : JSON.parse(raw) as V
    },
    set: <V>(key: string, value: V): void => { data.set(key, JSON.stringify(value)) },
    delete: (key: string): void => { data.delete(key) },
    keys: (prefix: string): string[] => [...data.keys()].filter(key => key.startsWith(prefix)).sort(),
  }
}

function readMarker(path: string, key = 'marker'): unknown {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value?: unknown } | undefined
    return row?.value === undefined ? undefined : JSON.parse(String(row.value))
  } finally {
    db.close()
  }
}

let directory: string
let stateDir: string
let store: Store

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ops-'))
  stateDir = join(directory, 'state')
  mkdirSync(stateDir)
  store = new Store(join(stateDir, 'orchestrator.sqlite'))
})

afterEach(() => {
  try { store.close() } catch { /* already closed */ }
  rmSync(directory, { recursive: true, force: true })
})

describe('diagnostics and configuration', () => {
  it('reports database, WAL, schema, state directory, disk, and backup checks', () => {
    store.set('marker', 'value')
    const ops = new OpsService({ stateDir, store, now: () => '2026-12-20T10:00:00.000Z' })
    const diagnostics = ops.diagnostics()
    expect(diagnostics).toMatchObject({
      at: '2026-12-20T10:00:00.000Z',
      stateDir,
      databasePath: join(stateDir, 'orchestrator.sqlite'),
      backups: [],
    })
    expect(diagnostics.databaseBytes).toBeGreaterThan(0)
    expect(diagnostics.walBytes).toBeGreaterThanOrEqual(0)
    expect(typeof diagnostics.disk.lowDisk).toBe('boolean')
    expect(diagnostics.checks.find(check => check.id === 'database')?.state).toBe('ok')
    expect(diagnostics.checks.find(check => check.id === 'stateDir')?.state).toBe('ok')
    expect(diagnostics.checks.find(check => check.id === 'wal')?.state).toBe('ok')
    expect(diagnostics.checks.find(check => check.id === 'schema')).toMatchObject({
      state: 'ok', detail: expect.stringContaining(String(SCHEMA_VERSION)),
    })
    expect(diagnostics.checks.map(check => check.id)).toEqual(['stateDir', 'database', 'wal', 'disk', 'schema'])
  })

  it('applies the low-disk threshold and persists configuration in KV or store KV', () => {
    const ops = new OpsService({ stateDir, store, now: () => '2026-12-20T10:00:00.000Z' })
    ops.configure({ lowDiskPercent: 100, maxBackups: 3, backupDir: 'custom-backups', retentionDays: 7 })
    expect(ops.config()).toMatchObject({
      lowDiskPercent: 100,
      maxBackups: 3,
      backupDir: join(stateDir, 'custom-backups'),
      retentionDays: 7,
    })
    const low = ops.diagnostics()
    expect(low.disk.lowDisk).toBe(true)
    expect(low.checks.find(check => check.id === 'disk')?.state).toBe('warn')

    ops.configure({ lowDiskPercent: 0 })
    const healthy = ops.diagnostics()
    expect(healthy.disk.lowDisk).toBe(false)
    expect(healthy.checks.find(check => check.id === 'disk')?.state).toBe('ok')

    const reopened = new OpsService({ stateDir, store })
    expect(reopened.config()).toMatchObject({ lowDiskPercent: 0, maxBackups: 3, backupDir: join(stateDir, 'custom-backups'), retentionDays: 7 })

    const kv = memoryKV()
    const withKv = new OpsService({ stateDir, store, kv })
    withKv.configure({ maxBackups: 5, lowDiskPercent: 25 })
    expect(new OpsService({ stateDir, store, kv }).config()).toMatchObject({ maxBackups: 5, lowDiskPercent: 25 })
  })
})

describe('backups and verification', () => {
  it('creates a consistent snapshot with manifest, state files, verification, and retention', () => {
    store.set('marker', 'before')
    writeFileSync(join(stateDir, 'workspaces.json'), JSON.stringify({ workspaces: ['a'] }))
    writeFileSync(join(stateDir, 'worker-gitconfig'), 'sensitive credential config')
    let clock = '2026-12-20T10:00:00.000Z'
    const ops = new OpsService({ stateDir, store, now: () => clock })
    const first = ops.backup('before-upgrade')
    expect(first).toMatchObject({
      label: 'before-upgrade',
      at: clock,
      schemaVersion: SCHEMA_VERSION,
      manifest: {
        database: 'orchestrator.sqlite',
        createdAt: clock,
        version: 1,
        label: 'before-upgrade',
        schemaVersion: SCHEMA_VERSION,
        stateFiles: ['workspaces.json'],
      },
    })
    expect(first.bytes).toBeGreaterThan(0)
    expect(existsSync(join(first.path, 'orchestrator.sqlite'))).toBe(true)
    expect(existsSync(join(first.path, 'manifest.json'))).toBe(true)
    expect(existsSync(join(first.path, 'workspaces.json'))).toBe(true)
    expect(existsSync(join(first.path, 'worker-gitconfig'))).toBe(false)
    expect(readMarker(join(first.path, 'orchestrator.sqlite'))).toBe('before')

    const manifest = JSON.parse(readFileSync(join(first.path, 'manifest.json'), 'utf8')) as Record<string, unknown>
    expect(manifest).toMatchObject({ database: 'orchestrator.sqlite', version: 1, bytes: first.bytes, label: 'before-upgrade' })
    expect(ops.backups().map(record => record.id)).toEqual([first.id])
    const verified = ops.verifyBackup(first.id)
    expect(verified.ok).toBe(true)
    expect(verified.checks.map(check => check.id)).toEqual(['manifest', 'database', 'stateFiles', 'integrity'])
    expect(verified.checks.every(check => check.state === 'ok')).toBe(true)

    ops.configure({ maxBackups: 2 })
    clock = '2026-12-20T10:01:00.000Z'
    const second = ops.backup()
    clock = '2026-12-20T10:02:00.000Z'
    const third = ops.backup('latest')
    expect(ops.backups().map(record => record.id)).toEqual([third.id, second.id])
    expect(existsSync(first.path)).toBe(false)

    const reopened = new OpsService({ stateDir, store })
    expect(reopened.config().maxBackups).toBe(2)
    expect(reopened.backups().map(record => record.id)).toEqual([third.id, second.id])
  })

  it('fails verification for missing, malformed, and corrupt backups and skips malformed manifests when listing', () => {
    store.set('marker', 'value')
    const ops = new OpsService({ stateDir, store, now: () => '2026-12-20T10:00:00.000Z' })
    const backup = ops.backup()
    expect(ops.verifyBackup(backup.id).ok).toBe(true)
    expect(ops.verifyBackup('missing').ok).toBe(false)
    expect(ops.verifyBackup('../escape').ok).toBe(false)

    const backupDir = join(stateDir, 'backups')
    const corrupt = join(backupDir, 'corrupt-1')
    mkdirSync(corrupt)
    writeFileSync(join(corrupt, 'manifest.json'), JSON.stringify({ database: 'orchestrator.sqlite', createdAt: '2026-12-20T11:00:00.000Z', version: 1 }))
    writeFileSync(join(corrupt, 'orchestrator.sqlite'), 'not a sqlite database')
    const corruptResult = ops.verifyBackup('corrupt-1')
    expect(corruptResult.ok).toBe(false)
    expect(corruptResult.checks.find(check => check.id === 'integrity')?.state).toBe('error')

    const malformed = join(backupDir, 'malformed-1')
    mkdirSync(malformed)
    writeFileSync(join(malformed, 'manifest.json'), '{not json')
    expect(ops.backups().map(record => record.id)).not.toContain('malformed-1')

    for (const [id, manifest] of [
      ['traversal-db', { database: '../escape.sqlite', createdAt: '2026-12-20T11:00:00.000Z', version: 1 }],
      ['traversal-wal', { database: 'orchestrator.sqlite', wal: '../orchestrator.sqlite-wal', createdAt: '2026-12-20T11:00:00.000Z', version: 1 }],
      ['traversal-state', { database: 'orchestrator.sqlite', stateFiles: ['../workspaces.json'], createdAt: '2026-12-20T11:00:00.000Z', version: 1 }],
    ] as const) {
      const directory = join(backupDir, id)
      mkdirSync(directory)
      writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
      expect(ops.verifyBackup(id).ok).toBe(false)
      expect(ops.backups().map(record => record.id)).not.toContain(id)
    }
  })
})

describe('restore and upgrades', () => {
  it('dry-runs by default and restores into a separate directory with a pre-restore copy', async () => {
    store.set('marker', 'before')
    writeFileSync(join(stateDir, 'workspaces.json'), JSON.stringify({ workspaces: ['a'] }))
    const clock = '2026-12-20T10:00:00.000Z'
    const ops = new OpsService({ stateDir, store, now: () => clock })
    const backup = ops.backup('snapshot')
    store.set('marker', 'after')

    const dry = await ops.restoreBackup(backup.id)
    expect(dry.restored).toBe(false)
    expect(dry.path).toBe(join(stateDir, 'restore', backup.id))
    expect(dry.checks.some(check => check.id === 'restore' && check.state === 'ok')).toBe(true)
    expect(existsSync(dry.path!)).toBe(false)

    const target = join(stateDir, 'restore', 'restored')
    const restored = await ops.restoreBackup(backup.id, { dryRun: false, restoreDir: target })
    expect(restored.restored).toBe(true)
    expect(restored.path).toBe(target)
    expect(restored.checks.some(check => check.id === 'preRestore' && check.state === 'ok')).toBe(true)
    expect(restored.checks.some(check => check.id === 'restore' && check.state === 'ok')).toBe(true)
    expect(readMarker(join(target, 'orchestrator.sqlite'))).toBe('before')
    expect(readFileSync(join(target, 'workspaces.json'), 'utf8')).toContain('workspaces')
    expect(store.get('marker')).toBe('after')

    const preRestores = readdirSync(stateDir).filter(name => name.includes('.pre-restore-'))
    expect(preRestores).toHaveLength(1)
    expect(readMarker(join(stateDir, preRestores[0]!))).toBe('after')

    const defaultRestore = await ops.restoreBackup(backup.id, { dryRun: false })
    expect(defaultRestore.restored).toBe(true)
    expect(defaultRestore.path).toBe(join(stateDir, 'restore', backup.id))
    expect(readMarker(join(defaultRestore.path!, 'orchestrator.sqlite'))).toBe('before')
    expect(readdirSync(stateDir).filter(name => name.includes('.pre-restore-'))).toHaveLength(2)

    const failed = await ops.restoreBackup('missing', { dryRun: false })
    expect(failed.restored).toBe(false)
    expect(failed.checks.some(check => check.state === 'error')).toBe(true)
    for (const restoreDir of ['..', '.', stateDir, join(directory, 'outside'), join(stateDir, 'orchestrator.sqlite')]) {
      const rejected = await ops.restoreBackup(backup.id, { dryRun: false, restoreDir })
      expect(rejected.restored).toBe(false)
      expect(rejected.checks.some(check => check.id === 'restore' && check.state === 'error')).toBe(true)
    }
  })

  it('checks schema versions against this build and the required schema', () => {
    const ops = new OpsService({ stateDir, store })
    const current = ops.upgradeCheck()
    expect(current).toMatchObject({ ok: true, requiredSchema: SCHEMA_VERSION, schemaVersion: SCHEMA_VERSION, migrationStatus: 'current' })
    expect(current.checks.find(check => check.id === 'schema')?.state).toBe('ok')
    expect(ops.upgradeCheck(SCHEMA_VERSION + 1)).toMatchObject({ ok: false, requiredSchema: SCHEMA_VERSION + 1 })
    expect(ops.upgradeCheck(SCHEMA_VERSION + 1).checks.find(check => check.id === 'schema')?.detail).toContain('newer than this build supports')
    expect(ops.migrationStatus()).toMatchObject({ schemaVersion: SCHEMA_VERSION, latest: SCHEMA_VERSION, oldest: 10, state: 'current' })

    const fake = (schema: number): OpsStore => ({
      db: { exec: () => undefined },
      get: <V>(key: string): V | undefined => key === 'schema' ? schema as V : undefined,
    })
    const tooNew = new OpsService({ stateDir, store: fake(SCHEMA_VERSION + 1) }).upgradeCheck()
    expect(tooNew).toMatchObject({ ok: false, schemaVersion: SCHEMA_VERSION + 1, migrationStatus: 'too_new' })
    expect(tooNew.checks.find(check => check.id === 'schema')?.state).toBe('error')

    const tooOld = new OpsService({ stateDir, store: fake(9) }).upgradeCheck()
    expect(tooOld).toMatchObject({ ok: false, schemaVersion: 9, migrationStatus: 'too_old' })
    expect(tooOld.checks.find(check => check.id === 'schema')?.detail).toContain('predates schema 10')

    const upgradeRequired = new OpsService({ stateDir, store: fake(SCHEMA_VERSION - 1) }).upgradeCheck()
    expect(upgradeRequired).toMatchObject({ ok: false, schemaVersion: SCHEMA_VERSION - 1, migrationStatus: 'upgrade_required' })
    expect(upgradeRequired.checks.find(check => check.id === 'schema')?.state).toBe('error')

    const allowedOld = new OpsService({ stateDir, store: fake(SCHEMA_VERSION - 1) }).upgradeCheck(SCHEMA_VERSION - 1)
    expect(allowedOld).toMatchObject({ ok: true, requiredSchema: SCHEMA_VERSION - 1, migrationStatus: 'upgrade_required' })
    expect(allowedOld.checks.find(check => check.id === 'schema')?.state).toBe('warn')
  })
})
