/** Metrics aggregation, persistence, usage/cost accounting, quota checks, and notification counters. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MetricsService, type KVLike } from '../src/app/metrics.ts'
import { Store } from '../src/app/store.ts'

function memoryKV(): KVLike {
  const data = new Map<string, string>()
  return {
    get: <V>(key: string): V | undefined => {
      const raw = data.get(key)
      return raw === undefined ? undefined : JSON.parse(raw) as V
    },
    set: <V>(key: string, value: V): void => { data.set(key, JSON.stringify(value)) },
    delete: (key: string): void => { data.delete(key) },
    keys: (prefix: string): string[] => [...data.keys()].filter(key => key.startsWith(prefix)).sort(),
  }
}

let directory: string | undefined
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = undefined
})

describe('metrics aggregation', () => {
  it('aggregates counter, gauge, and timing summaries, series, and snapshots', () => {
    const kv = memoryKV()
    let now = '2026-12-20T10:00:00.000Z'
    const metrics = new MetricsService({ kv, now: () => now })
    metrics.counter('requests', { route: '/tickets', missing: undefined })
    now = '2026-12-20T10:00:01.000Z'
    metrics.counter('requests', { route: '/tickets' }, 3)
    metrics.gauge('queue_depth', undefined, 4)
    metrics.gauge('queue_depth', undefined, 10)
    metrics.timing('work', 100, { stage: 'run' })
    metrics.timing('work', 300, { stage: 'run' })

    expect(metrics.summary('requests')).toEqual({ count: 2, sum: 4, min: 1, max: 3, avg: 2 })
    expect(metrics.summary('requests', { route: '/tickets' })).toEqual({ count: 2, sum: 4, min: 1, max: 3, avg: 2 })
    expect(metrics.summary('requests', { route: '/other' })).toBeUndefined()
    expect(metrics.summary('queue_depth')).toEqual({ count: 2, sum: 14, min: 4, max: 10, avg: 7 })
    expect(metrics.summary('work')).toEqual({ count: 2, sum: 400, min: 100, max: 300, avg: 200 })
    expect(metrics.summary('missing')).toBeUndefined()
    expect(metrics.series('work')).toEqual([
      { name: 'work', value: 100, at: '2026-12-20T10:00:01.000Z', labels: { stage: 'run' } },
      { name: 'work', value: 300, at: '2026-12-20T10:00:01.000Z', labels: { stage: 'run' } },
    ])

    const entries = Object.values(metrics.snapshot())
    expect(entries.find(entry => entry.name === 'requests')).toMatchObject({
      type: 'counter', labels: { route: '/tickets' }, count: 2, sum: 4, min: 1, max: 3, avg: 2, latest: 3,
    })
    expect(entries.find(entry => entry.name === 'queue_depth')).toMatchObject({
      type: 'gauge', count: 2, sum: 14, min: 4, max: 10, avg: 7, latest: 10,
    })
    expect(entries.find(entry => entry.name === 'work')).toMatchObject({
      type: 'timing', labels: { stage: 'run' }, count: 2, sum: 400, min: 100, max: 300, avg: 200, latest: 300,
    })
    expect(metrics.health()).toMatchObject({ state: 'ready', series: 3, points: 6, updatedAt: now })
  })

  it('persists series across reopen, caps samples, and resets selected or all metrics', () => {
    const kv = memoryKV()
    let now = '2026-12-20T10:00:00.000Z'
    const first = new MetricsService({ kv, maxSamples: 3, now: () => now })
    for (let index = 1; index <= 5; index++) {
      now = `2026-12-20T10:00:0${index}.000Z`
      first.counter('ticks', undefined, index)
    }
    expect(first.series('ticks').map(point => point.value)).toEqual([3, 4, 5])

    const reopened = new MetricsService({ kv, now: () => now })
    expect(reopened.summary('ticks')).toEqual({ count: 3, sum: 12, min: 3, max: 5, avg: 4 })
    reopened.gauge('depth', undefined, 7)
    expect(reopened.series('depth').map(point => point.value)).toEqual([7])
    expect(reopened.reset('ticks')).toBe(1)
    expect(reopened.summary('ticks')).toBeUndefined()
    expect(reopened.summary('depth')).toEqual({ count: 1, sum: 7, min: 7, max: 7, avg: 7 })
    expect(reopened.reset()).toBe(1)
    expect(reopened.snapshot()).toEqual({})
  })

  it('works with the SQLite Store KV and survives a store reopen', () => {
    directory = mkdtempSync(join(tmpdir(), 'metrics-'))
    const path = join(directory, 'orchestrator.sqlite')
    const store = new Store(path)
    try {
      const metrics = new MetricsService({ kv: store, now: () => '2026-12-20T10:00:00.000Z' })
      metrics.counter('events', { kind: 'ticket' }, 2)
      metrics.recordUsage({ ticketId: 't1', inputTokens: 10, outputTokens: 5, estimatedCost: 0.1 })
    } finally {
      store.close()
    }
    const reopened = new Store(path)
    try {
      const metrics = new MetricsService({ kv: reopened })
      expect(metrics.summary('events')).toEqual({ count: 1, sum: 2, min: 2, max: 2, avg: 2 })
      expect(metrics.usageSummary()).toMatchObject({ inputTokens: 10, outputTokens: 5, requests: 1, estimatedCost: 0.1, estimated: false })
    } finally {
      reopened.close()
    }
  })
})

describe('usage and cost accounting', () => {
  it('estimates tokens, records usage, filters records, attributes cost, and marks missing-token estimates', () => {
    const kv = memoryKV()
    let now = '2026-12-20T10:00:00.000Z'
    const metrics = new MetricsService({ kv, now: () => now })
    expect(metrics.estimateTokens('')).toBe(0)
    expect(metrics.estimateTokens('abcd')).toBe(1)
    expect(metrics.estimateTokens('abcde')).toBe(2)

    const first = metrics.recordUsage({ ticketId: 't1', sessionId: 's1', provider: 'p', model: 'm', inputTokens: 100, outputTokens: 50, durationMs: 1000, estimatedCost: 0.01 })
    expect(first.at).toBe('2026-12-20T10:00:00.000Z')
    now = '2026-12-20T10:00:01.000Z'
    metrics.recordUsage({ ticketId: 't2', sessionId: 's2', inputTokens: metrics.estimateTokens('hello world!'), durationMs: 500, estimatedCost: 0.002 })
    now = '2026-12-20T10:00:02.000Z'
    metrics.recordUsage({ ticketId: 't1', sessionId: 's3', durationMs: 250 })

    expect(metrics.usageSummary()).toMatchObject({
      inputTokens: 103, outputTokens: 50, requests: 3, durationMs: 1750, estimatedCost: 0.012, estimated: true,
    })
    expect(metrics.usageSummary({ ticketId: 't1' })).toMatchObject({
      inputTokens: 100, outputTokens: 50, requests: 2, durationMs: 1250, estimatedCost: 0.01, estimated: true,
    })
    expect(metrics.usageSummary({ ticketId: 't1' }).records.map(record => record.sessionId)).toEqual(['s1', 's3'])
    const exact = metrics.usageSummary({ sessionId: 's1' })
    expect(exact).toMatchObject({ inputTokens: 100, outputTokens: 50, requests: 1, durationMs: 1000, estimatedCost: 0.01, estimated: false })
    expect(exact.records).toHaveLength(1)
    expect(metrics.usageSummary({ since: '2026-12-20T10:00:01.000Z' })).toMatchObject({ requests: 2, inputTokens: 3, outputTokens: 0, durationMs: 750 })
    const empty = metrics.usageSummary({ ticketId: 'none' })
    expect(empty).toEqual({ records: [], inputTokens: 0, outputTokens: 0, requests: 0, durationMs: 0, estimated: false })
    expect(empty).not.toHaveProperty('estimatedCost')

    const reopened = new MetricsService({ kv, now: () => now })
    expect(reopened.usageSummary({ ticketId: 't2' })).toMatchObject({ requests: 1, inputTokens: 3, estimatedCost: 0.002, estimated: false })
    expect(reopened.usageSummary({ ticketId: 't2' }).estimatedCost).toBe(0.002)
  })

  it('caps stored usage records and removes the oldest entries', () => {
    const kv = memoryKV()
    let now = '2026-12-20T10:00:00.000Z'
    const metrics = new MetricsService({ kv, maxUsageRecords: 2, now: () => now })
    metrics.recordUsage({ ticketId: 'old', inputTokens: 1 })
    now = '2026-12-20T10:00:01.000Z'
    metrics.recordUsage({ ticketId: 'middle', inputTokens: 2 })
    now = '2026-12-20T10:00:02.000Z'
    metrics.recordUsage({ ticketId: 'new', inputTokens: 3 })
    expect(metrics.usageSummary().records.map(record => record.ticketId)).toEqual(['middle', 'new'])
    expect(metrics.usageSummary().inputTokens).toBe(5)
  })
})

describe('quotas and notifications', () => {
  it('persists quota config and evaluates global, workspace, token, and soft limits', () => {
    const kv = memoryKV()
    const metrics = new MetricsService({ kv })
    expect(metrics.quotaConfig()).toBeUndefined()
    expect(metrics.checkQuota('w1', 10, 1000)).toEqual({ allowed: true, warnings: [] })

    metrics.quota({
      globalMaxWorkers: 2,
      workspaceQuotas: { w1: { maxWorkers: 1, tokenBudget: 1000, weight: 2 } },
      budgetPeriod: 'task',
    })
    expect(metrics.quotaConfig()).toEqual({
      globalMaxWorkers: 2,
      workspaceQuotas: { w1: { maxWorkers: 1, tokenBudget: 1000, weight: 2 } },
      budgetPeriod: 'task',
    })
    expect(metrics.checkQuota('w1', 0, 999)).toEqual({ allowed: true, warnings: [] })
    const globalDenied = metrics.checkQuota('w2', 2, 0)
    expect(globalDenied).toMatchObject({ allowed: false, warnings: [] })
    expect(globalDenied.reason).toContain('global maxWorkers 2')
    const workspaceDenied = metrics.checkQuota('w1', 1, 10)
    expect(workspaceDenied).toMatchObject({ allowed: false, warnings: [] })
    expect(workspaceDenied.reason).toContain('workspace w1 maxWorkers 1')

    metrics.quota({ globalMaxWorkers: 10, workspaceQuotas: { w1: { maxWorkers: 5, tokenBudget: 1000 } } })
    const tokenDenied = metrics.checkQuota('w1', 1, 1000)
    expect(tokenDenied).toMatchObject({ allowed: false, warnings: [] })
    expect(tokenDenied.reason).toContain('token budget 1000')

    metrics.quota({ globalMaxWorkers: 1, workspaceQuotas: { w1: { maxWorkers: 1, tokenBudget: 100 } }, softLimit: true })
    const soft = metrics.checkQuota('w1', 1, 100)
    expect(soft.allowed).toBe(true)
    expect(soft.reason).toBeUndefined()
    expect(soft.warnings).toHaveLength(3)
    expect(soft.warnings.join(' ')).toContain('global maxWorkers 1')
    expect(soft.warnings.join(' ')).toContain('workspace w1 maxWorkers 1')
    expect(soft.warnings.join(' ')).toContain('token budget 100')

    const reopened = new MetricsService({ kv })
    expect(reopened.quotaConfig()?.softLimit).toBe(true)
    expect(reopened.quotaConfig()?.workspaceQuotas?.w1?.tokenBudget).toBe(100)
  })

  it('records notification counters and reports health including KV failures', () => {
    const kv = memoryKV()
    const now = '2026-12-20T10:00:00.000Z'
    const metrics = new MetricsService({ kv, now: () => now })
    expect(metrics.notificationSummary()).toEqual({ total: 0, deduped: 0, byKind: {}, bySource: {}, byChannel: {} })
    metrics.recordNotification({ kind: 'ticket_update', source: 'github', channel: 'github', ticketId: 't1' })
    metrics.recordNotification({ kind: 'ticket_update', source: 'github', channel: 'github', ticketId: 't1', deduped: true })
    metrics.recordNotification({ kind: 'eval', source: 'feishu' })
    const summary = metrics.notificationSummary()
    expect(summary).toMatchObject({
      total: 3,
      deduped: 1,
      byKind: { ticket_update: 2, eval: 1 },
      bySource: { github: 2, feishu: 1 },
      byChannel: { github: 2 },
      updatedAt: now,
    })
    metrics.counter('custom')
    expect(metrics.health()).toMatchObject({ state: 'ready', series: 1, points: 1, updatedAt: now })

    const broken: KVLike = {
      ...memoryKV(),
      keys: () => { throw new Error('kv offline') },
    }
    expect(new MetricsService({ kv: broken, now: () => now }).health()).toMatchObject({ state: 'error', detail: 'kv offline' })
  })
})
