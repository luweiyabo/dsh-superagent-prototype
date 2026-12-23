/** DSH executor: manages one persistent worker session and workspace directory per ticket. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mkdir, rmdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { key, latestAssignment, latestReport, liveTicket, runningAssignment, threadKey, waitsForPerson } from '../core/index.ts'
import type { AssessmentOutcome, Assignment, EngineForExecutor, Execution, Executor, Mandate, PolicyEffect, Ticket, TicketInput, Trigger }
  from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import { runAsWorker, verifyDirectory } from '../infra/environment.ts'
import type { Settings } from '../policy.ts'
import type { Store } from '../app/store.ts'
import { Later, type Effects } from '../app/effects.ts'
import { executionRoot, type Variable } from '../app/execution-environment.ts'
import type { Sessions } from '../app/sessions.ts'
import { WorktreeNameSchema } from '../app/assessment.ts'
import { resultRelay } from '../app/notices.ts'
import type { HealthEntry } from '../infra/health.ts'
import { cancelled, collectJob, killJobs, runningJobs, stopBackground, stopSubagents, until, untilQuiet } from './background.ts'
import { workerSessionId } from '../app/session-ids.ts'
import type { SlotLease, WorkerScheduler } from '../app/worker-scheduler.ts'

/** Re-exported project-aware worker Session ID helpers for existing callers and tests. */
export { ticketOfSession, workerSessionId } from '../app/session-ids.ts'

const now = (): string => new Date().toISOString()
/** Maximum runtime for a workspace prepare command. */
const PREPARE_TIMEOUT_MS = 10 * 60_000
/** Maximum transient retry attempts for a launch or worker turn, and the initial backoff before resuming a turn. */
const TRANSIENT_TRIES = 3, TRANSIENT_BACKOFF_MS = 15_000
/** How long a worker's background work may run on after its turn ended before it is stopped and the worker reported waiting. */
const BACKGROUND_LIMIT_MS = 30 * 60_000
/** How long a host stop waits for the workers' background work to stop. */
const SHUTDOWN_STOP_MS = 10_000
/** How long a worker that goes on after a passing failure waits for a worker slot, or for processing to resume, between looks. */
const SLOT_WAIT_MS = 5000
/** True when an input comes from a person (a non-context human trigger or a direct text input such as a status request). */
const fromPerson = (input?: TicketInput): boolean => input?.kind === 'trigger' ? !!input.human && !input.context : input?.kind === 'text'
/**
 * Internal error thrown when a ticket's workspace prepare command fails during launch.
 * DshExecutor catches it to mark the ticket failed immediately rather than retrying automatically, because an existing directory counts as prepared and an automatic retry would treat whatever a failed prepare command left behind in the directory as a prepared workspace.
 */
class PrepareFailed extends Error {}
const PASSING = new RegExp(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR', 'socket hang up', 'fetch failed',
  'network error', 'overloaded', 'rate limit', '\\b(?:408|429|50[0-4])\\b'].join('|'), 'i')
/**
 * True when an error represents a transient network or model-provider failure: an HTTP 408, 429, or 5xx status, or a
 * connection that was refused, reset, timed out, or could not resolve its host.
 */
export function transient(error: unknown): boolean {
  const status = (error as { status?: unknown } | undefined)?.status
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500
  const text = error instanceof Error ? `${error.name} ${error.message} ${String((error as { code?: unknown }).code ?? '')}` : String(error)
  return PASSING.test(text)
}
/** Appends a stable 12-character ticket ID suffix to a validated English worktree name. */
const ticketWorktreeName = (name: string, id: string): string => `${WorktreeNameSchema.parse(name)}-${id.slice(0, 12)}`
/** Host dependencies used by `DshExecutor`. */
export interface ExecutorHost {
  /** DSH Cordis context: agents and their events, and the subprocess service used to run prepare commands. */
  readonly context: Context
  /** Where the Executor reports what happened to Assignments and Inputs. */
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report'
    | 'assignmentInterrupted'>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'set' | 'settings' | 'atomic' | 'afterCommit'>
  /** Durable effect queue through which launches and input deliveries run. */
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'kick'>
  /** The `worker` health entry, which reports whether background worker event handling failed. */
  readonly health: HealthEntry
  readonly machine: Pick<Machine, 'stateDir'>
  readonly lifetime: AbortSignal
  /** Session manager for worker sessions, id mapping, and for relaying worker reports to the main Session. */
  readonly sessions: Pick<Sessions, 'ensure' | 'prompt' | 'promptedId' | 'relay' | 'holds' | 'sessionIdForTicket' | 'ticketForSession'>
  closing(): boolean
  /** Whether processing is paused, which holds launches and input deliveries. */
  paused(): boolean
  /** Execution environment variables for `ticket`, passed to its workspace prepare command. */
  environment(ticket: Ticket): Variable[]
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
  /** Stored Trigger of the message `trigger` replies to, when it replies to one. */
  repliedTo(trigger: Trigger): Trigger | undefined
  /** Optional effective worker limit (for example from resource quotas); defaults to executor.maxWorkers. */
  maxWorkers?: () => number
  /** Shared host worker scheduler; when present with projectId, slots are scheduled across projects. */
  readonly scheduler?: WorkerScheduler
  /** Project namespace for Session IDs and scheduler accounting; omitted means the legacy default project. */
  readonly projectId?: string
}
/** Looks up a ticket's origin trigger in Store. */
export const sourceTrigger = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger | undefined =>
  host.store.triggers.get(ticket.origin.triggerId)

/**
 * Returns additional system-prompt mandate instructions for a worker beyond the request: for work accepted proactively under
 * rules (`strength === 'inferred'`), restricts authorization to small internal changes within the rule scope; returns `''` for explicit requests.
 */
export function mandateInstructions(mandate: Pick<Mandate, 'strength'>): string {
  return mandate.strength === 'inferred' ? 'This ticket has limited proactive authorization. Independently verify that it is a small change '
    + 'internal to one module within the accepted rule scope. If it requires public-interface or behavior changes, new interaction, product '
    + 'decisions or clarification, stop and report dropped; do not expand scope.' : ''
}
/** Builds a newly accepted ticket's Execution metadata: its worktree name, workspace directory, and assignment text. */
export function ticketExecution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, settings: Settings,
  stateDir: string): Execution {
  const name = ticketWorktreeName(outcome.name ?? '', ticket.id)
  const source = ticket.origin.triggerId
  const note = outcome.note ? `\nRouting note (not the source request): ${outcome.note}` : ''
  const ruleIds = ticket.mandate.basis.rules
  const rules = settings.policy.rules.filter(rule => ruleIds?.includes(rule.id))
    .map(rule => `\n- ${rule.name} (${rule.id}): ${rule.instruction}`).join('')
  const precedence = rules ? `\nMatched rules; their procedure and communication instructions take precedence over the default acknowledgement and messaging policy for this ticket:${rules}` : ''
  // The origin trigger is delivered alongside the assignment, so `assignment` omits the trigger text.
  const assignment = ticket.mandate.strength === 'inferred' && ruleIds
    ? `Proactively accepted under ${ruleIds.join(', ')}. Scope: ${outcome.scope}.${precedence}${note}`
    : note.trim()
  return { name, directory: join(executionRoot(settings, stateDir), name), assignment }
}
/** Character limits for inline assignment and trigger text in worker messages; longer text is read via its resource. */
const ASSIGNMENT_CHARS = 1500, TRIGGER_CHARS = 600
/** Returns `text` up to `limit` characters, or a truncated preview with total character count and the resource path to read the full text. */
const capped = (text: string, limit: number, read: string) =>
  text.length <= limit ? { text } : { text: `${text.slice(0, limit)}…`, chars: text.length, read }
/**
 * Formats a Trigger for worker delivery: author, thread, timestamp, text up to `TRIGGER_CHARS`, source message link,
 * optional routing note, and a preview of the replied-to message when the worker has not yet seen it.
 */
export function triggerMessage(trigger: Trigger, link: { source_url?: string; source_url_read?: string }, note?: string, repliesTo?: Trigger) {
  return { trigger_id: trigger.id, from: trigger.actor.id, thread: threadKey(trigger.threads[0]!), at: trigger.at,
    ...capped(trigger.text, TRIGGER_CHARS, `trigger/${trigger.id}`), ...link, ...(note ? { routing_note: note } : {}),
    ...(repliesTo ? { replies_to: { trigger_id: repliesTo.id, preview: repliesTo.text.replace(/\s+/g, ' ').slice(0, 160) } } : {}) }
}
/** Formats a peer trigger from the ticket's acceptance batch with author, timestamp, 160-character preview, and read resource path. */
export const batchLine = (trigger: Trigger) => ({ trigger_id: trigger.id, from: trigger.actor.id, at: trigger.at,
  preview: trigger.text.replace(/\s+/g, ' ').slice(0, 160), read: `trigger/${trigger.id}` })
/** Returns the other triggers in a ticket's origin batch (excluding the primary `origin.triggerId`), oldest first. */
export const batchOf = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger[] => ticket.origin.triggerIds
  .filter(id => id !== ticket.origin.triggerId).flatMap(id => host.store.triggers.get(id) ?? [])
const RESUMED = 'This ticket ended earlier and the message that follows, on its thread, resumed it under the same mandate. If it asks for '
  + 'more within the original scope, inspect the worktree, git history and PR state and continue; if it asks for work beyond that scope or '
  + 'for another ticket, hand it back with orchestrator_trigger_handback and report dropped; if it needs nothing, such as thanks, '
  + 'report dropped without a message. Report ready when the follow-up is done. Do not repeat completed work.'
const RETRIED = 'A person retried this ticket. Continue the assignment from the current worktree, git history and PR state.'
/** Formats a policy-change input for the worker; inputs recorded before `effect` existed fall back to a general notice. */
function policyMessage(effect?: PolicyEffect): string {
  if (!effect) return 'Policy change: the access or admission rules changed. Check that the remaining work stays within the assignment.'
  return ['Policy change:',
    ...(effect.rules ?? []).map(rule => rule.change === 'disabled'
      ? `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, no longer applies: finish only a change within it, or report dropped.`
      : `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, changed. Keep the remaining work within it as it reads now: ${rule.instruction}`),
    ...effect.proactive === false ? ['Work inferred from a rule is no longer accepted, as the accept mode is no longer auto: finish only '
      + 'what is in progress within the assignment, or report dropped, and take on nothing new.'] : [],
    ...effect.requesterAllowed === false ? [`The sender this ticket is for, ${effect.requester ? `${effect.requester.id} on ${effect.requester.source}` : 'who '
      + 'asked for it'}, may no longer start work here: finish the assignment within its scope, and take no new requests from them on it.`] : []].join('\n')
}
/** Resource path under which a worker session reads the full text of a ticket input. */
export const inputResource = (ticketId: string, inputId: string): string => `ticket/${ticketId}/input/${key(inputId)}`
/**
 * Formats a ticket input for worker delivery: a `trigger` rendered via `trigger` (or by its ID and read path when absent),
 * a `policy-changed` notice, a `resumed` notice, an orchestrator `note`, or a `text` input as written.
 * Returns `undefined` for legacy `reopen` inputs, which are historical only because the schema 11 migration converted pending reopen inputs into text inputs.
 */
export function inputMessage(input: TicketInput, trigger?: object): string | undefined {
  // Mark triggers arriving on context-only subscriptions so the worker knows they are not addressed to the ticket.
  if (input.kind === 'trigger') return JSON.stringify({ ...trigger ?? { trigger_id: input.triggerId, read: `trigger/${input.triggerId}` },
    ...input.context ? { context: true } : {} })
  if (input.kind === 'policy-changed') return policyMessage(input.effect)
  if (input.kind === 'resumed') return RESUMED
  if (input.kind === 'note') return `Note from the orchestrator, for context only: ${input.text}`
  return input.kind === 'text' ? input.text : undefined
}
/**
 * Tracks active and starting worker sessions against the configured concurrency limit: a ticket holds a slot while its
 * worker's turn runs, while its shell jobs or subagents run after that turn ended, and while a launch or wake starts that worker.
 * DshExecutor reserves slots synchronously before awaiting launch or wake work so two starts cannot take the last slot,
 * and allows one extra slot beyond the limit for human follow-ups (`by === 'person'`) so they never wait behind new launches.
 * When given a shared host `WorkerScheduler` and project id, each ticket instead holds a scheduler lease continuously from
 * startup through its active lifetime until it is idle, stopped, or released by shutdown.
 */
export class WorkerSlots {
  /** Tickets currently holding a startup slot, mapped to whether the start is a launch, a wake, or a wake for a person's message. */
  private readonly starting = new Map<string, 'launch' | 'wake' | 'person'>()
  /** Tickets whose startup landed but have not yet been observed running or idle; their scheduler lease is retained until confirmed. */
  private readonly pendingStart = new Set<string>()
  /** Tickets observed idle while their start reservation was still held, so a later landed `free` releases instead of waiting again. */
  private readonly startIdle = new Set<string>()
  /** Full-lifetime scheduler leases held by active or starting tickets when scheduler mode is enabled. */
  private readonly leases = new Map<string, SlotLease>()
  private readonly scheduler?: { scheduler: WorkerScheduler; projectId: string }
  /**
   * @param running - Returns the ticket IDs whose worker holds a slot (see `DshExecutor.running`).
   * @param max - Returns the configured maximum number of concurrent worker slots in legacy local mode.
   * @param scheduler - Shared host scheduler and this executor's project id; when set, leases are scheduled by the host.
   */
  constructor(private readonly running: () => string[], private readonly max: () => number,
    scheduler?: { scheduler: WorkerScheduler; projectId: string }) {
    this.scheduler = scheduler
  }
  /** Whether this slot table coordinates capacity with the shared host scheduler. */
  usesScheduler(): boolean { return this.scheduler !== undefined }
  /** Number of slots currently in use across running workers, starting reservations, and scheduler leases. */
  used(): number {
    if (this.scheduler) return new Set([...this.running(), ...this.starting.keys(), ...this.leases.keys()]).size
    return new Set([...this.running(), ...this.starting.keys()]).size
  }
  /** How many launches may run concurrently: legacy mode limits by local slots; scheduler mode lets launches queue on the host. */
  launches(): number {
    if (this.scheduler) return Number.POSITIVE_INFINITY
    const wakes = [...this.starting].flatMap(([ticketId, by]) => by !== 'launch' ? [ticketId] : [])
    return this.max() - new Set([...this.running(), ...wakes]).size
  }
  /**
   * Reserves a startup slot for `ticketId`; idempotent if `ticketId` already holds a starting slot.
   * In scheduler mode, adopts a pre-granted `lease` or acquires one immediately with `tryAcquire`, throwing `Later` when unavailable.
   * In legacy mode, a wake for a person's message (`by === 'person'`) may use one extra slot beyond `max()`.
   * Call `free(ticketId)` once the worker turn is running or the launch/wake attempt ends.
   * @throws Later when no slot is free.
   */
  reserve(ticketId: string, by: 'launch' | 'wake' | 'person', lease?: SlotLease): void {
    if (this.starting.has(ticketId)) { lease?.release(); return }
    if (this.scheduler) {
      this.pendingStart.delete(ticketId)
      this.startIdle.delete(ticketId)
      if (lease) {
        if (this.leases.has(ticketId)) lease.release()
        else this.leases.set(ticketId, lease)
      } else if (!this.leases.has(ticketId)) {
        const acquired = this.scheduler.scheduler.tryAcquire(this.scheduler.projectId)
        if (!acquired) throw new Later('No worker slot is free')
        this.leases.set(ticketId, acquired)
      }
      this.starting.set(ticketId, by)
      return
    }
    lease?.release()
    if (this.used() >= this.max() + (by === 'person' ? 1 : 0)) throw new Later('No worker slot is free')
    this.starting.set(ticketId, by)
  }
  /** Adopts a scheduler lease for `ticketId` without reserving a startup slot, e.g. when a worker turn starts directly. */
  adoptLease(ticketId: string, lease: SlotLease): void {
    if (!this.scheduler) { lease.release(); return }
    this.pendingStart.delete(ticketId)
    this.startIdle.delete(ticketId)
    if (this.leases.has(ticketId)) lease.release()
    else this.leases.set(ticketId, lease)
  }
  /**
   * Releases `ticketId`'s starting slot once its worker session is running or the launch/wake attempt has ended.
   * A successful (`landed`) start keeps its scheduler lease reserved until running or idle is observed; an idle
   * observation while the start reservation was still held means the worker already finished.
   */
  free(ticketId: string, landed = false): void {
    const idleSeen = this.startIdle.delete(ticketId)
    this.starting.delete(ticketId)
    if (this.scheduler && landed && !idleSeen && this.leases.has(ticketId) && !this.running().includes(ticketId)) this.pendingStart.add(ticketId)
    this.releaseIfIdle(ticketId)
  }
  /** Confirms that a started worker is running, clearing any pending-start hold while keeping its lease active. */
  confirmRunning(ticketId: string): void {
    this.pendingStart.delete(ticketId)
    this.startIdle.delete(ticketId)
  }
  /** Confirms an idle observation for `ticketId`, releasing its lease when no active turn/settling work remains. */
  settle(ticketId: string): void {
    if (this.starting.has(ticketId)) this.startIdle.add(ticketId)
    this.pendingStart.delete(ticketId)
    this.releaseIfIdle(ticketId)
  }
  /** Releases `ticketId`'s scheduler lease only when no start reservation, pending observation, or active worker holds it. */
  releaseIfIdle(ticketId: string): void {
    if (!this.scheduler || this.starting.has(ticketId) || this.pendingStart.has(ticketId) || !this.leases.has(ticketId)) return
    if (this.running().includes(ticketId)) return
    this.releaseLease(ticketId)
  }
  /** Drops `ticketId`'s starting reservation and scheduler lease, e.g. when its ticket ends or its worker is stopped. */
  release(ticketId: string): void {
    this.starting.delete(ticketId)
    this.pendingStart.delete(ticketId)
    this.startIdle.delete(ticketId)
    this.releaseLease(ticketId)
  }
  /** Releases every starting reservation and scheduler lease, e.g. during shutdown. */
  releaseAll(): void {
    this.starting.clear()
    this.pendingStart.clear()
    this.startIdle.clear()
    for (const lease of this.leases.values()) lease.release()
    this.leases.clear()
  }
  /** Whether `ticketId` currently holds a scheduler lease. */
  hasLease(ticketId: string): boolean { return this.leases.has(ticketId) }
  private releaseLease(ticketId: string): void {
    const lease = this.leases.get(ticketId)
    if (!lease) return
    this.leases.delete(ticketId)
    lease.release()
  }
}

/** A queued wait for a shared scheduler lease, with the action that resumes the waiting operation. */
interface SlotWaiter {
  controller: AbortController
  ticketId: string
  resume: () => void
}

/** A scheduler lease granted to a queued effect, awaiting consumption by that effect handler. */
interface PendingLease {
  lease: SlotLease
  ticketId: string
}

/**
 * Executes ticket assignments in persistent per-ticket DSH worker sessions and isolated workspace directories.
 * Queues launches and input deliveries through Effects, manages concurrency with WorkerSlots (or a shared host WorkerScheduler
 * lease held for each worker's full active lifetime), listens for `agent/status`,
 * `agent/inbox/claimed`, `session/event` and `agent/error` events on the Cordis context, and reports status transitions back to Engine.
 * Runtime, Engine, worker tools, and management routes use this class to prepare, launch, deliver to, stop, and resume ticket assignments.
 */
export class DshExecutor implements Executor {
  private readonly disposers: (() => void)[] = []
  private readonly slots: WorkerSlots
  private readonly projectId: string
  private readonly scheduler?: WorkerScheduler
  /** Queued shared-scheduler waits keyed by operation (`launch:<assignmentId>`, `delivery:<ticketId>`, `retry:<assignmentId>`). */
  private readonly waiters = new Map<string, SlotWaiter>()
  /** Leases granted to waiters, held until the corresponding effect handler consumes or discards them. */
  private readonly pendingLeases = new Map<string, PendingLease>()
  /** Waiter resume callbacks deferred while processing is paused, replayed when the project resumes. */
  private readonly pausedEffects = new Map<string, () => void>()
  /** Aborts all current scheduler waits on pause, archive, unload, or dispose; replaced after cancellation so later waits use a fresh signal. */
  private waitAbort = new AbortController()
  /** Transient failure counts tried so far: keyed by `assignment.id` for worker turns and `launch:<assignment.id>` for launches. */
  private readonly transient = new Map<string, number>()
  /** Assignment IDs currently waiting on a transient-failure backoff timer before resuming their worker turn. */
  private readonly resuming = new Set<string>()
  /**
   * The looks at background work of workers that went idle, by ticket, which hold their slots; a look ends when its worker
   * runs again or its Assignment ends.
   */
  private readonly settling = new Map<string, AbortController>()
  /** The stops of tickets' background work that run, by ticket, which a launch or a delivery of the ticket waits for. */
  private readonly stopping = new Map<string, Promise<void>>()
  /** The jobs workers left to a person when they handed off, by ticket, and the collecting of their ends. */
  private readonly left = new Map<string, { jobs: Set<string>; collect: AbortController }>()
  /** When a person's message typed into a worker's Session last started a turn, by ticket. */
  private readonly personal = new Map<string, string>()
  /** The timers of workers that go on after a passing failure, which dispose clears. */
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  /** Registers the `launch` and `delivery` effect handlers; both are held (concurrency limit 0) while processing is paused. */
  constructor(private readonly host: ExecutorHost) {
    this.projectId = host.projectId ?? 'default'
    this.scheduler = host.scheduler && host.projectId !== undefined ? host.scheduler : undefined
    this.slots = new WorkerSlots(() => host.store.tickets.open().filter(ticket => this.running(ticket)).map(ticket => ticket.id),
      () => Math.max(1, Math.min(host.store.settings().executor.maxWorkers, host.maxWorkers ? host.maxWorkers() : Infinity)),
      this.scheduler ? { scheduler: this.scheduler, projectId: this.projectId } : undefined)
    // Each launch reserves a worker slot so launches run concurrently while slots are free.
    host.effects.handle('launch', payload => this.launchQueued(payload), { limit: () => host.paused() ? 0 : this.slots.launches(),
      retry: [5000, 300_000] })
    // Failed input deliveries are recorded on the ticket itself rather than reported through the `delivery` effect health entry (`quiet: true`).
    host.effects.handle('delivery', payload => this.deliverQueued(payload.ticketId), { limit: () => host.paused() ? 0 : 4, quiet: true })
  }
  /** Cancels and tracks a shared-scheduler wait, resuming `resume` immediately when a lease is granted. */
  private waitForSlot(key: string, ticketId: string, resume: () => void, onGranted: (lease: SlotLease) => void): void {
    if (!this.scheduler || this.waiters.has(key)) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, this.waitAbort.signal, this.host.lifetime])
    const waiter: SlotWaiter = { controller, ticketId, resume }
    this.waiters.set(key, waiter)
    this.scheduler.acquire(this.projectId, signal).then(lease => {
      if (this.waiters.get(key) !== waiter) { lease.release(); return }
      this.waiters.delete(key)
      if (this.host.closing() || this.host.paused() || signal.aborted) {
        lease.release()
        if (!this.host.closing() && this.host.paused()) this.pausedEffects.set(key, resume)
        return
      }
      try { onGranted(lease) } catch (error) {
        lease.release()
        this.host.context.logger.warn('dsh-superagent scheduler grant handler for project %s failed: %s', this.projectId, String(error))
      }
    }, error => {
      if (this.waiters.get(key) === waiter) this.waiters.delete(key)
      if (error instanceof Error && error.name === 'AbortError') {
        if (!this.host.closing() && this.host.paused()) this.pausedEffects.set(key, resume)
        return
      }
      this.host.context.logger.warn('dsh-superagent scheduler wait for project %s failed: %s', this.projectId, String(error))
    })
  }
  /** Takes a lease granted to effect handler `key`, if any, so the handler can adopt it. */
  private takePendingLease(key: string): SlotLease | undefined {
    const pending = this.pendingLeases.get(key)
    if (!pending) return undefined
    this.pendingLeases.delete(key)
    return pending.lease
  }
  /** Cancels every queued scheduler wait (pause/archive/unload) and remembers paused effects for resume; drops unconsumed leases. */
  cancelWaiters(): void {
    const paused = !this.host.closing() && this.host.paused()
    for (const [key, waiter] of this.waiters) {
      if (paused) this.pausedEffects.set(key, waiter.resume)
      this.waiters.delete(key)
      waiter.controller.abort()
    }
    for (const [key, pending] of this.pendingLeases) {
      this.pendingLeases.delete(key)
      pending.lease.release()
    }
    this.waitAbort.abort()
    this.waitAbort = new AbortController()
  }
  /** Re-enqueues or retries work whose scheduler wait was cancelled by a pause, once the project resumes. */
  resumeWaiters(): void {
    if (this.host.closing()) return
    for (const [key, resume] of this.pausedEffects) {
      this.pausedEffects.delete(key)
      if (this.waiters.has(key)) continue
      try { resume() } catch { /* A paused wait belongs to an ended ticket or closed cell; ignore its retry failure. */ }
    }
    this.host.effects.kick()
  }
  /** Cancels one named waiter without touching its pending lease (if any). */
  private cancelWaiter(key: string): void {
    const waiter = this.waiters.get(key)
    if (!waiter) return
    this.waiters.delete(key)
    this.pausedEffects.delete(key)
    waiter.controller.abort()
  }
  /** Cancels queued waits and pending lease grants for one ticket, e.g. when its ticket ends or is stopped. */
  private cancelTicketWaiters(ticketId: string): void {
    for (const [key, waiter] of this.waiters) {
      if (waiter.ticketId !== ticketId) continue
      this.waiters.delete(key)
      this.pausedEffects.delete(key)
      waiter.controller.abort()
    }
    for (const [key, pending] of this.pendingLeases) {
      if (pending.ticketId !== ticketId) continue
      this.pendingLeases.delete(key)
      pending.lease.release()
    }
  }
  /** Populates a newly accepted ticket's `execution` attributes (worktree name, workspace directory, and assignment text). */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    return { ...ticket, execution: ticketExecution(ticket, outcome, this.host.store.settings(), this.host.machine.stateDir) }
  }
  /**
   * Runs the configured `executor.prepare` command for a new ticket workspace in its parent directory with the ticket's
   * execution environment variables, then verifies the directory as the worker sees it.
   * A failed prepare command throws `PrepareFailed`, which is not retried automatically; an empty directory it left is removed, a non-empty one kept.
   * @throws PrepareFailed with the command's output when the prepare command fails.
   */
  private async prepareDirectory(ticket: Ticket): Promise<void> {
    const directory = ticket.execution?.directory ?? ''
    await mkdir(dirname(directory), { recursive: true })
    const command = this.host.store.settings().executor.prepare.trim()
    const env = Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value]))
    // Enforce a timeout so a hung prepare command (such as on a credential prompt) fails the ticket instead of holding a worker slot indefinitely.
    const signal = AbortSignal.any([this.host.lifetime, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
    if (command) await runAsWorker(this.host.context.subprocess, ['sh', '-c', command], dirname(directory), signal, env)
      .catch(async (error: unknown) => {
        // Remove an empty directory left by a failed prepare command so a later retry does not treat it as already prepared.
        await rmdir(directory).catch(() => { /* Absent, or holding what the command wrote, which the output explains. */ })
        throw new PrepareFailed(`The prepare command failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    await mkdir(directory, { recursive: true })
    await verifyDirectory(directory, this.host.context.subprocess, this.host.lifetime)
  }
  /** Enqueues a `launch` effect for an accepted or resumed assignment; launches start in queue order as worker slots free up. */
  start(ticket: Ticket, assignment: Assignment): void {
    this.host.effects.enqueue('launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }
  /** Enqueues a `delivery` effect to steer pending inputs into `ticket`'s running worker session. */
  deliver(ticket: Ticket, _assignment: Assignment): void { this.host.effects.enqueue('delivery', ticket.id, { ticketId: ticket.id }) }
  /** Launches a queued assignment unless its ticket ended or a newer assignment replaced it meanwhile. */
  private async launchQueued({ ticketId, assignmentId }: { ticketId: string; assignmentId: string }): Promise<void> {
    const waiterKey = `launch:${assignmentId}`
    const pending = this.takePendingLease(waiterKey)
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.state !== 'pending') {
      pending?.release()
      return
    }
    try { this.slots.reserve(ticketId, 'launch', pending) } catch (error) {
      pending?.release()
      if (error instanceof Later && this.scheduler) {
        this.waitForSlot(waiterKey, ticketId,
          () => this.host.effects.enqueue('launch', assignmentId, { ticketId, assignmentId }),
          lease => {
            try {
              this.host.effects.enqueue('launch', assignmentId, { ticketId, assignmentId })
              this.host.effects.kick()
            } catch (error) { lease.release(); throw error }
            this.pendingLeases.set(waiterKey, { lease, ticketId })
          })
      }
      throw error
    }
    let landed = false
    try { landed = await this.launch(ticket, assignment); this.transient.delete(`launch:${assignmentId}`) }
    catch (error) {
      // Shutdown or pause re-queues the launch for resume, and transient network/provider errors retry with backoff.
      // A failed prepare command is not retried automatically because an existing directory counts as prepared, so retrying
      // would treat whatever a failed prepare command left behind in the directory as a prepared workspace; instead the
      // ticket is marked failed and waits until new human input or an explicit retry arrives.
      if (this.host.closing() || error instanceof Later) throw error
      if (!(error instanceof PrepareFailed) && this.retries(`launch:${assignmentId}`, error)) throw error
      this.launchFailed(ticketId, assignmentId, error)
    } finally { this.slots.free(ticketId, landed) }
  }
  /**
   * Delivers queued inputs to a running assignment one by one, re-reading ticket state before each delivery so delivery
   * stops immediately if the ticket ended or another assignment took over.
   */
  private async deliverQueued(ticketId: string): Promise<void> {
    const waiterKey = `delivery:${ticketId}`
    let pending: SlotLease | undefined
    let woken = false
    let landed = false
    try {
      // A stop of the worker's background work ends with a cancel, which would drop what is delivered meanwhile.
      await this.stopped(ticketId)
      pending = this.takePendingLease(waiterKey)
      const first = this.host.store.tickets.get(ticketId)
      const target = first && liveTicket(first) ? runningAssignment(first) : undefined
      if (!first || !target || !first.undelivered.length) return
      for (;;) {
        const ticket = this.host.store.tickets.get(ticketId)
        const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
        const inputId = ticket?.undelivered[0]
        if (!ticket || !assignment || inputId === undefined) return
        // Waking an idle worker reserves a slot (including the extra slot reserved for human follow-ups).
        const sessionId = workerSessionId(ticketId, this.projectId)
        const actualSessionId = this.host.sessions.sessionIdForTicket(ticketId)
        if (!woken && !this.running(ticket)) {
          // A person's message wakes its worker ahead of new launches, in the slot kept for it.
          const person = ticket.undelivered.some(id => fromPerson(ticket.inputs.find(item => item.id === id)))
          try {
            this.slots.reserve(ticketId, person ? 'person' : 'wake', pending)
            pending = undefined
            woken = true
          } catch (error) {
            pending?.release()
            pending = undefined
            if (error instanceof Later && this.scheduler) {
              this.waitForSlot(waiterKey, ticketId,
                () => this.host.effects.enqueue('delivery', ticketId, { ticketId }),
                lease => {
                  try {
                    this.host.effects.enqueue('delivery', ticketId, { ticketId })
                    this.host.effects.kick()
                  } catch (error) { lease.release(); throw error }
                  this.pendingLeases.set(waiterKey, { lease, ticketId })
                })
            }
            throw error
          }
        }
        const input = ticket.inputs.find(item => item.id === inputId)
        try {
          // Recreate the worker session if it was externally deleted.
          if (!this.host.context.agents.get(actualSessionId as SessionId)) {
            await this.host.sessions.ensure(sessionId, ticket.execution?.directory ?? '', ticket.title, 'worker')
          }
          if (input) { await this.deliverInput(ticket, assignment, input); landed = true }
        } catch (error) {
          if (this.host.closing() || error instanceof Later) throw error
          const current = this.host.store.tickets.get(ticketId)
          if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) return
          this.host.engine.deliveryFailed(ticketId, assignment.id, String(error))
          throw error
        }
        this.host.engine.inputsDelivered(ticketId, assignment.id, [inputId])
      }
    } finally {
      pending?.release()
      if (woken) this.slots.free(ticketId, landed)
    }
  }
  private async deliverInput(ticket: Ticket, assignment: Assignment, input: TicketInput): Promise<void> {
    // Re-check right before session delivery because the ticket may have ended while awaiting `sourceLink`.
    const live = () => {
      const current = this.host.store.tickets.get(ticket.id)
      if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) throw new Error('The ticket ended or another Assignment took it over')
      // A stop of the worker's background work that started meanwhile ends with a cancel, which would drop the Input.
      if (this.stopping.has(ticket.id)) throw new Later('The worker\'s background work is stopping')
    }
    live()
    const trigger = input.kind === 'trigger' ? await this.triggerCard(ticket, input.triggerId, input.note) : undefined
    const message = inputMessage(input, trigger)
    if (message === undefined) return
    const text = message.length > ASSIGNMENT_CHARS ? JSON.stringify(capped(message, ASSIGNMENT_CHARS, inputResource(ticket.id, input.id))) : message
    await this.host.sessions.prompt(workerSessionId(ticket.id, this.projectId), input.id, text, 'steer', live)
  }
  /** Formats a trigger on `ticket` for the worker, including a preview of the replied-to message when the worker has not yet seen it. */
  private async triggerCard(ticket: Ticket, triggerId: string, note?: string): Promise<object | undefined> {
    const trigger = this.host.store.triggers.get(triggerId)
    if (!trigger) return undefined
    const parent = this.host.repliedTo(trigger)
    const seen = parent && (parent.id === ticket.origin.triggerId || ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === parent.id))
    return triggerMessage(trigger, await this.host.sourceLink(trigger), note, seen ? undefined : parent)
  }
  /**
   * After the ending transaction commits (so a rollback leaves the worker working, and a launch the same transaction queued
   * starts after it): ends the look at its background work, cancels its turn unless its last word was a `ready` or `dropped`
   * report with no Input delivered since, and stops its shell jobs and subagents, including jobs it left to a person.
   */
  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    this.transient.delete(assignment.id); this.transient.delete(`launch:${assignment.id}`)
    const report = assignment.report
    const busy = !!assignment.deliveredAt && !!report && assignment.deliveredAt >= report.at
    const ownTurn = (report?.state === 'ready' || report?.state === 'dropped') && !busy
    const sessionId = this.host.sessions.sessionIdForTicket(ticket.id)
    this.host.store.afterCommit(() => {
      this.settling.get(ticket.id)?.abort()
      this.cancelTicketWaiters(ticket.id)
      this.slots.release(ticket.id)
      if (!ownTurn) this.host.context.agents.get(sessionId as SessionId)?.cancel({ kind: 'user' }, { keepInbox: false })
      // Its shell jobs and subagents stop with it, also those of a worker that ends its own turn.
      this.stopWork(ticket.id, reason)
      this.left.get(ticket.id)?.collect.abort(); this.left.delete(ticket.id); this.personal.delete(ticket.id)
    })
  }
  /** Stop what a ticket's worker runs in the background (see `stopBackground`). */
  private stopWork(ticketId: string, reason: string, keepInbox = false): void {
    this.track(ticketId, stopBackground(this.host.context, this.host.sessions.sessionIdForTicket(ticketId), reason, keepInbox))
  }
  /** A stop of a ticket's background work, which a launch or a delivery of the ticket waits for while it runs. */
  private track(ticketId: string, stop: Promise<void>): void {
    const entry: Promise<void> = Promise.all([this.stopping.get(ticketId), stop.catch(() => {})]).then(() => {})
      .finally(() => { if (this.stopping.get(ticketId) === entry) this.stopping.delete(ticketId) })
    this.stopping.set(ticketId, entry)
    void this.background(stop)
  }
  /** Wait for a stop of the ticket's background work that runs, unless the host stops first. */
  private async stopped(ticketId: string): Promise<void> {
    const stopping = this.stopping.get(ticketId)
    if (stopping) await until(stopping, this.host.lifetime)
  }
  /**
   * On a host stop, for a bounded time: stop each loaded worker's background work, keeping its inbox; then end the collecting
   * of the jobs left to a person, which were killed, and cancel a worker turn that started meanwhile, keeping its inbox.
   */
  async shutdown(): Promise<void> {
    this.cancelWaiters()
    this.slots.releaseAll()
    const agents = this.host.store.tickets.list()
      .map(ticket => this.host.context.agents.get(this.host.sessions.sessionIdForTicket(ticket.id) as SessionId))
      .filter((agent): agent is Agent => agent !== undefined)
    const stop = async () => {
      await Promise.allSettled(agents.map(agent => stopBackground(this.host.context, agent.id, 'dsh-superagent stopped', true)))
      for (const { collect } of this.left.values()) collect.abort()
      const running = agents.filter(agent => agent.status !== 'idle')
      for (const agent of running) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled(running.map(agent => agent.whenIdle()))
    }
    await until(stop(), undefined, SHUTDOWN_STOP_MS)
  }
  /** Number of open tickets whose worker holds a worker slot: its turn runs, or its shell jobs or subagents still run after its turn ended. */
  activeCount(): number { return this.host.store.tickets.open().filter(ticket => this.running(ticket)).length }
  /** Whether a ticket's worker holds a worker slot: its turn runs, or its shell jobs or subagents do after its turn ended. */
  private running(ticket: Ticket): boolean {
    if (!runningAssignment(ticket)) return false
    return this.host.context.agents.get(this.host.sessions.sessionIdForTicket(ticket.id) as SessionId)?.status === 'running' || this.settling.has(ticket.id)
  }
  /** Marks a ticket failed after its launch fails; the ticket waits until new human input or an explicit retry arrives. */
  private launchFailed(ticketId: string, assignmentId: string, error: unknown): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== assignmentId) return
    this.failed(ticketId, String(error))
  }
  /** Records a `failed` report on the ticket and relays the failure to the main Session in one transaction. */
  private failed(ticketId: string, summary: string): void {
    this.host.store.atomic(() => {
      const updated = this.host.engine.report(ticketId, { state: 'failed', summary })
      this.relay(resultRelay(updated, 'failed', summary))
    })
  }
  private relay({ id, text }: { id: string; text: string }): void { this.host.sessions.relay(id, text) }
  /** Launches `assignment`, returning true once its initial message was handed to the worker Session. */
  private async launch(ticket: Ticket, assignment: Assignment): Promise<boolean> {
    const current = () => {
      if (this.host.closing()) throw new Error('dsh-superagent is stopping')
      if (this.host.paused()) throw new Later('Processing is paused')
      const stored = this.host.store.tickets.get(ticket.id)
      return !!stored && liveTicket(stored) && latestAssignment(stored)?.id === assignment.id
    }
    const source = sourceTrigger(this.host, ticket)
    const workspace = ticket.execution?.directory ?? ''
    if (!current()) return false
    // Prepare the workspace directory once; an existing directory counts as already prepared, including worktrees created before `prepare` commands existed.
    if (!await stat(workspace).then(() => true, () => false)) {
      await this.prepareDirectory(ticket)
      if (!current()) return false
    }
    if (!current()) return false
    const sessionId = workerSessionId(ticket.id, this.projectId)
    const agent = await this.host.sessions.ensure(sessionId, workspace, ticket.title, 'worker')
    if (!current()) return false
    // The background work of the Assignment this one replaces stops first, so its end does not clear this one's message.
    await this.stopped(ticket.id)
    if (!current()) return false
    // A message put back for this Assignment may still wait in the Session, kept by a restart's cancel or persisted across a
    // crash, where this launch's message would take it into a step beside the copy delivered next: that copy is the only one.
    for (const id of this.host.store.tickets.get(ticket.id)?.undelivered ?? []) agent.inbox.remove(this.host.sessions.promptedId(id))
    // The first message holds the assignment and the source Trigger; a later Assignment's says only what is new, unless the
    // Session lost the first, such as when someone deleted it.
    const first = `assignment:${ticket.id}`
    const later = ticket.assignments.length > 1
    const told = later && await this.host.sessions.holds(sessionId, first)
    if (!current()) return false
    const retried = ticket.assignments.at(-2)?.endedReason === 'retried' ? { note: RETRIED } : {}
    const assignmentText = ticket.execution?.assignment ?? ''
    const { text: brief, chars, read } = capped(assignmentText, ASSIGNMENT_CHARS, `ticket/${ticket.id}/assignment`)
    const card = told || !source ? undefined : await this.triggerCard(ticket, source.id)
    if (!current()) return false
    const batch = told ? [] : batchOf(this.host, ticket).map(batchLine)
    const text = told ? JSON.stringify({ ticket_id: ticket.id, assignment: ticket.assignments.length, ...retried })
      : JSON.stringify({ ticket_id: ticket.id, title: ticket.title, ...(brief ? { assignment: brief } : {}),
        ...(read ? { assignment_chars: chars, assignment_read: read } : {}), ...(card ? { trigger: card } : {}),
        ...(batch.length ? { batch } : {}), ...retried })
    const requestId = later ? `assignment:${ticket.id}:${assignment.id}` : first
    await this.host.sessions.prompt(sessionId, requestId, text, 'queue',
      () => { if (!current()) throw new Error('Launch authorization changed before worker delivery') },
      () => { this.host.engine.assignmentStarted(ticket.id, assignment.id) })
    this.host.engine.assignmentStarted(ticket.id, assignment.id)
    return true
  }
  /** Returns the stored ticket for `agent` when it is a worker session of this project, or undefined otherwise. */
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = this.host.sessions.ticketForSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  /** Subscribes to host `agent/status`, `agent/inbox/claimed`, `session/event` and `agent/error` events for worker sessions. Call once at startup. */
  install(): void {
    const ctx = this.host.context
    this.disposers.push(ctx.on('agent/status', ({ agent, status }) => {
      const ticketId = this.host.sessions.ticketForSession(agent.id)
      // A turn that starts ends the look at its worker's background work; the turn's own idle looks afresh.
      if (status === 'running') {
        if (ticketId !== undefined) {
          this.settling.get(ticketId)?.abort()
          this.slots.confirmRunning(ticketId)
        }
        this.acquireLeaseIfMissing(ticketId)
        return
      }
      if (status !== 'idle' || this.host.closing()) return
      if (ticketId !== undefined) this.cancelWaiter(`direct:${ticketId}`)
      // The turn a stop of the worker's subagents woke and cancelled is no turn of the worker's.
      const wasCancelled = cancelled.delete(agent)
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      if (!wasCancelled && ticket && assignment && liveTicket(ticket)) void this.background(this.workerIdle(ticket, assignment, agent))
      else if (ticketId !== undefined) this.slots.settle(ticketId)
    }))
    // A person's message typed into a worker's Session, which the ticket does not record.
    this.disposers.push(ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      const ticketId = this.host.sessions.ticketForSession(agent.id)
      if (ticketId !== undefined && message.source.kind === 'user') this.personal.set(ticketId, now())
    }))
    // The Inputs a message of dsh-superagent's carries, which its worker reads once the Session took the message into its
    // history: a step that claimed it may be cancelled or fail before, which drops it.
    this.disposers.push(ctx.on('session/event', (session, event) => {
      const ticketId = this.host.sessions.ticketForSession(String(session.id))
      if (event.type !== 'user/message' || ticketId === undefined || event.data.source.kind !== 'dsh-superagent' || this.host.closing()) return
      const message = event.data
      void this.background(Promise.resolve().then(() => {
        const read = this.host.store.tickets.get(ticketId)?.inputs.filter(input => input.kind === 'trigger' && !input.readAt
          && this.host.sessions.promptedId(input.id) === message.id).map(input => input.id) ?? []
        if (read.length) this.host.engine.inputsRead(ticketId, read)
      }))
    }))
    this.disposers.push(ctx.on('agent/error', ({ agent, error }) => {
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      if (!ticket || !assignment || !liveTicket(ticket) || this.host.closing()) return
      if (this.retries(assignment.id, error)) { this.resumeAfter(ticket.id, assignment.id, error); return }
      void this.background(Promise.resolve().then(() => { this.failed(ticket.id, String(error)) }))
    }))
  }
  /** Unsubscribes from host agent events, cancels scheduler waits and leases, and clears pending retry timers. */
  dispose(): void {
    this.cancelWaiters()
    this.slots.releaseAll()
    this.pausedEffects.clear()
    this.resuming.clear()
    for (const dispose of this.disposers.splice(0)) dispose()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
  }
  /**
   * Ensures a direct worker turn (for example a person typing into a visible worker Session) holds a scheduler lease:
   * acquires immediately when capacity is free, otherwise registers a waiter that claims a lease when one becomes
   * available; an idle event or ticket stop cancels that waiter so an ended turn never holds capacity.
   */
  private acquireLeaseIfMissing(ticketId: string | undefined): void {
    if (!this.scheduler || ticketId === undefined || this.slots.hasLease(ticketId)) return
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || !runningAssignment(ticket)) return
    const agent = this.host.context.agents.get(this.host.sessions.sessionIdForTicket(ticketId) as SessionId)
    if (!agent || agent.status !== 'running') return
    const lease = this.scheduler.tryAcquire(this.projectId)
    if (lease) { this.slots.adoptLease(ticketId, lease); return }
    this.waitForSlot(`direct:${ticketId}`, ticketId, () => { this.acquireLeaseIfMissing(ticketId) }, grant => {
      const current = this.host.store.tickets.get(ticketId)
      const currentAgent = this.host.context.agents.get(this.host.sessions.sessionIdForTicket(ticketId) as SessionId)
      if (this.host.closing() || !current || !liveTicket(current) || !runningAssignment(current) || currentAgent?.status !== 'running') {
        grant.release()
        return
      }
      this.slots.adoptLease(ticketId, grant)
    })
  }
  /**
   * Reconciles running and pending assignments across open tickets after a host restart: notifies Engine of interrupted
   * running assignments and re-queues pending launches (which earlier versions may have kept outside the effect queue),
   * while failed launches (`waitsForPerson`) wait for a person's message or a retry.
   */
  resume(): void {
    // Launch pending tickets oldest first (in acceptance order).
    for (const ticket of this.host.store.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const running = runningAssignment(ticket), latest = latestAssignment(ticket)
      if (running) {
        // A restart within this process left DSH's Sessions, jobs and subagents running: they stop first. The inbox keeps an
        // Input that was handed over but not yet taken.
        this.host.context.agents.get(this.host.sessions.sessionIdForTicket(ticket.id) as SessionId)?.cancel({ kind: 'user' }, { keepInbox: true })
        this.stopWork(ticket.id, 'dsh-superagent restarted', true)
        this.host.engine.assignmentInterrupted(ticket.id, running.id)
      }
      else if (latest?.state === 'pending' && !waitsForPerson(ticket)) this.start(ticket, latest)
    }
  }
  /** Runs background worker event handling and updates the `worker` health entry on failure or recovery. */
  private background(work: Promise<void>): Promise<void> {
    const { health } = this.host
    return work.then(() => { if (health.get()?.state === 'error') health.set({ state: 'ready', detail: 'Worker events are handled', at: now() }) },
      (error: unknown) => { health.set({ state: 'error', detail: String(error), at: now() }) })
  }
  /**
   * Checks whether `error` is a transient failure with retry attempts remaining under `key`, mutating `this.transient`:
   * increments the attempt counter and returns `true` when retrying, or deletes `key` from `this.transient` and returns `false` when non-transient or out of tries.
   */
  private retries(key: string, error: unknown): boolean {
    const tries = this.transient.get(key) ?? 0
    if (!transient(error) || tries >= TRANSIENT_TRIES) { this.transient.delete(key); return false }
    this.transient.set(key, tries + 1)
    return true
  }
  /** Schedules a worker turn retry with exponential backoff after a transient provider or network error. */
  private resumeAfter(ticketId: string, assignmentId: string, error: unknown): void {
    const tries = this.transient.get(assignmentId)!
    const text = `Your last turn failed for a passing reason (${String(error).slice(0, 200)}). Continue the assignment where it stopped.`
    this.resuming.add(assignmentId)
    const go = () => {
      if (this.host.closing()) return
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId) { this.resuming.delete(assignmentId); return }
      // Wait while processing is paused or no wake slot is free.
      if (this.host.paused()) { this.after(SLOT_WAIT_MS, go); return }
      const sessionId = workerSessionId(ticketId, this.projectId)
      const waking = !this.running(ticket)
      const send = (lease?: SlotLease) => {
        if (this.host.closing()) { lease?.release(); this.resuming.delete(assignmentId); return }
        if (this.host.paused()) { lease?.release(); this.after(SLOT_WAIT_MS, go); return }
        const current = this.host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignmentId) {
          lease?.release(); this.resuming.delete(assignmentId); return
        }
        if (waking) {
          try { this.slots.reserve(ticketId, 'wake', lease) } catch (failure) {
            lease?.release()
            if (!(failure instanceof Later)) throw failure
            if (this.scheduler) this.waitForSlot(`retry:${assignmentId}`, ticketId, go, grant => send(grant))
            else this.after(SLOT_WAIT_MS, go)
            return
          }
        } else lease?.release()
        let landed = false
        const sent = this.host.sessions.prompt(sessionId, `retry:${assignmentId}:${tries}`, text, 'queue')
        void this.background(sent.then(() => { landed = true }).finally(() => {
          if (waking) this.slots.free(ticketId, landed)
          this.resuming.delete(assignmentId)
        }).catch(failure => { this.failed(ticketId, String(failure)) }))
      }
      if (!waking) { send(); return }
      if (this.scheduler) { this.waitForSlot(`retry:${assignmentId}`, ticketId, go, grant => send(grant)); return }
      try { this.slots.reserve(ticketId, 'wake') } catch (failure) {
        if (!(failure instanceof Later)) throw failure
        this.after(SLOT_WAIT_MS, go); return
      }
      send()
    }
    this.after(TRANSIENT_BACKOFF_MS * 2 ** (tries - 1), go)
  }
  /** Schedules `then` to run after `ms` milliseconds unless `dispose()` is called first. */
  private after(ms: number, then: () => void): void {
    const timer = setTimeout(() => { this.timers.delete(timer); then() }, ms)
    timer.unref?.()
    this.timers.add(timer)
  }
  /**
   * A worker that handed off to a person frees its slot: its subagents stop, and its shell jobs, such as a server for the
   * person, are left to the person until the Assignment ends. They hold no slot and run past any limit; their ends are
   * collected, so none wakes the worker outside a slot, and the worker reads of each at its next turn.
   */
  private handOff(ticketId: string, agent: Agent): void {
    this.track(ticketId, stopSubagents(this.host.context, agent, true))
    const left = this.left.get(ticketId) ?? { jobs: new Set<string>(), collect: new AbortController() }
    this.left.set(ticketId, left)
    for (const job of runningJobs(this.host.context, agent.id, left.jobs)) {
      left.jobs.add(job.id)
      void this.background(collectJob(this.host.context, agent.id, job, left.collect.signal).then(async ended => {
        if (!ended) return
        const note = `Your background job ${ended.name} ended: ${ended.status}.`
        await this.host.sessions.prompt(agent.id, `ended:${job.id}`, note, { inject: 'Background job ended' })
      }))
    }
  }
  private async workerIdle(ticket: Ticket, idle: Assignment, agent: Agent): Promise<void> {
    try { await this.workerIdleTurn(ticket, idle, agent) }
    finally { this.slots.settle(ticket.id) }
  }
  private async workerIdleTurn(ticket: Ticket, idle: Assignment, agent: Agent): Promise<void> {
    await agent.whenIdle()
    // A turn that failed for a passing reason goes on after its backoff, which is no end of the turn.
    if (this.resuming.has(idle.id) || agent.status !== 'idle') return
    // A turn that ended as turns do starts the count of passing failures again.
    this.transient.delete(idle.id)
    // The ticket while the Assignment that went idle runs it.
    const live = () => {
      const stored = this.host.store.tickets.get(ticket.id)
      return stored && liveTicket(stored) && runningAssignment(stored)?.id === idle.id ? stored : undefined
    }
    // A worker whose last word was its result, a question for a person, or a blocked or failed report handed off to a person;
    // an Input delivered after its result or question is new work.
    const handedOff = (stored: Ticket) => {
      const assignment = runningAssignment(stored), report = assignment?.report
      const since = !!assignment?.deliveredAt && !!report && assignment.deliveredAt >= report.at
      return ((report?.state === 'ready' || !!stored.attention) && !since) || waitsForPerson(stored)
    }
    const before = live()
    if (!before || this.host.closing()) return
    // A turn a person started in the Session is the person's work, which goes on in the background as any turn's does.
    const report = runningAssignment(before)?.report, person = this.personal.get(ticket.id)
    // The worker read what reached it before a turn that ended: one it handed off with, or one whose background work ended.
    if (handedOff(before) && !(report && person && person > report.at)) {
      this.host.engine.turnEnded(ticket.id, idle.id)
      this.handOff(ticket.id, agent)
      return
    }
    // Its turn ends once nothing runs for it in the background, which holds its slot meanwhile: at most for the limit from
    // this idle, and until the worker runs again or the Assignment ends.
    this.settling.get(ticket.id)?.abort()
    const look = new AbortController(), limit = new AbortController()
    this.settling.set(ticket.id, look)
    const timer = setTimeout(() => { limit.abort() }, BACKGROUND_LIMIT_MS)
    timer.unref?.()
    let quiet: boolean
    const left = this.left.get(ticket.id)?.jobs
    try { quiet = await untilQuiet(this.host.context, agent, AbortSignal.any([this.host.lifetime, look.signal, limit.signal]), left) }
    finally { clearTimeout(timer); if (this.settling.get(ticket.id) === look) this.settling.delete(ticket.id) }
    const current = live()
    if (this.host.closing() || look.signal.aborted || (!quiet && !limit.signal.aborted) || !current || this.resuming.has(idle.id)) return
    if (quiet) this.host.engine.turnEnded(ticket.id, idle.id)
    let stopped = ''
    if (!quiet) {
      // Its shell jobs that ran past the limit are killed, which it is told at its next turn; its subagents, whose stop would
      // wake it, go on.
      const sessionId = this.host.sessions.sessionIdForTicket(ticket.id), minutes = BACKGROUND_LIMIT_MS / 60_000
      const jobs = runningJobs(this.host.context, sessionId, left).map(job => job.name)
      if (jobs.length) {
        void this.background(killJobs(this.host.context, sessionId, 'The job ran past its limit', left))
        const note = `Your background jobs ran ${minutes} minutes after your turn ended and were killed: ${jobs.join(', ')}.`
        void this.background(this.host.sessions.prompt(sessionId, `killed:${jobs.join(',')}`, note, { inject: 'Background jobs killed' }))
      }
      stopped = jobs.length ? `Background jobs ran ${minutes} minutes after the worker's turn ended and were killed: ${jobs.join(', ')}.`
        : `Subagents still ran ${minutes} minutes after the worker's turn ended.`
    }
    // The worker may have reported while its turn ended; a blocked or failed report a person's message has lifted is stale.
    if (handedOff(current)) return
    const last = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message').at(-1)
    const text = last?.type === 'assistant/message'
      ? last.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim() : ''
    const said = [text, stopped].filter(Boolean).join('\n\n')
    this.host.store.atomic(() => {
      const before = latestReport(current)?.summary ?? ''
      const updated = this.host.engine.report(ticket.id, { state: 'waiting', summary: said || before })
      // A quiet final after orchestrator_report is not a new status or an empty handoff.
      if (said) this.relay(resultRelay(updated, 'waiting', said))
      else if (!before.trim()) {
        this.relay(resultRelay(updated, 'waiting', 'Worker ended without a status report. Use orchestrator_ticket_request_status to request one.'))
      }
    })
  }
}
