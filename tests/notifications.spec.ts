import { describe, expect, expectTypeOf, it } from 'vitest'
import type { Store } from '../src/app/store.ts'
import {
  DEFAULT_NOTIFICATION_CONFIG, MAX_NOTIFICATION_RECORDS, NOTIFICATION_CONFIG_KEY, NOTIFICATION_LOG_PREFIX,
  NotificationService, classify, isQuietTime, type KVLike, type NotificationCategory,
} from '../src/app/notifications.ts'

function harness(initialNow = '2026-12-20T12:00:00.000Z') {
  const map = new Map<string, unknown>()
  const kv: KVLike = {
    get<V = unknown>(key: string): V | undefined { return map.get(key) as V | undefined },
    set<V = unknown>(key: string, value: V): void { map.set(key, structuredClone(value)) },
    delete(key: string): void { map.delete(key) },
    keys(prefix: string): string[] { return [...map.keys()].filter(key => key.startsWith(prefix)) },
  }
  let current = initialNow
  let sequence = 0
  const makeId = () => `n-${String(++sequence).padStart(4, '0')}`
  const service = new NotificationService({ kv, now: () => current, idFactory: makeId })
  return { service, kv, map, setNow: (value: string) => { current = value }, makeId }
}

it('keeps KVLike structurally compatible with the application Store', () => {
  expectTypeOf<Store>().toMatchTypeOf<KVLike>()
})

describe('notification classification', () => {
  it('maps reply purposes, outbound kinds, report states, and unknown inputs to aligned categories', () => {
    expect(classify({ purpose: 'attention' })).toBe('attention')
    expect(classify({ purpose: 'result' })).toBe('result')
    expect(classify({ purpose: 'answer' })).toBe('answer')
    expect(classify({ purpose: 'acknowledgement' })).toBe('acknowledgement')
    expect(classify({ reportState: 'progress' })).toBe('progress')
    expect(classify({ reportState: 'waiting' })).toBe('progress')
    expect(classify({ reportState: 'ready' })).toBe('result')
    expect(classify({ reportState: 'dropped' })).toBe('result')
    expect(classify({ reportState: 'blocked' })).toBe('attention')
    expect(classify({ reportState: 'failed' })).toBe('attention')
    expect(classify({ kind: 'acknowledgement' })).toBe('acknowledgement')
    expect(classify({ kind: 'notice' })).toBe('other')
    expect(classify({ kind: 'reply' })).toBe('other')
    expect(classify({})).toBe('other')
    expect(classify({ purpose: 'unknown', kind: 'notice' })).toBe('other')
    // Purpose wins over report state and kind when inputs are combined.
    expect(classify({ purpose: 'result', reportState: 'progress', kind: 'notice' })).toBe('result')
    const { service } = harness()
    expect(service.categoryOf({ kind: 'notice' })).toBe('other')
    expect(service.categoryOf({ purpose: 'acknowledgement' })).toBe('acknowledgement')
  })
})

describe('notification configuration and levels', () => {
  it('persists configuration, merges partial updates, and reopens from the same store', () => {
    const { service, kv } = harness()
    expect(service.config()).toEqual(DEFAULT_NOTIFICATION_CONFIG)
    expect(service.configure({ defaultLevel: 'results', workspaceLevels: { ops: 'attention' }, sourceLevels: { github: 'results' } }))
      .toEqual({ defaultLevel: 'results', workspaceLevels: { ops: 'attention' }, sourceLevels: { github: 'results' } })
    service.configure({ sourceLevels: { feishu: 'silent' }, digestMinutes: 30 })
    expect(service.config()).toEqual({
      defaultLevel: 'results',
      workspaceLevels: { ops: 'attention' },
      sourceLevels: { github: 'results', feishu: 'silent' },
      digestMinutes: 30,
    })
    expect(kv.get(NOTIFICATION_CONFIG_KEY)).toEqual(service.config())
    const reopened = new NotificationService({ kv })
    expect(reopened.config()).toEqual(service.config())
    expect(() => service.configure({ quietHours: [{ start: '25:00', end: '06:00' }] })).toThrow('Invalid quiet hours range')
  })

  it('resolves Source levels over Workspace levels over the default level', () => {
    const { service } = harness()
    service.configure({ defaultLevel: 'results', workspaceLevels: { 'ws-a': 'attention' }, sourceLevels: { 'src-a': 'all' } })
    expect(service.evaluate({ source: 'src-a', workspace: 'ws-a', purpose: 'result' }))
      .toMatchObject({ send: true, category: 'result', level: 'all', reason: 'level-all' })
    expect(service.evaluate({ source: 'src-b', workspace: 'ws-a', purpose: 'result' }))
      .toMatchObject({ send: false, category: 'result', level: 'attention', reason: 'below-level' })
    expect(service.evaluate({ source: 'src-b', workspace: 'ws-b', purpose: 'result' }))
      .toMatchObject({ send: true, category: 'result', level: 'results', reason: 'level-results' })
    expect(service.evaluate({ workspace: 'ws-a', purpose: 'attention' }))
      .toMatchObject({ send: true, category: 'attention', level: 'attention', reason: 'high-priority' })
  })

  it('suppresses progress and acknowledgements under results and attention, while allowing all', () => {
    const { service } = harness()
    service.configure({ defaultLevel: 'results' })
    expect(service.evaluate({ purpose: 'acknowledgement' }))
      .toMatchObject({ send: false, category: 'acknowledgement', level: 'results', reason: 'acknowledgement-suppressed' })
    expect(service.evaluate({ reportState: 'progress' }))
      .toMatchObject({ send: false, category: 'progress', level: 'results', reason: 'progress-suppressed' })
    expect(service.evaluate({ purpose: 'result' })).toMatchObject({ send: true, category: 'result', reason: 'level-results' })
    expect(service.evaluate({ purpose: 'answer' })).toMatchObject({ send: true, category: 'answer', reason: 'level-results' })
    expect(service.evaluate({ kind: 'notice' })).toMatchObject({ send: false, category: 'other', reason: 'below-level' })
    service.configure({ defaultLevel: 'attention' })
    expect(service.evaluate({ purpose: 'result' })).toMatchObject({ send: false, category: 'result', reason: 'below-level' })
    expect(service.evaluate({ purpose: 'acknowledgement' }))
      .toMatchObject({ send: false, category: 'acknowledgement', reason: 'acknowledgement-suppressed' })
    expect(service.evaluate({ reportState: 'progress' }))
      .toMatchObject({ send: false, category: 'progress', reason: 'progress-suppressed' })
    expect(service.evaluate({ purpose: 'attention' })).toMatchObject({ send: true, category: 'attention', reason: 'high-priority' })
    service.configure({ defaultLevel: 'all' })
    expect(service.evaluate({ purpose: 'acknowledgement' })).toMatchObject({ send: true, reason: 'level-all' })
    expect(service.evaluate({ reportState: 'progress' })).toMatchObject({ send: true, reason: 'level-all' })
  })

  it('keeps high-priority attention, failures, blockers, and urgent messages above results and attention', () => {
    const { service } = harness()
    for (const level of ['results', 'attention'] as const) {
      service.configure({ defaultLevel: level })
      expect(service.evaluate({ purpose: 'attention' })).toMatchObject({ send: true, category: 'attention', level })
      expect(service.evaluate({ reportState: 'failed' })).toMatchObject({ send: true, category: 'attention', level })
      expect(service.evaluate({ reportState: 'blocked' })).toMatchObject({ send: true, category: 'attention', level })
      expect(service.evaluate({ purpose: 'result', urgent: true })).toMatchObject({ send: true, reason: 'urgent', level })
    }
  })

  it('suppresses non-urgent notifications in silent mode while always sending urgent ones', () => {
    const { service } = harness()
    service.configure({ defaultLevel: 'silent' })
    expect(service.evaluate({ purpose: 'attention' })).toMatchObject({ send: false, reason: 'silent', level: 'silent' })
    expect(service.evaluate({ reportState: 'failed' })).toMatchObject({ send: false, reason: 'silent', level: 'silent' })
    expect(service.evaluate({ purpose: 'result', urgent: true })).toMatchObject({ send: true, reason: 'urgent', level: 'silent' })
    expect(service.evaluate({ purpose: 'attention', urgent: true })).toMatchObject({ send: true, reason: 'urgent', level: 'silent' })
    service.configure({ defaultLevel: 'results' })
    expect(service.evaluate({ purpose: 'result', urgent: true })).toMatchObject({ send: true, reason: 'urgent' })
  })
})

describe('quiet hours and digest', () => {
  it('detects quiet hours including ranges that cross midnight', () => {
    const overnight = [{ start: '22:00', end: '06:00' }]
    expect(isQuietTime('2026-12-20T23:30:00.000Z', overnight)).toBe(true)
    expect(isQuietTime('2026-12-20T01:15:00.000Z', overnight)).toBe(true)
    expect(isQuietTime('2026-12-20T22:00:00.000Z', overnight)).toBe(true)
    expect(isQuietTime('2026-12-20T06:00:00.000Z', overnight)).toBe(false)
    expect(isQuietTime('2026-12-20T12:00:00.000Z', overnight)).toBe(false)
    const daytime = [{ start: '09:00', end: '17:00' }]
    expect(isQuietTime(new Date('2026-12-20T10:00:00.000Z'), daytime)).toBe(true)
    expect(isQuietTime('2026-12-20T17:00:00.000Z', daytime)).toBe(false)
    expect(isQuietTime('2026-12-20T10:00:00.000Z', [])).toBe(false)
    expect(isQuietTime('not-a-date', overnight)).toBe(false)
  })

  it('suppresses non-urgent notifications during quiet hours, keeps urgent ones, and queues a digest', () => {
    const { service, setNow } = harness('2026-12-20T23:30:00.000Z')
    service.configure({ defaultLevel: 'all', quietHours: [{ start: '22:00', end: '06:00' }] })
    expect(service.evaluate({ purpose: 'result' }))
      .toMatchObject({ send: false, reason: 'quiet-hours', mergedInto: 'digest' })
    expect(service.evaluate({ purpose: 'result', urgent: true }))
      .toMatchObject({ send: true, reason: 'urgent' })
    expect(service.evaluate({ purpose: 'attention' })).toMatchObject({ send: true, reason: 'high-priority' })
    expect(service.evaluate({ reportState: 'failed' })).toMatchObject({ send: true, reason: 'high-priority' })
    expect(service.evaluate({ reportState: 'blocked' })).toMatchObject({ send: true, reason: 'high-priority' })
    expect(service.admit({ purpose: 'result', ticketId: 't1', summary: 'done' }))
      .toMatchObject({ send: false, reason: 'quiet-hours' })
    expect(service.pendingDigest()).toEqual([
      expect.objectContaining({ category: 'result', level: 'all', ticketId: 't1', summary: 'done' }),
    ])
    const batch = service.flushDigest()
    expect(batch.count).toBe(1)
    expect(batch.entries).toHaveLength(1)
    expect(service.pendingDigest()).toEqual([])
    // High-priority attention reports are not queued for digest when they pass quiet hours.
    expect(service.pendingDigest().some(entry => entry.category === 'attention')).toBe(false)
    // Silent mode suppresses without adding a digest entry.
    service.configure({ defaultLevel: 'silent' })
    expect(service.admit({ purpose: 'result' })).toMatchObject({ send: false, reason: 'silent' })
    expect(service.pendingDigest()).toEqual([])
    setNow('2026-12-20T12:00:00.000Z')
    expect(service.evaluate({ purpose: 'result' })).toMatchObject({ send: false, reason: 'silent' })
  })
})

describe('deduplication, history, and summary', () => {
  it('deduplicates repeated message IDs idempotently', () => {
    const { service } = harness()
    const input = { source: 'github', ticketId: 't1', messageId: 'm-1', purpose: 'result', summary: 'done' }
    expect(service.admit(input)).toMatchObject({ send: true, category: 'result' })
    expect(service.admit(input)).toMatchObject({ send: false, reason: 'duplicate', category: 'result' })
    expect(service.shouldSend(input)).toMatchObject({ send: false, reason: 'duplicate' })
    const records = service.history()
    expect(records).toHaveLength(3)
    expect(records.filter(record => record.deduped)).toHaveLength(2)
    expect(records.every(record => record.messageId === 'm-1')).toBe(true)
    expect(records[0]).toMatchObject({ deduped: true, sent: false })
    expect(records.at(-1)).toMatchObject({ deduped: false, sent: true })
    expect(service.admit({ ...input, messageId: 'm-2' })).toMatchObject({ send: true })
    expect(service.pendingDigest()).toEqual([])
  })

  it('keeps the newest 500 log records and survives reopening', () => {
    const { service, kv } = harness()
    for (let index = 0; index < MAX_NOTIFICATION_RECORDS + 5; index++) {
      service.admit({ messageId: `m-${index}`, purpose: 'result', summary: `s-${index}` })
    }
    expect(kv.keys(NOTIFICATION_LOG_PREFIX)).toHaveLength(MAX_NOTIFICATION_RECORDS)
    const history = service.history()
    expect(history).toHaveLength(MAX_NOTIFICATION_RECORDS)
    expect(history.some(record => record.messageId === 'm-0')).toBe(false)
    expect(history.some(record => record.messageId === 'm-4')).toBe(false)
    expect(history.some(record => record.messageId === 'm-5')).toBe(true)
    expect(history.some(record => record.messageId === 'm-504')).toBe(true)
    expect(history[0]).toMatchObject({ messageId: 'm-504' })
    service.configure({ defaultLevel: 'attention' })
    const reopened = new NotificationService({ kv })
    expect(reopened.config()).toEqual({ defaultLevel: 'attention' })
    expect(reopened.history()).toHaveLength(MAX_NOTIFICATION_RECORDS)
    expect(reopened.history({ limit: 1 })[0]).toMatchObject({ messageId: 'm-504' })
  })

  it('summarizes categories, sent/deduped counts, per-ticket volume, and duplicate rate', () => {
    const { service } = harness()
    service.configure({ defaultLevel: 'results' })
    service.admit({ ticketId: 't1', purpose: 'result', summary: 'a' })
    service.admit({ ticketId: 't1', purpose: 'attention', summary: 'b' })
    service.admit({ ticketId: 't2', purpose: 'result', messageId: 'dup' })
    service.admit({ ticketId: 't2', purpose: 'result', messageId: 'dup' })
    service.admit({ ticketId: 't2', purpose: 'acknowledgement', messageId: 'ack' })
    const summary = service.summary()
    expect(summary.total).toBe(5)
    expect(summary.sent).toBe(3)
    expect(summary.deduped).toBe(1)
    expect(summary.suppressed).toBe(1)
    expect(summary.duplicateRate).toBeCloseTo(1 / 5)
    expect(summary.perTicket).toEqual({ t1: 2, t2: 3 })
    expect(summary.byCategory.result).toEqual({ total: 3, sent: 2, deduped: 1 })
    expect(summary.byCategory.attention).toEqual({ total: 1, sent: 1, deduped: 0 })
    expect(summary.byCategory.acknowledgement).toEqual({ total: 1, sent: 0, deduped: 0 })
    expect(summary.byCategory.progress).toEqual({ total: 0, sent: 0, deduped: 0 })
    expect(summary.byCategory.answer).toEqual({ total: 0, sent: 0, deduped: 0 })
    expect(summary.byCategory.other).toEqual({ total: 0, sent: 0, deduped: 0 })
    const categories: NotificationCategory[] = ['acknowledgement', 'answer', 'result', 'attention', 'progress', 'other']
    expect(Object.keys(summary.byCategory).sort()).toEqual([...categories].sort())
    expect(service.history({ category: 'attention' })).toHaveLength(1)
    expect(service.history({ ticketId: 't2', sent: false })).toHaveLength(2)
    expect(service.history({ limit: 2 })).toHaveLength(2)
  })
})
