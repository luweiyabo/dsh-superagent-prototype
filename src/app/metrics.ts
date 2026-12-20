/** Resource usage, cost attribution, quota checks, and observability metrics backed by KV. */

/** Minimal key-value contract shared by the SQLite Store and in-memory test doubles. */
export interface KVLike {
  get<V>(key: string): V | undefined
  set<V>(key: string, value: V): void
  delete(key: string): void
  keys(prefix: string): string[]
}

/** Labels attached to a metric sample; undefined values are omitted. */
export type MetricLabels = Record<string, string | undefined>
/** Kind of metric series. */
export type MetricKind = 'counter' | 'gauge' | 'timing'

/** One recorded metric sample. */
export interface MetricPoint {
  name: string
  value: number
  at: string
  labels?: MetricLabels
}

/** Aggregated statistics of a metric's samples. */
export interface MetricSummary {
  count: number
  sum: number
  min: number
  max: number
  avg: number
}

/** One series in a metrics snapshot. */
export interface MetricSnapshotEntry {
  name: string
  type: MetricKind
  labels?: MetricLabels
  count: number
  sum: number
  min: number
  max: number
  avg: number
  latest: number
  lastAt: string
}

/** One model request's token, duration, and cost usage. */
export interface UsageRecord {
  at: string
  ticketId?: string
  sessionId?: string
  provider?: string
  model?: string
  inputTokens?: number
  outputTokens?: number
  durationMs?: number
  estimatedCost?: number
}

/** Per-workspace quota limits and scheduling weight. */
export interface WorkspaceQuota {
  maxWorkers?: number
  weight?: number
  tokenBudget?: number
}

/** Global and per-workspace resource quotas. */
export interface QuotaConfig {
  globalMaxWorkers?: number
  workspaceQuotas?: Record<string, WorkspaceQuota>
  budgetPeriod?: 'day' | 'task' | 'workspace'
  softLimit?: boolean
}

/** Outcome of a quota check; soft limits produce warnings instead of rejecting. */
export interface QuotaCheck {
  allowed: boolean
  reason?: string
  warnings: string[]
}

/** Filter for usage records. */
export interface UsageFilter {
  ticketId?: string
  sessionId?: string
  since?: string
}

/** Aggregated usage and cost for the records matching a filter. */
export interface UsageSummary {
  records: UsageRecord[]
  inputTokens: number
  outputTokens: number
  requests: number
  durationMs: number
  estimatedCost?: number
  estimated: boolean
}

/** One notification delivery observation, used for channel and dedupe visibility. */
export interface NotificationRecord {
  ticketId?: string
  source?: string
  channel?: string
  kind: string
  deduped?: boolean
}

/** Aggregated notification counts. */
export interface NotificationSummary {
  total: number
  deduped: number
  byKind: Record<string, number>
  bySource: Record<string, number>
  byChannel: Record<string, number>
  updatedAt?: string
}

/** Health summary of the metrics service. */
export interface MetricsHealth {
  state: 'ready' | 'error'
  detail: string
  series: number
  points: number
  usageRecords: number
  updatedAt: string
  lastMetricAt?: string
}

/** Construction options for {@link MetricsService}. */
export interface MetricsOptions {
  kv: KVLike
  now?: () => string
  maxSamples?: number
  maxUsageRecords?: number
}

interface StoredSeries {
  name: string
  type: MetricKind
  labels?: MetricLabels
  points: MetricPoint[]
}

interface StoredNotifications {
  total: number
  deduped: number
  byKind: Record<string, number>
  bySource: Record<string, number>
  byChannel: Record<string, number>
  updatedAt: string
}

const SERIES_PREFIX = 'metrics:series:'
const USAGE_PREFIX = 'metrics:usage:'
const USAGE_SEQ = 'metrics:usage-seq'
const QUOTA_KEY = 'metrics:quota'
const NOTIFICATIONS_KEY = 'metrics:notifications'

function normalizeLabels(labels?: MetricLabels): MetricLabels | undefined {
  if (!labels) return undefined
  const entries = Object.entries(labels).filter((entry): entry is [string, string] => entry[1] !== undefined)
  if (!entries.length) return undefined
  entries.sort(([a], [b]) => a.localeCompare(b))
  return Object.fromEntries(entries)
}

function seriesId(name: string, labels?: MetricLabels): string {
  const entries = labels ? Object.entries(labels).filter((entry): entry is [string, string] => entry[1] !== undefined).sort(([a], [b]) => a.localeCompare(b)) : []
  const base = encodeURIComponent(name)
  if (!entries.length) return base
  return `${base}?${entries.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')}`
}

function labelsMatch(stored: MetricLabels | undefined, filter: MetricLabels | undefined): boolean {
  if (filter === undefined) return true
  return seriesId('', stored) === seriesId('', filter)
}

function summarize(values: number[]): MetricSummary | undefined {
  if (!values.length) return undefined
  let sum = 0
  let min = Infinity
  let max = -Infinity
  for (const value of values) {
    sum += value
    if (value < min) min = value
    if (value > max) max = value
  }
  return { count: values.length, sum, min, max, avg: sum / values.length }
}

function atOrAfter(at: string, since: string): boolean {
  const left = Date.parse(at)
  const right = Date.parse(since)
  if (Number.isFinite(left) && Number.isFinite(right)) return left >= right
  return at >= since
}

function definedFields<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Partial<T>
}

function cloneQuota(config: QuotaConfig): QuotaConfig {
  return {
    ...config,
    ...(config.workspaceQuotas
      ? { workspaceQuotas: Object.fromEntries(Object.entries(config.workspaceQuotas).map(([id, quota]) => [id, { ...quota }])) }
      : {}),
  }
}

/**
 * Records counters, gauges, timings, token and cost usage, quotas, and notification counters in KV.
 * Each metric series keeps at most `maxSamples` recent points and usage records are capped globally; all state survives reopening through the same KV.
 */
export class MetricsService {
  private readonly kv: KVLike
  private readonly clock: () => string
  private readonly maxSamples: number
  private readonly maxUsageRecords: number

  constructor(options: MetricsOptions) {
    this.kv = options.kv
    this.clock = options.now ?? (() => new Date().toISOString())
    this.maxSamples = Math.max(1, options.maxSamples ?? 1000)
    this.maxUsageRecords = Math.max(1, options.maxUsageRecords ?? 5000)
  }

  private record(name: string, kind: MetricKind, value: number, labels?: MetricLabels): MetricPoint {
    const normalized = normalizeLabels(labels)
    const key = `${SERIES_PREFIX}${seriesId(name, normalized)}`
    const at = this.clock()
    const point: MetricPoint = { name, value, at, ...(normalized ? { labels: normalized } : {}) }
    const existing = this.kv.get<StoredSeries>(key)
    const points = existing ? [...existing.points, point] : [point]
    if (points.length > this.maxSamples) points.splice(0, points.length - this.maxSamples)
    const stored: StoredSeries = {
      name,
      type: existing?.type ?? kind,
      ...(normalized ? { labels: normalized } : {}),
      points,
    }
    this.kv.set(key, stored)
    return point
  }

  /** Records a counter sample, defaulting to an increment of one. */
  counter(name: string, labels?: MetricLabels, value = 1): MetricPoint {
    return this.record(name, 'counter', value, labels)
  }

  /** Records a gauge sample, with optional labels before the value. */
  gauge(name: string, value: number): MetricPoint
  gauge(name: string, labels: MetricLabels | undefined, value: number): MetricPoint
  gauge(name: string, labelsOrValue: MetricLabels | undefined | number, maybeValue?: number): MetricPoint {
    if (typeof labelsOrValue === 'number') return this.record(name, 'gauge', labelsOrValue)
    if (maybeValue === undefined) throw new Error(`gauge ${name} requires a value`)
    return this.record(name, 'gauge', maybeValue, labelsOrValue)
  }

  /** Records a timing sample in milliseconds. */
  timing(name: string, ms: number, labels?: MetricLabels): MetricPoint {
    return this.record(name, 'timing', ms, labels)
  }

  private storedSeries(name?: string): { key: string; series: StoredSeries }[] {
    const result: { key: string; series: StoredSeries }[] = []
    for (const key of this.kv.keys(SERIES_PREFIX)) {
      try {
        const series = this.kv.get<StoredSeries>(key)
        if (!series || typeof series.name !== 'string' || !Array.isArray(series.points)) continue
        if (name !== undefined && series.name !== name) continue
        result.push({ key, series })
      } catch {
        // Skip unreadable series records rather than failing snapshots and health checks.
      }
    }
    return result
  }

  /** Returns aggregated statistics for all samples of `name`, optionally restricted to exact labels. */
  summary(name: string, labels?: MetricLabels): MetricSummary | undefined {
    const filter = labels === undefined ? undefined : normalizeLabels(labels)
    const values: number[] = []
    for (const { series } of this.storedSeries(name)) {
      if (!labelsMatch(series.labels, filter)) continue
      for (const point of series.points) values.push(point.value)
    }
    return summarize(values)
  }

  /** Returns the samples of `name` in chronological order, optionally restricted to exact labels. */
  series(name: string, labels?: MetricLabels): MetricPoint[] {
    const filter = labels === undefined ? undefined : normalizeLabels(labels)
    const points: MetricPoint[] = []
    for (const { series } of this.storedSeries(name)) {
      if (!labelsMatch(series.labels, filter)) continue
      for (const point of series.points) points.push({ ...point, ...(point.labels ? { labels: { ...point.labels } } : {}) })
    }
    return points.sort((a, b) => a.at.localeCompare(b.at))
  }

  /** Returns the aggregated view of every series keyed by its series identifier. */
  snapshot(): Record<string, MetricSnapshotEntry> {
    const result: Record<string, MetricSnapshotEntry> = {}
    for (const { key, series } of this.storedSeries()) {
      const stats = summarize(series.points.map(point => point.value))
      const last = series.points.at(-1)
      if (!stats || !last) continue
      result[key.slice(SERIES_PREFIX.length)] = {
        name: series.name,
        type: series.type,
        ...(series.labels ? { labels: { ...series.labels } } : {}),
        ...stats,
        latest: last.value,
        lastAt: last.at,
      }
    }
    return result
  }

  /** Deletes one metric's series or all series when `name` is omitted; returns how many series were removed. */
  reset(name?: string): number {
    let removed = 0
    for (const { key, series } of this.storedSeries(name)) {
      if (name !== undefined && series.name !== name) continue
      this.kv.delete(key)
      removed++
    }
    return removed
  }

  /** Returns a health summary with series, sample, and usage counts. */
  health(): MetricsHealth {
    const updatedAt = this.clock()
    try {
      const stored = this.storedSeries()
      let points = 0
      let lastMetricAt: string | undefined
      for (const { series } of stored) {
        points += series.points.length
        const at = series.points.at(-1)?.at
        if (at && (!lastMetricAt || at > lastMetricAt)) lastMetricAt = at
      }
      let usageRecords = 0
      try { usageRecords = this.usageRecords().length } catch { usageRecords = 0 }
      return {
        state: 'ready',
        detail: `${stored.length} series, ${points} samples, ${usageRecords} usage records`,
        series: stored.length,
        points,
        usageRecords,
        updatedAt,
        ...(lastMetricAt ? { lastMetricAt } : {}),
      }
    } catch (error) {
      return {
        state: 'error',
        detail: error instanceof Error ? error.message : String(error),
        series: 0,
        points: 0,
        usageRecords: 0,
        updatedAt,
      }
    }
  }

  /** Estimates tokens for text lacking provider usage as one token per four characters, rounded up. */
  estimateTokens(text: string): number {
    return Math.ceil(text.length / 4)
  }

  /** Stores a usage record under `metrics:usage:<sequence>` and trims the oldest records above the cap. */
  recordUsage(input: Omit<UsageRecord, 'at'> & { at?: string }): UsageRecord {
    const at = input.at ?? this.clock()
    const record: UsageRecord = { ...definedFields(input), at }
    const seq = (this.kv.get<number>(USAGE_SEQ) ?? 0) + 1
    this.kv.set(USAGE_SEQ, seq)
    this.kv.set(`${USAGE_PREFIX}${String(seq).padStart(12, '0')}`, record)
    this.pruneUsage(seq)
    return { ...record }
  }

  private pruneUsage(seq: number): void {
    // Avoid scanning the whole usage index until the sequence has exceeded the record cap.
    if (seq <= this.maxUsageRecords) return
    const keys = this.kv.keys(USAGE_PREFIX)
    if (keys.length <= this.maxUsageRecords) return
    const entries = keys.map(key => ({ key, at: this.kv.get<UsageRecord>(key)?.at ?? '' }))
      .sort((a, b) => a.at.localeCompare(b.at) || a.key.localeCompare(b.key))
    for (const { key } of entries.slice(0, entries.length - this.maxUsageRecords)) this.kv.delete(key)
  }

  /** Returns stored usage records matching `filter`, oldest first. */
  usageRecords(filter: UsageFilter = {}): UsageRecord[] {
    const entries = this.kv.keys(USAGE_PREFIX).map(key => ({ key, record: this.kv.get<UsageRecord>(key) }))
      .filter((entry): entry is { key: string; record: UsageRecord } => !!entry.record && typeof entry.record.at === 'string')
    entries.sort((a, b) => a.record.at.localeCompare(b.record.at) || a.key.localeCompare(b.key))
    return entries.map(entry => entry.record).filter(record =>
      (filter.ticketId === undefined || record.ticketId === filter.ticketId)
      && (filter.sessionId === undefined || record.sessionId === filter.sessionId)
      && (filter.since === undefined || atOrAfter(record.at, filter.since)))
      .map(record => ({ ...record }))
  }

  /** Aggregates token, duration, request, and cost usage for records matching `filter`. */
  usageSummary(filter: UsageFilter = {}): UsageSummary {
    const records = this.usageRecords(filter)
    let inputTokens = 0
    let outputTokens = 0
    let durationMs = 0
    let cost = 0
    let hasCost = false
    let estimated = false
    for (const record of records) {
      inputTokens += record.inputTokens ?? 0
      outputTokens += record.outputTokens ?? 0
      durationMs += record.durationMs ?? 0
      if (record.estimatedCost !== undefined) {
        cost += record.estimatedCost
        hasCost = true
      }
      if (record.inputTokens === undefined && record.outputTokens === undefined) estimated = true
    }
    return {
      records,
      inputTokens,
      outputTokens,
      requests: records.length,
      durationMs,
      ...(hasCost ? { estimatedCost: cost } : {}),
      estimated,
    }
  }

  /** Stores the quota configuration under `metrics:quota` and returns a copy. */
  quota(config: QuotaConfig): QuotaConfig {
    const stored = cloneQuota(config)
    this.kv.set(QUOTA_KEY, stored)
    return cloneQuota(stored)
  }

  /** Reads the stored quota configuration, if any. */
  quotaConfig(): QuotaConfig | undefined {
    const stored = this.kv.get<QuotaConfig>(QUOTA_KEY)
    return stored ? cloneQuota(stored) : undefined
  }

  /** Checks global and workspace worker/token limits; soft limits return warnings while remaining allowed. */
  checkQuota(workspaceId: string, activeWorkers: number, tokensUsed?: number): QuotaCheck {
    const config = this.quotaConfig()
    if (!config) return { allowed: true, warnings: [] }
    const violations: string[] = []
    if (config.globalMaxWorkers !== undefined && activeWorkers >= config.globalMaxWorkers) {
      violations.push(`global maxWorkers ${config.globalMaxWorkers} reached (${activeWorkers} active)`)
    }
    const workspace = config.workspaceQuotas?.[workspaceId]
    if (workspace?.maxWorkers !== undefined && activeWorkers >= workspace.maxWorkers) {
      violations.push(`workspace ${workspaceId} maxWorkers ${workspace.maxWorkers} reached (${activeWorkers} active)`)
    }
    if (workspace?.tokenBudget !== undefined && tokensUsed !== undefined && tokensUsed >= workspace.tokenBudget) {
      violations.push(`workspace ${workspaceId} token budget ${workspace.tokenBudget} exhausted (${tokensUsed} used)`)
    }
    if (!violations.length) return { allowed: true, warnings: [] }
    if (config.softLimit) return { allowed: true, warnings: violations }
    return { allowed: false, reason: violations.join('; '), warnings: [] }
  }

  /** Increments notification delivery counters by kind, source, and channel. */
  recordNotification(notification: NotificationRecord): NotificationSummary {
    const current = this.kv.get<StoredNotifications>(NOTIFICATIONS_KEY)
    const updatedAt = this.clock()
    const next: StoredNotifications = {
      total: (current?.total ?? 0) + 1,
      deduped: (current?.deduped ?? 0) + (notification.deduped ? 1 : 0),
      byKind: { ...(current?.byKind ?? {}), [notification.kind]: ((current?.byKind ?? {})[notification.kind] ?? 0) + 1 },
      bySource: notification.source
        ? { ...(current?.bySource ?? {}), [notification.source]: ((current?.bySource ?? {})[notification.source] ?? 0) + 1 }
        : { ...(current?.bySource ?? {}) },
      byChannel: notification.channel
        ? { ...(current?.byChannel ?? {}), [notification.channel]: ((current?.byChannel ?? {})[notification.channel] ?? 0) + 1 }
        : { ...(current?.byChannel ?? {}) },
      updatedAt,
    }
    this.kv.set(NOTIFICATIONS_KEY, next)
    return {
      ...next,
      byKind: { ...next.byKind },
      bySource: { ...next.bySource },
      byChannel: { ...next.byChannel },
    }
  }

  /** Returns aggregated notification counters, or zeroes when none were recorded. */
  notificationSummary(): NotificationSummary {
    const stored = this.kv.get<StoredNotifications>(NOTIFICATIONS_KEY)
    if (!stored) return { total: 0, deduped: 0, byKind: {}, bySource: {}, byChannel: {} }
    return {
      ...stored,
      byKind: { ...stored.byKind },
      bySource: { ...stored.bySource },
      byChannel: { ...stored.byChannel },
    }
  }
}
