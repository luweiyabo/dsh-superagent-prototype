/** Host and project management HTTP API: registry CRUD, actions, project routes, quota, ops, redaction, and legacy delegation. */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { Health } from '../src/sources/host.ts'
import type { Trigger } from '../src/core/index.ts'
import { githubKind } from '../src/sources/github.ts'
import { SettingsSchema } from '../src/policy.ts'
import { Store } from '../src/app/store.ts'
import { registerHostHttp } from '../src/app/host-http.ts'
import { startHostRuntime, type HostRuntimeHost } from './fixtures/host.ts'

// Host startup and cell reloads can exceed 5s under a parallel full-suite run.
vi.setConfig({ testTimeout: 15_000 })

let h: HostRuntimeHost | undefined
afterEach(async () => {
  try { await h?.stop() } finally { h = undefined; vi.restoreAllMocks() }
})

function manualTrigger(id: string): Trigger {
  return { id, source: 'manual', threads: [{ source: 'manual', id }], actor: { source: 'manual', id: 'alice' },
    human: true, addressed: 'direct', at: new Date().toISOString(), text: `request ${id}`, meta: {} }
}

it('manages projects, actions, project state and host/project quotas through the host API', async () => {
  h = await startHostRuntime()
  const host = h
  const created = await host.api('POST', 'projects', { name: 'Alpha', rootPath: host.dir('alpha') })
  expect(created.status).toBe(200)
  const id = (created.body as { id: string }).id
  expect(id).toBe('alpha')
  expect((await host.api('GET', 'projects')).body).toMatchObject({ items: [expect.objectContaining({ id, status: 'active' })] })
  expect((await host.api('GET', `projects/${id}/state`)).status).toBe(200)
  expect((await host.api('POST', `projects/${id}/action`, { action: 'pause' })).body).toMatchObject({ project: { status: 'paused' } })
  expect((await host.api('POST', `projects/${id}/action`, { action: 'resume' })).body).toMatchObject({ project: { status: 'active' } })
  expect((await host.api('POST', `projects/${id}/action`, { action: 'archive' })).body).toMatchObject({ project: { status: 'archived' } })
  expect((await host.api('GET', `projects/${id}/state`)).status).toBe(409)
  expect((await host.api('POST', `projects/${id}/action`, { action: 'restore' })).body).toMatchObject({ project: { status: 'paused' } })
  expect((await host.api('DELETE', `projects/${id}`)).body).toMatchObject({ removed: { id } })
  expect((await host.api('PUT', `projects/${id}/metrics/quota`, { globalMaxWorkers: 1 })).status).toBe(400)
  expect((await host.api('PUT', 'metrics/quota', { globalMaxWorkers: 2 })).body).toMatchObject({ globalMaxWorkers: 2 })
})

it('exposes host state with legacy setup/load/masterId fields, projects, and redacted aggregated health', async () => {
  h = await startHostRuntime()
  const host = h
  const created = await host.api('POST', 'projects', { name: 'Alpha', rootPath: host.dir('alpha') })
  const id = (created.body as { id: string }).id
  const state = await host.api('GET', 'state')
  expect(state.status).toBe(200)
  expect(state.body).toMatchObject({
    setup: expect.objectContaining({ problem: null, feishuProblem: null, accounts: null,
      machine: expect.objectContaining({ stateDir: host.directory }) }),
    load: expect.objectContaining({ running: 0, queued: 0 }),
    masterId: '',
    paused: false,
    health: { runtime: expect.objectContaining({ state: 'ready' }) },
    projects: [expect.objectContaining({ id, status: 'active' })],
  })
  expect(JSON.stringify(state.body)).not.toContain('env.json')

  // Loading the project and injecting a secret into a health entry must not disclose it through host state.
  expect((await host.api('GET', `projects/${id}/state`)).status).toBe(200)
  const cell = host.host.cell(id)!
  ;(cell.health as Record<string, Health>).worker = {
    state: 'error', detail: 'failed with ghp_abcdefghijklmnopqrstuvwxyz0123456789',
  }
  const redacted = await host.api('GET', 'state')
  const serialized = JSON.stringify(redacted.body)
  expect(serialized).not.toContain('ghp_')
  expect(serialized).toContain('[REDACTED]')
  expect(serialized).toContain(`projects.${id}.worker`)
})

it('enforces loopback binding and same-origin panel requests for host routes', async () => {
  h = await startHostRuntime()
  const host = h
  expect(() => registerHostHttp({ webServer: { host: '0.0.0.0', port: 3082, register: () => () => {} } } as never,
    {} as never)).toThrow('loopback')
  for (const headers of [
    { host: 'evil.example:3082' },
    { host: '127.0.0.1:9999' },
    { origin: 'http://evil.example' },
    { 'x-orchestrator-request': undefined },
  ] as Record<string, string | undefined>[]) {
    expect(await host.api('GET', 'state', undefined, headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  expect(await host.api('GET', 'state', undefined, { host: 'localhost:3082', origin: 'http://localhost:3082' }))
    .toMatchObject({ status: 200 })
})

it('validates project ids before path or database use and reports unknown projects as 404', async () => {
  h = await startHostRuntime()
  const host = h
  expect((await host.api('GET', 'projects/Bad_ID/state')).status).toBe(400)
  expect((await host.api('GET', 'projects/Bad_ID/overview')).status).toBe(400)
  expect((await host.api('GET', 'projects/Bad_ID')).status).toBe(400)
  expect((await host.api('PATCH', 'projects/Bad_ID', { name: 'Bad' })).status).toBe(400)
  expect((await host.api('POST', 'projects/Bad_ID/action', { action: 'pause' })).status).toBe(400)
  expect((await host.api('GET', 'projects/missing/state')).status).toBe(404)
  expect((await host.api('GET', 'projects/missing/overview')).status).toBe(404)
  expect((await host.api('GET', 'projects/missing')).status).toBe(404)
  expect((await host.api('GET', 'projects/%E0%A4%A/state')).status).toBe(400)
})

it('answers archived project routes with 409 without loading a cell and keeps single-project reads', async () => {
  h = await startHostRuntime()
  const host = h
  const created = await host.api('POST', 'projects', { name: 'Archive Me', rootPath: host.dir('archive-me'), repository: 'acme/arch' })
  const id = (created.body as { id: string }).id
  expect(host.host.cell(id)).toBeUndefined()
  expect(host.host.entryBindings.find('github-repo', 'acme/arch')).toBe(id)
  expect((await host.api('POST', `projects/${id}/action`, { action: 'archive' })).status).toBe(200)
  expect(host.host.entryBindings.find('github-repo', 'acme/arch')).toBeUndefined()
  const ensure = vi.spyOn(host.host, 'ensureCell')
  expect(await host.api('GET', `projects/${id}/state`)).toEqual({ status: 409,
    body: { error: `Project is archived: ${id}` } })
  expect((await host.api('GET', `projects/${id}/overview`)).status).toBe(409)
  expect((await host.api('POST', `projects/${id}/action`, { action: 'pause' })).status).toBe(409)
  expect(ensure).not.toHaveBeenCalled()
  expect(await host.api('GET', `projects/${id}`)).toMatchObject({ status: 200, body: { id, status: 'archived' } })
})

it('loads a paused project under its pause gate through project state', async () => {
  h = await startHostRuntime()
  const host = h
  const created = await host.api('POST', 'projects', { name: 'Paused', rootPath: host.dir('paused') })
  const id = (created.body as { id: string }).id
  // Seed a manual allowlist before the cell opens so the stored Trigger is not filtered.
  const database = new Store(join(host.registry.stateDirOf(id), 'orchestrator.sqlite'))
  try {
    const current = database.settings()
    database.saveSettings(SettingsSchema.parse({ ...current, policy: { ...current.policy,
      sources: { ...current.policy.sources, manual: { allowed: [{ id: 'alice' }], admission: {} } } } }))
  } finally { database.close() }
  expect((await host.api('POST', `projects/${id}/action`, { action: 'pause' })).body)
    .toMatchObject({ project: { status: 'paused' } })
  expect(host.host.cell(id)).toBeUndefined()
  expect((await host.api('GET', `projects/${id}/state`)).status).toBe(200)
  const cell = host.host.cell(id)
  expect(cell).toBeDefined()
  expect(cell!.receive(manualTrigger('paused-1'))).toBe('stored')
  await cell!.idle()
  // The cell is loaded, and the project gate keeps the pass from evaluating the stored Trigger.
  expect(cell!.store.triggers.get('paused-1')).toBeTruthy()
  expect(cell!.store.threads.get('manual:paused-1')?.evaluating).toBeUndefined()
})

it('redacts secrets in project errors, health, and audit responses', async () => {
  h = await startHostRuntime()
  const host = h
  const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
  const missing = await host.api('POST', 'projects', { name: 'Secret Path', rootPath: join(host.dir('secret-parent'), secret) })
  expect(missing.status).toBe(400)
  expect(JSON.stringify(missing.body)).not.toContain(secret)
  expect(JSON.stringify(missing.body)).toContain('[REDACTED]')

  const created = await host.api('POST', 'projects', { name: 'Audit', rootPath: host.dir('audit'), metadata: { token: secret } })
  expect(JSON.stringify(created.body)).not.toContain(secret)
  expect(JSON.stringify(created.body)).toContain('[REDACTED]')
  expect(JSON.stringify((await host.api('GET', 'projects')).body)).not.toContain(secret)
  const id = (created.body as { id: string }).id
  expect((await host.api('GET', `projects/${id}/state`)).status).toBe(200)
  const cell = host.host.cell(id)!
  ;(cell.health as Record<string, Health>).worker = { state: 'error', detail: `secret ${secret}` }
  const state = await host.api('GET', `projects/${id}/state`)
  expect(JSON.stringify(state.body)).not.toContain(secret)
  expect(JSON.stringify(state.body)).toContain('[REDACTED]')

  cell.security.audit({ action: 'test.secret', outcome: 'ok', detail: { token: secret } })
  const security = await host.api('GET', `projects/${id}/security`)
  expect(security.status).toBe(200)
  expect(JSON.stringify(security.body)).not.toContain(secret)
  expect(JSON.stringify(security.body)).toContain('[REDACTED]')
})

it('rejects repository writes in project settings when the registry owns the repository', async () => {
  h = await startHostRuntime()
  const host = h
  host.host.sources.register(githubKind)
  const created = await host.api('POST', 'projects', { name: 'Repo', rootPath: host.dir('repo'), repository: 'acme/one' })
  const id = (created.body as { id: string }).id
  const settings = await host.api('GET', `projects/${id}/settings`)
  expect(settings.status).toBe(200)
  const saved = await host.api('PUT', `projects/${id}/settings/source:github`, {
    value: { enabled: true, config: { repository: 'acme/two', cli: '/bin/true' } }, revision: 0,
  })
  expect(saved.status).toBe(400)
  expect(saved.body).toMatchObject({ code: 'repositoryReadOnly', values: { repository: 'acme/one' } })
  expect(host.registry.get(id)?.repository).toBe('acme/one')
  // Repeating the registry-owned repository (or leaving the field empty) is allowed for a new project Source.
  const repeated = await host.api('PUT', `projects/${id}/settings/source:github`, {
    value: { enabled: false, config: { repository: 'acme/one', cli: '' } }, revision: 0,
  })
  expect(repeated.status).toBe(200)
  expect(repeated.body).toMatchObject({ saved: true })
})

it('exposes and updates Feishu direct-message default projects through the host API', async () => {
  h = await startHostRuntime()
  const host = h
  const alpha = await host.api('POST', 'projects', { name: 'DM Alpha', rootPath: host.dir('dm-alpha') })
  const beta = await host.api('POST', 'projects', { name: 'DM Beta', rootPath: host.dir('dm-beta') })
  const alphaId = (alpha.body as { id: string }).id
  const betaId = (beta.body as { id: string }).id
  const botKey = 'cli_bot:ou_bot'
  host.host.entryBindings.claim(alphaId, [{ kind: 'feishu-dm', key: botKey }])
  const set = await host.api('PUT', `feishu/defaults/${botKey}`, { projectId: alphaId })
  expect(set.status).toBe(200)
  expect(set.body).toMatchObject({ botKey, projectId: alphaId, defaults: { [botKey]: alphaId } })
  expect((await host.api('GET', 'feishu/defaults')).body).toEqual({ defaults: { [botKey]: alphaId } })
  expect((await host.api('PUT', `feishu/defaults/${botKey}`, { projectId: 'missing' })).status).toBe(400)
  // A second project enabling DMs needs a default that is one of the DM projects.
  host.host.entryBindings.claim(betaId, [{ kind: 'feishu-dm', key: botKey }])
  expect((await host.api('PUT', `feishu/defaults/${botKey}`, { projectId: null })).status).toBe(409)
  host.host.entryBindings.releaseProject(betaId)
  expect((await host.api('PUT', `feishu/defaults/${botKey}`, { projectId: null })).body)
    .toMatchObject({ botKey, projectId: null, defaults: {} })
})

it('keeps unexpected registry failures as 500 responses', async () => {
  h = await startHostRuntime()
  const host = h
  const created = await host.api('POST', 'projects', { name: 'Boom', rootPath: host.dir('boom') })
  const id = (created.body as { id: string }).id
  vi.spyOn(host.registry, 'update').mockImplementationOnce(() => { throw new Error('unexpected disk failure') })
  expect(await host.api('PATCH', `projects/${id}`, { name: 'Boom 2' })).toEqual({ status: 500,
    body: { error: 'unexpected disk failure' } })
})

it('updates host quota with scheduler refresh and keeps project quota updates project-scoped', async () => {
  h = await startHostRuntime()
  const host = h
  const created = await host.api('POST', 'projects', { name: 'Quota', rootPath: host.dir('quota') })
  const id = (created.body as { id: string }).id
  expect((await host.api('GET', `projects/${id}/state`)).status).toBe(200)
  const refresh = vi.spyOn(host.host.scheduler, 'refresh')
  expect((await host.api('GET', 'metrics/quota')).body).toMatchObject({ version: 1 })
  expect((await host.api('PUT', 'metrics/quota', { globalMaxWorkers: 5, budgetPeriod: 'day', softLimit: true })).body)
    .toMatchObject({ globalMaxWorkers: 5, budgetPeriod: 'day', softLimit: true })
  expect(refresh).toHaveBeenCalled()
  expect((await host.api('PUT', 'metrics/quota', { globalMaxWorkers: 0 })).status).toBe(400)
  expect((await host.api('GET', 'metrics/quota')).body).toMatchObject({ globalMaxWorkers: 5 })

  expect((await host.api('PUT', `projects/${id}/metrics/quota`, { globalMaxWorkers: 1 })).status).toBe(400)
  expect(host.host.hostConfig.get().globalMaxWorkers).toBe(5)
  const updated = await host.api('PUT', `projects/${id}/metrics/quota`, {
    maxWorkers: 3, weight: 2, softLimit: true, budgetPeriod: 'task',
  })
  expect(updated.status).toBe(200)
  expect(updated.body).toMatchObject({ maxWorkers: 3, weight: 2, softLimit: true, budgetPeriod: 'task' })
  expect(host.registry.get(id)).toMatchObject({ maxWorkers: 3, weight: 2 })
  expect(host.host.hostConfig.get().globalMaxWorkers).toBe(5)
  expect(host.host.cell(id)!.metrics.quotaConfig()).toEqual({ softLimit: true, budgetPeriod: 'task' })
})

it('mirrors project routes under projects/:id and exposes host ops diagnostics', async () => {
  h = await startHostRuntime()
  const host = h
  const created = await host.api('POST', 'projects', { name: 'Mirror', rootPath: host.dir('mirror') })
  const id = (created.body as { id: string }).id
  expect((await host.api('GET', `projects/${id}/overview`)).status).toBe(200)
  expect((await host.api('GET', `projects/${id}/settings`)).status).toBe(200)
  expect((await host.api('POST', `projects/${id}/executor/pause`, { paused: true })).body).toMatchObject({ paused: true })
  expect((await host.api('GET', `projects/${id}/state`)).body).toMatchObject({ paused: true })
  const ops = await host.api('GET', 'ops')
  expect(ops.status).toBe(200)
  expect(ops.body).toMatchObject({ stateDir: host.directory, checks: expect.any(Array), backups: expect.any(Array) })
})

it('delegates legacy unprefixed routes to the default project when present and fails clearly otherwise', async () => {
  h = await startHostRuntime()
  const host = h
  const none = await host.api('GET', 'overview')
  expect(none.status).toBe(404)
  expect(String(none.body.error)).toMatch(/default project/i)
  expect((await host.api('GET', 'settings')).status).toBe(404)

  host.registry.create({ id: 'default', name: 'Default', rootPath: host.dir('default-root') })
  const overview = await host.api('GET', 'overview')
  expect(overview.status).toBe(200)
  const cell = host.host.cell('default')
  expect(cell).toBeDefined()
  const state = await host.api('GET', 'state')
  expect(state.body).toMatchObject({
    masterId: cell!.masterId,
    setup: expect.objectContaining({ problem: null }),
    load: expect.objectContaining({ maxWorkers: expect.any(Number) }),
    projects: [expect.objectContaining({ id: 'default' })],
  })
})

it('patches project fields with binding reload, and deletes only paused or archived projects while keeping files', async () => {
  h = await startHostRuntime()
  const host = h
  const created = await host.api('POST', 'projects', { name: 'Old', rootPath: host.dir('old'), repository: 'acme/old' })
  const id = (created.body as { id: string }).id
  expect(host.host.entryBindings.find('github-repo', 'acme/old')).toBe(id)
  expect((await host.api('GET', `projects/${id}/state`)).status).toBe(200)
  const oldCell = host.host.cell(id)!
  expect((await host.api('DELETE', `projects/${id}`)).status).toBe(409)
  const patched = await host.api('PATCH', `projects/${id}`, { name: 'Renamed', repository: 'acme/new', maxWorkers: 4, weight: 2 })
  expect(patched.status).toBe(200)
  expect(patched.body).toMatchObject({ id, name: 'Renamed', repository: 'acme/new', maxWorkers: 4, weight: 2 })
  expect(host.host.entryBindings.find('github-repo', 'acme/old')).toBeUndefined()
  expect(host.host.entryBindings.find('github-repo', 'acme/new')).toBe(id)
  const reloaded = host.host.cell(id)
  expect(reloaded).toBeDefined()
  expect(reloaded).not.toBe(oldCell)
  expect(reloaded!.project.repository).toBe('acme/new')

  expect((await host.api('POST', `projects/${id}/action`, { action: 'pause' })).status).toBe(200)
  const removed = await host.api('DELETE', `projects/${id}`)
  expect(removed.status).toBe(200)
  expect(removed.body).toMatchObject({ removed: { id, status: 'paused' } })
  expect(host.host.cell(id)).toBeUndefined()
  expect(host.host.entryBindings.find('github-repo', 'acme/new')).toBeUndefined()
  expect(host.registry.get(id)).toBeUndefined()
  expect(existsSync(join(host.registry.stateDirOf(id), 'orchestrator.sqlite'))).toBe(true)

  const archived = await host.api('POST', 'projects', { name: 'Archived', rootPath: host.dir('archived') })
  const archivedId = (archived.body as { id: string }).id
  expect((await host.api('POST', `projects/${archivedId}/action`, { action: 'archive' })).status).toBe(200)
  expect((await host.api('DELETE', `projects/${archivedId}`)).body).toMatchObject({ removed: { id: archivedId, status: 'archived' } })
})
