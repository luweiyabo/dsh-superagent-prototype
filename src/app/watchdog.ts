/** Watchdog detection and safe task-level self-healing actions for open and ended tickets. */
import { latestAssignment, latestReport, ticketStage, waitsForPerson, type Ticket } from '../core/index.ts'

/** Minimal store contract needed by the watchdog; the SQLite Store satisfies it. */
export interface WatchdogStore {
  tickets: {
    open(): Ticket[]
    list?(): Ticket[]
  }
  get<V>(key: string): V | undefined
  set<V>(key: string, value: V): void
  keys(prefix: string): string[]
}

/** Watchdog thresholds and scope, all optional so defaults apply unless overridden. */
export interface WatchdogConfig {
  enabled?: boolean
  stallSeconds?: number
  maxStepsWithoutReport?: number
  maxRepeatedFailures?: number
  cooldownSeconds?: number
  scope?: 'host' | 'workspace'
}

/** Effective watchdog configuration with every default filled in. */
export interface ResolvedWatchdogConfig {
  enabled: boolean
  stallSeconds: number
  maxStepsWithoutReport: number
  maxRepeatedFailures: number
  cooldownSeconds: number
  scope: 'host' | 'workspace'
}

export type WatchdogFindingKind = 'stalled' | 'repeated_failure' | 'no_progress' | 'orphaned_assignment' | 'watchdog_error'
export type WatchdogSeverity = 'info' | 'warn' | 'error'
export type WatchdogSuggestedAction = 'none' | 'ask_status' | 'pause' | 'stop' | 'notify_person'

/** One detected anomaly, deduplicated by `fingerprint` within the cooldown window. */
export interface WatchdogFinding {
  id: string
  ticketId?: string
  kind: WatchdogFindingKind
  severity: WatchdogSeverity
  detail: string
  detectedAt: string
  suggestedAction: WatchdogSuggestedAction
  fingerprint: string
}

/** Record of an action taken or suppressed for a finding. */
export interface WatchdogAction {
  ticketId?: string
  action: 'ask_status' | 'pause' | 'stop' | 'notify_person'
  reason: string
  at: string
  findingId: string
}

/** Audit event emitted around watchdog actions. */
export interface WatchdogAuditEvent {
  action: string
  subject?: string
  detail?: unknown
}

/** Health summary of the watchdog. */
export interface WatchdogHealth {
  state: 'ready' | 'error'
  detail: string
  activeFindings: number
}

/** Construction options for {@link WatchdogService}. */
export interface WatchdogOptions {
  store: WatchdogStore
  config?: WatchdogConfig
  now?: () => string
  audit?: (event: WatchdogAuditEvent) => void
  requestStatus?: (ticketId: string) => boolean
  pauseTicket?: (ticketId: string, reason: string) => void
}

interface FindingCandidate {
  ticketId?: string
  kind: WatchdogFindingKind
  severity: WatchdogSeverity
  detail: string
  suggestedAction: WatchdogSuggestedAction
  fingerprint: string
}

interface StoredFinding {
  at: string
  id: string
  fingerprint: string
  finding: WatchdogFinding
}

interface StoredScan {
  at: string
  error?: string
}

const CONFIG_KEY = 'watchdog:config'
const LATEST_KEY = 'watchdog:latest'
const FINDING_PREFIX = 'watchdog:finding:'
const ACTION_PREFIX = 'watchdog:action:'
const ACK_PREFIX = 'watchdog:ack:'
const DISMISS_PREFIX = 'watchdog:dismissed:'
const LAST_SCAN_KEY = 'watchdog:last-scan'
const MAX_LATEST = 100

const DEFAULT_CONFIG: ResolvedWatchdogConfig = {
  enabled: true,
  stallSeconds: 900,
  maxStepsWithoutReport: 5,
  maxRepeatedFailures: 3,
  cooldownSeconds: 300,
  scope: 'host',
}

function applyConfig(base: ResolvedWatchdogConfig, part?: WatchdogConfig): ResolvedWatchdogConfig {
  if (!part) return base
  return {
    enabled: part.enabled ?? base.enabled,
    stallSeconds: part.stallSeconds ?? base.stallSeconds,
    maxStepsWithoutReport: part.maxStepsWithoutReport ?? base.maxStepsWithoutReport,
    maxRepeatedFailures: part.maxRepeatedFailures ?? base.maxRepeatedFailures,
    cooldownSeconds: part.cooldownSeconds ?? base.cooldownSeconds,
    scope: part.scope ?? base.scope,
  }
}

function sanitizeConfig(config: ResolvedWatchdogConfig): ResolvedWatchdogConfig {
  return {
    enabled: config.enabled,
    stallSeconds: Math.max(0, Number.isFinite(config.stallSeconds) ? config.stallSeconds : DEFAULT_CONFIG.stallSeconds),
    maxStepsWithoutReport: Math.max(1, Math.floor(Number.isFinite(config.maxStepsWithoutReport) ? config.maxStepsWithoutReport : DEFAULT_CONFIG.maxStepsWithoutReport)),
    maxRepeatedFailures: Math.max(1, Math.floor(Number.isFinite(config.maxRepeatedFailures) ? config.maxRepeatedFailures : DEFAULT_CONFIG.maxRepeatedFailures)),
    cooldownSeconds: Math.max(0, Number.isFinite(config.cooldownSeconds) ? config.cooldownSeconds : DEFAULT_CONFIG.cooldownSeconds),
    scope: config.scope === 'workspace' ? 'workspace' : 'host',
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function timestamp(value: string | undefined): number {
  if (!value) return NaN
  return Date.parse(value)
}

function latestTime(...values: (string | undefined)[]): number {
  let latest = -Infinity
  for (const value of values) {
    const time = timestamp(value)
    if (Number.isFinite(time) && time > latest) latest = time
  }
  return latest
}

function trailingFailures(ticket: Ticket): number {
  let count = 0
  for (let index = ticket.assignments.length - 1; index >= 0; index--) {
    const state = ticket.assignments[index]!.report?.state
    if (state === 'failed' || state === 'blocked') count++
    else break
  }
  return count
}

function humanAfterLatestReport(ticket: Ticket): boolean {
  const report = latestReport(ticket)
  if (!report) return false
  return ticket.inputs.some(input => input.kind === 'trigger' && input.human === true && !input.context && input.at > report.at)
}

function assignmentsWithoutReport(ticket: Ticket): number {
  let lastReported = -1
  for (let index = 0; index < ticket.assignments.length; index++) {
    if (ticket.assignments[index]!.report) lastReported = index
  }
  return ticket.assignments.length - lastReported - 1
}

function makeCandidate(kind: WatchdogFindingKind, ticketId: string | undefined, severity: WatchdogSeverity,
  detail: string, suggestedAction: WatchdogSuggestedAction): FindingCandidate {
  return {
    ...(ticketId ? { ticketId } : {}),
    kind,
    severity,
    detail,
    suggestedAction,
    fingerprint: ticketId ? `${kind}:${ticketId}` : kind,
  }
}

/**
 * Scans tickets for stalls, repeated failures, missing progress, and orphaned assignments, persisting deduplicated findings.
 * Actions only call injected safe handlers (`requestStatus`, `pauseTicket`) or audit a recorded decision; `stop` is never executed automatically.
 */
export class WatchdogService {
  private readonly store: WatchdogStore
  private readonly clock: () => string
  private readonly audit?: (event: WatchdogAuditEvent) => void
  private readonly requestStatus?: (ticketId: string) => boolean
  private readonly pauseTicket?: (ticketId: string, reason: string) => void
  private current: ResolvedWatchdogConfig
  private lastError?: string

  constructor(options: WatchdogOptions) {
    this.store = options.store
    this.clock = options.now ?? (() => new Date().toISOString())
    this.audit = options.audit
    this.requestStatus = options.requestStatus
    this.pauseTicket = options.pauseTicket
    let stored: WatchdogConfig | undefined
    try {
      stored = this.store.get<WatchdogConfig>(CONFIG_KEY)
    } catch {
      stored = undefined
    }
    this.current = sanitizeConfig(applyConfig(applyConfig(DEFAULT_CONFIG, stored), options.config))
  }

  /** Returns a copy of the effective configuration. */
  config(): ResolvedWatchdogConfig {
    return { ...this.current }
  }

  /** Merges a partial configuration, persists it under `watchdog:config`, and returns the effective configuration. */
  configure(partial: WatchdogConfig): ResolvedWatchdogConfig {
    const next = sanitizeConfig(applyConfig(this.current, partial))
    this.store.set(CONFIG_KEY, next)
    this.current = next
    return this.config()
  }

  /** Scans open tickets and ended tickets for anomalies, emitting only findings outside their cooldown window. */
  scan(now?: Date): WatchdogFinding[] {
    const reference = now ?? new Date(this.clock())
    const detectedAt = reference.toISOString()
    const nowMs = reference.getTime()
    const config = this.current
    if (!config.enabled) return []
    let candidates: FindingCandidate[] = []
    let scanError: string | undefined
    try {
      candidates = this.detect(nowMs, config)
      this.lastError = undefined
    } catch (error) {
      scanError = errorMessage(error)
      this.lastError = scanError
      candidates = [makeCandidate('watchdog_error', undefined, 'error', `Watchdog scan failed: ${scanError}`, 'notify_person')]
    }
    const findings: WatchdogFinding[] = []
    const seen = new Set<string>()
    for (const candidate of candidates) {
      if (seen.has(candidate.fingerprint)) continue
      seen.add(candidate.fingerprint)
      let coolingDown = false
      try {
        coolingDown = this.isCoolingDown(candidate.fingerprint, nowMs, config)
      } catch {
        coolingDown = false
      }
      if (coolingDown) continue
      const finding: WatchdogFinding = {
        ...candidate,
        id: `${candidate.fingerprint}:${detectedAt}`,
        detectedAt,
      }
      try {
        this.recordFinding(finding)
      } catch {
        // The store may be the failing component; still surface the finding to the caller.
      }
      findings.push(finding)
    }
    try {
      const lastScan: StoredScan = scanError ? { at: detectedAt, error: scanError } : { at: detectedAt }
      this.store.set(LAST_SCAN_KEY, lastScan)
    } catch {
      // Preserve the in-memory error for health reporting when the store is unavailable.
    }
    return findings
  }

  private detect(nowMs: number, config: ResolvedWatchdogConfig): FindingCandidate[] {
    const tickets = new Map<string, Ticket>()
    for (const ticket of this.store.tickets.open()) tickets.set(ticket.id, ticket)
    if (this.store.tickets.list) {
      for (const ticket of this.store.tickets.list()) {
        if (ticket.ended) tickets.set(ticket.id, ticket)
      }
    }
    const candidates: FindingCandidate[] = []
    const stallMs = config.stallSeconds * 1000
    for (const ticket of tickets.values()) {
      const orphan = ticket.assignments.find(item => item.state === 'pending' || item.state === 'running')
      if (ticket.ended) {
        if (orphan) {
          candidates.push(makeCandidate('orphaned_assignment', ticket.id, 'error',
            `Assignment ${orphan.id} is ${orphan.state} but ticket ended`, 'notify_person'))
        }
        continue
      }
      const failures = trailingFailures(ticket)
      if (failures >= config.maxRepeatedFailures && !humanAfterLatestReport(ticket)) {
        candidates.push(makeCandidate('repeated_failure', ticket.id, 'error',
          `${failures} consecutive failed/blocked reports without a human response`, 'pause'))
      }
      if (waitsForPerson(ticket) || ticketStage(ticket).stage === 'person') continue
      const stepsWithoutReport = assignmentsWithoutReport(ticket)
      if (stepsWithoutReport > config.maxStepsWithoutReport) {
        candidates.push(makeCandidate('no_progress', ticket.id, 'warn',
          `${stepsWithoutReport} assignments without a report (max ${config.maxStepsWithoutReport})`, 'notify_person'))
        continue
      }
      const latest = latestAssignment(ticket)
      if (!latest) {
        const started = latestTime(ticket.updatedAt, ticket.createdAt)
        if (Number.isFinite(started) && nowMs - started >= stallMs) {
          const seconds = Math.round((nowMs - started) / 1000)
          candidates.push(makeCandidate('no_progress', ticket.id, 'warn',
            `Ticket has been open ${seconds}s with no assignment`, 'notify_person'))
        }
        continue
      }
      if (latest.state === 'pending' || latest.state === 'running') {
        const reportState = latest.report?.state
        // A waiting report intentionally awaits the next trigger; terminal reports are handled by stage/person checks or repeated failures.
        if (reportState === 'waiting' || reportState === 'ready' || reportState === 'blocked' || reportState === 'failed' || reportState === 'dropped') continue
        const activity = latestTime(latest.report?.at, latest.deliveredAt, latest.idleAt, latest.startedAt, latest.createdAt, ticket.createdAt)
        if (Number.isFinite(activity) && nowMs - activity >= stallMs) {
          const seconds = Math.round((nowMs - activity) / 1000)
          candidates.push(makeCandidate('stalled', ticket.id, 'warn',
            `Assignment ${latest.id} ${latest.state} has no update for ${seconds}s`, 'ask_status'))
        }
        continue
      }
      if (latest.state === 'ended' && !latest.report) {
        const activity = latestTime(latest.endedAt, latest.startedAt, latest.createdAt, ticket.updatedAt, ticket.createdAt)
        if (Number.isFinite(activity) && nowMs - activity >= stallMs) {
          const seconds = Math.round((nowMs - activity) / 1000)
          candidates.push(makeCandidate('no_progress', ticket.id, 'warn',
            `Assignment ${latest.id} ended without a report for ${seconds}s`, 'notify_person'))
        }
      }
    }
    return candidates
  }

  private isCoolingDown(fingerprint: string, nowMs: number, config: ResolvedWatchdogConfig): boolean {
    const cooldownMs = config.cooldownSeconds * 1000
    if (cooldownMs <= 0) return false
    const stored = this.store.get<StoredFinding>(`${FINDING_PREFIX}${fingerprint}`)
    if (!stored) return false
    const last = Date.parse(stored.at)
    return Number.isFinite(last) && Number.isFinite(nowMs) && nowMs - last < cooldownMs
  }

  private recordFinding(finding: WatchdogFinding): void {
    const stored: StoredFinding = { at: finding.detectedAt, id: finding.id, fingerprint: finding.fingerprint, finding }
    this.store.set(`${FINDING_PREFIX}${finding.fingerprint}`, stored)
    const latest = this.store.get<WatchdogFinding[]>(LATEST_KEY)
    const list = Array.isArray(latest) ? latest : []
    this.store.set(LATEST_KEY, [finding, ...list].slice(0, MAX_LATEST))
  }

  /** Returns the most recently emitted findings, newest first. */
  latest(): WatchdogFinding[] {
    try {
      const stored = this.store.get<WatchdogFinding[]>(LATEST_KEY)
      return Array.isArray(stored) ? stored.map(finding => ({ ...finding })) : []
    } catch {
      return []
    }
  }

  /** Marks a finding as acknowledged so it no longer counts as active in health. */
  acknowledge(id: string): boolean {
    if (!this.latest().some(finding => finding.id === id)) return false
    this.store.set(`${ACK_PREFIX}${id}`, { at: this.clock() })
    return true
  }

  /** Removes a finding from the latest list and records its dismissal. */
  dismiss(id: string): boolean {
    const current = this.latest()
    const next = current.filter(finding => finding.id !== id)
    if (next.length === current.length) return false
    this.store.set(LATEST_KEY, next)
    this.store.set(`${DISMISS_PREFIX}${id}`, { at: this.clock() })
    return true
  }

  /**
   * Executes a safe action for a finding, defaulting to its suggested action.
   * `ask_status` and `pause` call injected handlers; `notify_person` and `stop` are recorded and audited only, never automatically stopping a ticket.
   */
  act(finding: WatchdogFinding, action?: WatchdogAction['action'] | 'none'): WatchdogAction {
    const config = this.current
    const at = this.clock()
    const chosen = action && action !== 'none'
      ? action
      : finding.suggestedAction === 'none' ? 'notify_person' : finding.suggestedAction
    const reason = `${finding.kind}: ${finding.detail}`
    const actionKey = `${ACTION_PREFIX}${finding.fingerprint}:${chosen}`
    const cooldownMs = config.cooldownSeconds * 1000
    const nowMs = Date.parse(at)
    if (cooldownMs > 0) {
      let last: { at: string } | undefined
      try { last = this.store.get<{ at: string }>(actionKey) } catch { last = undefined }
      const lastMs = last ? Date.parse(last.at) : NaN
      if (Number.isFinite(lastMs) && Number.isFinite(nowMs) && nowMs - lastMs < cooldownMs) {
        const suppressed: WatchdogAction = {
          ...(finding.ticketId ? { ticketId: finding.ticketId } : {}),
          action: chosen,
          reason: `${reason} (suppressed by cooldown)`,
          at,
          findingId: finding.id,
        }
        this.audit?.({
          action: 'watchdog.action.suppressed',
          ...(finding.ticketId ? { subject: finding.ticketId } : {}),
          detail: { action: chosen, findingId: finding.id, reason },
        })
        return suppressed
      }
    }
    this.audit?.({
      action: 'watchdog.action.before',
      ...(finding.ticketId ? { subject: finding.ticketId } : {}),
      detail: { action: chosen, findingId: finding.id, reason },
    })
    try {
      if (chosen === 'ask_status' && finding.ticketId && this.requestStatus) {
        this.requestStatus(finding.ticketId)
      } else if (chosen === 'pause' && finding.ticketId && this.pauseTicket) {
        this.pauseTicket(finding.ticketId, reason)
      }
    } catch (error) {
      this.audit?.({
        action: 'watchdog.action.error',
        ...(finding.ticketId ? { subject: finding.ticketId } : {}),
        detail: { action: chosen, findingId: finding.id, error: errorMessage(error) },
      })
      throw error
    }
    const result: WatchdogAction = {
      ...(finding.ticketId ? { ticketId: finding.ticketId } : {}),
      action: chosen,
      reason,
      at,
      findingId: finding.id,
    }
    try {
      this.store.set(actionKey, { at, action: result })
    } catch {
      // The audit callback still records the action when the store is unavailable.
    }
    this.audit?.({
      action: 'watchdog.action.after',
      ...(finding.ticketId ? { subject: finding.ticketId } : {}),
      detail: result,
    })
    return result
  }

  /** Returns readiness, the last scan error if any, and the number of unacknowledged findings. */
  health(): WatchdogHealth {
    let state: 'ready' | 'error' = this.lastError ? 'error' : 'ready'
    let detail = this.lastError
    let activeFindings = 0
    try {
      const list = this.latest()
      activeFindings = list.filter(finding => this.store.get(`${ACK_PREFIX}${finding.id}`) === undefined).length
      const lastScan = this.store.get<StoredScan>(LAST_SCAN_KEY)
      if (lastScan?.error) {
        state = 'error'
        detail = lastScan.error
      } else if (!this.lastError) {
        state = 'ready'
        detail = undefined
      }
    } catch (error) {
      state = 'error'
      detail = errorMessage(error)
    }
    const message = detail ?? `${activeFindings} active finding${activeFindings === 1 ? '' : 's'}`
    return { state, detail: message, activeFindings }
  }
}
