/** DSH project chat entry, lease-fenced brain, automatic fallback, held replies, and project main Session reopening. */
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { realpathSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import { ContextGovernor, type ContextKV } from '../src/app/context-governance.ts'
import { PROJECT_PRESET } from '../src/app/dsh-sessions.ts'
import { projectOfSession, roleOfSession } from '../src/app/session-ids.ts'
import { ROUTER_PRESET } from '../src/app/sessions.ts'
import { KV } from '../src/kv.ts'
import { startHostRuntime, type HostRuntimeHost } from './fixtures/host.ts'

const NOW = '2026-02-03T04:05:06.000Z'

function manual(id: string, text = 'background'): Trigger {
  return { id, source: 'manual', threads: [{ source: 'manual', id }], actor: { source: 'manual', id: 'alice' },
    human: true, addressed: 'direct', at: NOW, text, meta: {} }
}

function allowManual(cell: { store: { settings(): any; saveSettings(value: any): unknown } }): void {
  const settings = cell.store.settings()
  cell.store.saveSettings({ ...settings, policy: { ...settings.policy,
    sources: { ...settings.policy.sources, manual: { allowed: [{ id: 'alice' }], admission: {} } } } })
}

let h: HostRuntimeHost | undefined
afterEach(async () => {
  try { await h?.stop() } finally { h = undefined; vi.restoreAllMocks() }
})

describe('DSH project chat entry', () => {
  it('ensures a visible project primary Session, creates an idempotent request trigger, archives to fallback and stores triggers', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha') })
    const cell = await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    expect(host.sessionHeaders.get(primary.sessionId)).toMatchObject({ cwd: project.rootPath, agentPreset: PROJECT_PRESET })
    expect(host.workspaceSessions.get(realpathSync(project.rootPath!))).toContain(primary.sessionId)
    await host.userMessage(primary.sessionId, 'm1', '请修复这个 bug')
    const result = await host.runTool(primary.sessionId, 'orchestrator_request', {})
    expect(result).toMatchObject({ trigger_id: expect.any(String), card: expect.any(Object) })
    const trigger = cell.store.triggers.get((result as { trigger_id: string }).trigger_id)!
    expect(trigger).toMatchObject({ source: 'dsh', human: true, addressed: 'direct', actor: { source: 'dsh', id: 'local-operator' } })
    const again = await host.runTool(primary.sessionId, 'orchestrator_request', {})
    expect(again.trigger_id).toBe(trigger.id)
    await host.archiveSession(primary.sessionId)
    host.receiveInCell(project.id, manual('manual-background'))
    const fallback = await host.host.ensureFallback(project.id)
    expect(host.host.cell(project.id)!.masterId).toBe(fallback)
    expect(host.host.cell(project.id)!.store.triggers.get('manual-background')).toBeTruthy()
  })

  it('switches automatically to the headless fallback when a trigger arrives after the primary was archived', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Auto', rootPath: host.dir('auto') })
    const cell = await host.host.ensureCell(project.id)
    allowManual(cell)
    const primary = await host.host.ensurePrimarySession(project.id)
    await host.archiveSession(primary.sessionId)
    host.receiveInCell(project.id, manual('auto-bg'))
    await cell.idle()
    const fallback = cell.masterId
    expect(fallback).not.toBe(primary.sessionId)
    const lease = host.host.projectSessions.lease(project.id)
    expect(lease).toMatchObject({ activeSessionId: fallback, role: 'fallback', logicalMasterId: cell.logicalMasterId })
    expect(host.host.projectSessions.lease(project.id)?.leaseToken).toBeTruthy()
    expect(cell.store.triggers.get('auto-bg')).toBeTruthy()
    expect(cell.contextGovernor.session()).toMatchObject({ logicalMasterId: cell.logicalMasterId, physicalSessionId: fallback })
    expect(host.deliveries.mock.calls.some(([delivery]) => delivery.sessionId === fallback && delivery.text.includes('auto-bg'))).toBe(true)
  })

  it('reopens the primary from a checkpoint, moves the lease back, archives the old fallback, and seeds restoration context', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Reopen', rootPath: host.dir('reopen') })
    const cell = await host.host.ensureCell(project.id)
    allowManual(cell)
    const primary = await host.host.ensurePrimarySession(project.id)
    await host.userMessage(primary.sessionId, 'm1', '请修复这个 bug')
    await host.runTool(primary.sessionId, 'orchestrator_request', {})
    await host.archiveSession(primary.sessionId)
    const fallback = await host.host.ensureFallback(project.id)
    expect(cell.masterId).toBe(fallback)
    expect(cell.contextGovernor.checkpoints().length).toBeGreaterThan(0)
    const logical = cell.logicalMasterId
    const reopened = await host.host.ensurePrimarySession(project.id)
    expect(reopened).toEqual({ sessionId: primary.sessionId, created: false })
    expect(cell.masterId).toBe(primary.sessionId)
    expect(cell.logicalMasterId).toBe(logical)
    expect(host.host.projectSessions.lease(project.id)).toMatchObject({ activeSessionId: primary.sessionId, role: 'primary' })
    expect(cell.contextGovernor.checkpoints().length).toBeGreaterThan(0)
    expect(host.workspaceRegistry.archivedSessionIds).toContain(fallback)
    const restored = host.deliveries.mock.calls.map(([delivery]) => delivery).filter(delivery => delivery.sessionId === primary.sessionId)
    expect(restored.some(delivery => delivery.text.includes('router_context_restored'))).toBe(true)
  })

  it('rejects a stale old-brain tool call during handoff without recording a duplicate decision', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Lease', rootPath: host.dir('lease') })
    const cell = await host.host.ensureCell(project.id)
    allowManual(cell)
    const primary = await host.host.ensurePrimarySession(project.id)
    host.receiveInCell(project.id, manual('stale-1', 'work'))
    await cell.idle()
    const agent = host.agents.get(primary.sessionId)!
    agent.status = 'running'
    const handoff = host.host.ensureFallback(project.id)
    const stale = host.runTool(primary.sessionId, 'orchestrator_route', {
      decisions: [{ kind: 'ignore', trigger_id: 'stale-1', reason: 'old brain' }],
    })
    await expect(stale).rejects.toThrow(/stale|not the active brain/i)
    const fallback = await handoff
    expect(cell.masterId).toBe(fallback)
    expect(cell.store.triggers.disposition('stale-1')?.decisionId).toBeUndefined()
    expect(cell.store.decisions.byThread('manual:stale-1')).toEqual([])
    const decided = await host.runTool(fallback, 'orchestrator_route', {
      decisions: [{ kind: 'ignore', trigger_id: 'stale-1', reason: 'new brain' }],
    }) as { results: { decision?: string }[] }
    expect(decided.results[0]).toMatchObject({ decision: 'ignore' })
    expect(cell.store.decisions.byThread('manual:stale-1')).toHaveLength(1)
    await expect(host.runTool(primary.sessionId, 'orchestrator_route', {
      decisions: [{ kind: 'ignore', trigger_id: 'stale-1', reason: 'stale again' }],
    })).rejects.toThrow(/stale|not the active brain/i)
  })

  it('binds extra project chat Sessions as entry Sessions with only request/read/status tools', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Entry', rootPath: host.dir('entry') })
    const cell = await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    await host.controller.create({ sessionId: 'session-entry-1', cwd: project.rootPath, agentPreset: PROJECT_PRESET })
    await host.emitAgentCreated('session-entry-1')
    await vi.waitFor(() => expect(host.tools.get('session-entry-1')?.has('orchestrator_request')).toBe(true))
    expect(host.tools.get('session-entry-1')?.has('orchestrator_route')).not.toBe(true)
    expect(cell.sessions.sessionRole('session-entry-1')).toBe('entry')
    expect(host.host.projectSessions.bindSession('session-entry-1', project.rootPath!)).toEqual({
      projectId: project.id, sessionId: 'session-entry-1', role: 'entry',
    })
    await expect(host.host.ensurePrimarySession(project.id)).resolves.toMatchObject({ sessionId: primary.sessionId })
    expect(host.tools.get('session-entry-1')?.has('orchestrator_eval_read')).not.toBe(true)
    await expect(host.runTool('session-entry-1', 'orchestrator_route', { decisions: [] })).rejects.toThrow(/not registered/i)
    await host.userMessage('session-entry-1', 'e1', '请查看状态')
    const result = await host.runTool('session-entry-1', 'orchestrator_request', {}) as { trigger_id: string }
    expect(cell.store.triggers.get(result.trigger_id)).toMatchObject({ source: 'dsh', actor: { source: 'dsh', id: 'local-operator' },
      meta: { messageId: 'e1' } })
  })

  it('leaves a standard-preset DSH Session in the project root untouched', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Standard', rootPath: host.dir('standard') })
    const cell = await host.host.ensureCell(project.id)
    await host.host.ensurePrimarySession(project.id)
    await host.controller.create({ sessionId: 'session-standard-1', cwd: project.rootPath, agentPreset: 'standard' })
    await host.emitAgentCreated('session-standard-1')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(cell.sessions.sessionRole('session-standard-1')).toBeUndefined()
    expect(host.tools.get('session-standard-1')?.size ?? 0).toBe(0)
    expect(host.host.projectSessions.bindSession('session-standard-1', project.rootPath!)).toBeUndefined()
    expect(host.host.projectSessions.sessionRole('session-standard-1')).toBeUndefined()
    expect(host.host.entryBindings.find('dsh-session', 'session-standard-1')).toBeUndefined()
    expect(cell.store.get(KV.dsh.sessions)?.roles['session-standard-1']).toBeUndefined()
    host.agentPresets.select.mockClear()
    host.ctx.emit('agent-preset/selected', 'session-standard-1', 'standard')
    await Promise.resolve()
    expect(host.agentPresets.select).not.toHaveBeenCalled()
  })

  it('rejects orchestrator_request when the current turn has no user message', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'No Message', rootPath: host.dir('no-message') })
    await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    await expect(host.runTool(primary.sessionId, 'orchestrator_request', {}))
      .rejects.toThrow(/no dsh user message|associated/i)
  })

  it('keeps the visible project preset when DSH selects another preset before the first turn', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Preset', rootPath: host.dir('preset') })
    await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    host.agentPresets.select.mockClear()
    host.ctx.emit('agent-preset/selected', primary.sessionId, 'standard')
    await vi.waitFor(() => expect(host.agentPresets.select).toHaveBeenCalledWith(host.agents.get(primary.sessionId), PROJECT_PRESET))
    host.agentPresets.select.mockClear()
    host.ctx.emit('agent-preset/selected', primary.sessionId, PROJECT_PRESET)
    await Promise.resolve()
    expect(host.agentPresets.select).not.toHaveBeenCalled()
  })

  it('holds an outbound dsh reply while the primary is archived, exposes it as pending, and replays it once on reopen', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Held', rootPath: host.dir('held') })
    const cell = await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    await host.archiveSession(primary.sessionId)
    const channel = { source: 'dsh', thread: `dsh:${primary.sessionId}`, address: { sessionId: primary.sessionId } }
    const message: OutboundMessage = { id: 'held-reply', channel, text: '最终答复', kind: 'reply' }
    cell.outbox.send(message)
    await cell.outbox.sent()
    expect(cell.outbox.status('held-reply')).toBe('pending')
    const textDeliveries = () => host.deliveries.mock.calls.map(([delivery]) => delivery)
      .filter(delivery => delivery.sessionId === primary.sessionId && delivery.text === '最终答复')
    expect(textDeliveries()).toHaveLength(0)
    const state = await host.api('GET', `projects/${project.id}/state`)
    expect(state.body).toMatchObject({ held: [expect.objectContaining({ id: 'held-reply', sessionId: primary.sessionId })] })
    await host.host.ensureFallback(project.id)
    await host.host.ensurePrimarySession(project.id)
    expect(cell.outbox.status('held-reply')).toBe('sent')
    expect(textDeliveries()).toHaveLength(1)
    await host.host.ensurePrimarySession(project.id)
    await cell.outbox.replayPending('dsh')
    expect(textDeliveries()).toHaveLength(1)
  })

  it('replays a held reply after a direct unarchive of the primary Session', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Direct Held', rootPath: host.dir('direct-held') })
    const cell = await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    await host.archiveSession(primary.sessionId)
    cell.outbox.send({ id: 'direct-held-reply', channel: { source: 'dsh', thread: `dsh:${primary.sessionId}`,
      address: { sessionId: primary.sessionId } }, text: '恢复后发送', kind: 'reply' })
    await cell.outbox.sent()
    expect(cell.outbox.status('direct-held-reply')).toBe('pending')
    await host.unarchiveSession(primary.sessionId)
    await vi.waitFor(() => expect(cell.outbox.status('direct-held-reply')).toBe('sent'))
    const deliveries = host.deliveries.mock.calls.map(([delivery]) => delivery)
      .filter(delivery => delivery.sessionId === primary.sessionId && delivery.text === '恢复后发送')
    expect(deliveries).toHaveLength(1)
  })

  it('switches automatically to fallback when the non-archived primary Session was deleted', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Deleted', rootPath: host.dir('deleted') })
    const cell = await host.host.ensureCell(project.id)
    allowManual(cell)
    const primary = await host.host.ensurePrimarySession(project.id)
    host.agents.delete(primary.sessionId)
    host.receiveInCell(project.id, manual('deleted-bg'))
    await cell.idle()
    expect(cell.masterId).not.toBe(primary.sessionId)
    expect(host.host.projectSessions.lease(project.id)).toMatchObject({ activeSessionId: cell.masterId, role: 'fallback' })
    expect(cell.store.triggers.get('deleted-bg')).toBeTruthy()
    expect(host.deliveries.mock.calls.some(([delivery]) => delivery.sessionId === cell.masterId && delivery.text.includes('deleted-bg'))).toBe(true)
  })

  it('returns gone for a permanently missing Session', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Gone', rootPath: host.dir('gone') })
    const cell = await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    host.agents.delete(primary.sessionId)
    cell.outbox.send({ id: 'gone-reply', channel: { source: 'dsh', thread: `dsh:${primary.sessionId}`,
      address: { sessionId: primary.sessionId } }, text: '无法送达', kind: 'reply' })
    await cell.outbox.sent()
    expect(cell.outbox.status('gone-reply')).toBe('dropped')
    expect(cell.store.receipts.get('gone-reply')?.dropped?.reason).toBe('channelGone')
  })

  it('maps queued and steered user messages to the turn that claimed them', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Queue', rootPath: host.dir('queue') })
    const cell = await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    await host.userMessage(primary.sessionId, 'q1', 'first turn')
    const first = await host.runTool(primary.sessionId, 'orchestrator_request', {}) as { trigger_id: string }
    expect(cell.store.triggers.get(first.trigger_id)?.meta).toMatchObject({ messageId: 'q1' })
    const agent = host.agents.get(primary.sessionId)!
    const session = (agent as unknown as { session: unknown }).session
    const queued = { id: 'q2', role: 'user', content: [{ type: 'text', text: 'queued second' }], source: { kind: 'user' } } as unknown as UserMessage
    agent.inbox.nextTurn.push(queued)
    const beforeTurn = await host.runTool(primary.sessionId, 'orchestrator_request', {}) as { trigger_id: string }
    expect(beforeTurn.trigger_id).toBe(first.trigger_id)
    host.ctx.emit('session/event', session as never, { type: 'turn/start', data: { turn: 2 }, seq: 2 } as never)
    host.ctx.emit('agent/inbox/claimed', { agent, message: queued, turn: 2 } as never)
    host.ctx.emit('session/event', session as never, { type: 'user/message', data: queued, seq: 3 } as never)
    const second = await host.runTool(primary.sessionId, 'orchestrator_request', {}) as { trigger_id: string }
    expect(second.trigger_id).not.toBe(first.trigger_id)
    expect(cell.store.triggers.get(second.trigger_id)?.meta).toMatchObject({ messageId: 'q2' })
    const steered = { id: 's3', role: 'user', content: [{ type: 'text', text: 'steered third' }], source: { kind: 'user' } } as unknown as UserMessage
    host.ctx.emit('agent/inbox/claimed', { agent, message: steered, turn: 2 } as never)
    host.ctx.emit('session/event', session as never, { type: 'user/message', data: steered, seq: 4 } as never)
    const third = await host.runTool(primary.sessionId, 'orchestrator_request', {}) as { trigger_id: string }
    expect(third.trigger_id).not.toBe(second.trigger_id)
    expect(cell.store.triggers.get(third.trigger_id)?.meta).toMatchObject({ messageId: 's3' })
  })

  it('rejects a project without a rootPath, and namespaces primary and fallback IDs with reverse lookup', async () => {
    h = await startHostRuntime()
    const host = h
    const legacy = host.registry.adopt({ id: 'legacy', name: 'Legacy', status: 'active', createdAt: NOW, updatedAt: NOW })
    expect(legacy.rootPath).toBeUndefined()
    await expect(host.host.ensurePrimarySession('legacy')).rejects.toThrow(/rootPath|directory/i)

    const project = host.registry.create({ name: 'Names', rootPath: host.dir('names') })
    await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    const fallback = await host.host.ensureFallback(project.id)
    expect(primary.sessionId).toMatch(new RegExp(`^superagent-${project.id}-primary-\\d+$`))
    expect(fallback).toMatch(new RegExp(`^superagent-${project.id}-fallback-\\d+$`))
    expect(projectOfSession(primary.sessionId)).toBe(project.id)
    expect(projectOfSession(fallback)).toBe(project.id)
    expect(roleOfSession(primary.sessionId)).toBe('primary')
    expect(roleOfSession(fallback)).toBe('fallback')
    expect(host.host.entryBindings.find('dsh-session', primary.sessionId)).toBe(project.id)
    expect(host.host.entryBindings.find('dsh-session', fallback)).toBe(project.id)
  })

  it('persists the actual sessionId returned by DSH instead of assuming the requested ID', async () => {
    let remap = false
    h = await startHostRuntime({
      actualSessionId: requested => {
        if (!remap) return requested
        if (requested.includes('primary')) return 'session-actual-primary'
        if (requested.includes('fallback')) return 'session-actual-fallback'
        return requested
      },
    })
    const host = h
    const project = host.registry.create({ name: 'Actual', rootPath: host.dir('actual') })
    const cell = await host.host.ensureCell(project.id)
    remap = true
    const primary = await host.host.ensurePrimarySession(project.id)
    expect(primary).toEqual({ sessionId: 'session-actual-primary', created: true })
    expect(host.sessionHeaders.get('session-actual-primary')).toMatchObject({ cwd: project.rootPath, agentPreset: PROJECT_PRESET })
    expect(host.workspaceSessions.get(realpathSync(project.rootPath!))).toContain('session-actual-primary')
    expect(host.host.projectSessions.lease(project.id)?.activeSessionId).toBe('session-actual-primary')
    expect(host.host.entryBindings.find('dsh-session', 'session-actual-primary')).toBe(project.id)
    const fallback = await host.host.ensureFallback(project.id)
    expect(fallback).toBe('session-actual-fallback')
    expect(cell.masterId).toBe('session-actual-fallback')
    expect(host.host.entryBindings.find('dsh-session', 'session-actual-fallback')).toBe(project.id)
  })

  it('exposes the open-main-session project action, opening or returning the primary Session', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Open', rootPath: host.dir('open') })
    await host.host.ensureCell(project.id)
    const opened = await host.api('POST', `projects/${project.id}/action`, { action: 'open-main-session' })
    expect(opened.status).toBe(200)
    expect(opened.body).toMatchObject({ sessionId: expect.any(String), created: true,
      project: expect.objectContaining({ id: project.id }) })
    const sessionId = opened.body.sessionId as string
    expect(host.sessionHeaders.get(sessionId)).toMatchObject({ cwd: project.rootPath, agentPreset: PROJECT_PRESET })
    const again = await host.api('POST', `projects/${project.id}/action`, { action: 'open-main-session' })
    expect(again.body).toMatchObject({ sessionId, created: false })
  })
})

describe('ProjectSessionManager and ContextGovernor', () => {
  it('preserves logical master and checkpoints when switching active physical Session', async () => {
    class MemoryKV implements ContextKV {
      private readonly data = new Map<string, unknown>()
      get<V>(key: string): V | undefined { const value = this.data.get(key); return value === undefined ? undefined : structuredClone(value) as V }
      set<V>(key: string, value: V): void { this.data.set(key, structuredClone(value)) }
      delete(key: string): void { this.data.delete(key) }
      keys(prefix: string): string[] { return [...this.data.keys()].filter(key => key.startsWith(prefix)).sort() }
    }
    const kv = new MemoryKV()
    const governor = new ContextGovernor({ kv, logicalMasterId: 'logical', now: () => NOW })
    const checkpoint = governor.checkpoint({ openTickets: [{ id: 't1' }] }, 'before')
    await governor.switchActiveSession('physical-a')
    expect(governor.session()).toMatchObject({ logicalMasterId: 'logical', physicalSessionId: 'physical-a' })
    expect(governor.checkpoints()).toEqual([checkpoint])
    const epoch = governor.session().epoch
    await governor.switchActiveSession('physical-a')
    expect(governor.session().epoch).toBe(epoch)
    await expect(governor.switchActiveSession('   ')).rejects.toThrow()
  })

  it('rejects a handoff to a missing or unavailable target and rolls back a failed activation', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Fail Handoff', rootPath: host.dir('fail-handoff') })
    const cell = await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    const leaseBefore = host.host.projectSessions.lease(project.id)!
    const sessionsBefore = structuredClone(cell.store.get(KV.dsh.sessions))
    await expect(host.host.projectSessions.handoff(project.id, { sessionId: 'ghost', role: 'fallback' }))
      .rejects.toThrow(/not available|missing|unknown/i)
    expect(host.host.projectSessions.lease(project.id)).toEqual(leaseBefore)
    expect(cell.store.get(KV.dsh.sessions)).toEqual(sessionsBefore)
    expect(host.host.projectSessions.sessionRole('ghost')).toBeUndefined()
    expect(cell.sessions.sessionRole('ghost')).toBeUndefined()

    await host.controller.create({ sessionId: 'session-seed-fail', cwd: project.rootPath, agentPreset: PROJECT_PRESET })
    const prompt = vi.spyOn(cell.sessions, 'prompt').mockRejectedValueOnce(new Error('seed prompt failed'))
    await expect(host.host.projectSessions.handoff(project.id, { sessionId: 'session-seed-fail', role: 'fallback' }))
      .rejects.toThrow('seed prompt failed')
    prompt.mockRestore()
    expect(host.host.projectSessions.lease(project.id)).toEqual(leaseBefore)
    expect(cell.masterId).toBe(primary.sessionId)
    expect(cell.contextGovernor.session().physicalSessionId).toBe(primary.sessionId)
    expect(cell.store.get(KV.dsh.sessions)).toEqual(sessionsBefore)
    expect(host.host.projectSessions.sessionRole('session-seed-fail')).toBeUndefined()
    expect(cell.sessions.sessionRole('session-seed-fail')).toBeUndefined()
  })

  it('keeps the logical master identity stable across primary to fallback and back handoffs', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Stable', rootPath: host.dir('stable') })
    const cell = await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    const fallback = await host.host.ensureFallback(project.id)
    const leaseOne = host.host.projectSessions.lease(project.id)!
    expect(leaseOne).toMatchObject({ activeSessionId: fallback, role: 'fallback' })
    expect(cell.contextGovernor.session().logicalMasterId).toBe(cell.logicalMasterId)
    const reopened = await host.host.ensurePrimarySession(project.id)
    expect(reopened.sessionId).toBe(primary.sessionId)
    const leaseTwo = host.host.projectSessions.lease(project.id)!
    expect(leaseTwo).toMatchObject({ activeSessionId: primary.sessionId, role: 'primary' })
    expect(leaseTwo.epoch).toBeGreaterThan(leaseOne.epoch)
    expect(leaseTwo.leaseToken).not.toBe(leaseOne.leaseToken)
    expect(cell.contextGovernor.session().logicalMasterId).toBe(cell.logicalMasterId)
  })

  it('uses ROUTER_PRESET for the fallback Session and keeps the preset role-aware', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Fallback Preset', rootPath: host.dir('fallback-preset') })
    await host.host.ensureCell(project.id)
    await host.host.ensurePrimarySession(project.id)
    const fallback = await host.host.ensureFallback(project.id)
    expect(host.sessionHeaders.get(fallback)).toMatchObject({ cwd: host.registry.stateDirOf(project.id), agentPreset: ROUTER_PRESET })
    expect(roleOfSession(fallback)).toBe('fallback')
  })

  it('keeps PROJECT_PRESET on a project-cell default primary while legacy main stays on ROUTER_PRESET', async () => {
    h = await startHostRuntime()
    const host = h
    host.registry.create({ id: 'default', name: 'Default', rootPath: host.dir('default-main') })
    const cell = await host.host.ensureCell('default')
    const primary = await host.host.ensurePrimarySession('default')
    expect(host.sessionHeaders.get(primary.sessionId)).toMatchObject({ agentPreset: PROJECT_PRESET })
    host.agentPresets.select.mockClear()
    host.ctx.emit('agent-preset/selected', primary.sessionId, 'standard')
    await vi.waitFor(() => expect(host.agentPresets.select).toHaveBeenCalledWith(host.agents.get(primary.sessionId), PROJECT_PRESET))
    expect(cell.masterId).toBe(primary.sessionId)
  })
})
