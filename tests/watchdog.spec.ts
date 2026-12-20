/** Watchdog detection rules, deduplication, cooldown, configuration persistence, and safe actions. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { WatchdogService, type WatchdogStore } from '../src/app/watchdog.ts'
import type { Assignment, Ticket } from '../src/core/index.ts'

function memoryStore(tickets: Ticket[] = []): { store: WatchdogStore; data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  const store: WatchdogStore = {
    tickets: { open: () => tickets.filter(ticket => !ticket.ended), list: () => tickets },
    get: <V>(key: string): V | undefined => data.has(key) ? structuredClone(data.get(key)) as V : undefined,
    set: <V>(key: string, value: V): void => { data.set(key, structuredClone(value)) },
    keys: (prefix: string): string[] => [...data.keys()].filter(key => key.startsWith(prefix)),
  }
  return { store, data }
}

function ticket(id: string, overrides: Partial<Ticket> = {}): Ticket {
  return {
    id,
    title: id,
    decisionId: 'decision-1',
    mandate: {
      strength: 'explicit',
      policyVersion: 'v1',
      basis: { via: 'listed' },
      actor: { source: 'test', id: 'person' },
      scope: 'scope',
    },
    channels: [],
    assignments: [],
    inputs: [],
    undelivered: [],
    createdAt: '2026-12-20T10:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
    origin: { triggerId: 'trigger-1', triggerIds: ['trigger-1'] },
    ...overrides,
  }
}

function assignment(id: string, overrides: Partial<Assignment> = {}): Assignment {
  return { id, state: 'running', createdAt: '2026-12-20T10:00:00.000Z', ...overrides }
}

const NOW = new Date('2026-12-20T10:30:00.000Z')

let directory: string | undefined
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = undefined
})

describe('watchdog scan detection', () => {
  it('flags stalled running and pending assignments while ignoring fresh and recent-progress tickets', () => {
    const { store } = memoryStore([
      ticket('stalled-run', { assignments: [assignment('a1', { state: 'running', startedAt: '2026-12-20T10:00:00.000Z' })] }),
      ticket('stalled-pending', { assignments: [assignment('a2', { state: 'pending', createdAt: '2026-12-20T10:00:00.000Z' })] }),
      ticket('fresh', { assignments: [assignment('a3', { state: 'running', startedAt: '2026-12-20T10:20:00.000Z' })] }),
      ticket('reported', {
        assignments: [assignment('a4', {
          state: 'running', startedAt: '2026-12-20T09:00:00.000Z',
          report: { state: 'progress', summary: 'working', at: '2026-12-20T10:25:00.000Z' },
        })],
      }),
      ticket('delivered', {
        assignments: [assignment('a5', {
          state: 'running', startedAt: '2026-12-20T09:00:00.000Z', deliveredAt: '2026-12-20T10:28:00.000Z',
        })],
      }),
    ])
    const watchdog = new WatchdogService({ store, now: () => NOW.toISOString() })
    const findings = watchdog.scan(NOW)
    expect(findings.map(finding => [finding.ticketId, finding.kind, finding.severity, finding.suggestedAction])).toEqual([
      ['stalled-run', 'stalled', 'warn', 'ask_status'],
      ['stalled-pending', 'stalled', 'warn', 'ask_status'],
    ])
    expect(findings[0]!.detail).toContain('Assignment a1 running')
    expect(findings[0]!.fingerprint).toBe('stalled:stalled-run')
  })

  it('does not flag tickets waiting for a person, waiting reports, ready reviews, or attention', () => {
    const { store } = memoryStore([
      ticket('blocked-person', {
        assignments: [assignment('a1', {
          state: 'running', startedAt: '2026-12-20T09:00:00.000Z',
          report: { state: 'blocked', summary: 'need input', at: '2026-12-20T10:00:00.000Z' },
        })],
      }),
      ticket('failed-person', {
        assignments: [assignment('a2', {
          state: 'ended', startedAt: '2026-12-20T09:00:00.000Z', endedAt: '2026-12-20T10:00:00.000Z',
          report: { state: 'failed', summary: 'oops', at: '2026-12-20T10:00:00.000Z' },
        })],
      }),
      ticket('ready-review', {
        assignments: [assignment('a3', {
          state: 'running', startedAt: '2026-12-20T09:00:00.000Z',
          report: { state: 'ready', summary: 'done', at: '2026-12-20T09:00:00.000Z' },
        })],
      }),
      ticket('attention', {
        attention: { id: 'q1', question: 'Which branch?' },
        assignments: [assignment('a4', { state: 'running', startedAt: '2026-12-20T09:00:00.000Z' })],
      }),
      ticket('waiting-trigger', {
        assignments: [assignment('a5', {
          state: 'running', startedAt: '2026-12-20T09:00:00.000Z',
          report: { state: 'waiting', summary: 'waiting for trigger', at: '2026-12-20T09:00:00.000Z' },
        })],
      }),
      ticket('human-after-failure', {
        assignments: [assignment('a6', {
          state: 'running', startedAt: '2026-12-20T09:00:00.000Z',
          report: { state: 'failed', summary: 'retry', at: '2026-12-20T10:00:00.000Z' },
        })],
        inputs: [{ id: 'in1', kind: 'trigger', triggerId: 'trigger-2', at: '2026-12-20T10:05:00.000Z', human: true }],
      }),
    ])
    const watchdog = new WatchdogService({ store, now: () => NOW.toISOString() })
    expect(watchdog.scan(NOW)).toEqual([])
  })

  it('flags repeated failed or blocked reports without a human reply', () => {
    const failedAssignments = [
      assignment('a1', { state: 'ended', report: { state: 'failed', summary: '1', at: '2026-12-20T10:00:00.000Z' } }),
      assignment('a2', { state: 'ended', report: { state: 'blocked', summary: '2', at: '2026-12-20T10:05:00.000Z' } }),
      assignment('a3', { state: 'ended', report: { state: 'failed', summary: '3', at: '2026-12-20T10:10:00.000Z' } }),
    ]
    const { store } = memoryStore([
      ticket('repeat', { assignments: failedAssignments }),
      ticket('human-replied', {
        assignments: failedAssignments,
        inputs: [{ id: 'in1', kind: 'trigger', triggerId: 'trigger-2', at: '2026-12-20T10:12:00.000Z', human: true }],
      }),
      ticket('two-failures', { assignments: failedAssignments.slice(0, 2) }),
    ])
    const watchdog = new WatchdogService({ store, now: () => NOW.toISOString() })
    const findings = watchdog.scan(NOW)
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({
      ticketId: 'repeat',
      kind: 'repeated_failure',
      severity: 'error',
      suggestedAction: 'pause',
      fingerprint: 'repeated_failure:repeat',
    })
    expect(findings[0]!.detail).toContain('3 consecutive failed/blocked reports')
  })

  it('flags tickets without progress, including no assignments, ended unreported assignments, and step limits', () => {
    const { store } = memoryStore([
      ticket('no-assignment', { createdAt: '2026-12-20T09:00:00.000Z', updatedAt: '2026-12-20T09:00:00.000Z' }),
      ticket('recent-no-assignment', { createdAt: '2026-12-20T10:25:00.000Z', updatedAt: '2026-12-20T10:25:00.000Z' }),
      ticket('ended-unreported', {
        createdAt: '2026-12-20T09:00:00.000Z',
        assignments: [assignment('a1', {
          state: 'ended', createdAt: '2026-12-20T09:00:00.000Z', startedAt: '2026-12-20T09:00:00.000Z', endedAt: '2026-12-20T09:10:00.000Z',
        })],
      }),
      ticket('many-steps', {
        createdAt: '2026-12-20T10:25:00.000Z',
        assignments: [
          assignment('b1', { state: 'ended', createdAt: '2026-12-20T10:25:00.000Z' }),
          assignment('b2', { state: 'ended', createdAt: '2026-12-20T10:25:00.000Z' }),
          assignment('b3', { state: 'pending', createdAt: '2026-12-20T10:25:00.000Z' }),
        ],
      }),
    ])
    const watchdog = new WatchdogService({ store, now: () => NOW.toISOString(), config: { maxStepsWithoutReport: 2 } })
    const findings = watchdog.scan(NOW)
    expect(findings.map(finding => [finding.ticketId, finding.kind]).sort()).toEqual([
      ['ended-unreported', 'no_progress'],
      ['many-steps', 'no_progress'],
      ['no-assignment', 'no_progress'],
    ])
    expect(findings.find(finding => finding.ticketId === 'many-steps')?.detail).toContain('3 assignments without a report')
  })

  it('flags pending or running assignments on ended tickets as orphaned', () => {
    const { store } = memoryStore([
      ticket('orphan', {
        ended: { at: '2026-12-20T10:20:00.000Z', by: 'executor', outcome: 'completed' },
        assignments: [assignment('a1', { state: 'running', startedAt: '2026-12-20T10:00:00.000Z' })],
      }),
      ticket('clean-ended', {
        ended: { at: '2026-12-20T10:20:00.000Z', by: 'executor', outcome: 'completed' },
        assignments: [assignment('a2', { state: 'ended', endedAt: '2026-12-20T10:15:00.000Z' })],
      }),
    ])
    const watchdog = new WatchdogService({ store, now: () => NOW.toISOString() })
    const findings = watchdog.scan(NOW)
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({
      ticketId: 'orphan',
      kind: 'orphaned_assignment',
      severity: 'error',
      suggestedAction: 'notify_person',
    })
    expect(findings[0]!.detail).toContain('Assignment a1 is running')
  })

  it('works with the SQLite Store', () => {
    directory = mkdtempSync(join(tmpdir(), 'watchdog-'))
    const store = new Store(join(directory, 'orchestrator.sqlite'))
    try {
      store.tickets.save(ticket('stalled', {
        assignments: [assignment('a1', { state: 'running', startedAt: '2026-12-20T10:00:00.000Z' })],
      }))
      const watchdog = new WatchdogService({ store, now: () => NOW.toISOString() })
      expect(watchdog.scan(NOW).map(finding => finding.kind)).toEqual(['stalled'])
    } finally {
      store.close()
    }
  })
})

describe('watchdog state, actions, and health', () => {
  it('deduplicates by fingerprint, enforces cooldown across reopen, keeps latest findings, and persists config', () => {
    const { store } = memoryStore([
      ticket('stalled', { assignments: [assignment('a1', { state: 'running', startedAt: '2026-12-20T10:00:00.000Z' })] }),
    ])
    let clock = '2026-12-20T10:30:00.000Z'
    const first = new WatchdogService({ store, now: () => clock, config: { cooldownSeconds: 300 } })
    const initial = first.scan(new Date(clock))
    expect(initial).toHaveLength(1)
    clock = '2026-12-20T10:32:00.000Z'
    expect(first.scan(new Date(clock))).toEqual([])

    const reopened = new WatchdogService({ store, now: () => clock })
    expect(reopened.latest()).toEqual(initial)
    expect(reopened.scan(new Date(clock))).toEqual([])
    clock = '2026-12-20T10:36:00.000Z'
    const later = reopened.scan(new Date(clock))
    expect(later).toHaveLength(1)
    expect(later[0]!.fingerprint).toBe(initial[0]!.fingerprint)
    expect(later[0]!.id).not.toBe(initial[0]!.id)
    expect(reopened.latest().map(finding => finding.id)).toEqual([later[0]!.id, initial[0]!.id])

    reopened.configure({ stallSeconds: 60, maxRepeatedFailures: 2, enabled: false })
    expect(reopened.config()).toMatchObject({ stallSeconds: 60, maxRepeatedFailures: 2, enabled: false })
    expect(reopened.scan(new Date(clock))).toEqual([])
    const third = new WatchdogService({ store })
    expect(third.config()).toMatchObject({ stallSeconds: 60, maxRepeatedFailures: 2, enabled: false })
    expect(third.scan(new Date(clock))).toEqual([])
    third.configure({ enabled: true, cooldownSeconds: 0 })
    clock = '2026-12-20T10:40:00.000Z'
    const newest = third.scan(new Date(clock))
    expect(newest).toHaveLength(1)
    expect(newest[0]!.id).not.toBe(later[0]!.id)
    expect(reopened.latest().map(finding => finding.id)).toEqual([newest[0]!.id, later[0]!.id, initial[0]!.id])

    expect(reopened.acknowledge(later[0]!.id)).toBe(true)
    expect(reopened.acknowledge('missing')).toBe(false)
    expect(reopened.health().activeFindings).toBe(2)
    expect(reopened.dismiss(initial[0]!.id)).toBe(true)
    expect(reopened.dismiss(initial[0]!.id)).toBe(false)
    expect(reopened.health().activeFindings).toBe(1)
  })

  it('executes safe actions with before/after audit, action cooldown, and never auto-stops', () => {
    const { store } = memoryStore([
      ticket('stalled', { assignments: [assignment('a1', { state: 'running', startedAt: '2026-12-20T10:00:00.000Z' })] }),
    ])
    let clock = '2026-12-20T10:30:00.000Z'
    const events: string[] = []
    const audit = vi.fn((event: { action: string }) => { events.push(event.action) })
    const requestStatus = vi.fn((ticketId: string) => { events.push(`requestStatus:${ticketId}`); return true })
    const pauseTicket = vi.fn((ticketId: string, reason: string) => { events.push(`pause:${ticketId}:${reason}`) })
    const watchdog = new WatchdogService({
      store, now: () => clock, audit, requestStatus, pauseTicket, config: { cooldownSeconds: 300 },
    })
    const finding = watchdog.scan(new Date(clock))[0]!

    const asked = watchdog.act(finding)
    expect(asked).toMatchObject({ ticketId: 'stalled', action: 'ask_status', findingId: finding.id, at: clock })
    expect(events.slice(0, 3)).toEqual([
      'watchdog.action.before',
      'requestStatus:stalled',
      'watchdog.action.after',
    ])
    expect(requestStatus).toHaveBeenCalledTimes(1)
    expect(pauseTicket).not.toHaveBeenCalled()

    const suppressed = watchdog.act(finding)
    expect(suppressed.reason).toContain('suppressed by cooldown')
    expect(requestStatus).toHaveBeenCalledTimes(1)
    expect(audit.mock.calls.at(-1)?.[0].action).toBe('watchdog.action.suppressed')

    clock = '2026-12-20T10:31:00.000Z'
    const paused = watchdog.act(finding, 'pause')
    expect(paused).toMatchObject({ ticketId: 'stalled', action: 'pause', findingId: finding.id, at: clock })
    expect(pauseTicket).toHaveBeenCalledWith('stalled', expect.stringContaining('stalled'))
    expect(events).toContain(`pause:stalled:${paused.reason}`)

    clock = '2026-12-20T10:32:00.000Z'
    const stopped = watchdog.act(finding, 'stop')
    expect(stopped).toMatchObject({ action: 'stop', findingId: finding.id })
    expect(requestStatus).toHaveBeenCalledTimes(1)
    expect(pauseTicket).toHaveBeenCalledTimes(1)
    expect(audit.mock.calls.some(call => call[0].action === 'watchdog.action.before')).toBe(true)
  })

  it('reports watchdog_error when store access fails and recovers after a successful scan', () => {
    const data = new Map<string, unknown>()
    let broken = true
    const store: WatchdogStore = {
      tickets: { open: () => { if (broken) throw new Error('db locked'); return [] } },
      get: <V>(key: string): V | undefined => data.has(key) ? structuredClone(data.get(key)) as V : undefined,
      set: <V>(key: string, value: V): void => { data.set(key, structuredClone(value)) },
      keys: (prefix: string): string[] => [...data.keys()].filter(key => key.startsWith(prefix)),
    }
    let clock = '2026-12-20T10:30:00.000Z'
    const watchdog = new WatchdogService({ store, now: () => clock, config: { cooldownSeconds: 60 } })
    const findings = watchdog.scan(new Date(clock))
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({
      kind: 'watchdog_error',
      severity: 'error',
      suggestedAction: 'notify_person',
      fingerprint: 'watchdog_error',
    })
    expect(findings[0]!.detail).toContain('db locked')
    expect(watchdog.health()).toMatchObject({ state: 'error', detail: expect.stringContaining('db locked') })

    expect(watchdog.scan(new Date(clock))).toEqual([])
    broken = false
    clock = '2026-12-20T10:32:00.000Z'
    expect(watchdog.scan(new Date(clock))).toEqual([])
    expect(watchdog.health().state).toBe('ready')
  })
})
