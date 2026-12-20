import { describe, expect, it } from 'vitest'
import type { Assignment, Candidate, OutboundMessage, Thread, Ticket } from '../src/core/index.ts'
import { Engine, MemoryRepositories } from '../src/core/index.ts'
import type { KVLike } from '../src/app/notifications.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import type { Commands } from '../src/infra/commands.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import {
  MANUAL_DOMAIN_TEMPLATE, MANUAL_OUTBOUND_PREFIX, MANUAL_SOURCE, ManualConfigSchema, createManualKind, manualKind, manualTrigger,
} from '../src/sources/manual.ts'

function memoryKV(): KVLike {
  const map = new Map<string, unknown>()
  return {
    get<V = unknown>(key: string): V | undefined { return map.get(key) as V | undefined },
    set<V = unknown>(key: string, value: V): void { map.set(key, structuredClone(value)) },
    delete(key: string): void { map.delete(key) },
    keys(prefix: string): string[] { return [...map.keys()].filter(key => key.startsWith(prefix)) },
  }
}

const thread = (id = 'inbox'): Thread => ({
  key: `${MANUAL_SOURCE}:${id}`,
  ref: { source: MANUAL_SOURCE, id },
  createdAt: '2026-12-20T09:00:00.000Z',
  subscriptions: [],
  correlated: [],
  pending: [],
  meta: {},
})

describe('manual SourceKind', () => {
  it('defines schema, fields, health, scope, find, and a non-code domain template', () => {
    expect(MANUAL_DOMAIN_TEMPLATE).toMatchObject({
      id: 'manual',
      sourceKind: 'manual',
      name: { zh: '手动任务入口', en: 'Manual task entry' },
      defaultDomain: 'general',
    })
    expect(ManualConfigSchema.parse({})).toEqual({ domain: 'general', labels: [] })
    expect(ManualConfigSchema.parse({ title: 'Ops', domain: 'ecommerce', labels: ['orders'] }))
      .toEqual({ title: 'Ops', domain: 'ecommerce', labels: ['orders'] })
    expect(() => ManualConfigSchema.parse({ allowed: [] })).toThrow()
    expect(manualKind.kind).toBe('manual')
    expect(manualKind.health).toEqual(['manual'])
    expect(manualKind.fields.map(field => field.key)).toEqual(['title', 'domain'])
    expect(manualKind.scope!({ meta: {} }, ManualConfigSchema.parse({}))).toEqual({ listened: true, observed: false })
    expect(manualKind.scope!({ meta: { workspace: 'ops' } }, ManualConfigSchema.parse({}))).toEqual({ listened: true, observed: false })
    expect(manualKind.find!('manual:orders')).toEqual({ threads: ['manual:orders'], terms: [] })
    expect(manualKind.find!('orders')).toEqual({ threads: ['manual:orders'], terms: [] })
    expect(manualKind.find!('see manual:orders and manual:refunds')).toEqual({ threads: ['manual:orders', 'manual:refunds'], terms: [] })
    expect(manualKind.find!('two words')).toEqual({ threads: [], terms: [] })
  })

  it('validates the allowed policy list and documents that allowed operators make explicit requests', () => {
    const settings = SettingsSchema.parse({
      sources: { manual: { enabled: true, config: { domain: 'ops' } } },
      policy: { sources: { manual: { allowed: [{ id: 'alice', name: 'Alice' }] } } },
    })
    const sources = new SourceRegistry(() => settings)
    sources.register(manualKind)
    expect(sources.validatePolicy({ manual: { allowed: [{ id: 'alice' }] } }))
      .toEqual({ manual: { allowed: [{ id: 'alice' }], admission: {} } })
    expect(() => sources.validatePolicy({ manual: { allowed: [{ id: '' }] } })).toThrow()
    expect(() => sources.validatePolicy({ manual: { allowed: [{ id: 'alice' }, { id: 'alice' }] } })).toThrow('Duplicate allowed IDs')
    expect(sources.policyPart('manual')).toEqual({ allowed: [{ id: 'alice', name: 'Alice' }], admission: {} })
    expect(sources.instance('manual')).toMatchObject({ enabled: true, config: { domain: 'ops', labels: [] } })
    expect(manualKind.policy!.fields[0]!.key).toBe('allowed')
    expect(manualKind.policy!.explicit.en).toContain('allowed list')
    expect(manualKind.policy!.explicit.en).toContain('explicit')
  })

  it('stores outbound messages in KV under the manual prefix and links to the manual channel', async () => {
    const kv = memoryKV()
    const kind = createManualKind({ kv })
    const message: OutboundMessage = {
      id: 'm1',
      channel: { source: 'manual', thread: 'manual:orders', address: { thread: 'orders' } },
      text: 'Done',
      kind: 'reply',
    }
    const host = { commands: {} as Commands }
    await expect(kind.channel!.send(host, message)).resolves.toBe('sent')
    expect(kv.get(`${MANUAL_OUTBOUND_PREFIX}m1`)).toEqual(message)
    // Sending the same ID again is idempotent and keeps the first message.
    await expect(kind.channel!.send(host, { ...message, text: 'Changed' })).resolves.toBe('sent')
    expect(kv.get(`${MANUAL_OUTBOUND_PREFIX}m1`)).toEqual(message)
    expect(kind.channel!.link(message.channel.address, {})).toEqual({ url: '', label: { zh: 'Manual', en: 'Manual' } })
    const plain = createManualKind()
    await expect(plain.channel!.send(host, { ...message, id: 'm2' })).resolves.toBe('sent')
  })
})

describe('manualTrigger', () => {
  it('builds a deterministic human direct Trigger and preserves text', () => {
    const input = {
      workspace: 'ops',
      thread: 'orders',
      text: '  Restock item #1  ',
      actorId: 'alice',
      at: '2026-12-20T10:00:00.000Z',
    }
    const trigger = manualTrigger(input)
    expect(trigger).toMatchObject({
      source: 'manual',
      human: true,
      addressed: 'direct',
      actor: { source: 'manual', id: 'alice' },
      threads: [{ source: 'manual', id: 'orders' }],
      at: '2026-12-20T10:00:00.000Z',
      text: '  Restock item #1  ',
      channel: { source: 'manual', thread: 'manual:orders', address: { thread: 'orders', workspace: 'ops' } },
      meta: { workspace: 'ops' },
    })
    expect(manualTrigger(input).id).toBe(trigger.id)
    expect(manualTrigger({ ...input, text: 'Restock item #2' }).id).not.toBe(trigger.id)
    expect(manualTrigger({ ...input, at: '2026-12-20T10:00:01.000Z' }).id).not.toBe(trigger.id)
    expect(manualTrigger({ workspace: 'ops', text: 'x', actorId: 'alice', at: input.at }).threads)
      .toEqual([{ source: 'manual', id: 'ops' }])
    expect(manualTrigger({ text: 'x', actorId: 'alice', at: input.at }).threads)
      .toEqual([{ source: 'manual', id: 'inbox' }])
    expect(manualTrigger({ ...input, url: 'https://example.test/task/1', meta: { priority: 'high' } }))
      .toMatchObject({ url: 'https://example.test/task/1', meta: { priority: 'high', workspace: 'ops' } })
    // Separate submissions without an explicit timestamp remain distinct while explicit timestamps stay deterministic.
    const first = manualTrigger({ text: 'same', actorId: 'alice' })
    const second = manualTrigger({ text: 'same', actorId: 'alice' })
    expect(second.id).not.toBe(first.id)
    expect(manualTrigger({ text: 'same', actorId: 'alice', at: input.at }).id)
      .toBe(manualTrigger({ text: 'same', actorId: 'alice', at: input.at }).id)
  })

  it('passes the Policy gate as explicit for allowed operators and rejects unlisted ones', () => {
    const settings = SettingsSchema.parse({
      eval: { mode: 'auto' },
      sources: { manual: { enabled: true, config: { domain: 'ops' } } },
      policy: { sources: { manual: { allowed: [{ id: 'alice', name: 'Alice' }] } } },
    })
    const sources = new SourceRegistry(() => settings)
    sources.register(manualKind)
    const policy = settingsPolicy(settings, sources)
    const allowed = manualTrigger({ workspace: 'ops', thread: 'orders', text: '请处理退款', actorId: 'alice', at: '2026-12-20T10:00:00.000Z' })
    expect(sources.scope(allowed)).toEqual({ listened: true, observed: false })
    expect(policy.gate(allowed, thread('orders'), [])).toMatchObject({
      admissible: true,
      strength: 'explicit',
      basis: { via: 'addressed', source: 'manual', sender: 'Alice', addressed: 'direct', scope: { workspace: 'ops' } },
    })
    const stranger = manualTrigger({ thread: 'orders', text: '请处理退款', actorId: 'bob', at: '2026-12-20T10:00:00.000Z' })
    expect(policy.gate(stranger, thread('orders'), [])).toEqual({ admissible: false, reason: 'not_a_member' })
  })
})

describe('manual Source Engine integration', () => {
  it('turns a manual Trigger into a Ticket, acknowledgement, ready report, and result reply without GitHub', () => {
    const settings = SettingsSchema.parse({
      eval: { mode: 'auto' },
      sources: { manual: { enabled: true, config: { domain: 'ops' } } },
      policy: { sources: { manual: { allowed: [{ id: 'alice' }] } } },
    })
    const sources = new SourceRegistry(() => settings)
    sources.register(createManualKind())
    const policy = settingsPolicy(settings, sources)
    const repo = new MemoryRepositories()
    const requests: Candidate[] = []
    const outbox: OutboundMessage[] = []
    const launches: [Ticket, Assignment][] = []
    const engine = new Engine({
      repo,
      scope: sources,
      policy: () => policy,
      assessor: { request: candidate => { requests.push(candidate) } },
      executor: {
        start: (ticket, assignment) => { launches.push([ticket, assignment]) },
        deliver: () => {},
        stop: () => {},
      },
      outbox: {
        send: message => { if (!outbox.some(item => item.id === message.id)) outbox.push(message) },
        status: id => outbox.some(item => item.id === id) ? 'pending' : undefined,
        withdraw: () => {},
      },
      now: () => '2026-12-20T10:00:00.000Z',
    })
    const trigger = manualTrigger({
      workspace: 'ops',
      thread: 'orders',
      text: '审核退款申请',
      actorId: 'alice',
      at: '2026-12-20T09:59:00.000Z',
    })
    expect(engine.receive(trigger)).toBe('stored')
    expect(engine.receive(trigger)).toBe('duplicate')
    engine.evaluateDue()
    expect(requests).toHaveLength(1)
    const candidate = requests[0]!
    expect(candidate.thread.key).toBe('manual:orders')
    expect(candidate.strength).toBe('explicit')
    expect(candidate.triggers.map(item => item.id)).toEqual([trigger.id])
    const decision = engine.decide(trigger.id, {
      kind: 'accept',
      title: '处理退款',
      scope: 'ops',
      reason: 'requested',
      acknowledgement: '已受理',
      evalId: candidate.evalId,
    })
    expect(decision).toMatchObject({ kind: 'accept', strength: 'explicit' })
    const ticket = repo.tickets.get(decision.ticketId!)!
    expect(ticket).toMatchObject({
      title: '处理退款',
      channels: [trigger.channel],
      origin: { triggerId: trigger.id, triggerIds: [trigger.id] },
      mandate: { strength: 'explicit', basis: { via: 'addressed', source: 'manual', addressed: 'direct' } },
    })
    expect(repo.threads.get('manual:orders')?.subscriptions).toEqual([ticket.id])
    expect(outbox).toContainEqual(expect.objectContaining({
      kind: 'acknowledgement',
      channel: trigger.channel,
      text: '已受理',
      ticketId: ticket.id,
    }))
    expect(launches).toHaveLength(1)
    engine.assignmentStarted(ticket.id, launches[0]![1].id)
    const ended = engine.report(ticket.id, { state: 'ready', summary: '退款已处理' })
    expect(ended.ended).toMatchObject({ outcome: 'completed' })
    const reply = engine.reply({ purpose: 'result', ticketId: ticket.id, text: '退款已处理' })
    expect(reply.status).toBe('pending')
    expect(outbox.at(-1)).toMatchObject({
      kind: 'reply',
      channel: trigger.channel,
      text: '退款已处理',
      ticketId: ticket.id,
    })
  })
})
