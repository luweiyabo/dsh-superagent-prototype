import { describe, expect, it } from 'vitest'
import { ContextGovernor, estimateContextTokens, type ContextKV } from '../src/app/context-governance.ts'

class MemoryKV implements ContextKV {
  private readonly data = new Map<string, unknown>()
  get<V>(key: string): V | undefined {
    const value = this.data.get(key)
    return value === undefined ? undefined : structuredClone(value) as V
  }
  set<V>(key: string, value: V): void {
    this.data.set(key, structuredClone(value))
  }
  delete(key: string): void {
    this.data.delete(key)
  }
  keys(prefix: string): string[] {
    return [...this.data.keys()].filter(key => key.startsWith(prefix)).sort()
  }
}

const NOW = '2026-01-01T00:00:00.000Z'

describe('ContextGovernor snapshots', () => {
  it('truncates lists to the token budget while preserving human constraints, references, and policy version', () => {
    const kv = new MemoryKV()
    const governor = new ContextGovernor({ kv, logicalMasterId: 'master', budgetTokens: 200, now: () => NOW })
    const openTickets = Array.from({ length: 30 }, (_, index) => ({ id: `t${index}`, summary: 'x'.repeat(40) }))
    const snapshot = governor.snapshot({
      openTickets,
      pendingQuestions: Array.from({ length: 5 }, (_, index) => ({ id: `q${index}`, text: 'q'.repeat(200) })),
      humanConstraints: ['Never force push', 'Keep release notes'],
      policyVersion: 'policy-v1',
      recentEvents: Array.from({ length: 10 }, (_, index) => ({ id: `e${index}`, text: 'e'.repeat(400) })),
      references: ['ticket:1', 'thread:2'],
      activeCandidates: Array.from({ length: 6 }, (_, index) => ({ evalId: `c${index}`, summary: 'c'.repeat(100) })),
    })
    expect(snapshot.logicalMasterId).toBe('master')
    expect(snapshot.physicalSessionId).toBe('master')
    expect(snapshot.epoch).toBe(1)
    expect(snapshot.budgetTokens).toBe(200)
    expect(snapshot.createdAt).toBe(NOW)
    expect(snapshot.humanConstraints).toEqual(['Never force push', 'Keep release notes'])
    expect(snapshot.references).toEqual(['ticket:1', 'thread:2'])
    expect(snapshot.policyVersion).toBe('policy-v1')
    expect(snapshot.activeTickets.length).toBeGreaterThan(0)
    expect(snapshot.activeTickets.length).toBeLessThan(openTickets.length)
    expect(snapshot.activeCandidates.length).toBeLessThanOrEqual(4)
    expect(snapshot.recentEvents.length).toBeLessThan(10)
    expect(snapshot.estimatedTokens).toBeLessThanOrEqual(200)
    expect(snapshot.estimatedTokens).toBeGreaterThan(0)
    expect(snapshot.usageRatio).toBeCloseTo(snapshot.estimatedTokens / 200)
    expect(snapshot.compactRecommended).toBe(true)
    expect(governor.latestSnapshot()).toEqual(snapshot)
    // A reopened governor restores the latest snapshot from KV.
    const reopened = new ContextGovernor({ kv, logicalMasterId: 'master', budgetTokens: 200, now: () => NOW })
    expect(reopened.latestSnapshot()).toEqual(snapshot)
  })

  it('keeps all small state under a generous budget and reports low usage without compaction', () => {
    const kv = new MemoryKV()
    const governor = new ContextGovernor({ kv, logicalMasterId: 'master', now: () => NOW })
    const snapshot = governor.snapshot({
      openTickets: [{ id: 't1' }],
      pendingQuestions: [{ id: 'q1' }],
      humanConstraints: ['constraint'],
      policyVersion: 'v2',
      recentEvents: ['event'],
      references: ['ref:1'],
      activeCandidates: ['eval-1'],
    })
    expect(snapshot.budgetTokens).toBe(8000)
    expect(snapshot.activeTickets).toEqual([{ id: 't1' }])
    expect(snapshot.pendingQuestions).toEqual([{ id: 'q1' }])
    expect(snapshot.activeCandidates).toEqual(['eval-1'])
    expect(snapshot.recentEvents).toEqual(['event'])
    expect(snapshot.humanConstraints).toEqual(['constraint'])
    expect(snapshot.references).toEqual(['ref:1'])
    expect(snapshot.policyVersion).toBe('v2')
    expect(snapshot.estimatedTokens).toBeGreaterThan(0)
    expect(snapshot.usageRatio).toBeLessThan(0.8)
    expect(snapshot.compactRecommended).toBe(false)
  })

  it('supports a configurable token estimator and falls back safely for circular and BigInt values', () => {
    const kv = new MemoryKV()
    const governor = new ContextGovernor({
      kv,
      logicalMasterId: 'master',
      budgetTokens: 1000,
      now: () => NOW,
      estimateTokens: () => 400,
    })
    const snapshot = governor.snapshot({ openTickets: [] })
    expect(snapshot.estimatedTokens).toBe(400)
    expect(snapshot.usageRatio).toBe(0.4)
    expect(snapshot.compactRecommended).toBe(false)

    const circular: Record<string, unknown> = { id: 'loop' }
    circular.self = circular
    expect(estimateContextTokens(circular)).toBeGreaterThan(0)
    expect(Number.isFinite(estimateContextTokens(circular))).toBe(true)
    expect(estimateContextTokens({ big: 10n })).toBeGreaterThan(0)
  })
})

describe('ContextGovernor checkpoints', () => {
  it('persists checkpoints, lists them chronologically, and retains only the newest 20', () => {
    const kv = new MemoryKV()
    let tick = 0
    const now = () => new Date(Date.UTC(2026, 0, 1) + tick++ * 1000).toISOString()
    const governor = new ContextGovernor({ kv, logicalMasterId: 'master', now })
    for (let index = 0; index < 25; index++) {
      const checkpoint = governor.checkpoint({ openTickets: [{ id: `t${index}` }], policyVersion: 'v1' }, `reason-${index}`)
      expect(checkpoint.reason).toBe(`reason-${index}`)
      expect(checkpoint.snapshot.activeTickets).toEqual([{ id: `t${index}` }])
    }
    const checkpoints = governor.checkpoints()
    expect(checkpoints).toHaveLength(20)
    expect(checkpoints[0]!.id).toBe('checkpoint-6')
    expect(checkpoints.at(-1)!.id).toBe('checkpoint-25')
    expect(checkpoints.map(item => item.reason)).toEqual(Array.from({ length: 20 }, (_, index) => `reason-${index + 5}`))
    for (let index = 1; index < checkpoints.length; index++) {
      expect(checkpoints[index - 1]!.at <= checkpoints[index]!.at).toBe(true)
    }
    expect(governor.latestSnapshot()).toEqual(checkpoints.at(-1)!.snapshot)
    expect(kv.keys('context:').length).toBeGreaterThan(0)
    expect(kv.keys('context:').every(key => key.startsWith('context:'))).toBe(true)
    // Reopening restores the checkpoint history.
    const reopened = new ContextGovernor({ kv, logicalMasterId: 'master', now })
    expect(reopened.checkpoints()).toEqual(checkpoints)
  })
})

describe('ContextGovernor sessions and rollover', () => {
  it('starts at epoch 1, rolls physical sessions forward, persists across reopen, and treats repeated targets as idempotent', () => {
    const kv = new MemoryKV()
    const governor = new ContextGovernor({ kv, logicalMasterId: 'master', now: () => NOW })
    expect(governor.session()).toEqual({ logicalMasterId: 'master', physicalSessionId: 'master', epoch: 1 })
    const mutable = governor.session()
    mutable.epoch = 99
    expect(governor.session().epoch).toBe(1)

    expect(governor.rollover()).toEqual({ from: 'master', to: 'master-e2', epoch: 2, at: NOW })
    const reopened = new ContextGovernor({ kv, logicalMasterId: 'master', now: () => NOW })
    expect(reopened.session()).toEqual({ logicalMasterId: 'master', physicalSessionId: 'master-e2', epoch: 2 })
    expect(reopened.rollover()).toEqual({ from: 'master-e2', to: 'master-e3', epoch: 3, at: NOW })
    expect(reopened.rollover('custom-physical')).toEqual({ from: 'master-e3', to: 'custom-physical', epoch: 4, at: NOW })
    expect(reopened.rollover('custom-physical')).toEqual({ from: 'custom-physical', to: 'custom-physical', epoch: 4, at: NOW })
    expect(new ContextGovernor({ kv, logicalMasterId: 'master' }).session())
      .toEqual({ logicalMasterId: 'master', physicalSessionId: 'custom-physical', epoch: 4 })
    expect(() => reopened.rollover('   ')).toThrow('must not be empty')
  })

  it('resets only its own logical master state', () => {
    const kv = new MemoryKV()
    const first = new ContextGovernor({ kv, logicalMasterId: 'first', now: () => NOW })
    const second = new ContextGovernor({ kv, logicalMasterId: 'second', now: () => NOW })
    first.snapshot({ openTickets: [{ id: 't1' }] })
    first.checkpoint({ openTickets: [] }, 'cp')
    first.admitCandidate('eval-1')
    first.rollover()
    second.snapshot({ openTickets: [{ id: 't2' }] })
    second.admitCandidate('eval-2')

    first.reset()
    expect(first.latestSnapshot()).toBeUndefined()
    expect(first.checkpoints()).toEqual([])
    expect(first.pendingCandidates()).toEqual([])
    expect(first.session()).toEqual({ logicalMasterId: 'first', physicalSessionId: 'first', epoch: 1 })
    expect(second.latestSnapshot()?.activeTickets).toEqual([{ id: 't2' }])
    expect(second.pendingCandidates()).toEqual(['eval-2'])
  })
})

describe('ContextGovernor candidate admission', () => {
  it('caps pending candidates, treats duplicate admissions idempotently, and persists releases across reopen', () => {
    const kv = new MemoryKV()
    const governor = new ContextGovernor({ kv, logicalMasterId: 'master', maxCandidateCards: 2 })
    expect(governor.admitCandidate('eval-1')).toBe(true)
    expect(governor.admitCandidate('eval-2')).toBe(true)
    expect(governor.admitCandidate('eval-1')).toBe(true)
    expect(governor.pendingCandidates()).toEqual(['eval-1', 'eval-2'])
    expect(governor.admitCandidate('eval-3')).toBe(false)
    expect(governor.releaseCandidate('missing')).toBe(false)
    expect(governor.releaseCandidate('eval-1')).toBe(true)
    expect(governor.admitCandidate('eval-3')).toBe(true)
    expect(governor.pendingCandidates()).toEqual(['eval-2', 'eval-3'])

    const reopened = new ContextGovernor({ kv, logicalMasterId: 'master', maxCandidateCards: 2 })
    expect(reopened.pendingCandidates()).toEqual(['eval-2', 'eval-3'])
    expect(reopened.admitCandidate('eval-4')).toBe(false)
    expect(reopened.releaseCandidate('eval-2')).toBe(true)
    expect(reopened.admitCandidate('eval-4')).toBe(true)
    expect(reopened.pendingCandidates()).toEqual(['eval-3', 'eval-4'])
  })

  it('defaults to four candidate cards and still accepts a duplicate when full', () => {
    const kv = new MemoryKV()
    const governor = new ContextGovernor({ kv, logicalMasterId: 'master' })
    expect(governor.maxCandidateCards).toBe(4)
    expect(governor.admitCandidate('e1')).toBe(true)
    expect(governor.admitCandidate('e2')).toBe(true)
    expect(governor.admitCandidate('e3')).toBe(true)
    expect(governor.admitCandidate('e4')).toBe(true)
    expect(governor.admitCandidate('e5')).toBe(false)
    expect(governor.admitCandidate('e1')).toBe(true)
    expect(governor.pendingCandidates()).toEqual(['e1', 'e2', 'e3', 'e4'])
  })
})
