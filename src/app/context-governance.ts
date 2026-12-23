/** Context budget governance, snapshots, checkpoints, logical session epochs, and candidate admission for the long-running main Session. */

/** Key-value storage shape used by ContextGovernor; compatible with the Store's KV methods. */
export interface ContextKV {
  get<V>(key: string): V | undefined
  set<V>(key: string, value: V): void
  delete(key: string): void
  keys(prefix: string): string[]
}

/** Authoritative state supplied to render one bounded Router context snapshot. */
export interface ContextSnapshotInput {
  openTickets: readonly unknown[]
  pendingQuestions?: readonly unknown[]
  humanConstraints?: readonly string[]
  policyVersion?: string
  recentEvents?: readonly unknown[]
  references?: readonly string[]
  activeCandidates?: readonly unknown[]
}

/** Bounded projection of the authoritative state that the main Session may hold in context. */
export interface ContextSnapshot {
  logicalMasterId: string
  physicalSessionId: string
  epoch: number
  budgetTokens: number
  estimatedTokens: number
  usageRatio: number
  compactRecommended: boolean
  activeTickets: unknown[]
  activeCandidates: unknown[]
  pendingQuestions: unknown[]
  humanConstraints: string[]
  policyVersion: string
  recentEvents: unknown[]
  references: string[]
  createdAt: string
}

/** Structured checkpoint of a context snapshot, retained for restoration and audit. */
export interface ContextCheckpoint {
  id: string
  at: string
  reason: string
  snapshot: ContextSnapshot
}

/** Logical Router identity bound to a physical DSH Session and its epoch. */
export interface ContextSession {
  logicalMasterId: string
  physicalSessionId: string
  epoch: number
}

/** Result of rotating the physical Session while keeping the logical Router identity. */
export interface ContextRollover {
  from: string
  to: string
  epoch: number
  at: string
}

/** Construction options for ContextGovernor. */
export interface ContextGovernorOptions {
  kv: ContextKV
  logicalMasterId: string
  budgetTokens?: number
  maxCandidateCards?: number
  maxCheckpoints?: number
  compactThreshold?: number
  estimateTokens?: (value: unknown) => number
  now?: () => string
  /** Optional project-namespaced physical Session id for each rollover epoch; defaults to legacy `${logicalMasterId}-e${epoch}`. */
  physicalSessionIdForEpoch?: (epoch: number) => string
}

const DEFAULT_BUDGET_TOKENS = 8000
const DEFAULT_MAX_CANDIDATE_CARDS = 4
const DEFAULT_MAX_CHECKPOINTS = 20
const DEFAULT_COMPACT_THRESHOLD = 0.8
const MAX_TICKETS = 50
const MAX_PENDING_QUESTIONS = 50
const MAX_RECENT_EVENTS = 20

const clone = <T>(value: T): T => structuredClone(value)

/**
 * Estimates tokens from a JSON representation of `value` using `Math.ceil(chars / 4)`.
 * Handles circular references and BigInt values instead of throwing, so estimation always has a finite fallback.
 */
export function estimateContextTokens(value: unknown): number {
  let text: string
  try {
    const seen = new WeakSet<object>()
    const json = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === 'bigint') return item.toString()
      if (typeof item === 'object' && item !== null) {
        if (seen.has(item)) return '[Circular]'
        seen.add(item)
      }
      return item
    })
    text = json ?? String(value)
  } catch {
    try { text = String(value) } catch { text = '[unserializable]' }
  }
  return Math.ceil(text.length / 4)
}

/**
 * Owns the main Session's context budget projection, checkpoints, logical-to-physical Session epoch mapping,
 * and candidate-card admission backpressure. All durable state lives in ContextKV under the `context:` prefix.
 */
export class ContextGovernor {
  readonly logicalMasterId: string
  readonly budgetTokens: number
  readonly maxCandidateCards: number
  private readonly kv: ContextKV
  private readonly maxCheckpoints: number
  private readonly compactThreshold: number
  private readonly estimate: (value: unknown) => number
  private readonly now: () => string
  private readonly physicalSessionIdForEpoch?: (epoch: number) => string
  private readonly prefix: string
  private readonly sessionKey: string
  private readonly snapshotKey: string
  private readonly checkpointsKey: string
  private readonly checkpointSeqKey: string
  private readonly candidatesKey: string

  constructor(options: ContextGovernorOptions) {
    if (!options.logicalMasterId) throw new Error('logicalMasterId must not be empty')
    const budgetTokens = options.budgetTokens ?? DEFAULT_BUDGET_TOKENS
    if (!Number.isFinite(budgetTokens) || budgetTokens <= 0) throw new Error('budgetTokens must be a positive number')
    const maxCandidateCards = options.maxCandidateCards ?? DEFAULT_MAX_CANDIDATE_CARDS
    if (!Number.isInteger(maxCandidateCards) || maxCandidateCards < 0) throw new Error('maxCandidateCards must be a non-negative integer')
    const maxCheckpoints = options.maxCheckpoints ?? DEFAULT_MAX_CHECKPOINTS
    if (!Number.isInteger(maxCheckpoints) || maxCheckpoints < 1) throw new Error('maxCheckpoints must be a positive integer')
    const compactThreshold = options.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD
    if (!Number.isFinite(compactThreshold) || compactThreshold <= 0) throw new Error('compactThreshold must be a positive number')
    this.kv = options.kv
    this.logicalMasterId = options.logicalMasterId
    this.budgetTokens = budgetTokens
    this.maxCandidateCards = maxCandidateCards
    this.maxCheckpoints = maxCheckpoints
    this.compactThreshold = compactThreshold
    this.estimate = options.estimateTokens ?? estimateContextTokens
    this.now = options.now ?? (() => new Date().toISOString())
    this.physicalSessionIdForEpoch = options.physicalSessionIdForEpoch
    this.prefix = `context:${this.logicalMasterId}:`
    this.sessionKey = `${this.prefix}session`
    this.snapshotKey = `${this.prefix}snapshot`
    this.checkpointsKey = `${this.prefix}checkpoints`
    this.checkpointSeqKey = `${this.prefix}checkpoint-seq`
    this.candidatesKey = `${this.prefix}candidates`
  }

  /** Builds a bounded snapshot, persists it as the latest snapshot, and updates usage/compaction signals. */
  snapshot(input: ContextSnapshotInput): ContextSnapshot {
    const session = this.readSession()
    const createdAt = this.now()
    const tickets = [...input.openTickets].slice(0, MAX_TICKETS)
    const questions = [...input.pendingQuestions ?? []].slice(0, MAX_PENDING_QUESTIONS)
    const candidates = [...input.activeCandidates ?? []].slice(0, this.maxCandidateCards)
    const events = [...input.recentEvents ?? []].slice(-MAX_RECENT_EVENTS)
    const constraints = [...input.humanConstraints ?? []].slice(0, 20).map(item => item.slice(0, 500))
    const references = [...input.references ?? []].slice(0, 100)
    const snapshot: ContextSnapshot = {
      logicalMasterId: this.logicalMasterId,
      physicalSessionId: session.physicalSessionId,
      epoch: session.epoch,
      budgetTokens: this.budgetTokens,
      estimatedTokens: 0,
      usageRatio: 0,
      compactRecommended: false,
      activeTickets: tickets,
      activeCandidates: candidates,
      pendingQuestions: questions,
      humanConstraints: constraints,
      policyVersion: input.policyVersion ?? '',
      recentEvents: events,
      references,
      createdAt,
    }
    // Drop lower-priority items first, preserving human constraints, references, policy version, and open tickets longest.
    while (this.measure(snapshot) > this.budgetTokens) {
      if (snapshot.recentEvents.length) { snapshot.recentEvents.shift(); continue }
      if (snapshot.activeCandidates.length) { snapshot.activeCandidates.pop(); continue }
      if (snapshot.pendingQuestions.length) { snapshot.pendingQuestions.pop(); continue }
      if (snapshot.activeTickets.length) { snapshot.activeTickets.pop(); continue }
      if (snapshot.references.length > 1) { snapshot.references.pop(); continue }
      if (snapshot.humanConstraints.length > 1) { snapshot.humanConstraints.pop(); continue }
      break
    }
    const estimatedTokens = this.measure(snapshot)
    const usageRatio = estimatedTokens / this.budgetTokens
    const result: ContextSnapshot = {
      ...snapshot,
      estimatedTokens,
      usageRatio,
      compactRecommended: usageRatio >= this.compactThreshold,
    }
    this.kv.set(this.snapshotKey, result)
    return clone(result)
  }

  /** Latest persisted snapshot, if any. */
  latestSnapshot(): ContextSnapshot | undefined {
    const value = this.kv.get<ContextSnapshot>(this.snapshotKey)
    return value === undefined ? undefined : clone(value)
  }

  /** Saves a snapshot and a structured checkpoint, retaining only the most recent maxCheckpoints checkpoints. */
  checkpoint(input: ContextSnapshotInput, reason = 'manual'): ContextCheckpoint {
    const snapshot = this.snapshot(input)
    const seq = (this.kv.get<number>(this.checkpointSeqKey) ?? 0) + 1
    this.kv.set(this.checkpointSeqKey, seq)
    const checkpoint: ContextCheckpoint = {
      id: `checkpoint-${seq}`,
      at: snapshot.createdAt,
      reason,
      snapshot,
    }
    const stored = this.readCheckpoints()
    stored.push(checkpoint)
    const retained = stored.length > this.maxCheckpoints ? stored.slice(-this.maxCheckpoints) : stored
    this.kv.set(this.checkpointsKey, retained)
    return clone(checkpoint)
  }

  /** Persisted checkpoints in chronological order, oldest first. */
  checkpoints(): ContextCheckpoint[] {
    return this.readCheckpoints()
      .map(item => clone(item))
      .sort((left, right) => left.at.localeCompare(right.at))
  }

  /** Current logical-to-physical Session mapping; starts at epoch 1 with physicalSessionId equal to logicalMasterId. */
  session(): ContextSession {
    return clone(this.readSession())
  }

  /**
   * Rotates the physical Session while keeping the logical master identity unchanged and incrementing the epoch.
   * Repeating a rollover with the already-current physical ID is a no-op so retries are idempotent.
   */
  rollover(nextPhysicalId?: string): ContextRollover {
    const current = this.readSession()
    const at = this.now()
    if (nextPhysicalId !== undefined) {
      const trimmed = nextPhysicalId.trim()
      if (!trimmed) throw new Error('Next physical session ID must not be empty')
      if (trimmed === current.physicalSessionId) {
        return { from: current.physicalSessionId, to: current.physicalSessionId, epoch: current.epoch, at }
      }
      const epoch = current.epoch + 1
      const next: ContextSession = { logicalMasterId: this.logicalMasterId, physicalSessionId: trimmed, epoch }
      this.kv.set(this.sessionKey, next)
      return { from: current.physicalSessionId, to: trimmed, epoch, at }
    }
    const epoch = current.epoch + 1
    const to = this.physicalSessionIdForEpoch?.(epoch) ?? `${this.logicalMasterId}-e${epoch}`
    const next: ContextSession = { logicalMasterId: this.logicalMasterId, physicalSessionId: to, epoch }
    this.kv.set(this.sessionKey, next)
    return { from: current.physicalSessionId, to, epoch, at }
  }

  /**
   * Switches the active physical Session to an explicit Session ID while preserving the logical master identity
   * and checkpoint history; repeating the current physical ID is a no-op. A different ID increments the epoch.
   */
  async switchActiveSession(sessionId: string): Promise<void> {
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('Active session ID must not be empty')
    const trimmed = sessionId.trim()
    const current = this.readSession()
    if (trimmed === current.physicalSessionId) return
    const next: ContextSession = { logicalMasterId: this.logicalMasterId, physicalSessionId: trimmed, epoch: current.epoch + 1 }
    this.kv.set(this.sessionKey, next)
  }

  /** Restores a previously read Session mapping, used to roll back a failed rollover. */
  restoreSession(session: ContextSession): void {
    if (session.logicalMasterId !== this.logicalMasterId || !session.physicalSessionId || !Number.isInteger(session.epoch) || session.epoch < 1) {
      throw new Error('Cannot restore an invalid Session mapping')
    }
    this.kv.set(this.sessionKey, clone(session))
  }

  /** Admits a candidate card if it is new and the pending-card cap has room; duplicate eval IDs return true without consuming a slot. */
  admitCandidate(evalId: string): boolean {
    if (!evalId) throw new Error('Candidate eval ID must not be empty')
    const pending = this.readCandidates()
    if (pending.includes(evalId)) return true
    if (pending.length >= this.maxCandidateCards) return false
    pending.push(evalId)
    this.kv.set(this.candidatesKey, pending)
    return true
  }

  /** Releases a pending candidate card slot; returns whether the eval ID was pending. */
  releaseCandidate(evalId: string): boolean {
    const pending = this.readCandidates()
    const index = pending.indexOf(evalId)
    if (index < 0) return false
    pending.splice(index, 1)
    this.kv.set(this.candidatesKey, pending)
    return true
  }

  /** Pending candidate eval IDs in admission order. */
  pendingCandidates(): string[] {
    return this.readCandidates()
  }

  /** Clears all persisted state owned by this governor (useful for tests and reset flows). */
  reset(): void {
    for (const key of this.kv.keys(this.prefix)) this.kv.delete(key)
  }

  private readSession(): ContextSession {
    const stored = this.kv.get<ContextSession>(this.sessionKey)
    if (stored
      && stored.logicalMasterId === this.logicalMasterId
      && typeof stored.physicalSessionId === 'string'
      && stored.physicalSessionId.length > 0
      && Number.isInteger(stored.epoch)
      && stored.epoch >= 1) {
      return clone(stored)
    }
    const initial: ContextSession = {
      logicalMasterId: this.logicalMasterId,
      physicalSessionId: this.logicalMasterId,
      epoch: 1,
    }
    this.kv.set(this.sessionKey, initial)
    return initial
  }

  private readCheckpoints(): ContextCheckpoint[] {
    const stored = this.kv.get<ContextCheckpoint[]>(this.checkpointsKey)
    return Array.isArray(stored) ? clone(stored) : []
  }

  private readCandidates(): string[] {
    const stored = this.kv.get<string[]>(this.candidatesKey)
    return Array.isArray(stored) ? stored.filter(item => typeof item === 'string') : []
  }

  private measure(snapshot: ContextSnapshot): number {
    const raw = this.estimate({
      ...snapshot,
      estimatedTokens: 0,
      usageRatio: 0,
      compactRecommended: false,
    })
    return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.ceil(raw)) : 0
  }
}
