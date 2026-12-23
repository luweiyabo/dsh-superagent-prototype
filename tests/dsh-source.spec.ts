/** DSH SourceKind, operator identity synchronization, and settings operator block tests. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_OPERATOR_ID, projectOperatorId, withDshOperator } from '../src/app/operator.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import { key, type OutboundMessage, type Thread } from '../src/core/index.ts'
import type { Commands } from '../src/infra/commands.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { createDshKind, DshConfigSchema, dshTrigger, SOURCE } from '../src/sources/dsh.ts'
import type { ChannelSendResult, SourceKind } from '../src/sources/kind.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const NOW = '2026-02-03T04:05:06.000Z'
let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

describe('operator identity', () => {
  it('reads the settings operator and defaults to the local operator', () => {
    const settings = SettingsSchema.parse({ operatorId: 'alice', sources: { 'chat-intake': { enabled: true, config: { operatorId: 'alice' } } } })
    expect(projectOperatorId(settings)).toBe('alice')
    expect(projectOperatorId(SettingsSchema.parse({}))).toBe(DEFAULT_OPERATOR_ID)
    expect(projectOperatorId(SettingsSchema.parse({}))).toBe('local-operator')
    expect(SettingsSchema.parse({ operatorId: '  trimmed  ' }).operatorId).toBe('trimmed')
    expect(() => SettingsSchema.parse({ operatorId: '   ' })).toThrow()
    expect(() => SettingsSchema.parse({ operatorId: 'x'.repeat(201) })).toThrow()
  })

  it('adds or replaces the operator in the dsh allowlist while preserving other policy parts', () => {
    const settings = SettingsSchema.parse({
      operatorId: 'alice',
      policy: {
        rules: [{ id: 'custom', name: 'Custom', enabled: true, instruction: 'Keep this rule.' }],
        sources: {
          dsh: {
            allowed: [{ id: 'alice', name: 'Alice' }, { id: 'bob' }, { id: 'alice' }],
            admission: { session: { unlistedAddressed: 'explicit' } },
            extra: { kept: true },
          },
          manual: { allowed: [{ id: 'carol', name: 'Carol' }] },
        },
      },
    })
    const next = withDshOperator(settings, 'alice')
    expect(next.policy.rules).toEqual(settings.policy.rules)
    expect(next.policy.sources.manual).toEqual(settings.policy.sources.manual)
    expect(next.policy.sources.dsh).toMatchObject({
      allowed: [{ id: 'alice' }, { id: 'bob' }],
      admission: { session: { unlistedAddressed: 'explicit' } },
      extra: { kept: true },
    })
    expect(withDshOperator(settings, 'dave').policy.sources.dsh?.allowed)
      .toEqual([{ id: 'dave' }, { id: 'alice', name: 'Alice' }, { id: 'bob' }])
    const fresh = withDshOperator(SettingsSchema.parse({}), 'alice')
    expect(fresh.policy.sources.dsh).toEqual({ allowed: [{ id: 'alice' }], admission: {} })
    expect(fresh.operatorId).toBe('local-operator')
    expect(() => withDshOperator(settings, '   ')).toThrow()
  })
})

describe('dshTrigger', () => {
  it('builds a direct human trigger with deterministic project/session/message identity', () => {
    const input = { projectId: 'p1', sessionId: 's1', messageId: 'm1', text: 'fix bug', operatorId: 'alice', at: NOW }
    const t = dshTrigger(input)
    expect(t).toMatchObject({
      id: key('dsh', 'p1', 's1', 'm1'),
      source: 'dsh',
      human: true,
      addressed: 'direct',
      actor: { source: 'dsh', id: 'alice' },
      threads: [{ source: 'dsh', id: 's1' }],
      channel: { source: 'dsh', thread: 'dsh:s1', address: { sessionId: 's1' } },
      at: NOW,
      text: 'fix bug',
      meta: { messageId: 'm1' },
    })
    expect(t).not.toHaveProperty('thread')
    expect(t.id).toBe(dshTrigger(input).id)
    expect(t.id).toBe(dshTrigger({ ...input, text: 'changed', operatorId: 'bob', at: '2026-02-04T00:00:00.000Z' }).id)
    expect(t.id).toBe(key('dsh', 'p1', 's1', 'm1'))
    expect(t.id).not.toBe(dshTrigger({ ...input, projectId: 'p2' }).id)
    expect(t.id).not.toBe(dshTrigger({ ...input, sessionId: 's2' }).id)
    expect(t.id).not.toBe(dshTrigger({ ...input, messageId: 'm2' }).id)
    const automatic = dshTrigger({ ...input, at: undefined })
    expect(Number.isFinite(Date.parse(automatic.at))).toBe(true)
    expect(automatic.id).toBe(t.id)
    expect(() => dshTrigger({ ...input, sessionId: '' })).toThrow()
    expect(() => dshTrigger({ ...input, messageId: '' })).toThrow()
    expect(() => dshTrigger({ ...input, operatorId: '' })).toThrow()
  })
})

describe('createDshKind', () => {
  it('defines schema, scope, channel, link, and policy for the dsh source', async () => {
    const deliver = vi.fn(async (_sessionId: string, _message: OutboundMessage): Promise<ChannelSendResult> => 'sent')
    const kind: SourceKind<Record<string, never>> = createDshKind({ deliver })
    expect(SOURCE).toBe('dsh')
    expect(kind.kind).toBe('dsh')
    expect(kind.schema).toBe(DshConfigSchema)
    expect(DshConfigSchema.parse({})).toEqual({})
    expect(() => DshConfigSchema.parse({ unexpected: true })).toThrow()
    expect(kind.health).toEqual(['dsh'])
    expect(kind.fields).toEqual([])
    expect(kind.scope!({ meta: {} }, {})).toEqual({ listened: true, observed: false })
    expect(kind.policy?.schema.parse({ allowed: [{ id: 'alice' }] })).toMatchObject({ allowed: [{ id: 'alice' }] })
    expect(kind.policy?.schema.parse({})).toEqual({ allowed: [] })
    expect(kind.policy?.fields.some(field => field.key === 'allowed')).toBe(true)
    expect(kind.policy?.explicit.en).toBeTruthy()
    expect(kind.channel!.link({ sessionId: 's1' }, {})).toEqual({
      url: '',
      label: expect.objectContaining({ zh: expect.any(String), en: expect.any(String) }),
    })
    const t = dshTrigger({ projectId: 'p1', sessionId: 's1', messageId: 'm1', text: 'fix bug', operatorId: 'alice', at: NOW })
    const message: OutboundMessage = { id: 'o1', channel: t.channel!, text: 'done', kind: 'reply' }
    expect(await kind.channel!.send({} as never, message)).toBe('sent')
    expect(deliver).toHaveBeenCalledWith('s1', message)
    deliver.mockResolvedValueOnce('held')
    expect(await kind.channel!.send({} as never, message)).toBe('held')
    deliver.mockResolvedValueOnce('gone')
    expect(await kind.channel!.send({} as never, message)).toBe('gone')
  })

  it('registers with SourceRegistry and admits the allowed operator as an explicit sender', async () => {
    const deliver = vi.fn(async (): Promise<ChannelSendResult> => 'sent')
    const kind = createDshKind({ deliver })
    const settings = SettingsSchema.parse({
      operatorId: 'alice',
      sources: { dsh: { enabled: true, config: {} } },
      policy: { sources: { dsh: { allowed: [{ id: 'alice', name: 'Alice' }] } } },
      eval: { mode: 'auto' },
    })
    const sources = new SourceRegistry(() => settings)
    sources.register(kind)
    expect(sources.kind('dsh')).toBe(kind)
    expect(sources.scope({ source: 'dsh', meta: {} })).toEqual({ listened: true, observed: false })
    expect(sources.validatePolicy({ dsh: { allowed: [{ id: 'alice' }] } }))
      .toEqual({ dsh: { allowed: [{ id: 'alice' }], admission: {} } })
    expect(sources.channelAllowed({ source: 'dsh', address: { sessionId: 's1' } })).toBe(true)
    expect(sources.link({ source: 'dsh', thread: 'dsh:s1', address: { sessionId: 's1' } }, {}))
      .toEqual({ url: '', label: { zh: expect.any(String), en: expect.any(String) } })
    const t = dshTrigger({ projectId: 'p1', sessionId: 's1', messageId: 'm1', text: 'fix bug', operatorId: 'alice', at: NOW })
    const message: OutboundMessage = { id: 'r1', channel: t.channel!, text: 'ok', kind: 'reply' }
    expect(await sources.send(message, {} as Commands)).toBe('sent')
    expect(deliver).toHaveBeenCalledWith('s1', message)
    const thread: Thread = {
      key: 'dsh:s1', ref: { source: 'dsh', id: 's1' }, createdAt: NOW, subscriptions: [], correlated: [], pending: [], meta: {},
    }
    const policy = settingsPolicy(settings, sources)
    expect(policy.gate(t, thread, [])).toMatchObject({
      admissible: true, strength: 'explicit', basis: { via: 'addressed', addressed: 'direct', sender: 'Alice' },
    })
    const unlisted = dshTrigger({ projectId: 'p1', sessionId: 's1', messageId: 'm2', text: 'fix bug', operatorId: 'mallory', at: NOW })
    expect(policy.gate(unlisted, thread, [])).toMatchObject({ admissible: false })
  })
})

describe('operator settings block', () => {
  it('saves operatorId, synchronizes the dsh allowlist, audits, and rejects stale revisions', async () => {
    h = await startRuntime()
    const { settings, store, security } = h.runtime
    const initial = settings.block('operator')
    expect(initial.value).toEqual({ operatorId: 'local-operator' })
    expect(settings.view().operator).toMatchObject({ revision: initial.revision, value: { operatorId: 'local-operator' } })
    const stale = initial.revision
    const saved = await settings.save('operator', { operatorId: 'alice' }, stale, 'panel')
    expect(saved).toMatchObject({ saved: true, revision: stale + 1 })
    expect(store.settings().operatorId).toBe('alice')
    expect(store.settings().policy.sources.dsh?.allowed).toEqual([{ id: 'alice' }])
    const events = security.events({ action: 'settings.operator' })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ action: 'settings.operator', subject: 'alice', outcome: 'ok' })
    await expect(settings.save('operator', { operatorId: 'bob' }, stale, 'panel')).rejects.toThrow(SettingsConflict)
    expect(store.settings().operatorId).toBe('alice')
    expect(store.settings().policy.sources.dsh?.allowed).toEqual([{ id: 'alice' }])
    // A no-op save records no new revision and no additional audit event.
    const current = store.blockRevision('operator')
    await settings.save('operator', { operatorId: 'alice' }, current, 'panel')
    expect(store.blockRevision('operator')).toBe(current)
    expect(security.events({ action: 'settings.operator' })).toHaveLength(1)
    // Invalid operator IDs are refused before saving.
    await expect(settings.save('operator', { operatorId: '   ' }, current, 'panel')).rejects.toThrow()
    await expect(settings.save('operator', { operatorId: 'x'.repeat(201) }, current, 'panel')).rejects.toThrow()
    expect(store.settings().operatorId).toBe('alice')
    // Updates preserve other dsh allowed entries and admission rules while replacing the operator entry.
    const before = store.settings()
    store.saveSettings(SettingsSchema.parse({
      ...before,
      policy: {
        ...before.policy,
        sources: {
          ...before.policy.sources,
          dsh: {
            allowed: [{ id: 'alice', name: 'Alice' }, { id: 'bob', name: 'Bob' }, { id: 'alice' }],
            admission: { session: { unlistedAddressed: 'explicit' } },
          },
        },
      },
    }))
    await settings.save('operator', { operatorId: 'carol' }, store.blockRevision('operator'), 'panel')
    expect(store.settings().operatorId).toBe('carol')
    expect(store.settings().policy.sources.dsh).toMatchObject({
      allowed: [{ id: 'carol' }, { id: 'alice', name: 'Alice' }, { id: 'bob', name: 'Bob' }],
      admission: { session: { unlistedAddressed: 'explicit' } },
    })
  })
})
