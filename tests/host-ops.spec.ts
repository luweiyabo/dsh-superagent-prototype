/** Host operations: multi-project backup/verify/restore, manifest safety, health/metrics aggregation, bootstrap wiring, and host ops API. */
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Health } from '../src/sources/host.ts'
import type { DiagnosticCheck, BackupManifest } from '../src/app/ops.ts'
import { SecurityService } from '../src/app/security.ts'
import { Store } from '../src/app/store.ts'
import { SettingsSchema } from '../src/policy.ts'
import { startHostRuntime, type HostRuntimeHost } from './fixtures/host.ts'

vi.setConfig({ testTimeout: 30_000 })

const NOW = '2026-12-23T00:00:00.000Z'
const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'

let h: HostRuntimeHost | undefined
afterEach(async () => {
  try { await h?.stop() } finally { h = undefined; vi.restoreAllMocks() }
})

function mode(path: string): number {
  return statSync(path).mode & 0o777
}

function readKv(path: string, key: string): unknown {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value?: string } | undefined
    return row?.value === undefined ? undefined : JSON.parse(row.value)
  } finally {
    db.close()
  }
}

function executable(path: string, body = 'exit 0'): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

function setupProbe(argv: readonly string[]): string {
  const command = argv.join(' ')
  if (command.includes('api user')) return '{"login":"agent-bot","id":7}'
  if (command.includes('repos/')) {
    const repository = /repos\/([^\s/]+\/[^\s/]+)/.exec(command)?.[1] ?? 'acme/widgets'
    return JSON.stringify({ name: repository, push: true })
  }
  if (command.includes('auth status')) return JSON.stringify({ appId: 'cli_bot', brand: 'feishu', identities: { bot: { status: 'ready' } } })
  if (command.includes('config strict-mode')) return 'strict-mode: bot (source: profile)'
  if (command.includes('api GET /open-apis/bot/v3/info')) return JSON.stringify({ bot: { open_id: 'ou_bot', app_name: 'Widgets Bot' }, code: 0, msg: 'ok' })
  return ''
}

function writeBackupDir(directory: string, id: string, manifest: unknown): string {
  const path = join(directory, 'backups', id)
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'manifest.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
  return path
}

describe('host operations', () => {
  it('backs up multiple projects, verifies, restores isolated, and reports diagnostics and metrics', async () => {
    h = await startHostRuntime()
    const host = h
    const a = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha'), repository: 'acme/alpha' })
    const b = host.registry.create({ name: 'Beta', rootPath: host.dir('beta'), repository: 'acme/beta' })
    host.host.hostConfig.update({ globalMaxWorkers: 2 })
    const cellA = await host.host.ensureCell(a.id)
    await host.host.ensureCell(b.id)
    cellA.store.set('marker' as never, 'before' as never)

    const backup = await host.host.backup('test')
    expect(backup.id).toBeTruthy()
    expect(backup.label).toBe('test')
    expect(backup.path).toBe(join(host.directory, 'backups', backup.id))
    expect(backup.manifest.version).toBe(2)
    const manifest = backup.manifest as BackupManifest
    expect(manifest.createdAt).toBeTruthy()
    expect(manifest.stateFiles).toEqual(expect.arrayContaining(['projects.json', 'host-config.json', 'entry-bindings.json']))
    expect(manifest.projects?.map(project => project.id).sort()).toEqual([a.id, b.id].sort())
    expect(manifest.projects?.find(project => project.id === a.id)?.database).toBe('orchestrator.sqlite')
    expect(manifest.checksums && Object.keys(manifest.checksums).length).toBeGreaterThan(0)
    expect(existsSync(join(backup.path, 'projects.json'))).toBe(true)
    expect(existsSync(join(backup.path, 'host-config.json'))).toBe(true)
    expect(existsSync(join(backup.path, 'entry-bindings.json'))).toBe(true)
    expect(existsSync(join(backup.path, 'projects', a.id, 'orchestrator.sqlite'))).toBe(true)

    expect(mode(backup.path)).toBe(0o700)
    expect(mode(join(backup.path, 'projects'))).toBe(0o700)
    expect(mode(join(backup.path, 'projects', a.id))).toBe(0o700)
    expect(mode(join(backup.path, 'manifest.json'))).toBe(0o600)
    expect(mode(join(backup.path, 'projects.json'))).toBe(0o600)
    expect(mode(join(backup.path, 'projects', a.id, 'orchestrator.sqlite'))).toBe(0o600)

    const verified = await host.host.verifyBackup(backup.id)
    expect(verified.ok).toBe(true)
    expect(verified.checks.every(check => check.state !== 'error')).toBe(true)

    // Project-scoped ops backups remain inside the project state directory and never collide with host backups.
    const projectBackup = cellA.ops.backup('project-test')
    expect(projectBackup.path.startsWith(join(host.registry.stateDirOf(a.id), 'backups'))).toBe(true)
    expect(existsSync(join(host.directory, 'backups', projectBackup.id))).toBe(false)
    expect(host.host.backups().map(record => record.id)).toContain(backup.id)
    expect(host.host.backups().map(record => record.id)).not.toContain(projectBackup.id)

    const dry = await host.host.restoreBackup(backup.id, { dryRun: true })
    expect(dry.restored).toBe(false)
    expect(existsSync(join(host.directory, 'restore', backup.id))).toBe(false)

    cellA.store.set('marker' as never, 'after' as never)
    const restored = await host.host.restoreBackup(backup.id)
    expect(restored.restored).toBe(true)
    expect(restored.path).toBe(join(host.directory, 'restore', backup.id))
    expect(existsSync(join(restored.path!, 'projects.json'))).toBe(true)
    expect(existsSync(join(restored.path!, 'host-config.json'))).toBe(true)
    expect(existsSync(join(restored.path!, 'entry-bindings.json'))).toBe(true)
    expect(existsSync(join(restored.path!, 'projects', a.id, 'orchestrator.sqlite'))).toBe(true)
    expect(readKv(join(restored.path!, 'projects', a.id, 'orchestrator.sqlite'), 'marker')).toBe('before')
    expect(readKv(join(host.registry.stateDirOf(a.id), 'orchestrator.sqlite'), 'marker')).toBe('after')

    const diag = await host.host.diagnostics()
    expect(diag.checks.some(check => check.id.includes('projects'))).toBe(true)
    expect(diag.projects[a.id]).toBeTruthy()
    expect(diag.projects[b.id]).toBeTruthy()
    const metrics = await host.host.metrics()
    expect(metrics.projects[a.id]).toBeTruthy()
    expect(metrics.projects[b.id]).toBeTruthy()
    expect(metrics.global).toBeTruthy()
    expect(JSON.stringify(metrics.global)).toContain(a.id)
  })

  it('rejects traversal and absolute project ids, malformed manifests, and checksum tampering', async () => {
    h = await startHostRuntime()
    const host = h
    const a = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha') })
    await host.host.ensureCell(a.id)
    const backup = await host.host.backup('valid')
    const backupsDir = join(host.directory, 'backups')

    for (const [id, manifest] of [
      ['traversal-id', { version: 2, createdAt: NOW, projects: [{ id: '../escape', database: 'orchestrator.sqlite' }] }],
      ['absolute-id', { version: 2, createdAt: NOW, projects: [{ id: '/tmp/escape', database: 'orchestrator.sqlite' }] }],
      ['slash-id', { version: 2, createdAt: NOW, projects: [{ id: 'a/b', database: 'orchestrator.sqlite' }] }],
      ['traversal-db', { version: 2, createdAt: NOW, projects: [{ id: a.id, database: '../escape.sqlite' }] }],
      ['traversal-state', { version: 2, createdAt: NOW, stateFiles: ['../projects.json'] }],
      ['traversal-project-file', { version: 2, createdAt: NOW, projects: [{ id: a.id, database: 'orchestrator.sqlite', files: ['../env.json'] }] }],
      ['traversal-checksum', { version: 2, createdAt: NOW, checksums: { '../outside': '0'.repeat(64) } }],
      ['missing-checksums', { version: 2, createdAt: NOW, projects: [] }],
      ['missing-projects', { version: 2, createdAt: NOW, checksums: {} }],
      ['v2-empty', { version: 2, createdAt: NOW }],
    ] as const) {
      writeBackupDir(host.directory, id, manifest)
      const checked = await host.host.verifyBackup(id)
      expect(checked.ok, id).toBe(false)
      expect(checked.checks.some(check => check.id === 'manifest' && check.state === 'error'), id).toBe(true)
    }
    expect((await host.host.restoreBackup('missing-checksums')).restored).toBe(false)

    writeBackupDir(host.directory, 'malformed', '{not json')
    expect((await host.host.verifyBackup('malformed')).ok).toBe(false)
    expect(host.host.backups().map(record => record.id)).not.toContain('malformed')
    expect(host.host.backups().map(record => record.id)).not.toContain('traversal-id')
    expect(host.host.backups().map(record => record.id)).not.toContain('missing-checksums')

    const tampered = await host.host.backup('tampered')
    const manifestPath = join(tampered.path, 'manifest.json')
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest
    const firstKey = Object.keys(parsed.checksums ?? {})[0]!
    parsed.checksums![firstKey] = '0'.repeat(64)
    writeFileSync(manifestPath, JSON.stringify(parsed, null, 2))
    const checksumResult = await host.host.verifyBackup(tampered.id)
    expect(checksumResult.ok).toBe(false)
    expect(checksumResult.checks.some(check => check.id === 'checksums' && check.state === 'error')).toBe(true)

    const altered = await host.host.backup('altered')
    const alteredFile = join(altered.path, 'projects', a.id, 'orchestrator.sqlite')
    writeFileSync(alteredFile, Buffer.concat([readFileSync(alteredFile), Buffer.from('tamper')]))
    expect((await host.host.verifyBackup(altered.id)).ok).toBe(false)

    expect((await host.host.verifyBackup(backup.id)).ok).toBe(true)
    expect((await host.host.verifyBackup('../escape')).ok).toBe(false)
  })

  it('rejects symlink escapes in backup sources and restore targets', async () => {
    h = await startHostRuntime()
    const host = h
    const a = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha') })
    await host.host.ensureCell(a.id)
    const backup = await host.host.backup('symlink-source')
    const projectDir = join(backup.path, 'projects', a.id)
    const outsideFile = join(host.directory, 'outside-env.json')
    const envPath = join(projectDir, 'env.json')
    writeFileSync(outsideFile, readFileSync(envPath))
    unlinkSync(envPath)
    symlinkSync(outsideFile, envPath)
    const verified = await host.host.verifyBackup(backup.id)
    expect(verified.ok).toBe(false)
    expect(verified.checks.some(check => check.state === 'error' && /symbolic link|symlink/i.test(check.detail))).toBe(true)
    expect((await host.host.restoreBackup(backup.id)).restored).toBe(false)

    const fresh = await host.host.backup('symlink-target')
    const restoreRoot = join(host.directory, 'restore')
    mkdirSync(restoreRoot, { recursive: true })
    const outsideDir = host.dir('outside-restore')
    symlinkSync(outsideDir, join(restoreRoot, fresh.id))
    const rejected = await host.host.restoreBackup(fresh.id)
    expect(rejected.restored).toBe(false)
    expect(rejected.checks.some(check => check.state === 'error')).toBe(true)
    expect(existsSync(join(outsideDir, 'projects.json'))).toBe(false)
  })

  it('keeps a consistent snapshot when backing up during concurrent project writes', async () => {
    h = await startHostRuntime()
    const host = h
    const a = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha') })
    const cell = await host.host.ensureCell(a.id)
    cell.store.atomic(() => {
      cell.store.set('concurrent:a' as never, 1 as never)
      cell.store.set('concurrent:b' as never, 1 as never)
    })
    let writing = true
    let value = 1
    const writer = (async () => {
      while (writing) {
        value += 1
        const current = value
        cell.store.atomic(() => {
          cell.store.set('concurrent:a' as never, current as never)
          cell.store.set('concurrent:b' as never, current as never)
        })
        await new Promise<void>(resolve => setImmediate(resolve))
      }
    })()
    await new Promise<void>(resolve => setImmediate(resolve))
    const backup = await host.host.backup('concurrent')
    writing = false
    await writer
    expect((await host.host.verifyBackup(backup.id)).ok).toBe(true)
    const restored = await host.host.restoreBackup(backup.id)
    expect(restored.restored).toBe(true)
    const restoredDb = join(restored.path!, 'projects', a.id, 'orchestrator.sqlite')
    const left = readKv(restoredDb, 'concurrent:a')
    const right = readKv(restoredDb, 'concurrent:b')
    expect(left).toBe(right)
    expect(Number(left)).toBeGreaterThanOrEqual(1)
  })

  it('aggregates project health and metrics without hiding ready projects and redacts secrets', async () => {
    h = await startHostRuntime()
    const host = h
    const a = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha') })
    const b = host.registry.create({ name: 'Beta', rootPath: host.dir('beta') })
    const ca = await host.host.ensureCell(a.id)
    const cb = await host.host.ensureCell(b.id)
    const envMarker = 'env-only-marker-xyz'
    const executorBlock = ca.settings.block('executor')
    await ca.settings.save('executor', { ...executorBlock.value as Record<string, unknown>, blockedCommands: [envMarker] },
      executorBlock.revision, 'panel')
    expect(readFileSync(join(host.registry.stateDirOf(a.id), 'env.json'), 'utf8')).toContain(envMarker)
    ;(ca.health as Record<string, Health>).worker = { state: 'error', detail: `failed with ${SECRET}`, at: NOW }
    ca.metrics.counter('tokens', { token: SECRET })

    const health = host.host.health()
    expect(health[`projects.${a.id}.worker`]).toMatchObject({ state: 'error' })
    expect(health[`projects.${a.id}.worker`]?.detail).toContain('[REDACTED]')
    const healthSerialized = JSON.stringify(health)
    expect(healthSerialized).not.toContain(SECRET)
    expect(healthSerialized).not.toContain('env.json')
    expect(healthSerialized).not.toContain(envMarker)
    expect(health[`projects.${b.id}.runtime`]).toMatchObject({ state: 'ready' })
    expect(cb.health.runtime?.state).toBe('ready')
    expect(health.runtime).toMatchObject({ state: 'ready' })

    const metrics = host.host.metrics()
    expect(metrics.projects[a.id]).toBeTruthy()
    expect(metrics.projects[b.id]).toBeTruthy()
    const serialized = JSON.stringify(metrics)
    expect(serialized).not.toContain(SECRET)
    expect(serialized).not.toContain(envMarker)
    expect(serialized).toContain('[REDACTED]')
    expect(serialized).toContain(`"projectId":"${a.id}"`)

    // A corrupt project database stays isolated in diagnostics and does not hide another project's checks.
    const corrupt = host.registry.create({ name: 'Corrupt', rootPath: host.dir('corrupt') })
    const dbPath = join(host.registry.stateDirOf(corrupt.id), 'orchestrator.sqlite')
    const raw = new DatabaseSync(dbPath)
    raw.prepare("UPDATE kv SET value=? WHERE key='schema'").run('99')
    raw.close()
    const diag = await host.host.diagnostics()
    expect(diag.checks.some(check => check.id.includes('projects'))).toBe(true)
    const aEntry = diag.projects[a.id] as { checks: DiagnosticCheck[] }
    const bEntry = diag.projects[b.id] as { checks: DiagnosticCheck[] }
    const corruptEntry = diag.projects[corrupt.id] as { checks: DiagnosticCheck[] }
    expect(aEntry.checks.some(check => check.id === 'database' && check.state === 'ok')).toBe(true)
    expect(bEntry.checks.some(check => check.id === 'database' && check.state === 'ok')).toBe(true)
    expect(corruptEntry.checks.some(check => check.state === 'error')).toBe(true)
    expect(JSON.stringify(diag)).not.toContain(SECRET)
    expect(JSON.stringify(diag)).not.toContain(envMarker)
  })

  it('isolates malformed host config and bindings files from per-project diagnostics', async () => {
    h = await startHostRuntime()
    const host = h
    const a = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha') })
    await host.host.ensureCell(a.id)
    writeFileSync(join(host.directory, 'host-config.json'), '{not json')
    writeFileSync(join(host.directory, 'entry-bindings.json'), '{not json')
    const diag = await host.host.diagnostics()
    expect(diag.checks.filter(check => check.id === 'registry')).toHaveLength(1)
    expect(diag.checks.find(check => check.id === 'registry')?.state).toBe('ok')
    expect(diag.checks.find(check => check.id === 'hostConfig')?.state).toBe('error')
    expect(diag.checks.find(check => check.id === 'entryBindings')?.state).toBe('error')
    expect(diag.checks.filter(check => check.id === 'projects')).toHaveLength(1)
    expect(diag.projects[a.id]).toBeTruthy()
    const entry = diag.projects[a.id] as { checks: DiagnosticCheck[] }
    expect(entry.checks.some(check => check.id === 'database' && check.state === 'ok')).toBe(true)
  })

  it('bootstraps operator identity, environment, bindings, host dispatcher, and refreshes them idempotently', async () => {
    let ghCli!: string
    let larkCli!: string
    h = await startHostRuntime({ probe: setupProbe, seed: directory => {
      ghCli = executable(join(directory, 'gh-bot'))
      larkCli = executable(join(directory, 'lark-bot'))
    } })
    const host = h
    const project = host.registry.create({ name: 'Boot', rootPath: host.dir('boot'), repository: 'acme/boot' })
    expect(host.host.entryBindings.find('github-repo', 'acme/boot')).toBe(project.id)
    const seeded = new Store(join(host.registry.stateDirOf(project.id), 'orchestrator.sqlite'))
    try {
      const current = seeded.settings()
      seeded.saveSettings(SettingsSchema.parse({ ...current, sources: {
        github: { enabled: true, config: { repository: 'acme/boot', cli: ghCli } },
        feishu: { enabled: true, config: { cli: larkCli, chats: [{ chatId: 'oc_boot', listen: 'mentions' }], directMessages: false } },
      } }))
    } finally { seeded.close() }

    const cell = await host.host.ensureCell(project.id)
    const settings = cell.store.settings()
    expect(settings.operatorId).toBe('local-operator')
    expect(settings.sources.dsh).toMatchObject({ enabled: true })
    expect(settings.policy.sources.dsh?.allowed).toEqual([{ id: 'local-operator' }])
    const security = new SecurityService({ kv: cell.store })
    expect(security.events({ action: 'dsh.bootstrap' })).toHaveLength(1)

    const projectDir = host.registry.stateDirOf(project.id)
    const envPath = join(projectDir, 'env.json')
    const env = JSON.parse(readFileSync(envPath, 'utf8')) as Record<string, unknown>
    expect(env).toMatchObject({
      projectId: project.id,
      rootPath: project.rootPath,
      executionRoot: join(projectDir, 'work'),
      gitConfigPath: join(host.directory, 'projects', project.id, 'gitconfig'),
      workerBinDir: join(host.directory, 'worker-bin'),
      managedCheckout: join(host.directory, 'projects', project.id, 'repo'),
      githubCli: ghCli,
      githubLogin: 'agent-bot',
      feishuCli: larkCli,
      blockedCommands: [],
    })
    expect(mode(envPath)).toBe(0o600)
    expect(host.host.entryBindings.find('github-repo', 'acme/boot')).toBe(project.id)
    expect(host.host.entryBindings.find('feishu-chat', 'cli_bot:ou_bot:oc_boot')).toBe(project.id)
    const index = JSON.parse(readFileSync(join(host.directory, 'dispatch-index.json'), 'utf8')) as { projects: Array<Record<string, unknown>> }
    expect(index.projects).toEqual(expect.arrayContaining([expect.objectContaining({
      projectId: project.id, managedCheckout: join(host.directory, 'projects', project.id, 'repo'), rootPath: project.rootPath,
    })]))
    const hostGit = readFileSync(join(host.directory, 'worker-gitconfig'), 'utf8')
    expect(hostGit).toContain(`includeIf "gitdir:${project.rootPath}/"`)
    expect(hostGit).toContain(`includeIf "gitdir:${join(projectDir, 'work')}/"`)
    expect(hostGit).toContain(`includeIf "gitdir:${join(host.directory, 'projects', project.id, 'repo')}/"`)

    // Changing executor settings refreshes env and the installed host dispatcher without changing host PATH.
    const originalPath = process.env.PATH
    const block = cell.settings.block('executor')
    await cell.settings.save('executor', { ...block.value as Record<string, unknown>, blockedCommands: ['curl'] }, block.revision, 'panel')
    const updated = JSON.parse(readFileSync(envPath, 'utf8')) as { blockedCommands: string[] }
    expect(updated.blockedCommands).toEqual(['curl'])
    expect(existsSync(join(host.directory, 'worker-bin', 'curl'))).toBe(true)
    expect(process.env.PATH).toBe(originalPath)

    // Repeated cell startup is idempotent and does not write another bootstrap audit.
    await host.host.unloadCell(project.id)
    await host.host.ensureCell(project.id)
    const reloaded = host.host.cell(project.id)!
    expect(new SecurityService({ kv: reloaded.store }).events({ action: 'dsh.bootstrap' })).toHaveLength(1)

    // A project with an existing operator keeps it and gains the DSH allowlist entry.
    const other = host.registry.create({ name: 'Operator', rootPath: host.dir('operator') })
    const otherStore = new Store(join(host.registry.stateDirOf(other.id), 'orchestrator.sqlite'))
    try {
      const current = otherStore.settings()
      const { dsh: _dsh, ...sources } = current.sources
      otherStore.saveSettings(SettingsSchema.parse({ ...current, operatorId: 'alice', sources,
        policy: { ...current.policy, sources: { ...current.policy.sources, dsh: { allowed: [], admission: {} } } } }))
    } finally { otherStore.close() }
    const otherCell = await host.host.ensureCell(other.id)
    expect(otherCell.store.settings().operatorId).toBe('alice')
    expect(otherCell.store.settings().policy.sources.dsh?.allowed).toEqual([{ id: 'alice' }])
  })

  it('keeps an unbound legacy project usable without inventing a rootPath or primary Session', async () => {
    h = await startHostRuntime()
    const host = h
    const legacy = host.registry.adopt({ id: 'legacy', name: 'Legacy', status: 'active', createdAt: NOW, updatedAt: NOW })
    expect(legacy.rootPath).toBeUndefined()
    const cell = await host.host.ensureCell(legacy.id)
    expect(cell.configured()).toBe(true)
    await expect(host.host.ensurePrimarySession('legacy')).rejects.toThrow(/rootPath|directory/i)
    const env = JSON.parse(readFileSync(join(host.registry.stateDirOf('legacy'), 'env.json'), 'utf8')) as Record<string, unknown>
    expect(env.rootPath).toBeUndefined()
    expect(env.projectId).toBe('legacy')
    expect(env.executionRoot).toBe(join(host.registry.stateDirOf('legacy'), 'work'))
    // Legacy/manual flow still works and host diagnostics/health include the project.
    cell.receive({ id: 'legacy-manual', source: 'manual', threads: [{ source: 'manual', id: 'legacy-manual' }],
      actor: { source: 'manual', id: 'alice' }, human: true, addressed: 'direct', at: NOW, text: 'legacy', meta: {} })
    await cell.idle()
    expect(cell.store.triggers.get('legacy-manual')).toBeTruthy()
    expect(host.host.health()['projects.legacy.runtime']).toBeTruthy()
    expect((await host.host.diagnostics()).projects.legacy).toBeTruthy()
  })

  it('exposes host ops backup, verification, restore, diagnostics, and aggregate metrics over HTTP', async () => {
    h = await startHostRuntime()
    const host = h
    const a = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha') })
    await host.host.ensureCell(a.id)
    const ops = await host.api('GET', 'ops')
    expect(ops.status).toBe(200)
    expect(ops.body).toMatchObject({ stateDir: host.directory, checks: expect.any(Array), backups: expect.any(Array),
      projects: expect.objectContaining({ [a.id]: expect.anything() }) })
    expect((ops.body.checks as DiagnosticCheck[]).some(check => check.id.includes('projects'))).toBe(true)

    const created = await host.api('POST', 'ops/backup', { label: 'api' })
    expect(created.status).toBe(200)
    const id = created.body.id as string
    expect(id).toBeTruthy()
    expect((await host.api('POST', `ops/backups/${id}/verify`)).body).toMatchObject({ ok: true })
    const dry = await host.api('POST', `ops/backups/${id}/restore`, { dryRun: true })
    expect(dry.body).toMatchObject({ restored: false })
    expect(existsSync(join(host.directory, 'restore', id))).toBe(false)
    const restored = await host.api('POST', `ops/backups/${id}/restore`, {})
    expect(restored.body).toMatchObject({ restored: true })

    const diag = await host.api('GET', 'ops/diagnostics')
    expect(diag.status).toBe(200)
    expect(diag.body).toMatchObject({ checks: expect.any(Array), projects: expect.objectContaining({ [a.id]: expect.anything() }) })
    const metrics = await host.api('GET', 'metrics/aggregate')
    expect(metrics.status).toBe(200)
    expect(metrics.body).toMatchObject({
      projects: expect.objectContaining({ [a.id]: expect.anything() }),
      global: expect.anything(),
    })
  })
})
