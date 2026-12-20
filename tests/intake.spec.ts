import { describe, expect, it, vi } from 'vitest'
import { ChatIntake, type IntakeTrigger } from '../src/app/intake.ts'
import type { ContextKV } from '../src/app/context-governance.ts'
import type { OutboundMessage, Thread, Trigger } from '../src/core/index.ts'
import type { Commands } from '../src/infra/commands.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { chatIntakeKind, chatIntakeThreadKey, chatIntakeTrigger, ChatIntakeConfigSchema, createChatIntakeKind, SOURCE }
  from '../src/sources/chat-intake.ts'
import { SourceRegistry } from '../src/sources/registry.ts'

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

const NOW = '2026-02-03T04:05:06.000Z'

describe('ChatIntake sessions', () => {
  it('clarifies, proposes, confirms once, and returns duplicate on repeat confirmation', () => {
    const kv = new MemoryKV()
    const submit = vi.fn((_trigger: Trigger) => 'stored')
    const intake = new ChatIntake({ kv, operatorId: 'alice', submit, now: () => NOW })
    const session = intake.message('s1', 'Please fix a typo')
    expect(session).toMatchObject({
      id: 's1',
      operatorId: 'alice',
      state: 'clarifying',
      messages: [{ role: 'user', text: 'Please fix a typo', at: NOW }],
      createdAt: NOW,
      updatedAt: NOW,
    })
    const proposal = intake.propose('s1', { title: 'Fix typo', summary: 'Correct README typo', scope: 'README.md' })
    expect(proposal).toMatchObject({ title: 'Fix typo', summary: 'Correct README typo', scope: 'README.md', createdAt: NOW })
    expect(proposal.token).toMatch(/^[0-9a-f]+$/)
    expect(intake.propose('s1', { title: 'Fix typo', summary: 'Correct README typo', scope: 'README.md' }).token).toBe(proposal.token)
    expect(intake.propose('s1', { title: 'Different', summary: 'Something else' }).token).not.toBe(proposal.token)
    const finalProposal = intake.propose('s1', { title: 'Fix typo', summary: 'Correct README typo', scope: 'README.md' })
    expect(finalProposal.token).toBe(proposal.token)
    expect(intake.get('s1')?.state).toBe('proposed')

    const result = intake.confirm('s1', finalProposal.token)
    expect(result.status).toBe('created')
    expect(submit).toHaveBeenCalledTimes(1)
    const trigger = submit.mock.calls[0]![0] as IntakeTrigger
    expect(trigger).toMatchObject({
      source: 'chat-intake',
      actor: { source: 'chat-intake', id: 'alice' },
      human: true,
      addressed: 'direct',
      thread: { source: 'chat-intake', id: 's1' },
      threads: [{ source: 'chat-intake', id: 's1' }],
      at: NOW,
      text: 'Fix typo\n\nCorrect README typo',
      meta: {
        sessionId: 's1',
        proposalToken: finalProposal.token,
        operatorId: 'alice',
        title: 'Fix typo',
        summary: 'Correct README typo',
        scope: 'README.md',
        kind: 'chat-intake',
      },
    })
    expect(trigger.id).toBe(chatIntakeTrigger({
      sessionId: 's1',
      proposalToken: finalProposal.token,
      title: 'Fix typo',
      summary: 'Correct README typo',
      operatorId: 'alice',
      scope: 'README.md',
      at: NOW,
    }).id)
    expect(result.triggerId).toBe(trigger.id)
    const created = intake.get('s1')!
    expect(created.state).toBe('created')
    expect(created.triggerId).toBe(result.triggerId)
    expect(created.receiptId).toBe(result.receiptId)
    expect(created.proposal?.token).toBe(finalProposal.token)
    expect(intake.history('s1')).toHaveLength(1)
    const receipts = intake.receipts()
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({
      id: result.receiptId,
      sessionId: 's1',
      operatorId: 'alice',
      status: 'created',
      submitResult: 'stored',
      triggerId: trigger.id,
    })
    expect(receipts[0]!.trigger).toEqual(trigger)
    expect(intake.receipt(result.receiptId)).toEqual(receipts[0])

    // Repeated confirmation is idempotent and does not submit again.
    expect(intake.confirm('s1', finalProposal.token)).toEqual({
      status: 'duplicate',
      triggerId: result.triggerId,
      receiptId: result.receiptId,
    })
    expect(submit).toHaveBeenCalledTimes(1)
    expect(() => intake.confirm('s1', 'wrong-token')).toThrow('Invalid intake confirmation token')
    expect(() => intake.message('s1', 'more')).toThrow('already created')
    expect(() => intake.propose('s1', { title: 'x', summary: 'y' })).toThrow('already created')
  })

  it('rejects invalid tokens, clears proposals on reject, and requires proposals for confirmation', () => {
    const kv = new MemoryKV()
    const submit = vi.fn((_trigger: Trigger) => 'stored')
    const intake = new ChatIntake({ kv, operatorId: 'alice', submit, now: () => NOW })
    expect(() => intake.confirm('missing', 'token')).toThrow('Unknown intake session')
    intake.message('s1', 'hello')
    expect(() => intake.confirm('s1', 'token')).toThrow('no proposal')
    const proposal = intake.propose('s1', { title: 'Title', summary: 'Summary' })
    expect(() => intake.confirm('s1', 'bad-token')).toThrow('Invalid intake confirmation token')
    expect(submit).not.toHaveBeenCalled()
    expect(intake.get('s1')?.state).toBe('proposed')
    const clarified = intake.message('s1', 'one more detail')
    expect(clarified.state).toBe('clarifying')
    expect(clarified.proposal).toBeUndefined()
    expect(intake.history('s1')).toHaveLength(2)
    const next = intake.propose('s1', { title: 'Title', summary: 'Summary' })
    const rejected = intake.reject('s1', 'needs more detail')
    expect(rejected.state).toBe('clarifying')
    expect(rejected.proposal).toBeUndefined()
    expect(rejected.rejection).toEqual({ reason: 'needs more detail', at: NOW })
    expect(() => intake.confirm('s1', next.token)).toThrow('no proposal')
    expect(() => intake.propose('s1', { title: ' ', summary: 'Summary' })).toThrow('title')
    expect(() => intake.propose('s1', { title: 'Title', summary: ' ' })).toThrow('summary')
    expect(() => intake.reject('missing', 'x')).toThrow('Unknown intake session')
    expect(() => intake.message('s1', '  ')).toThrow('text')
  })

  it('handles filtered and duplicate submit results without marking filtered sessions created', () => {
    const kv = new MemoryKV()
    const submit = vi.fn((_trigger: Trigger) => 'filtered')
    const intake = new ChatIntake({ kv, operatorId: 'alice', submit, now: () => NOW })
    intake.message('s1', 'request')
    const proposal = intake.propose('s1', { title: 'Title', summary: 'Summary' })
    const filtered = intake.confirm('s1', proposal.token)
    expect(filtered.status).toBe('filtered')
    expect(submit).toHaveBeenCalledTimes(1)
    expect(intake.get('s1')?.state).toBe('proposed')
    expect(intake.get('s1')?.triggerId).toBeUndefined()
    expect(intake.receipts()).toMatchObject([{ id: filtered.receiptId, status: 'filtered', submitResult: 'filtered' }])
    submit.mockReturnValueOnce('stored')
    const created = intake.confirm('s1', proposal.token)
    expect(created.status).toBe('created')
    expect(submit).toHaveBeenCalledTimes(2)
    expect(intake.get('s1')?.state).toBe('created')
    expect(intake.receipts()).toMatchObject([{ id: created.receiptId, status: 'created', submitResult: 'stored' }])
    expect(intake.confirm('s1', proposal.token)).toEqual({
      status: 'duplicate',
      triggerId: created.triggerId,
      receiptId: created.receiptId,
    })
    expect(submit).toHaveBeenCalledTimes(2)

    const duplicateKV = new MemoryKV()
    const duplicateSubmit = vi.fn((_trigger: Trigger) => 'duplicate')
    const second = new ChatIntake({ kv: duplicateKV, operatorId: 'alice', submit: duplicateSubmit, now: () => NOW })
    second.message('s2', 'request')
    const secondProposal = second.propose('s2', { title: 'Title 2', summary: 'Summary 2' })
    const duplicate = second.confirm('s2', secondProposal.token)
    expect(duplicate.status).toBe('duplicate')
    expect(second.get('s2')?.state).toBe('created')
    expect(second.get('s2')?.triggerId).toBe(duplicate.triggerId)
    expect(second.receipts()).toMatchObject([{ id: duplicate.receiptId, status: 'duplicate', submitResult: 'duplicate' }])
    expect(second.confirm('s2', secondProposal.token)).toEqual({
      status: 'duplicate',
      triggerId: duplicate.triggerId,
      receiptId: duplicate.receiptId,
    })
    expect(duplicateSubmit).toHaveBeenCalledTimes(1)
  })

  it('persists sessions and receipts across instances and creates sessions with idFactory', () => {
    const kv = new MemoryKV()
    let sequence = 0
    const intake = new ChatIntake({
      kv,
      operatorId: 'alice',
      submit: () => 'stored',
      now: () => NOW,
      idFactory: () => `session-${++sequence}`,
    })
    const created = intake.createSession()
    expect(created.id).toBe('session-1')
    expect(created.state).toBe('clarifying')
    expect(() => intake.createSession()).not.toThrow()
    intake.message(created.id, 'hello')
    const proposal = intake.propose(created.id, { title: 'Title', summary: 'Summary' })
    expect(kv.keys('intake:').length).toBeGreaterThan(0)
    expect(kv.keys('intake:').every(key => key.startsWith('intake:'))).toBe(true)
    const submit = vi.fn((_trigger: Trigger) => 'stored')
    const reopened = new ChatIntake({ kv, operatorId: 'alice', submit, now: () => NOW })
    expect(reopened.get(created.id)).toMatchObject({
      state: 'proposed',
      messages: [{ role: 'user', text: 'hello' }],
      proposal: { token: proposal.token },
    })
    expect(reopened.sessions()).toHaveLength(2)
    const result = reopened.confirm(created.id, proposal.token)
    expect(result.status).toBe('created')
    expect(reopened.receipts()).toHaveLength(1)
    const third = new ChatIntake({ kv, operatorId: 'alice', submit, now: () => NOW })
    expect(third.get(created.id)?.state).toBe('created')
    expect(third.receipts()[0]?.id).toBe(result.receiptId)
    expect(third.confirm(created.id, proposal.token).status).toBe('duplicate')
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it('fixes the operator identity at construction and isolates sessions from other operators', () => {
    const kv = new MemoryKV()
    const submit = vi.fn((_trigger: Trigger) => 'stored')
    const intake = new ChatIntake({ kv, operatorId: 'alice', submit, now: () => NOW })
    intake.message('s1', 'hello')
    const proposal = intake.propose('s1', { title: 'Title', summary: 'Summary' })
    expect(intake.get('s1')?.operatorId).toBe('alice')
    const other = new ChatIntake({ kv, operatorId: 'mallory', submit, now: () => NOW })
    expect(other.sessions()).toEqual([])
    expect(() => other.message('s1', 'hijack')).toThrow('another operator')
    expect(() => other.propose('s1', { title: 'X', summary: 'Y' })).toThrow('another operator')
    expect(() => other.confirm('s1', proposal.token)).toThrow('another operator')
    expect(() => other.reject('s1', 'x')).toThrow('another operator')
    expect(submit).not.toHaveBeenCalled()
    expect(() => new ChatIntake({ kv, operatorId: '  ', submit })).toThrow('operatorId')
    const result = intake.confirm('s1', proposal.token)
    expect(result.status).toBe('created')
    const trigger = submit.mock.calls[0]![0] as IntakeTrigger
    expect(trigger.actor).toEqual({ source: 'chat-intake', id: 'alice' })
    expect(trigger.meta.operatorId).toBe('alice')
    expect(intake.receipts()[0]?.operatorId).toBe('alice')
    expect(other.receipts()).toEqual([])
  })
})

describe('chat-intake source kind', () => {
  it('defines schema, fields, scope, policy, channel, and deterministic triggers', async () => {
    expect(ChatIntakeConfigSchema.parse({})).toEqual({ operatorId: 'local-operator' })
    expect(ChatIntakeConfigSchema.parse({ operatorId: 'alice' })).toEqual({ operatorId: 'alice' })
    expect(() => ChatIntakeConfigSchema.parse({ operatorId: '' })).toThrow()
    expect(chatIntakeKind.kind).toBe('chat-intake')
    expect(chatIntakeKind.health).toEqual(['chat-intake'])
    expect(chatIntakeKind.fields).toContainEqual(expect.objectContaining({ key: 'operatorId', type: 'text' }))
    expect(chatIntakeKind.scope!({ meta: {} }, { operatorId: 'alice' })).toEqual({ listened: true, observed: false })
    expect(chatIntakeKind.policy!.schema.parse({})).toEqual({ allowed: [] })
    expect(chatIntakeKind.policy!.schema.parse({ allowed: [{ id: 'alice', name: 'Alice' }] }))
      .toEqual({ allowed: [{ id: 'alice', name: 'Alice' }] })
    expect(chatIntakeKind.policy!.explicit.zh).toContain('确认')
    expect(chatIntakeKind.policy!.explicit.en).toContain('confirms')
    expect(chatIntakeKind.channel!.link({}, {})).toEqual({ url: '', label: { zh: 'Chat Intake', en: 'Chat Intake' } })
    const outbound: OutboundMessage = {
      id: 'm1',
      channel: { source: SOURCE, thread: 'chat-intake:s1', address: {} },
      text: 'hi',
      kind: 'reply',
    }
    expect(await chatIntakeKind.channel!.send({} as never, outbound)).toBe('sent')

    const store = new MemoryKV()
    const kind = createChatIntakeKind(store)
    const message: OutboundMessage = {
      id: 'out-1',
      channel: { source: SOURCE, thread: 'chat-intake:s1', address: { sessionId: 's1' } },
      text: 'reply',
      kind: 'reply',
    }
    expect(await kind.channel!.send({} as never, message)).toBe('sent')
    expect(store.get<OutboundMessage>('intake-outbox:out-1')).toEqual(message)
    expect(await kind.channel!.send({} as never, { ...message, text: 'changed' })).toBe('sent')
    expect(store.get<OutboundMessage>('intake-outbox:out-1')).toEqual(message)

    const input = {
      sessionId: 's1',
      proposalToken: 'token',
      title: 'Title',
      summary: 'Summary',
      operatorId: 'alice',
      at: NOW,
      scope: 'scope',
    }
    const trigger = chatIntakeTrigger(input)
    expect(trigger).toEqual({
      id: trigger.id,
      source: 'chat-intake',
      thread: { source: 'chat-intake', id: 's1' },
      threads: [{ source: 'chat-intake', id: 's1' }],
      actor: { source: 'chat-intake', id: 'alice' },
      human: true,
      addressed: 'direct',
      at: NOW,
      text: 'Title\n\nSummary',
      channel: { source: SOURCE, thread: 'chat-intake:s1', address: { sessionId: 's1' } },
      meta: {
        sessionId: 's1',
        proposalToken: 'token',
        operatorId: 'alice',
        title: 'Title',
        summary: 'Summary',
        kind: 'chat-intake',
        scope: 'scope',
      },
    })
    expect(chatIntakeTrigger(input).id).toBe(trigger.id)
    expect(chatIntakeTrigger({ ...input, proposalToken: 'other' }).id).not.toBe(trigger.id)
    expect(chatIntakeTrigger({ ...input, sessionId: 's2' }).id).not.toBe(trigger.id)
    expect(chatIntakeThreadKey('s1')).toBe('chat-intake:s1')
    expect(() => chatIntakeTrigger({ ...input, sessionId: '' })).toThrow('session ID')
    expect(() => chatIntakeTrigger({ ...input, proposalToken: '' })).toThrow('proposal token')
    expect(() => chatIntakeTrigger({ ...input, operatorId: '' })).toThrow('operator ID')
  })

  it('registers with SourceRegistry and gates confirmed triggers as explicit human requests', async () => {
    const settings = SettingsSchema.parse({
      sources: { 'chat-intake': { enabled: true, config: { operatorId: 'alice' } } },
      policy: { sources: { 'chat-intake': { allowed: [{ id: 'alice', name: 'Alice' }] } } },
      eval: { mode: 'auto' },
    })
    const sources = new SourceRegistry(() => settings)
    sources.register(chatIntakeKind)
    expect(sources.kind('chat-intake')).toBe(chatIntakeKind)
    expect(sources.scope({ source: 'chat-intake', meta: {} })).toEqual({ listened: true, observed: false })
    expect(sources.validatePolicy({ 'chat-intake': { allowed: [{ id: 'alice' }] } }))
      .toEqual({ 'chat-intake': { allowed: [{ id: 'alice' }], admission: {} } })
    expect(sources.channelAllowed({ source: 'chat-intake', address: {} })).toBe(true)
    expect(sources.link({ source: 'chat-intake', thread: 'chat-intake:s1', address: {} }, {}))
      .toEqual({ url: '', label: { zh: 'Chat Intake', en: 'Chat Intake' } })
    const message: OutboundMessage = {
      id: 'r1',
      channel: { source: 'chat-intake', thread: 'chat-intake:s1', address: {} },
      text: 'ok',
      kind: 'reply',
    }
    expect(await sources.send(message, {} as Commands)).toBe('sent')

    const trigger = chatIntakeTrigger({
      sessionId: 's1',
      proposalToken: 'token',
      title: 'Title',
      summary: 'Summary',
      operatorId: 'alice',
      at: NOW,
    })
    const thread: Thread = {
      key: 'chat-intake:s1',
      ref: { source: 'chat-intake', id: 's1' },
      createdAt: NOW,
      subscriptions: [],
      correlated: [],
      pending: [],
      meta: {},
    }
    const policy = settingsPolicy(settings, sources)
    expect(policy.gate(trigger, thread, [])).toMatchObject({
      admissible: true,
      strength: 'explicit',
      basis: { via: 'addressed', addressed: 'direct', sender: 'Alice' },
    })
    const unlisted = chatIntakeTrigger({
      sessionId: 's1',
      proposalToken: 'token',
      title: 'Title',
      summary: 'Summary',
      operatorId: 'mallory',
      at: NOW,
    })
    expect(policy.gate(unlisted, thread, [])).toMatchObject({ admissible: false })
  })
})
