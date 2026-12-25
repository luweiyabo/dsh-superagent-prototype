/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { HistoryView } from './settings-history.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'
import type { WorkspaceExport, WorkspaceRecord } from './workspaces.ts'
import type { ContextCheckpoint, ContextRollover, ContextSession, ContextSnapshot } from './context-governance.ts'
import type { IntakeConfirmResult, IntakeProposal, IntakeSession } from './intake.ts'
import type { GithubDiagnostics } from './github-diagnostics.ts'
import type { AuditEvent, SecurityConfig } from './security.ts'
import type { NotificationConfig, NotificationRecord, NotificationSummary } from './notifications.ts'
import type { MetricsHealth, MetricSnapshotEntry, QuotaConfig, UsageSummary } from './metrics.ts'
import type { ResolvedWatchdogConfig, WatchdogAction, WatchdogConfig, WatchdogFinding, WatchdogHealth } from './watchdog.ts'
import type { BackupRecord, DiagnosticCheck, OpsDiagnostics, RestoreResult, UpgradeCheckResult } from './ops.ts'
import type { Health } from '../sources/host.ts'
import type { CleanupConfig, CleanupPlan, CleanupReport, ResolvedCleanupConfig } from './cleanup.ts'
import type { OpenSessionResult, SessionSummary, TranscriptView } from './session-view.ts'
import type { OutboundMessage, ReceiveResult } from '../core/index.ts'
import type { HostConfig } from './host-config.ts'
import type { ProjectCreateInput, ProjectPatchRequest, ProjectRecord } from './projects.ts'

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

export interface ProjectApi {
  'GET state': { response: StateView }
  'GET overview': { response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
  'GET context': { response: { snapshot: ContextSnapshot; session: ContextSession; checkpoints: ContextCheckpoint[]; pendingCandidates: string[] } }
  'POST context/checkpoint': { body: { reason?: string }; response: ContextCheckpoint }
  'POST context/rollover': { body: { nextPhysicalId?: string }; response: ContextRollover & { session: ContextSession } }
  'GET workspaces': { response: { items: WorkspaceRecord[]; active: WorkspaceRecord } }
  'POST workspaces': { body: { name: string; id?: string; domain?: string; maxWorkers?: number; metadata?: Record<string, unknown> }; response: WorkspaceRecord }
  'POST workspaces/:id/switch': { response: { workspace: WorkspaceRecord; restarting: true } }
  'POST workspaces/:id/action': { body: { action: 'pause' | 'resume' | 'archive' | 'restore' }; response: { workspace: WorkspaceRecord; restarting: boolean } }
  'POST workspaces/:id/export': { response: WorkspaceExport }
  'POST workspaces/import': { body: { data: WorkspaceExport; overwrite?: boolean }; response: WorkspaceRecord }
  'DELETE workspaces/:id': { response: { removed: WorkspaceRecord } }
  'GET intake': { response: { operatorId: string; registered: boolean; allowed: boolean; sessions: IntakeSession[]; outbox: OutboundMessage[] } }
  'PUT intake/config': { body: { operatorId?: string; allowOperator?: boolean }; response: { operatorId: string; allowed: boolean } }
  'POST intake/sessions': { response: IntakeSession }
  'GET intake/sessions/:id': { response: IntakeSession }
  'POST intake/sessions/:id/message': { body: { text: string }; response: IntakeSession }
  'POST intake/sessions/:id/propose': { body: { title: string; summary: string; scope?: string }; response: IntakeProposal }
  'POST intake/sessions/:id/confirm': { body: { token: string }; response: IntakeConfirmResult }
  'POST intake/sessions/:id/reject': { body: { reason: string }; response: IntakeSession }
  'GET github/diagnostics': { response: GithubDiagnostics }
  'GET security': { response: { config: SecurityConfig; events: AuditEvent[] } }
  'PUT security/config': { body: Partial<SecurityConfig>; response: SecurityConfig }
  'GET notifications': { query?: { limit?: number }; response: { config: NotificationConfig; summary: NotificationSummary; history: NotificationRecord[]; pendingDigest: { id: string; at: string; category: string; level: string; ticketId?: string; summary?: string }[] } }
  'PUT notifications/config': { body: Partial<NotificationConfig>; response: NotificationConfig }
  'GET metrics': { response: { snapshot: Record<string, MetricSnapshotEntry>; usage: UsageSummary; quota: QuotaConfig; health: MetricsHealth } }
  'PUT metrics/quota': { body: QuotaConfig; response: QuotaConfig }
  'GET watchdog': { response: { config: ResolvedWatchdogConfig; findings: WatchdogFinding[]; health: WatchdogHealth } }
  'POST watchdog/scan': { response: { findings: WatchdogFinding[] } }
  'PUT watchdog/config': { body: WatchdogConfig; response: ResolvedWatchdogConfig }
  'POST watchdog/act': { body: { findingId: string; action?: 'ask_status' | 'pause' | 'stop' | 'notify_person' | 'none' }; response: WatchdogAction }
  'POST watchdog/acknowledge': { body: { findingId: string }; response: { acknowledged: boolean } }
  'GET cleanup': { response: { config: ResolvedCleanupConfig; plan: CleanupPlan } }
  'POST cleanup/plan': { body: { ticketIds?: string[]; includeOrphans?: boolean }; response: CleanupPlan }
  'POST cleanup/run': { body: { dryRun?: boolean; ticketIds?: string[] }; response: CleanupReport }
  'PUT cleanup/config': { body: Omit<CleanupConfig, 'allowDirty' | 'executionRoot'>; response: ResolvedCleanupConfig }
  'POST cleanup/workspaces': { body: { dryRun?: boolean }; response: { ids: string[] } }
  'GET ops': { response: OpsDiagnostics }
  'POST ops/backup': { body: { label?: string }; response: BackupRecord }
  'POST ops/backups/:id/verify': { response: { ok: boolean; checks: DiagnosticCheck[] } }
  'POST ops/backups/:id/restore': { body: { dryRun?: boolean; restoreDir?: string }; response: RestoreResult }
  'GET ops/upgrade-check': { response: UpgradeCheckResult }
  'GET sessions': { response: SessionSummary[] }
  'GET sessions/:id/transcript': { query?: { limit?: number }; response: TranscriptView }
  'GET sessions/:id/open': { response: OpenSessionResult }
  'POST manual/triggers': { body: { text: string; actorId: string; thread?: string; workspace?: string; url?: string; allowActor?: boolean }; response: { triggerId: string; result: ReceiveResult } }
  'PUT manual/config': { body: { actorId: string; allowActor?: boolean }; response: { actorId: string; allowed: boolean } }
  'GET manual/messages': { response: OutboundMessage[] }
}
export type Api = ProjectApi
/** Host-level state includes the project registry list alongside the legacy default-project fields. */
export type HostStateView = StateView & { projects: ProjectRecord[] }
/** Host-wide quota fields accepted by the host quota route. */
export type HostQuotaPatch = Partial<Pick<HostConfig, 'globalMaxWorkers' | 'budgetPeriod' | 'softLimit'>>
/** Project-scoped quota fields; `globalMaxWorkers` is host-wide and rejected here. */
export interface ProjectQuotaRequest {
  maxWorkers?: number | null
  weight?: number | null
  workspaceQuotas?: QuotaConfig['workspaceQuotas']
  budgetPeriod?: QuotaConfig['budgetPeriod']
  softLimit?: boolean
}
export type ProjectQuotaView = QuotaConfig & { maxWorkers?: number; weight?: number }
/**
 * Host diagnostics extend the operations diagnostics shape with per-project isolated results and explicit host state file fields.
 * For compatibility with `OpsDiagnostics` consumers, `databasePath`/`databaseBytes` alias the host registry file
 * (`projects.json`) and `walBytes` is always 0.
 */
export interface HostOpsDiagnostics extends OpsDiagnostics {
  projects: Record<string, unknown>
  host: { registryPath: string; registryBytes: number; hostConfigPath: string; bindingsPath: string }
}
/** Aggregated host metrics with per-project snapshots and a global summary. */
export interface HostMetrics {
  projects: Record<string, unknown>
  global: unknown
}
/** Aggregated host health entries (`runtime` plus `projects.<id>.<entry>` and unloaded project summaries). */
export type HostHealth = Record<string, Health>
/** Host-level route map: project registry CRUD, lifecycle actions, host quota, host health/ops/metrics, and project state/quota helpers. */
export interface HostApi {
  'GET state': { response: HostStateView }
  'GET health': { response: HostHealth }
  'GET projects': { response: { items: ProjectRecord[] } }
  'POST projects': { body: ProjectCreateInput; response: ProjectRecord }
  'GET projects/:id': { response: ProjectRecord }
  'PATCH projects/:id': { body: ProjectPatchRequest; response: ProjectRecord }
  'DELETE projects/:id': { response: { removed: ProjectRecord } }
  'POST projects/:id/action': { body: { action: 'pause' | 'resume' | 'archive' | 'restore' | 'open-main-session' };
    response: { project: ProjectRecord; sessionId?: string; created?: boolean } }
  'GET feishu/defaults': { response: { defaults: Record<string, string> } }
  'PUT feishu/defaults/:botKey': { body: { projectId: string | null };
    response: { botKey: string; projectId: string | null; defaults: Record<string, string> } }
  'GET metrics/quota': { response: HostConfig }
  'PUT metrics/quota': { body: HostQuotaPatch; response: HostConfig }
  'GET metrics/aggregate': { response: HostMetrics }
  'GET ops': { response: HostOpsDiagnostics }
  'GET ops/diagnostics': { response: { checks: DiagnosticCheck[]; projects: Record<string, unknown> } }
  'POST ops/backup': { body: { label?: string }; response: BackupRecord }
  'POST ops/backups/:id/verify': { response: { ok: boolean; checks: DiagnosticCheck[] } }
  'POST ops/backups/:id/restore': { body: { dryRun?: boolean }; response: RestoreResult }
  'GET projects/:id/state': { response: StateView }
  'PUT projects/:id/metrics/quota': { body: ProjectQuotaRequest; response: ProjectQuotaView }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends string> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
export type HostApiRequest<K extends keyof HostApi> = RouteParams<K> & Omit<HostApi[K], 'response'>
export type HostApiResponse<K extends keyof HostApi> = HostApi[K]['response']
