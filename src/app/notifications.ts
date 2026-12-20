/** Notification preferences, deduplication, quiet hours, and digest accounting for attention-aware delivery. */
import { randomUUID } from 'node:crypto'

/** Minimal synchronous key-value store used to persist notification configuration, logs, and digests. */
export interface KVLike {
  get<V = unknown>(key: string): V | undefined
  set<V = unknown>(key: string, value: V): void
  delete(key: string): void
  keys(prefix: string): string[]
}

/** How much a Source or Workspace should notify: everything, results and answers, attention only, or urgent only. */
export type NotificationLevel = 'all' | 'results' | 'attention' | 'silent'

/** Notification preferences; Source levels override Workspace levels, which override the default. */
export interface NotificationConfig {
  defaultLevel: NotificationLevel
  workspaceLevels?: Record<string, NotificationLevel>
  sourceLevels?: Record<string, NotificationLevel>
  quietHours?: { start: string; end: string }[]
  digestMinutes?: number
}

/** What a notification is about, mapped from reply purposes, outbound kinds, and report states. */
export type NotificationCategory = 'acknowledgement' | 'answer' | 'result' | 'attention' | 'progress' | 'other'

/** Outcome of evaluating whether a notification should be sent. */
export interface NotificationDecision {
  send: boolean
  reason: string
  category: NotificationCategory
  level: NotificationLevel
  mergedInto?: string
}

/** Durable record of one evaluated notification attempt. */
export interface NotificationRecord {
  id: string
  at: string
  category: NotificationCategory
  level: NotificationLevel
  source?: string
  workspace?: string
  ticketId?: string
  channelId?: string
  messageId?: string
  deduped: boolean
  sent: boolean
  summary?: string
}

/** Input shared by classification, evaluation, and admission of a notification. */
export interface NotificationInput {
  source?: string
  workspace?: string
  ticketId?: string
  channelId?: string
  messageId?: string
  kind?: string
  purpose?: string
  reportState?: string
  urgent?: boolean
  summary?: string
}

/** Fields that determine a notification's category. */
export interface NotificationClassifyInput {
  kind?: string
  purpose?: string
  reportState?: string
}

/** Filters applied to notification history, newest first. */
export interface NotificationFilter {
  category?: NotificationCategory
  source?: string
  workspace?: string
  ticketId?: string
  sent?: boolean
  deduped?: boolean
  since?: string
  limit?: number
}

/** Counts of notification records for one category. */
export interface NotificationCategorySummary {
  total: number
  sent: number
  deduped: number
}

/** Aggregate notification counts and proxy metrics. */
export interface NotificationSummary {
  total: number
  sent: number
  deduped: number
  suppressed: number
  byCategory: Record<NotificationCategory, NotificationCategorySummary>
  perTicket: Record<string, number>
  duplicateRate: number
}

/** One suppressed notification held for a digest. */
export interface DigestEntry {
  id: string
  at: string
  category: NotificationCategory
  level: NotificationLevel
  ticketId?: string
  summary?: string
}

/** A flushed batch of suppressed notifications. */
export interface DigestBatch {
  at: string
  count: number
  entries: DigestEntry[]
}

/** Constructor options for NotificationService. */
export interface NotificationServiceOptions {
  kv: KVLike
  now?: () => string
  idFactory?: () => string
}

export const NOTIFICATION_CONFIG_KEY = 'notifications:config'
export const NOTIFICATION_LOG_PREFIX = 'notifications:log:'
export const NOTIFICATION_DIGEST_KEY = 'notifications:digest'
export const MAX_NOTIFICATION_RECORDS = 500
export const NOTIFICATION_CATEGORIES: readonly NotificationCategory[] =
  ['acknowledgement', 'answer', 'result', 'attention', 'progress', 'other']
export const NOTIFICATION_LEVELS: readonly NotificationLevel[] = ['all', 'results', 'attention', 'silent']
export const DEFAULT_NOTIFICATION_CONFIG: NotificationConfig = { defaultLevel: 'all' }

const isLevel = (value: unknown): value is NotificationLevel =>
  typeof value === 'string' && (NOTIFICATION_LEVELS as readonly string[]).includes(value)

/** Parses an `HH:MM` clock string into minutes after midnight, or undefined when invalid. */
function parseClock(value: string): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!match) return undefined
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return undefined
  return hours * 60 + minutes
}

/**
 * Pure category mapping aligned with the existing domain types: reply purposes take precedence, then report states
 * (progress/waiting, ready/dropped, blocked/failed), then outbound kinds, with unknown inputs falling back to `other`.
 */
export function classify(input: NotificationClassifyInput): NotificationCategory {
  if (input.purpose === 'attention') return 'attention'
  if (input.purpose === 'result') return 'result'
  if (input.purpose === 'answer') return 'answer'
  if (input.purpose === 'acknowledgement') return 'acknowledgement'
  if (input.reportState === 'progress' || input.reportState === 'waiting') return 'progress'
  if (input.reportState === 'ready' || input.reportState === 'dropped') return 'result'
  if (input.reportState === 'blocked' || input.reportState === 'failed') return 'attention'
  if (input.kind === 'acknowledgement') return 'acknowledgement'
  if (input.kind === 'notice' || input.kind === 'reply') return 'other'
  return 'other'
}

/**
 * Checks whether `date` falls within any quiet-hours range, interpreting both the date and `HH:MM` bounds in UTC.
 * A range whose start is after its end crosses midnight (for example 22:00 to 06:00); equal bounds cover the whole day.
 */
export function isQuietTime(date: Date | string, ranges: readonly { start: string; end: string }[] | undefined): boolean {
  if (!ranges?.length) return false
  const value = typeof date === 'string' ? new Date(date) : date
  if (!Number.isFinite(value.getTime())) return false
  const minutes = value.getUTCHours() * 60 + value.getUTCMinutes()
  return ranges.some(range => {
    const start = parseClock(range.start)
    const end = parseClock(range.end)
    if (start === undefined || end === undefined) return false
    if (start === end) return true
    return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end
  })
}

/** Validates a level map and returns a defensive copy. */
function copyLevels(levels: Record<string, NotificationLevel>, field: string): Record<string, NotificationLevel> {
  return Object.fromEntries(Object.entries(levels).map(([key, value]) => {
    if (!isLevel(value)) throw new Error(`Unknown notification level for ${field}.${key}: ${String(value)}`)
    return [key, value]
  }))
}

/** Validates and normalizes a partial configuration, filling the default level and copying nested records. */
function normalizeConfig(value: Partial<NotificationConfig> | undefined): NotificationConfig {
  const defaultLevel = value?.defaultLevel ?? DEFAULT_NOTIFICATION_CONFIG.defaultLevel
  if (!isLevel(defaultLevel)) throw new Error(`Unknown default notification level: ${String(defaultLevel)}`)
  const config: NotificationConfig = { defaultLevel }
  if (value?.workspaceLevels) config.workspaceLevels = copyLevels(value.workspaceLevels, 'workspaceLevels')
  if (value?.sourceLevels) config.sourceLevels = copyLevels(value.sourceLevels, 'sourceLevels')
  if (value?.quietHours) {
    config.quietHours = value.quietHours.map(range => {
      if (parseClock(range.start) === undefined || parseClock(range.end) === undefined) {
        throw new Error(`Invalid quiet hours range: ${range.start}-${range.end}`)
      }
      return { start: range.start, end: range.end }
    })
  }
  if (value?.digestMinutes !== undefined) {
    if (!Number.isFinite(value.digestMinutes) || value.digestMinutes < 0) {
      throw new Error(`Invalid digestMinutes: ${String(value.digestMinutes)}`)
    }
    config.digestMinutes = value.digestMinutes
  }
  return config
}

/**
 * Evaluates and records notifications under persisted levels, quiet hours, and message-ID deduplication.
 * Keeps the newest 500 records in `notifications:log:<id>`, reports proxy metrics for notification volume, and queues
 * suppressed non-silent notifications for an optional digest.
 */
export class NotificationService {
  private readonly kv: KVLike
  private readonly clock: () => string
  private readonly makeId: () => string

  constructor(options: NotificationServiceOptions) {
    this.kv = options.kv
    this.clock = options.now ?? (() => new Date().toISOString())
    this.makeId = options.idFactory ?? randomUUID
  }

  /** Returns the persisted configuration, or the default configuration when none has been saved. */
  config(): NotificationConfig {
    const stored = this.kv.get<Partial<NotificationConfig>>(NOTIFICATION_CONFIG_KEY)
    return stored ? normalizeConfig(stored) : normalizeConfig(undefined)
  }

  /**
   * Merges `partial` into the persisted configuration and saves it. Workspace and Source level maps merge entry by
   * entry when provided; other fields replace their previous values.
   */
  configure(partial: Partial<NotificationConfig>): NotificationConfig {
    const current = this.config()
    const next = normalizeConfig({
      ...current,
      ...partial,
      ...partial.workspaceLevels ? { workspaceLevels: { ...current.workspaceLevels, ...partial.workspaceLevels } } : {},
      ...partial.sourceLevels ? { sourceLevels: { ...current.sourceLevels, ...partial.sourceLevels } } : {},
    })
    this.kv.set(NOTIFICATION_CONFIG_KEY, next)
    return next
  }

  /** Maps a notification input to its category using the pure `classify` rules. */
  categoryOf(input: NotificationClassifyInput): NotificationCategory {
    return classify(input)
  }

  /** Resolves the effective notification level: Source override, then Workspace override, then the default. */
  private levelFor(config: NotificationConfig, input: NotificationInput): NotificationLevel {
    const sourceLevel = input.source === undefined ? undefined : config.sourceLevels?.[input.source]
    if (sourceLevel) return sourceLevel
    const workspaceLevel = input.workspace === undefined ? undefined : config.workspaceLevels?.[input.workspace]
    if (workspaceLevel) return workspaceLevel
    return config.defaultLevel
  }

  /**
   * Decides whether a notification should be sent under the current configuration without recording it.
   * Urgent notifications always send (even in silent mode and quiet hours); silent mode suppresses non-urgent ones.
   * Quiet hours suppress non-urgent notifications and mark them for digest; high-priority attention notifications pass
   * results/attention levels, while progress and acknowledgements stay suppressed below `all`.
   */
  evaluate(input: NotificationInput): NotificationDecision {
    const config = this.config()
    const category = classify(input)
    const level = this.levelFor(config, input)
    const urgent = input.urgent === true
    const highPriority = urgent || category === 'attention' || input.reportState === 'failed' || input.reportState === 'blocked'
    const decision = (send: boolean, reason: string, mergedInto?: string): NotificationDecision =>
      ({ send, reason, category, level, ...mergedInto ? { mergedInto } : {} })
    if (level === 'silent') return urgent ? decision(true, 'urgent') : decision(false, 'silent')
    if (urgent) return decision(true, 'urgent')
    if (isQuietTime(this.clock(), config.quietHours)) return decision(false, 'quiet-hours', 'digest')
    if (level === 'all') return decision(true, 'level-all')
    if (highPriority) return decision(true, 'high-priority')
    if (category === 'progress') return decision(false, 'progress-suppressed')
    if (category === 'acknowledgement') return decision(false, 'acknowledgement-suppressed')
    if (level === 'results' && (category === 'result' || category === 'answer')) return decision(true, 'level-results')
    return decision(false, 'below-level')
  }

  /** All stored log records, sorted newest first and filtered when requested. */
  history(filter: NotificationFilter = {}): NotificationRecord[] {
    const records = this.records().filter(record =>
      (filter.category === undefined || record.category === filter.category)
      && (filter.source === undefined || record.source === filter.source)
      && (filter.workspace === undefined || record.workspace === filter.workspace)
      && (filter.ticketId === undefined || record.ticketId === filter.ticketId)
      && (filter.sent === undefined || record.sent === filter.sent)
      && (filter.deduped === undefined || record.deduped === filter.deduped)
      && (filter.since === undefined || record.at >= filter.since))
    records.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
    return filter.limit === undefined ? records : records.slice(0, Math.max(0, filter.limit))
  }

  /**
   * Records `decision` for `input` under a fresh log id and returns the effective decision. A repeated `messageId`
   * turns the decision into `send: false, reason: 'duplicate'` and marks the stored record `deduped: true`.
   */
  record(input: NotificationInput, decision: NotificationDecision): NotificationDecision {
    const duplicate = decision.reason === 'duplicate'
      || (input.messageId !== undefined && this.hasMessage(input.messageId))
    const effective: NotificationDecision = duplicate
      ? { send: false, reason: 'duplicate', category: decision.category, level: decision.level }
      : decision
    const record: NotificationRecord = {
      id: this.makeId(),
      at: this.clock(),
      category: decision.category,
      level: decision.level,
      ...input.source !== undefined ? { source: input.source } : {},
      ...input.workspace !== undefined ? { workspace: input.workspace } : {},
      ...input.ticketId !== undefined ? { ticketId: input.ticketId } : {},
      ...input.channelId !== undefined ? { channelId: input.channelId } : {},
      ...input.messageId !== undefined ? { messageId: input.messageId } : {},
      deduped: duplicate,
      sent: effective.send,
      ...input.summary !== undefined ? { summary: input.summary } : {},
    }
    this.kv.set(`${NOTIFICATION_LOG_PREFIX}${record.id}`, record)
    this.prune()
    if (!effective.send && effective.reason !== 'duplicate' && effective.level !== 'silent') this.addDigest(record)
    return effective
  }

  /** Evaluates and records one notification in a single step, returning the effective decision. */
  admit(input: NotificationInput): NotificationDecision {
    return this.record(input, this.evaluate(input))
  }

  /** Evaluates and records whether a notification should be sent, returning the effective decision. */
  shouldSend(input: NotificationInput): NotificationDecision {
    return this.admit(input)
  }

  /** Aggregate counts by category and sent/deduped status, per-ticket volume, and duplicate rate. */
  summary(): NotificationSummary {
    const records = this.history()
    const byCategory = Object.fromEntries(NOTIFICATION_CATEGORIES.map(category =>
      [category, { total: 0, sent: 0, deduped: 0 }])) as Record<NotificationCategory, NotificationCategorySummary>
    const perTicket: Record<string, number> = {}
    let sent = 0
    let deduped = 0
    let suppressed = 0
    for (const record of records) {
      const bucket = byCategory[record.category]
      bucket.total += 1
      if (record.sent) { sent += 1; bucket.sent += 1 }
      if (record.deduped) { deduped += 1; bucket.deduped += 1 }
      if (!record.sent && !record.deduped) suppressed += 1
      if (record.ticketId !== undefined) perTicket[record.ticketId] = (perTicket[record.ticketId] ?? 0) + 1
    }
    return {
      total: records.length,
      sent,
      deduped,
      suppressed,
      byCategory,
      perTicket,
      duplicateRate: records.length ? deduped / records.length : 0,
    }
  }

  /** Suppressed non-silent notifications waiting for the next digest. */
  pendingDigest(): DigestEntry[] {
    return (this.kv.get<DigestEntry[]>(NOTIFICATION_DIGEST_KEY) ?? []).map(entry => ({ ...entry }))
  }

  /** Returns the pending digest entries and clears them. */
  flushDigest(): DigestBatch {
    const entries = this.pendingDigest()
    this.kv.delete(NOTIFICATION_DIGEST_KEY)
    return { at: this.clock(), count: entries.length, entries }
  }

  private records(): NotificationRecord[] {
    return this.kv.keys(NOTIFICATION_LOG_PREFIX).flatMap(name => {
      const record = this.kv.get<NotificationRecord>(name)
      return record ? [{ ...record }] : []
    })
  }

  private hasMessage(messageId: string): boolean {
    return this.records().some(record => record.messageId === messageId)
  }

  private prune(): void {
    const records = this.records()
    if (records.length <= MAX_NOTIFICATION_RECORDS) return
    records.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
    for (const record of records.slice(0, records.length - MAX_NOTIFICATION_RECORDS)) {
      this.kv.delete(`${NOTIFICATION_LOG_PREFIX}${record.id}`)
    }
  }

  private addDigest(record: NotificationRecord): void {
    const pending = this.kv.get<DigestEntry[]>(NOTIFICATION_DIGEST_KEY) ?? []
    const entry: DigestEntry = {
      id: record.id,
      at: record.at,
      category: record.category,
      level: record.level,
      ...record.ticketId !== undefined ? { ticketId: record.ticketId } : {},
      ...record.summary !== undefined ? { summary: record.summary } : {},
    }
    this.kv.set(NOTIFICATION_DIGEST_KEY, [...pending, entry].slice(-MAX_NOTIFICATION_RECORDS))
  }
}
