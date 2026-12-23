/** Host- and project-scoped management HTTP routes: registry CRUD, lifecycle actions, host quota/ops, and legacy delegation. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { z } from 'zod'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import type { HostApi, HostApiResponse, HostOpsDiagnostics, HostQuotaPatch, HostStateView, ProjectQuotaRequest, ProjectQuotaView } from './api.ts'
import type { HostRuntime } from './host.ts'
import { machineView, routes as projectRoutes, stateView, type StateView } from './http.ts'
import { decoded, failure, json, match, readBody, RouteError, sameOrigin, type RouteInput } from './http-core.ts'
import { BindingConflictError } from './entry-bindings.ts'
import { redactValue } from './security.ts'
import { isValidProjectId, type ProjectPatch, type ProjectRecord } from './projects.ts'

const ProjectCreateBodySchema = z.object({
  name: z.string().trim().min(1).max(200),
  rootPath: z.string().trim().min(1),
  id: z.string().trim().min(1).max(64).optional(),
  repository: z.string().trim().min(1).optional(),
  maxWorkers: z.number().int().min(1).optional(),
  weight: z.number().int().min(1).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).strict()

const ProjectPatchBodySchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  rootPath: z.string().trim().min(1).nullable().optional(),
  repository: z.string().trim().min(1).nullable().optional(),
  maxWorkers: z.number().int().min(1).nullable().optional(),
  weight: z.number().int().min(1).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict()

const ProjectActionBodySchema = z.object({ action: z.enum(['pause', 'resume', 'archive', 'restore', 'open-main-session']) }).strict()

const HostQuotaBodySchema = z.object({
  globalMaxWorkers: z.number().int().min(1).max(64).nullable().optional(),
  budgetPeriod: z.enum(['day', 'task', 'workspace']).nullable().optional(),
  softLimit: z.boolean().nullable().optional(),
}).strict()

const HostBackupBodySchema = z.object({ label: z.string().trim().min(1).max(120).optional() }).strict()
const HostRestoreBodySchema = z.object({ dryRun: z.boolean().optional() }).strict()

const WorkspaceQuotaSchema = z.object({
  maxWorkers: z.number().int().min(1).max(64).optional(),
  weight: z.number().positive().optional(),
  tokenBudget: z.number().nonnegative().optional(),
}).strict()

const ProjectQuotaBodySchema = z.object({
  maxWorkers: z.number().int().min(1).max(64).nullable().optional(),
  weight: z.number().int().min(1).nullable().optional(),
  workspaceQuotas: z.record(z.string(), WorkspaceQuotaSchema).optional(),
  budgetPeriod: z.enum(['day', 'task', 'workspace']).optional(),
  softLimit: z.boolean().optional(),
}).strict()

const REDACT_PROJECT_ROUTES = new Set(['GET overview', 'GET sources', 'GET settings', 'GET security', 'GET ops'])

function validateProjectId(id: string): void {
  if (!isValidProjectId(id)) throw new RouteError(400, `Invalid project id: ${String(id)}`)
}

/** Maps known registry, lookup and binding errors into client-facing 400/404/409 responses; unexpected errors stay 500s. */
function mapProjectError(error: unknown): unknown {
  if (error instanceof RouteError) return error
  if (error instanceof BindingConflictError) return new RouteError(409, error.message)
  if (!(error instanceof Error)) return error
  const message = error.message
  if (/^Unknown project\b/.test(message)) return new RouteError(404, message)
  if (/project is archived|archived project must|only paused or archived|is not archived|cannot restore|conflict|overlaps|already bound|already exists/i.test(message)) {
    return new RouteError(409, message)
  }
  if (/^(Invalid project id|Invalid project record|Project .* has .*|Project name must not be empty|rootPath (?:is required|does not exist|is not a directory)|(?:maxWorkers|weight) must be a positive integer|repository must be owner\/name|Unknown project action|Invalid entry binding|Invalid binding kind|Invalid .* binding key|bindings must be an array)/i.test(message)
    || /has no rootPath|bind a project directory/i.test(message)) {
    return new RouteError(400, message)
  }
  return error
}

function normalizeThrown(error: unknown): unknown {
  if (error instanceof RouteError || error instanceof BindingConflictError) return mapProjectError(error)
  if (error instanceof Error) {
    if (/^Unknown project\b/.test(error.message)) return new RouteError(404, error.message)
    if (/project is archived/i.test(error.message)) return new RouteError(409, error.message)
  }
  return error
}

function registry<T>(work: () => T): T {
  try { return work() } catch (error) { throw mapProjectError(error) }
}
async function registryAsync<T>(work: () => Promise<T>): Promise<T> {
  try { return await work() } catch (error) { throw mapProjectError(error) }
}

function requireProject(host: HostRuntime, id: string): ProjectRecord {
  validateProjectId(id)
  const record = host.registry.get(id)
  if (!record) throw new RouteError(404, `Unknown project: ${id}`)
  return record
}

/** Validates a project's repository binding for the registry before a patch; existing non-repository bindings are preserved. */
function validateRepositoryBinding(host: HostRuntime, id: string, repository: string | undefined): void {
  const existing = host.entryBindings.list().filter(binding => binding.projectId === id && binding.kind !== 'github-repo')
    .map(binding => ({ kind: binding.kind, key: binding.key }))
  const desired = repository?.trim().toLowerCase()
  const next = desired ? [...existing, { kind: 'github-repo' as const, key: desired }] : existing
  host.entryBindings.validate(id, next)
}

function emptyState(host: HostRuntime): StateView {
  const machine = { ...host.hostMachine, stateDir: host.registry.stateDir }
  return {
    setup: { machine: machineView(machine), problem: host.setupProblem ?? null, feishuProblem: host.feishuProblem ?? null, accounts: null },
    load: { running: 0, queued: 0, maxWorkers: host.hostConfig.get().globalMaxWorkers ?? 0 },
    masterId: '',
    paused: false,
    health: {},
  }
}

/** Aggregates default-cell legacy health entries with the host's redacted host/project health aggregate. */
function aggregateHealth(host: HostRuntime, base: Record<string, ReturnType<HostRuntime['health']>[string]>): ReturnType<HostRuntime['health']> {
  const entries = { ...base }
  if (host.cell('default') === undefined && Object.keys(base).length === 0) {
    entries.runtime = { state: host.configured() ? 'ready' : 'paused', detail: '', at: new Date().toISOString() }
  }
  for (const [name, health] of Object.entries(host.health())) {
    if (name === 'runtime' && host.cell('default') !== undefined && base.runtime) continue
    entries[name] = health
  }
  return entries
}

async function hostStateView(host: HostRuntime): Promise<HostStateView> {
  let cell = host.cell('default')
  const legacy = host.registry.get('default')
  if (!cell && legacy && legacy.status !== 'archived') {
    try { cell = await host.ensureCell('default') } catch { cell = undefined }
  }
  const base = cell ? stateView(cell.httpHost()) : emptyState(host)
  const health = redactValue(aggregateHealth(host, base.health))
  return redactValue({ ...base, health, projects: host.registry.list() })
}

async function projectStateView(host: HostRuntime, id: string): Promise<StateView> {
  const record = requireProject(host, id)
  if (record.status === 'archived') throw new RouteError(409, `Project is archived: ${id}`)
  const cell = await host.ensureCell(id)
  return redactValue(stateView(cell.httpHost()))
}

type HostRouteTable = { [K in keyof HostApi]: (input: RouteInput<K>) => HostApiResponse<K> | Promise<HostApiResponse<K>> }

function hostRoutes(host: HostRuntime): HostRouteTable {
  return {
    'GET state': () => hostStateView(host),
    'GET health': () => redactValue(host.health()),
    'GET projects': () => redactValue({ items: host.registry.list() }),
    'POST projects': async ({ body }) => {
      const input = ProjectCreateBodySchema.parse(await body())
      let created: ProjectRecord | undefined
      try {
        created = registry(() => host.registry.create(input))
        await registryAsync(() => host.bootstrapProject(created!.id))
        return redactValue(created!)
      } catch (error) {
        if (created) {
          try {
            await host.projectAction(created.id, 'archive')
            host.registry.remove(created.id)
          } catch { /* Preserve the original bootstrap failure. */ }
        }
        throw error
      }
    },
    'GET projects/:id': ({ params }) => redactValue(requireProject(host, params.id)),
    'PATCH projects/:id': async ({ params, body }) => {
      const id = params.id
      validateProjectId(id)
      const current = host.registry.get(id)
      if (!current) throw new RouteError(404, `Unknown project: ${id}`)
      if (current.status === 'archived') throw new RouteError(409, `Project is archived: ${id}`)
      const raw = ProjectPatchBodySchema.parse(await body())
      const patch: ProjectPatch = {}
      if (raw.name !== undefined) patch.name = raw.name
      if ('rootPath' in raw) patch.rootPath = raw.rootPath === null ? undefined : raw.rootPath
      if ('repository' in raw) patch.repository = raw.repository === null ? undefined : raw.repository
      if ('maxWorkers' in raw) patch.maxWorkers = raw.maxWorkers === null ? undefined : raw.maxWorkers
      if ('weight' in raw) patch.weight = raw.weight === null ? undefined : raw.weight
      if ('metadata' in raw) patch.metadata = raw.metadata === null ? undefined : raw.metadata
      if ('repository' in raw) registry(() => validateRepositoryBinding(host, id, patch.repository))
      if ('rootPath' in raw && patch.rootPath !== undefined) registry(() => host.validateProjectPaths(id, { rootPath: patch.rootPath }))
      const hadCell = host.cell(id) !== undefined
      const updated = registry(() => host.registry.update(id, patch))
      if ('rootPath' in raw) await registryAsync(() => host.syncProjectEnvironment(id))
      if (hadCell && updated.repository !== current.repository) {
        await registryAsync(() => host.reloadCell(id))
      }
      return redactValue(updated)
    },
    'DELETE projects/:id': async ({ params }) => {
      const id = params.id
      validateProjectId(id)
      const record = host.registry.get(id)
      if (!record) throw new RouteError(404, `Unknown project: ${id}`)
      if (record.status === 'active') throw new RouteError(409, 'Only paused or archived projects can be removed')
      await registryAsync(() => host.projectAction(id, 'archive'))
      registry(() => host.registry.remove(id))
      return redactValue({ removed: record })
    },
    'POST projects/:id/action': async ({ params, body }) => {
      const id = params.id
      validateProjectId(id)
      const request = ProjectActionBodySchema.parse(await body())
      const record = host.registry.get(id)
      if (!record) throw new RouteError(404, `Unknown project: ${id}`)
      const action = request.action
      if (action === 'open-main-session') {
        if (record.status === 'archived') throw new RouteError(409, `Project is archived: ${id}`)
        const opened = await registryAsync(() => host.ensurePrimarySession(id))
        return redactValue({ project: host.registry.get(id) ?? record, sessionId: opened.sessionId, created: opened.created })
      }
      const project = await registryAsync(() => host.projectAction(id, action))
      return redactValue({ project })
    },
    'GET metrics/quota': () => host.hostConfig.get(),
    'PUT metrics/quota': async ({ body }) => {
      const raw = HostQuotaBodySchema.parse(await body())
      const patch: HostQuotaPatch = {}
      if ('globalMaxWorkers' in raw) patch.globalMaxWorkers = raw.globalMaxWorkers === null ? undefined : raw.globalMaxWorkers
      if ('budgetPeriod' in raw) patch.budgetPeriod = raw.budgetPeriod === null ? undefined : raw.budgetPeriod
      if ('softLimit' in raw) patch.softLimit = raw.softLimit === null ? undefined : raw.softLimit
      const updated = host.hostConfig.update(patch)
      host.scheduler.refresh()
      return updated
    },
    'GET ops': async () => {
      const diag = await host.diagnostics()
      const stateDir = host.registry.stateDir
      const registryFile = join(stateDir, 'projects.json')
      let databaseBytes = 0
      try { databaseBytes = statSync(registryFile).size } catch { /* Registry may not exist yet. */ }
      const view: HostOpsDiagnostics = {
        at: new Date().toISOString(), stateDir, databasePath: registryFile, databaseBytes, walBytes: 0,
        host: {
          registryPath: registryFile, registryBytes: databaseBytes,
          hostConfigPath: join(stateDir, 'host-config.json'), bindingsPath: join(stateDir, 'entry-bindings.json'),
        },
        disk: host.diskStatus(), checks: diag.checks, backups: host.backups(), projects: diag.projects,
      }
      return redactValue(view)
    },
    'GET ops/diagnostics': async () => redactValue(await host.diagnostics()),
    'GET metrics/aggregate': () => redactValue(host.metrics()),
    'POST ops/backup': async ({ body }) => redactValue(await host.backup(HostBackupBodySchema.parse(await body()).label)),
    'POST ops/backups/:id/verify': async ({ params }) => redactValue(await host.verifyBackup(params.id)),
    'POST ops/backups/:id/restore': async ({ params, body }) => redactValue(await host.restoreBackup(params.id,
      HostRestoreBodySchema.parse(await body()))),
    'GET projects/:id/state': ({ params }) => projectStateView(host, params.id),
    'PUT projects/:id/metrics/quota': async ({ params, body }) => {
      const id = params.id
      validateProjectId(id)
      const raw = await body()
      // Host-wide worker capacity is not a project field; reject it before project lookup as for any malformed quota body.
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'globalMaxWorkers' in raw) {
        throw new RouteError(400, 'globalMaxWorkers is host-wide and cannot be set on a project')
      }
      const request = ProjectQuotaBodySchema.parse(raw)
      const project = host.registry.get(id)
      if (!project) throw new RouteError(404, `Unknown project: ${id}`)
      if (project.status === 'archived') throw new RouteError(409, `Project is archived: ${id}`)
      const cell = await host.ensureCell(id)
      let record = project
      const patch: ProjectPatch = {}
      if ('maxWorkers' in request) patch.maxWorkers = request.maxWorkers === null ? undefined : request.maxWorkers
      if ('weight' in request) patch.weight = request.weight === null ? undefined : request.weight
      if ('maxWorkers' in request || 'weight' in request) {
        record = registry(() => host.registry.update(id, patch))
        host.scheduler.refresh()
      }
      const quotaPatch: ProjectQuotaRequest = {}
      if (request.workspaceQuotas !== undefined) quotaPatch.workspaceQuotas = request.workspaceQuotas
      if (request.budgetPeriod !== undefined) quotaPatch.budgetPeriod = request.budgetPeriod
      if (request.softLimit !== undefined) quotaPatch.softLimit = request.softLimit
      const quota = Object.keys(quotaPatch).length ? cell.metrics.quota(quotaPatch) : cell.metrics.quotaConfig() ?? {}
      const view: ProjectQuotaView = {
        ...quota,
        ...(record.maxWorkers !== undefined ? { maxWorkers: record.maxWorkers } : {}),
        ...(record.weight !== undefined ? { weight: record.weight } : {}),
      }
      return redactValue(view)
    },
  }
}

/** Register host and project management routes on a loopback Web server, delegating legacy unprefixed routes to the default cell. */
export function registerHostHttp(ctx: Context, host: HostRuntime): () => void {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Orchestrator management requires a loopback Web server')
  const table = hostRoutes(host)
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', auth: 'anonymous', handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      if (!sameOrigin(req, ctx.webServer.port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      try {
        await host.ready
        const segments = url.pathname.slice('/orchestrator/api/'.length).split('/')
        const query = Object.fromEntries(url.searchParams)
        const input = (params: Record<string, string>) => ({ params: params as never, query, body: (maxBytes?: number) => readBody(req, maxBytes) }) as never
        const method = req.method ?? 'GET'
        const hostRoute = match(table, method, segments)
        if (hostRoute) {
          json(res, 200, await hostRoute.run(input(hostRoute.params)))
          return
        }
        if (segments[0] === 'projects' && segments.length >= 3) {
          const id = decoded(segments[1]!)
          validateProjectId(id)
          const record = host.registry.get(id)
          if (!record) throw new RouteError(404, `Unknown project: ${id}`)
          if (record.status === 'archived') throw new RouteError(409, `Project is archived: ${id}`)
          const cell = await host.ensureCell(id)
          const route = match(projectRoutes(cell.httpHost()), method, segments.slice(2))
          if (!route) throw new RouteError(404, 'Unknown operation')
          const value = await route.run(input(route.params))
          json(res, 200, REDACT_PROJECT_ROUTES.has(route.key) ? redactValue(value) : value)
          return
        }
        const legacy = host.registry.get('default')
        if (!legacy) throw new RouteError(404, 'No default project is available; use /orchestrator/api/projects/<id>/...')
        if (legacy.status === 'archived') throw new RouteError(409, `Project is archived: ${legacy.id}`)
        const cell = await host.ensureCell('default')
        const route = match(projectRoutes(cell.httpHost()), method, segments)
        if (!route) throw new RouteError(404, 'Unknown operation')
        const value = await route.run(input(route.params))
        json(res, 200, REDACT_PROJECT_ROUTES.has(route.key) ? redactValue(value) : value)
      } catch (error) { json(res, ...failure(normalizeThrown(error))) }
    } })]
  return () => { for (const dispose of disposers) dispose() }
}
