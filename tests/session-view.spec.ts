import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { Assignment, Ticket } from '../src/core/index.ts'
import type { Key } from '../src/kv.ts'
import type { Store } from '../src/app/store.ts'
import {
  SessionViewService, type SessionControllerLike, type SessionPersistenceHandleLike, type SessionPersistenceLike,
  type SessionViewAgent, type SessionViewAgents, type SessionViewStore,
} from '../src/app/session-view.ts'

function ticket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: 't1',
    title: 'Task',
    decisionId: 'd1',
    mandate: {
      strength: 'explicit',
      policyVersion: 'v1',
      basis: { via: 'addressed', addressed: 'direct', source: 'manual' },
      actor: { source: 'manual', id: 'alice' },
      scope: '',
    },
    channels: [],
    assignments: [],
    inputs: [],
    undelivered: [],
    createdAt: '2026-12-20T09:00:00.000Z',
    updatedAt: '2026-12-20T09:00:00.000Z',
    origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
    ...overrides,
  }
}

function assignment(overrides: Partial<Assignment> = {}): Assignment {
  return { id: 'a1', state: 'running', createdAt: '2026-12-20T09:00:00.000Z', ...overrides }
}

function execution(name: string, directory: string, model?: string): Ticket['execution'] {
  return { name, directory, assignment: '', ...model ? { model } : {} } as Ticket['execution']
}

function storeOf(tickets: Ticket[]): SessionViewStore {
  return {
    tickets: { list: () => tickets },
    get<V = unknown>(_key: Key<V>): V | undefined { return undefined },
  }
}

function lookup(entries: Record<string, SessionViewAgent>): SessionViewAgents {
  return { get: id => entries[id] }
}

const event = (value: unknown): SessionEvent => value as SessionEvent
const userEvent = (text: string): SessionEvent =>
  event({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }] } })
const assistantEvent = (text: string): SessionEvent =>
  event({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }, { type: 'reasoning', text: 'hidden' }] } } })
const toolEvent = (text: string): SessionEvent =>
  event({ type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text }] } } })
const streamEvent = (): SessionEvent => event({ type: 'assistant/attempt', data: {} })

function fakePersistence(eventsBySession: Record<string, readonly SessionEvent[]>,
  options: { failOpen?: boolean; failRead?: boolean } = {}) {
  const flush = vi.fn(async () => {})
  const asyncDispose = vi.fn(async () => {})
  const opened: { id: string; access: 'read' }[] = []
  const reads: { offset: number; length: number }[] = []
  const open = vi.fn(async (id: SessionId, access: 'read'): Promise<SessionPersistenceHandleLike> => {
    if (options.failOpen) throw new Error('session missing')
    opened.push({ id, access })
    const events = eventsBySession[id] ?? []
    return {
      read: async (offset = 0, length = 512) => {
        if (options.failRead) throw new Error('read failed')
        reads.push({ offset, length })
        return { events: events.slice(offset, offset + length) }
      },
      [Symbol.asyncDispose]: asyncDispose,
    }
  })
  const persistence: SessionPersistenceLike = { flush, open }
  return { persistence, flush, open, asyncDispose, opened, reads }
}

it('keeps the store and context contracts structurally compatible with the real Store and DSH context', () => {
  expectTypeOf<Store>().toMatchTypeOf<SessionViewStore>()
  expectTypeOf<Context>().toMatchTypeOf<{
    agents: SessionViewAgents
    sessionPersistence: SessionPersistenceLike
    sessionController: SessionControllerLike
  }>()
})

describe('SessionViewService sessions', () => {
  it('lists master and worker Sessions with ticket metadata, state, directory, and epoch', () => {
    const openTicket = ticket({
      id: 't1',
      updatedAt: '2026-12-20T09:30:00.000Z',
      execution: execution('restock-item', '/work/restock-item', 'provider/worker'),
      assignments: [assignment({
        id: 'a1',
        state: 'running',
        report: { state: 'progress', summary: 'working', at: '2026-12-20T09:45:00.000Z' },
      })],
    })
    const endedTicket = ticket({
      id: 't2',
      updatedAt: '2026-12-20T10:00:00.000Z',
      ended: { at: '2026-12-20T10:00:00.000Z', by: 'executor', outcome: 'completed' },
    })
    const masterAgent: SessionViewAgent = {
      status: 'running',
      model: { current: () => ({ model: 'provider/master' }) },
      session: {
        header: { cwd: '/master/dir' },
        snapshotEvents: () => [{ time: Date.parse('2026-12-20T09:50:00.000Z') }],
      },
    }
    const workerAgent: SessionViewAgent = { status: 'idle' }
    const agents = lookup({ 'master-physical': masterAgent, 'worker-t1': workerAgent })
    const service = new SessionViewService({
      store: storeOf([openTicket, endedTicket]),
      ctx: { agents },
      masterId: 'master-logical',
      governor: { session: () => ({ logicalMasterId: 'master-logical', physicalSessionId: 'master-physical', epoch: 4 }) },
    })
    expect(service.resolveLogicalMaster()).toEqual({ logicalMasterId: 'master-logical', physicalSessionId: 'master-physical', epoch: 4 })
    const list = service.sessions()
    expect(list).toHaveLength(3)
    expect(list[0]).toEqual({
      id: 'master-physical',
      role: 'master',
      state: 'running',
      model: 'provider/master',
      lastActivityAt: '2026-12-20T09:50:00.000Z',
      directory: '/master/dir',
      logicalMasterId: 'master-logical',
      physicalSessionId: 'master-physical',
      epoch: 4,
      sessionAvailable: true,
    })
    expect(list[1]).toEqual({
      id: 'worker-t1',
      role: 'worker',
      ticketId: 't1',
      state: 'idle',
      model: 'provider/worker',
      lastActivityAt: '2026-12-20T09:45:00.000Z',
      directory: '/work/restock-item',
      worktreeName: 'restock-item',
      sessionAvailable: true,
    })
    expect(list[2]).toEqual({
      id: 'worker-t2',
      role: 'worker',
      ticketId: 't2',
      state: 'ended',
      lastActivityAt: '2026-12-20T10:00:00.000Z',
      sessionAvailable: false,
    })
    const plain = new SessionViewService({ store: storeOf([]), ctx: { agents: lookup({}) }, masterId: 'master-x' })
    expect(plain.resolveLogicalMaster()).toEqual({ logicalMasterId: 'master-x', physicalSessionId: 'master-x' })
    expect(plain.sessions()).toEqual([{
      id: 'master-x', role: 'master', state: 'unknown',
      logicalMasterId: 'master-x', physicalSessionId: 'master-x', sessionAvailable: false,
    }])
  })

  it('checks resolveAgent for missing Sessions in listSessions and enriches their metadata', async () => {
    const openTicket = ticket({ id: 't1', execution: execution('wt', '/work/wt') })
    const missingTicket = ticket({ id: 't2' })
    const resolveAgent = vi.fn(async (id: SessionId) => id === 'worker-t1'
      ? { agent: { status: 'running', options: { model: 'provider/resolved' } } }
      : { error: { code: 'session/not-found' } })
    const service = new SessionViewService({
      store: storeOf([openTicket, missingTicket]),
      ctx: { agents: lookup({}), sessionController: { resolveAgent } },
      masterId: 'master',
    })
    const list = await service.listSessions()
    expect(resolveAgent).toHaveBeenCalledWith('master')
    expect(resolveAgent).toHaveBeenCalledWith('worker-t1')
    expect(resolveAgent).toHaveBeenCalledWith('worker-t2')
    expect(list[0]).toMatchObject({ id: 'master', sessionAvailable: false, state: 'unknown' })
    expect(list[1]).toMatchObject({
      id: 'worker-t1', sessionAvailable: true, state: 'running', model: 'provider/resolved',
      directory: '/work/wt', worktreeName: 'wt',
    })
    expect(list[2]).toMatchObject({ id: 'worker-t2', sessionAvailable: false, state: 'unknown' })
    resolveAgent.mockClear()
    const live = new SessionViewService({
      store: storeOf([]),
      ctx: {
        agents: lookup({ master: { status: 'idle' } }),
        sessionController: { resolveAgent },
      },
      masterId: 'master',
    })
    expect(await live.listSessions()).toEqual([{
      id: 'master', role: 'master', state: 'idle',
      logicalMasterId: 'master', physicalSessionId: 'master', sessionAvailable: true,
    }])
    expect(resolveAgent).not.toHaveBeenCalled()
  })
})

describe('SessionViewService transcript', () => {
  it('flushes persistence, filters non-message and reasoning events, and releases the handle', async () => {
    const sessionId = 'worker-t1'
    const events = [userEvent('hello'), streamEvent(), assistantEvent('hi'), toolEvent('ok')]
    const fake = fakePersistence({ [sessionId]: events })
    const service = new SessionViewService({
      store: storeOf([ticket({ id: 't1' })]),
      ctx: { sessionPersistence: fake.persistence },
      masterId: 'master',
    })
    const view = await service.transcript(sessionId)
    expect(fake.flush).toHaveBeenCalledOnce()
    expect(fake.open).toHaveBeenCalledWith(sessionId, 'read')
    expect(fake.reads).toEqual([{ offset: 0, length: 512 }, { offset: 4, length: 512 }])
    expect(fake.asyncDispose).toHaveBeenCalledOnce()
    expect(view).toEqual({
      sessionId,
      ticketId: 't1',
      role: 'worker',
      messages: [
        { type: 'user/message', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
        { type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
        { type: 'tool/result', message: { role: 'tool', content: [{ type: 'text', text: 'ok' }] } },
      ],
    })
    expect(view).not.toHaveProperty('truncated')
  })

  it('recognizes the governed master Session and defaults to 200 messages', async () => {
    const events = Array.from({ length: 205 }, (_, index) => userEvent(`m${index}`))
    const fake = fakePersistence({ 'master-physical': events })
    const service = new SessionViewService({
      store: storeOf([]),
      ctx: { sessionPersistence: fake.persistence },
      masterId: 'master-logical',
      governor: { session: () => ({ logicalMasterId: 'master-logical', physicalSessionId: 'master-physical', epoch: 1 }) },
    })
    const view = await service.transcript('master-physical')
    expect(view.role).toBe('master')
    expect(view.ticketId).toBeUndefined()
    expect(view.messages).toHaveLength(200)
    expect(view.truncated).toBe(true)
    expect(fake.asyncDispose).toHaveBeenCalledOnce()
  })

  it('limits messages, flags truncation, and releases the handle when reading fails', async () => {
    const events = [userEvent('one'), userEvent('two'), userEvent('three')]
    const fake = fakePersistence({ 'worker-t9': events })
    const service = new SessionViewService({ store: storeOf([]), ctx: { sessionPersistence: fake.persistence }, masterId: 'master' })
    const limited = await service.transcript('worker-t9', { limit: 2 })
    expect(limited.messages.map(message => message.message.content)).toEqual([
      [{ type: 'text', text: 'one' }],
      [{ type: 'text', text: 'two' }],
    ])
    expect(limited.truncated).toBe(true)
    expect(fake.asyncDispose).toHaveBeenCalledTimes(1)
    const failing = fakePersistence({ 'worker-t9': events }, { failRead: true })
    const failingService = new SessionViewService({
      store: storeOf([]),
      ctx: { sessionPersistence: failing.persistence },
      masterId: 'master',
    })
    await expect(failingService.transcript('worker-t9'))
      .rejects.toThrow('Unable to read transcript for session worker-t9: read failed')
    expect(failing.asyncDispose).toHaveBeenCalledOnce()
  })

  it('returns an empty transcript for an existing empty Session and clear errors for missing Sessions or persistence', async () => {
    const fake = fakePersistence({})
    const service = new SessionViewService({ store: storeOf([]), ctx: { sessionPersistence: fake.persistence }, masterId: 'master' })
    await expect(service.transcript('worker-empty')).resolves.toEqual({
      sessionId: 'worker-empty', ticketId: 'empty', role: 'worker', messages: [],
    })
    expect(fake.asyncDispose).toHaveBeenCalledOnce()
    const missing = fakePersistence({}, { failOpen: true })
    const missingService = new SessionViewService({
      store: storeOf([]), ctx: { sessionPersistence: missing.persistence }, masterId: 'master',
    })
    await expect(missingService.transcript('worker-missing'))
      .rejects.toThrow('Unable to open session worker-missing: session missing')
    expect(missing.asyncDispose).not.toHaveBeenCalled()
    const noPersistence = new SessionViewService({ store: storeOf([]), ctx: {}, masterId: 'master' })
    await expect(noPersistence.transcript('master')).rejects.toThrow('Session persistence is not available')
  })

  it('rejects transcripts for Sessions outside the managed master and worker Sessions', async () => {
    const fake = fakePersistence({ 'user-private': [userEvent('secret')] })
    const service = new SessionViewService({ store: storeOf([]), ctx: { sessionPersistence: fake.persistence }, masterId: 'master' })
    await expect(service.transcript('user-private')).rejects.toThrow('not managed by dsh-superagent')
    expect(fake.flush).not.toHaveBeenCalled()
    expect(fake.open).not.toHaveBeenCalled()
  })

  it('reads multiple pages until an empty page', async () => {
    const events = Array.from({ length: 3 }, (_, index) => userEvent(`p${index}`))
    const reads: number[] = []
    const persistence: SessionPersistenceLike = {
      flush: async () => {},
      open: async () => ({
        read: async (offset = 0, length = 512) => {
          reads.push(offset)
          return { events: events.slice(offset, Math.min(offset + 1, offset + length)) }
        },
        [Symbol.asyncDispose]: async () => {},
      }),
    }
    const service = new SessionViewService({ store: storeOf([]), ctx: { sessionPersistence: persistence }, masterId: 'master' })
    const view = await service.transcript('master')
    expect(view.messages).toHaveLength(3)
    expect(reads).toEqual([0, 1, 2, 3])
  })
})

describe('SessionViewService open', () => {
  it('opens known Sessions directly and falls back to transcript for unlisted or archived ones', async () => {
    const byCatalog = new SessionViewService({
      store: storeOf([]),
      ctx: {},
      masterId: 'master',
      knownSessionIds: id => id === 'master' || id === 'worker-known',
    })
    await expect(byCatalog.open('master')).resolves.toEqual({ kind: 'session', sessionId: 'master' })
    await expect(byCatalog.open('worker-known')).resolves.toEqual({ kind: 'session', sessionId: 'worker-known' })
    await expect(byCatalog.open('worker-archived'))
      .resolves.toEqual({ kind: 'transcript', sessionId: 'worker-archived', reason: 'not-listed' })
    const live = new SessionViewService({
      store: storeOf([]),
      ctx: { agents: lookup({ master: { status: 'running' } }) },
      masterId: 'master',
    })
    await expect(live.open('master')).resolves.toEqual({ kind: 'session', sessionId: 'master' })
    await expect(live.open('worker-hidden'))
      .resolves.toEqual({ kind: 'transcript', sessionId: 'worker-hidden', reason: 'not-listed' })
    const resolved = new SessionViewService({
      store: storeOf([]),
      ctx: {
        sessionController: {
          resolveAgent: async id => id === 'worker-resolved'
            ? { agent: { status: 'idle' } }
            : { error: { code: 'session/not-found' } },
        },
      },
      masterId: 'master',
    })
    await expect(resolved.open('worker-resolved')).resolves.toEqual({ kind: 'session', sessionId: 'worker-resolved' })
    await expect(resolved.open('worker-missing'))
      .resolves.toEqual({ kind: 'transcript', sessionId: 'worker-missing', reason: 'not-listed' })
    await expect(resolved.open('user-private')).rejects.toThrow('not managed by dsh-superagent')
  })
})
