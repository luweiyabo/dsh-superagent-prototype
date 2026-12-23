/** Loopback-only management HTTP routes with same-origin enforcement for the web panel. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { THREAD_FILTERS, TICKET_FILTERS, type Api, type ApiResponse, type RouteParams } from './api.ts'
import { sourceSkills } from './context.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion } from '../policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { UserError, type EngineForPeople, type Ticket } from '../core/index.ts'
import type { Deployment, Machine } from '../deployment.ts'
import type { DshExecutor } from '../executor/dsh.ts'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import { policyHistory } from './settings-history.ts'
import { overview } from './views/overview.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'
import type { WorkspaceManager } from './workspaces.ts'
import type { ContextCheckpoint, ContextGovernor, ContextRollover, ContextSession, ContextSnapshot, ContextSnapshotInput } from './context-governance.ts'
import type { ChatIntake, IntakeConfirmResult, IntakeProposal, IntakeSession } from './intake.ts'
import type { SecurityService } from './security.ts'
import type { NotificationService } from './notifications.ts'
import type { MetricsService } from './metrics.ts'
import type { WatchdogAction, WatchdogService } from './watchdog.ts'
import type { OpsService } from './ops.ts'
import type { CleanupPlan, CleanupReport, CleanupService } from './cleanup.ts'
import type { SessionViewService } from './session-view.ts'
import type { GithubDiagnosticsService } from './github-diagnostics.ts'
import type { OutboundMessage, ReceiveResult } from '../core/index.ts'
import type { WorkspaceRecord, WorkspaceExport } from './workspaces.ts'

export interface HttpHost {
  readonly store: Store
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople
  readonly executor: Pick<DshExecutor, 'activeCount'>
  readonly health: Record<string, Health>
  readonly machine: Machine
  readonly masterId: string
  /** Project namespace for worker Session IDs and links; omitted means the legacy default project. */
  readonly projectId?: string
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly feishuProblem?: SetupProblem | undefined
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkSetup(): void
  requestPass(): void
  models(): Promise<ModelCatalog>
  readonly workspaces: WorkspaceManager
  readonly contextGovernor: ContextGovernor
  readonly security: SecurityService
  readonly notifications: NotificationService
  readonly metrics: MetricsService
  readonly watchdog: WatchdogService
  readonly ops: OpsService
  readonly cleanup: CleanupService
  readonly sessionView: SessionViewService
  readonly githubDiagnostics: GithubDiagnosticsService
  contextSnapshotInput(): ContextSnapshotInput
  snapshotContext(): ContextSnapshot
  checkpointContext(reason?: string): ContextCheckpoint
  rolloverMasterSession(nextPhysicalId?: string): Promise<ContextRollover & { session: ContextSession }>
  intakeService(): ChatIntake
  intakeOutbox(sessionId?: string): OutboundMessage[]
  configureIntake(input: { operatorId?: string; allowOperator?: boolean }): Promise<{ operatorId: string; allowed: boolean }>
  configureManual(input: { actorId: string; allowActor?: boolean }): Promise<{ actorId: string; allowed: boolean }>
  submitManual(input: { text: string; actorId: string; thread?: string; workspace?: string; url?: string; allowActor?: boolean }):
    Promise<{ triggerId: string; result: ReceiveResult }>
  manualMessages(): OutboundMessage[]
  switchWorkspace(id: string): { workspace: WorkspaceRecord; restarting: true }
  workspaceAction(id: string, action: 'pause' | 'resume' | 'archive' | 'restore'): { workspace: WorkspaceRecord; restarting: boolean }
  cleanupWorkerWorkspaces(dryRun: boolean): Promise<string[]>
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 404, message: string) { super(message) } }
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number | undefined): boolean {
  const host = req.headers.host
  if (port === undefined || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) return false
  return req.headers['x-orchestrator-request'] === '1' && (req.headers.origin === undefined || req.headers.origin === `http://${host}`)
}
/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView({ stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get() }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  return {
    machine: machineView(runtime.machine), problem: runtime.setupProblem ?? null, feishuProblem: runtime.feishuProblem ?? null,
    accounts: resolved ? { repository: resolved.repository, agent: resolved.github.login, feishu: resolved.feishu ? { appId: resolved.feishu.appId, brand: resolved.feishu.brand, botId: resolved.feishu.botId, name: resolved.feishu.name } : null } : null,
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-superagent status` (`docs/006-deployment.md`). */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: settings.executor.maxWorkers },
    masterId: runtime.masterId, paused: settings.paused, health: runtime.health }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links(),
  projectId: runtime.projectId ?? 'default' })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem, feishuProblem: runtime.feishuProblem })
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  return { ...detail, environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [] }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills), skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

interface Input<K extends keyof Api> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
}
type Routes = { [K in keyof Api]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const count = z.coerce.number().int().nonnegative()
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor', 'operator']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })
const EmptyBody = z.object({}).strict()
const ContextCheckpointBody = z.object({ reason: z.string().trim().min(1).max(200).optional() }).strict()
const ContextRolloverBody = z.object({ nextPhysicalId: z.string().trim().min(1).max(200).optional() }).strict()
const WorkspaceCreateBody = z.object({ name: z.string().trim().min(1).max(120), id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).optional(),
  domain: z.string().trim().min(1).max(80).optional(), maxWorkers: z.number().int().min(1).max(64).optional(),
  metadata: z.record(z.string(), z.unknown()).optional() }).strict()
const WorkspaceActionBody = z.object({ action: z.enum(['pause', 'resume', 'archive', 'restore']) }).strict()
const WorkspaceImportBody = z.object({ data: z.unknown(), overwrite: z.boolean().optional() }).strict()
const IntakeConfigBody = z.object({ operatorId: z.string().trim().min(1).max(200).optional(), allowOperator: z.boolean().optional() }).strict()
const IntakeMessageBody = z.object({ text: z.string().trim().min(1).max(20000) }).strict()
const IntakeProposeBody = z.object({ title: z.string().trim().min(1).max(200), summary: z.string().trim().min(1).max(4000),
  scope: z.string().trim().min(1).max(1500).optional() }).strict()
const IntakeConfirmBody = z.object({ token: z.string().trim().min(1) }).strict()
const IntakeRejectBody = z.object({ reason: z.string().trim().min(1).max(500) }).strict()
const SecurityConfigBody = z.object({ untrustedMarking: z.boolean().optional(), redactLogs: z.boolean().optional() }).strict()
const NotificationConfigBody = z.object({ defaultLevel: z.enum(['all', 'results', 'attention', 'silent']).optional(),
  workspaceLevels: z.record(z.string(), z.enum(['all', 'results', 'attention', 'silent'])).optional(),
  sourceLevels: z.record(z.string(), z.enum(['all', 'results', 'attention', 'silent'])).optional(),
  quietHours: z.array(z.object({ start: z.string(), end: z.string() })).optional(),
  digestMinutes: z.number().nonnegative().optional() }).strict()
const NotificationQuery = z.object({ limit: limit(100, 500) })
const QuotaBody = z.object({ globalMaxWorkers: z.number().int().min(1).max(64).optional(),
  workspaceQuotas: z.record(z.string(), z.object({ maxWorkers: z.number().int().min(1).max(64).optional(),
    weight: z.number().positive().optional(), tokenBudget: z.number().nonnegative().optional() }).strict()).optional(),
  budgetPeriod: z.enum(['day', 'task', 'workspace']).optional(), softLimit: z.boolean().optional() }).strict()
const WatchdogConfigBody = z.object({ enabled: z.boolean().optional(), stallSeconds: z.number().nonnegative().optional(),
  maxStepsWithoutReport: z.number().int().min(1).optional(), maxRepeatedFailures: z.number().int().min(1).optional(),
  cooldownSeconds: z.number().nonnegative().optional(), scope: z.enum(['host', 'workspace']).optional() }).strict()
const WatchdogActBody = z.object({ findingId: z.string().min(1), action: z.enum(['ask_status', 'pause', 'stop', 'notify_person', 'none']).optional() }).strict()
const WatchdogAcknowledgeBody = z.object({ findingId: z.string().min(1) }).strict()
const CleanupPlanBody = z.object({ ticketIds: z.array(z.string().min(1)).optional(), includeOrphans: z.boolean().optional() }).strict()
const CleanupRunBody = z.object({ dryRun: z.boolean().optional(), ticketIds: z.array(z.string().min(1)).optional() }).strict()
const CleanupConfigBody = z.object({ retentionDays: z.number().nonnegative().optional(), scanOnStart: z.boolean().optional(),
  diskQuotaBytes: z.number().nonnegative().optional(), lowDiskPercent: z.number().min(0).max(100).optional(),
  allowFailed: z.boolean().optional() }).strict()
const CleanupWorkspacesBody = z.object({ dryRun: z.boolean().optional() }).strict()
const BackupBody = z.object({ label: z.string().trim().min(1).max(120).optional() }).strict()
const RestoreBody = z.object({ dryRun: z.boolean().optional(), restoreDir: z.string().min(1).optional() }).strict()
const SessionTranscriptQuery = z.object({ limit: z.coerce.number().int().min(0).max(1000).optional() })
const ManualTriggerBody = z.object({ text: z.string().trim().min(1).max(20000), actorId: z.string().trim().min(1).max(200),
  thread: z.string().trim().min(1).max(200).optional(), workspace: z.string().trim().min(1).max(120).optional(),
  url: z.string().url().optional(), allowActor: z.boolean().optional() }).strict()
const ManualConfigBody = z.object({ actorId: z.string().trim().min(1).max(200), allowActor: z.boolean().optional() }).strict()

function routes(runtime: HttpHost): Routes {
  const { store } = runtime
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  return {
    'GET state': () => stateView(runtime),
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem ?? runtime.feishuProblem),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir),
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'POST tickets/:id/retry': ({ params }) => { const id = ticket(params.id); runtime.engine.retryTicket(id); return { retried: true } },
    'POST tickets/:id/stop': ({ params }) => { const id = ticket(params.id); runtime.engine.stopTicket(id); return { stopped: true } },
    'POST executor/pause': async ({ body }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'PUT settings/:block': async ({ params, body }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      return runtime.settings.save(block, request.value, request.revision, 'panel')
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params }) => ({ policy: await runtime.settings.sync(params.id) }),
    'POST setup/check': () => { runtime.checkSetup(); return { restarting: true } },
    'GET models': () => runtime.models(),
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'PUT prompts': async input => {
      const request = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() }).parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
    'GET context': () => ({ snapshot: runtime.snapshotContext(), session: runtime.contextGovernor.session(),
      checkpoints: runtime.contextGovernor.checkpoints(), pendingCandidates: runtime.contextGovernor.pendingCandidates() }),
    'POST context/checkpoint': async input => runtime.checkpointContext(ContextCheckpointBody.parse(await input.body()).reason),
    'POST context/rollover': async input => runtime.rolloverMasterSession(ContextRolloverBody.parse(await input.body()).nextPhysicalId),
    'GET workspaces': () => ({ items: runtime.workspaces.list(), active: runtime.workspaces.active() }),
    'POST workspaces': async input => {
      const workspace = runtime.workspaces.create(WorkspaceCreateBody.parse(await input.body()))
      try { runtime.security.audit({ action: 'workspace.create', subject: workspace.id, outcome: 'ok' }) } catch { /* best effort */ }
      return workspace
    },
    'POST workspaces/:id/switch': ({ params }) => runtime.switchWorkspace(params.id),
    'POST workspaces/:id/action': async input => runtime.workspaceAction(input.params.id,
      WorkspaceActionBody.parse(await input.body()).action),
    'POST workspaces/:id/export': ({ params }) => runtime.workspaces.exportWorkspace(params.id),
    'POST workspaces/import': async input => {
      const body = WorkspaceImportBody.parse(await input.body())
      const workspace = runtime.workspaces.importWorkspace(body.data as WorkspaceExport, body.overwrite === undefined ? {} : { overwrite: body.overwrite })
      try { runtime.security.audit({ action: 'workspace.import', subject: workspace.id, outcome: 'ok' }) } catch { /* best effort */ }
      return workspace
    },
    'DELETE workspaces/:id': ({ params }) => {
      const removed = runtime.workspaces.remove(params.id)
      try { runtime.security.audit({ action: 'workspace.remove', subject: removed.id, outcome: 'ok' }) } catch { /* best effort */ }
      return { removed }
    },
    'GET intake': () => {
      const service = runtime.intakeService()
      const allowed = runtime.store.settings().policy.sources['chat-intake']?.allowed
        .some(entry => entry.id.toLowerCase() === service.operatorId.toLowerCase()) ?? false
      return { operatorId: service.operatorId, registered: !!runtime.sources.kind('chat-intake'), allowed, sessions: service.sessions(),
        outbox: runtime.intakeOutbox() }
    },
    'PUT intake/config': async input => runtime.configureIntake(IntakeConfigBody.parse(await input.body())),
    'POST intake/sessions': () => runtime.intakeService().createSession(),
    'GET intake/sessions/:id': ({ params }) => {
      const session = runtime.intakeService().get(params.id)
      if (!session) throw new RouteError(404, 'Intake session not found')
      return session
    },
    'POST intake/sessions/:id/message': async input => runtime.intakeService().message(input.params.id,
      IntakeMessageBody.parse(await input.body()).text),
    'POST intake/sessions/:id/propose': async input => runtime.intakeService().propose(input.params.id,
      IntakeProposeBody.parse(await input.body())),
    'POST intake/sessions/:id/confirm': async input => runtime.intakeService().confirm(input.params.id,
      IntakeConfirmBody.parse(await input.body()).token),
    'POST intake/sessions/:id/reject': async input => runtime.intakeService().reject(input.params.id,
      IntakeRejectBody.parse(await input.body()).reason),
    'GET github/diagnostics': () => runtime.githubDiagnostics.check(),
    'GET security': () => ({ config: runtime.security.config(), events: runtime.security.events({ limit: 200 }) }),
    'PUT security/config': async input => {
      const config = runtime.security.configure(SecurityConfigBody.parse(await input.body()))
      try { runtime.security.audit({ action: 'security.configure', outcome: 'ok', detail: config }) } catch { /* best effort */ }
      return config
    },
    'GET notifications': ({ query }) => ({ config: runtime.notifications.config(), summary: runtime.notifications.summary(),
      history: runtime.notifications.history({ limit: NotificationQuery.parse(query).limit }),
      pendingDigest: runtime.notifications.pendingDigest() }),
    'PUT notifications/config': async input => runtime.notifications.configure(NotificationConfigBody.parse(await input.body())),
    'GET metrics': () => ({ snapshot: runtime.metrics.snapshot(), usage: runtime.metrics.usageSummary(),
      quota: runtime.metrics.quotaConfig() ?? {}, health: runtime.metrics.health() }),
    'PUT metrics/quota': async input => runtime.metrics.quota(QuotaBody.parse(await input.body())),
    'GET watchdog': () => ({ config: runtime.watchdog.config(), findings: runtime.watchdog.latest(), health: runtime.watchdog.health() }),
    'POST watchdog/scan': () => ({ findings: runtime.watchdog.scan() }),
    'PUT watchdog/config': async input => runtime.watchdog.configure(WatchdogConfigBody.parse(await input.body())),
    'POST watchdog/act': async input => {
      const body = WatchdogActBody.parse(await input.body())
      const finding = runtime.watchdog.latest().find(item => item.id === body.findingId)
      if (!finding) throw new RouteError(404, 'Watchdog finding not found')
      return runtime.watchdog.act(finding, body.action)
    },
    'POST watchdog/acknowledge': async input => ({ acknowledged: runtime.watchdog.acknowledge(WatchdogAcknowledgeBody.parse(await input.body()).findingId) }),
    'GET cleanup': async () => ({ config: runtime.cleanup.config(), plan: await runtime.cleanup.plan() }),
    'POST cleanup/plan': async input => runtime.cleanup.plan(CleanupPlanBody.parse(await input.body())),
    'POST cleanup/run': async input => {
      const report = await runtime.cleanup.run(CleanupRunBody.parse(await input.body()))
      try { runtime.security.audit({ action: 'cleanup.run', outcome: 'ok',
        detail: { dryRun: report.dryRun, deleted: report.deleted.length } }) } catch { /* best effort */ }
      return report
    },
    'PUT cleanup/config': async input => runtime.cleanup.configure(CleanupConfigBody.parse(await input.body())),
    'POST cleanup/workspaces': async input => ({ ids: await runtime.cleanupWorkerWorkspaces(
      CleanupWorkspacesBody.parse(await input.body()).dryRun ?? true) }),
    'GET ops': () => runtime.ops.diagnostics(),
    'POST ops/backup': async input => {
      const record = runtime.ops.backup(BackupBody.parse(await input.body()).label)
      try { runtime.security.audit({ action: 'ops.backup', subject: record.id, outcome: 'ok' }) } catch { /* best effort */ }
      return record
    },
    'POST ops/backups/:id/verify': ({ params }) => runtime.ops.verifyBackup(params.id),
    'POST ops/backups/:id/restore': async input => runtime.ops.restoreBackup(input.params.id,
      RestoreBody.parse(await input.body())),
    'GET ops/upgrade-check': () => runtime.ops.upgradeCheck(),
    'GET sessions': () => runtime.sessionView.listSessions(),
    'GET sessions/:id/transcript': ({ params, query }) => runtime.sessionView.transcript(params.id,
      SessionTranscriptQuery.parse(query)),
    'GET sessions/:id/open': ({ params }) => runtime.sessionView.open(params.id),
    'POST manual/triggers': async input => runtime.submitManual(ManualTriggerBody.parse(await input.body())),
    'PUT manual/config': async input => runtime.configureManual(ManualConfigBody.parse(await input.body())),
    'GET manual/messages': () => runtime.manualMessages(),
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof Api>) => unknown, params }
  }
  return undefined
}
export function registerHttp(ctx: Context, runtime: HttpHost): () => void {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Orchestrator management requires a loopback Web server')
  const table = routes(runtime)
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', auth: 'anonymous', handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      if (!sameOrigin(req, ctx.webServer.port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      try {
        await runtime.ready
        const route = match(table, req.method ?? 'GET', url.pathname.slice('/orchestrator/api/'.length).split('/'))
        if (!route) throw new RouteError(404, 'Unknown operation')
        const query = Object.fromEntries(url.searchParams)
        json(res, 200, await route.run({ params: route.params as never, query, body: maxBytes => readBody(req, maxBytes) }))
      } catch (error) { json(res, ...failure(error)) }
    } })]
  return () => { for (const dispose of disposers) dispose() }
}
