/** DSH project chat entry, lease-fenced brain, automatic fallback, held replies, and project main Session reopening. */
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { realpathSync, rmSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import { ContextGovernor, type ContextKV } from '../src/app/context-governance.ts'
import { PROJECT_PRESET } from '../src/app/dsh-sessions.ts'
import { SecurityService } from '../src/app/security.ts'
import { projectOfSession, roleOfSession } from '../src/app/session-ids.ts'
import { ROUTER_PRESET } from '../src/app/sessions.ts'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import { startHostRuntime, type HostRuntimeHost } from './fixtures/host.ts'

// Host, session creation and probe subprocesses can exceed 5s under a parallel full-suite run.
vi.setConfig({ testTimeout: 15_000 })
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

/** Events appended to a Session log, in order. */
function appendedEvents(host: HostRuntimeHost, sessionId: string) {
  const session = (host.agents.get(sessionId) as unknown as { session?: { appended?: { type: string; data: unknown }[] } } | undefined)?.session
  return session?.appended ?? []
}

/** Assistant messages appended to a Session log, in order. */
function appendedMessages(host: HostRuntimeHost, sessionId: string) {
  return appendedEvents(host, sessionId).filter(event => event.type === 'assistant/message')
    .map(event => (event.data as { message: { id: string; role: string; content: { type: string; text?: string }[] } }).message)
}

describe('DSH project chat entry', () => {
  it('keeps the visible project chat Session as an entry and the hidden brain separate', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha') })
    const cell = await host.host.ensureCell(project.id)
    let primary = await host.host.ensurePrimarySession(project.id)
    expect(host.sessionHeaders.get(primary.sessionId)).toMatchObject({ cwd: project.rootPath, agentPreset: PROJECT_PRESET })
    expect(host.workspaceSessions.get(realpathSync(project.rootPath!))).toContain(primary.sessionId)
    expect(host.tools.get(primary.sessionId)?.has('orchestrator_request')).toBe(true)
    expect(host.tools.get(primary.sessionId)?.has('orchestrator_route')).not.toBe(true)
    await host.userMessage(primary.sessionId, 'm1', '请修复这个 bug')
    const result = await host.runTool(primary.sessionId, 'orchestrator_request', {})
    expect(result).toMatchObject({ trigger_id: expect.any(String), card: expect.any(Object) })
    const trigger = cell.store.triggers.get((result as { trigger_id: string }).trigger_id)!
    expect(trigger).toMatchObject({ source: 'dsh', human: true, addressed: 'direct', actor: { source: 'dsh', id: 'local-operator' } })
    const again = await host.runTool(primary.sessionId, 'orchestrator_request', {})
    expect(again.trigger_id).toBe(trigger.id)
    const brain = await host.host.ensureFallback(project.id)
    expect(brain).not.toBe(primary.sessionId)
    expect(cell.masterId).toBe(brain)
    expect(host.tools.get(brain)?.has('orchestrator_route')).toBe(true)
    expect(host.tools.get(brain)?.has('orchestrator_request')).toBe(true)
    expect(host.host.projectSessions.lease(project.id)).toMatchObject({ activeSessionId: brain, role: 'fallback' })
    expect(host.workspaceRegistry.archivedSessionIds).not.toContain(primary.sessionId)
    host.receiveInCell(project.id, manual('manual-background'))
    expect(cell.store.triggers.get('manual-background')).toBeTruthy()
    primary = await host.host.ensurePrimarySession(project.id)
    expect(host.sessionHeaders.get(primary.sessionId)).toMatchObject({ cwd: project.rootPath, agentPreset: PROJECT_PRESET })
  })

  it('uses the hidden brain for work even when the visible chat Session is archived', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Auto', rootPath: host.dir('auto') })
    const cell = await host.host.ensureCell(project.id)
    allowManual(cell)
    const primary = await host.host.ensurePrimarySession(project.id)
    await host.archiveSession(primary.sessionId)
    host.receiveInCell(project.id, manual('auto-bg'))
    await cell.idle()
    const brain = cell.masterId
    expect(brain).not.toBe(primary.sessionId)
    const lease = host.host.projectSessions.lease(project.id)
    expect(lease).toMatchObject({ activeSessionId: brain, role: 'fallback', logicalMasterId: cell.logicalMasterId })
    expect(host.host.projectSessions.lease(project.id)?.leaseToken).toBeTruthy()
    expect(cell.store.triggers.get('auto-bg')).toBeTruthy()
    expect(cell.contextGovernor.session()).toMatchObject({ logicalMasterId: cell.logicalMasterId, physicalSessionId: brain })
    expect(host.deliveries.mock.calls.some(([delivery]) => delivery.sessionId === brain && delivery.text.includes('auto-bg'))).toBe(true)
    expect(host.deliveries.mock.calls.some(([delivery]) => delivery.sessionId === primary.sessionId)).toBe(false)
  })

  it('sends a failure notice to the originating chat Session when a ticket cannot prepare', async () => {
    h = await startHostRuntime()
    const host = h
    const original = host.subprocess.spawn.getMockImplementation()!
    host.subprocess.spawn.mockImplementation((spec: { argv: readonly string[] }) => {
      if (spec.argv[0] === 'sh' && String(spec.argv.at(-1)).includes('exit 3')) {
        const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
        return { done: Promise.resolve({ exitCode: 3, signal: null }),
          collected: { stdout: reader(''), stderr: reader('fatal: no such clone') } }
      }
      return original(spec)
    })
    const project = host.registry.create({ name: 'Prepare Failure', rootPath: host.dir('prepare-failure') })
    const cell = await host.host.ensureCell(project.id)
    const settings = cell.store.settings()
    cell.store.saveSettings({ ...settings, executor: { ...settings.executor, prepare: 'exit 3' } })
    const primary = await host.host.ensurePrimarySession(project.id)
    await host.userMessage(primary.sessionId, 'm1', '请修复这个问题')
    const request = await host.runTool(primary.sessionId, 'orchestrator_request', {}) as { trigger_id: string }
    await cell.idle()
    const brain = cell.masterId
    expect(brain).not.toBe(primary.sessionId)
    const routed = await host.runTool(brain, 'orchestrator_route', {
      decisions: [{ kind: 'accept', trigger_id: request.trigger_id, title: 'Fix prepare failure', worktree_name: 'fix-prepare', acknowledgement: '收到，开始处理。' }],
    }) as { results: { ticket?: { ticket_id: string } }[] }
    await cell.idle()
    const ticketId = routed.results[0]?.ticket?.ticket_id
    expect(ticketId).toBeTruthy()
    expect(cell.store.tickets.get(ticketId!)!.assignments.at(-1)).toMatchObject({
      report: expect.objectContaining({ state: 'failed', summary: expect.stringContaining('The prepare command failed: fatal: no such clone') }),
    })
    const messages = appendedMessages(host, primary.sessionId)
    expect(messages.some(message => JSON.stringify(message.content).includes('收到，开始处理。'))).toBe(true)
    expect(messages.some(message => JSON.stringify(message.content).includes('未能完成此任务：The prepare command failed: fatal: no such clone'))).toBe(true)
  })

  it('shows each outbox reply as its own assistant Step so a later reply does not overwrite an earlier one', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Replies', rootPath: host.dir('replies') })
    const cell = await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    await host.userMessage(primary.sessionId, 'm1', '请修复这个问题')
    const channel = { source: 'dsh' as const, thread: `dsh:${primary.sessionId}`, address: { sessionId: primary.sessionId } }
    cell.outbox.send({ id: 'ack', channel, text: '收到，开始处理。', kind: 'reply' })
    cell.outbox.send({ id: 'done', channel, text: '已修复。', kind: 'reply' })
    await cell.outbox.sent()
    expect(cell.outbox.status('ack')).toBe('sent')
    expect(cell.outbox.status('done')).toBe('sent')
    const events = appendedEvents(host, primary.sessionId)
    const replies = events.filter(event => event.type === 'assistant/message')
    expect(replies.map(event => (event.data as { message: { content: { text?: string }[] } }).message.content[0]?.text))
      .toEqual(['收到，开始处理。', '已修复。'])
    const coordinates = replies.map(event => {
      const data = event.data as { turn: number; step: number }
      return `${data.turn}:${data.step}`
    })
    expect(new Set(coordinates).size).toBe(coordinates.length)
    for (const [index, reply] of replies.entries()) {
      const { turn, step } = reply.data as { turn: number; step: number }
      const offset = events.indexOf(reply)
      expect(offset).toBeGreaterThan(-1)
      expect(events.slice(0, offset).some(event => event.type === 'turn/start' && (event.data as { turn?: number }).turn === turn)).toBe(true)
      expect(events.slice(0, offset).some(event => event.type === 'step/start'
        && (event.data as { turn?: number; step?: number }).turn === turn
        && (event.data as { step?: number }).step === step)).toBe(true)
      const end = events.findIndex((event, at) => at > offset && event.type === 'turn/end' && (event.data as { turn?: number }).turn === turn)
      expect(end).toBeGreaterThan(offset)
      if (index > 0) {
        const previous = replies[index - 1]!.data as { turn: number }
        expect(turn).toBeGreaterThan(previous.turn)
      }
    }
  })

  it('reopening the visible chat Session keeps the hidden brain lease and does not archive it', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Reopen', rootPath: host.dir('reopen') })
    const cell = await host.host.ensureCell(project.id)
    allowManual(cell)
    const primary = await host.host.ensurePrimarySession(project.id)
    await host.userMessage(primary.sessionId, 'm1', '请修复这个 bug')
    await host.runTool(primary.sessionId, 'orchestrator_request', {})
    const brain = await host.host.ensureFallback(project.id)
    expect(cell.masterId).toBe(brain)
    expect(cell.contextGovernor.checkpoints().length).toBeGreaterThan(0)
    const leaseBefore = host.host.projectSessions.lease(project.id)
    const logical = cell.logicalMasterId
    const reopened = await host.host.ensurePrimarySession(project.id)
    expect(reopened).toEqual({ sessionId: primary.sessionId, created: false })
    expect(cell.masterId).toBe(brain)
    expect(cell.logicalMasterId).toBe(logical)
    expect(host.host.projectSessions.lease(project.id)).toEqual(leaseBefore)
    expect(host.workspaceRegistry.archivedSessionIds).not.toContain(brain)
    expect(host.workspaceRegistry.archivedSessionIds).not.toContain(primary.sessionId)
  })

  it('keeps routing tools off visible chat Sessions and enforces the hidden brain lease', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Lease', rootPath: host.dir('lease') })
    const cell = await host.host.ensureCell(project.id)
    allowManual(cell)
    const primary = await host.host.ensurePrimarySession(project.id)
    await expect(host.runTool(primary.sessionId, 'orchestrator_route', {
      decisions: [{ kind: 'ignore', trigger_id: 'stale-1', reason: 'visible chat' }],
    })).rejects.toThrow(/not registered/i)
    host.receiveInCell(project.id, manual('stale-1', 'work'))
    await cell.idle()
    const brain = cell.masterId
    expect(brain).not.toBe(primary.sessionId)
    expect(() => host.host.projectSessions.checkLease(primary.sessionId)).toThrow(/stale|not an active project brain/i)
    const decided = await host.runTool(brain, 'orchestrator_route', {
      decisions: [{ kind: 'ignore', trigger_id: 'stale-1', reason: 'hidden brain' }],
    }) as { results: { decision?: string }[] }
    expect(decided.results[0]).toMatchObject({ decision: 'ignore' })
    expect(cell.store.decisions.byThread('manual:stale-1')).toHaveLength(1)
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
    const replies = () => appendedMessages(host, primary.sessionId)
    expect(replies()).toHaveLength(0)
    const state = await host.api('GET', `projects/${project.id}/state`)
    expect(state.body).toMatchObject({ held: [expect.objectContaining({ id: 'held-reply', sessionId: primary.sessionId })] })
    await host.host.ensurePrimarySession(project.id)
    expect(cell.outbox.status('held-reply')).toBe('sent')
    expect(replies()).toHaveLength(1)
    expect(replies()[0]).toMatchObject({ id: 'dsh-superagent:held-reply', role: 'assistant',
      content: [{ type: 'text', text: '最终答复' }] })
    await host.host.ensurePrimarySession(project.id)
    await cell.outbox.replayPending('dsh')
    expect(replies()).toHaveLength(1)
    expect(host.deliveries.mock.calls.some(([delivery]) => delivery.sessionId === primary.sessionId)).toBe(false)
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
    expect(appendedMessages(host, primary.sessionId)).toMatchObject([{ id: 'dsh-superagent:direct-held-reply',
      content: [{ type: 'text', text: '恢复后发送' }] }])
  })

  it('keeps processing in the hidden brain when the visible chat Session is missing', async () => {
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
    expect(host.deliveries.mock.calls.some(([delivery]) => delivery.sessionId === primary.sessionId)).toBe(false)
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
    const cell = await host.host.ensureCell(project.id)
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
    expect(host.host.projectSessions.lease(project.id)).toMatchObject({ activeSessionId: fallback, role: 'fallback' })
    expect(cell.masterId).toBe(fallback)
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
    expect(host.host.entryBindings.find('dsh-session', 'session-actual-primary')).toBe(project.id)
    const fallback = await host.host.ensureFallback(project.id)
    expect(fallback).toBe('session-actual-fallback')
    expect(cell.masterId).toBe('session-actual-fallback')
    expect(host.host.projectSessions.lease(project.id)).toMatchObject({ activeSessionId: 'session-actual-fallback', role: 'fallback' })
    expect(host.host.entryBindings.find('dsh-session', 'session-actual-fallback')).toBe(project.id)
  })

  it('loads a project cell whose initialization creates a Session through the serial agent/created dispatch', async () => {
    let host: HostRuntimeHost | undefined
    let project: ReturnType<HostRuntimeHost['registry']['create']> | undefined
    let created = false
    h = await startHostRuntime({ probe: async argv => {
      const command = argv.join(' ')
      if (!created && host && project?.rootPath) {
        created = true
        await host.controller.create({ sessionId: 'session-during-load', cwd: project.rootPath, agentPreset: PROJECT_PRESET })
      }
      if (command.includes('api user')) return '{"login":"agent-bot","id":7}'
      if (command.includes('repos/')) return JSON.stringify({ name: 'acme/widgets', push: true })
      return ''
    } })
    host = h
    project = host.registry.create({ name: 'Load Deadlock', rootPath: host.dir('load-deadlock'), repository: 'acme/widgets' })
    const seeded = new Store(`${host.registry.stateDirOf(project.id)}/orchestrator.sqlite`)
    try {
      const current = seeded.settings()
      seeded.saveSettings(SettingsSchema.parse({ ...current, sources: { ...current.sources,
        github: { enabled: true, config: { cli: '/bin/true' } } } }))
    } finally { seeded.close() }
    const cell = await host.host.ensureCell(project.id)
    expect(cell.project.id).toBe(project.id)
    expect(host.agents.has('session-during-load')).toBe(true)
    await vi.waitFor(() => expect(host!.tools.get('session-during-load')?.has('orchestrator_request')).toBe(true))
  })

  it('keeps a removed DSH operator filtered after HostRuntime restart without a new bootstrap audit', async () => {
    const first = await startHostRuntime({ keepDirectory: true })
    const directory = first.directory
    let projectId = ''
    let auditCount = 0
    try {
      projectId = first.registry.create({ name: 'Restart Operator', rootPath: first.dir('restart-operator') }).id
      const cell = await first.host.ensureCell(projectId)
      const settings = cell.store.settings()
      const dsh = settings.policy.sources.dsh ?? { allowed: [], admission: {} }
      await cell.settings.save('policy', {
        ...settings.policy,
        sources: { ...settings.policy.sources, dsh: { ...dsh, allowed: dsh.allowed.filter(entry => entry.id !== 'local-operator') } },
      }, cell.store.blockRevision('policy'), 'panel')
      auditCount = new SecurityService({ kv: cell.store }).events({ action: 'dsh.bootstrap' }).length
      expect(auditCount).toBe(1)
    } finally {
      await first.stop()
    }
    const second = await startHostRuntime({ directory, keepDirectory: true })
    h = second
    try {
      const cell = await second.host.ensureCell(projectId)
      expect(cell.store.settings().policy.sources.dsh?.allowed.some(entry => entry.id === 'local-operator')).toBe(false)
      expect(new SecurityService({ kv: cell.store }).events({ action: 'dsh.bootstrap' })).toHaveLength(auditCount)
      const primary = await second.host.ensurePrimarySession(projectId)
      await second.userMessage(primary.sessionId, 'm1', 'revoked after restart')
      const request = await second.runTool(primary.sessionId, 'orchestrator_request', {}) as { trigger_id: string }
      await cell.idle()
      const threadKey = `dsh:${primary.sessionId}`
      expect(cell.store.decisions.byThread(threadKey)).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'ignore', reason: expect.arrayContaining([expect.objectContaining({ code: 'not_a_member', triggerId: request.trigger_id })]) }),
      ]))
    } finally {
      await second.stop()
      h = undefined
      rmSync(directory, { recursive: true, force: true })
    }
  }, 15_000)

  it('rejects handing the brain lease to a visible project chat Session', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Handoff Race', rootPath: host.dir('handoff-race') })
    const cell = await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    await expect(host.host.projectSessions.handoff(project.id, { sessionId: primary.sessionId, role: 'primary' }))
      .rejects.toThrow(/visible.*not the brain|not the brain/i)
    expect(cell.masterId).not.toBe(primary.sessionId)
  })

  it('aborts a queued hidden-brain tool call promptly and keeps the hidden brain across concurrent loads', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Handoff Serial', rootPath: host.dir('handoff-serial') })
    const cell = await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    const brain = await host.host.ensureFallback(project.id)
    const gate = Promise.withResolvers<void>()
    const first = host.host.projectSessions.runWithLease(brain, async () => { await gate.promise; return 'first' })
    const controller = new AbortController()
    const waiting = host.host.projectSessions.runWithLease(brain, () => 'second', controller.signal)
    controller.abort()
    await expect(waiting).rejects.toThrow(/aborted/i)
    gate.resolve()
    await expect(first).resolves.toBe('first')

    const [nextFallback, nextPrimary] = await Promise.all([
      host.host.ensureFallback(project.id),
      host.host.ensurePrimarySession(project.id),
    ])
    expect(nextFallback).toBe(brain)
    expect(nextPrimary.sessionId).toBe(primary.sessionId)
    const lease = host.host.projectSessions.lease(project.id)!
    expect(lease.activeSessionId).toBe(brain)
    expect(cell.masterId).toBe(brain)
    expect(cell.contextGovernor.session().physicalSessionId).toBe(lease.activeSessionId)
  }, 10_000)

  it('loads cells without an eager hidden brain Session and rejects legacy rollover on project cells', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'No Hidden', rootPath: host.dir('no-hidden') })
    const cell = await host.host.ensureCell(project.id)
    expect(host.agents.size).toBe(0)
    const primary = await host.host.ensurePrimarySession(project.id)
    expect(host.host.projectSessions.lease(project.id)).toBeUndefined()
    const session = cell.contextGovernor.session()
    await expect(cell.rolloverMasterSession()).rejects.toThrow(/brain lease|project cell/i)
    expect(host.host.projectSessions.lease(project.id)).toBeUndefined()
    expect(cell.contextGovernor.session()).toEqual(session)
    expect(host.agents.has(cell.logicalMasterId)).toBe(false)
    expect(cell.masterId).toBe(cell.logicalMasterId)
    expect(cell.masterId).not.toBe(primary.sessionId)
    expect(host.agents.has(primary.sessionId)).toBe(true)
  })

  it('keeps ROUTER_PRESET on a legacy hidden default main Session while the visible primary keeps PROJECT_PRESET', async () => {
    h = await startHostRuntime()
    const host = h
    host.registry.create({ id: 'default', name: 'Default Mixed', rootPath: host.dir('default-mixed') })
    const cell = await host.host.ensureCell('default')
    const legacyId = cell.logicalMasterId
    await host.controller.create({ sessionId: legacyId, cwd: host.registry.stateDirOf('default'), agentPreset: ROUTER_PRESET })
    expect(cell.sessions.sessionRole(legacyId)).toBe('primary')
    host.agentPresets.select.mockClear()
    host.ctx.emit('agent-preset/selected', legacyId, 'standard')
    await vi.waitFor(() => expect(host.agentPresets.select).toHaveBeenCalledWith(host.agents.get(legacyId), ROUTER_PRESET))
    host.agentPresets.select.mockClear()
    const primary = await host.host.ensurePrimarySession('default')
    expect(host.workspaceRegistry.archivedSessionIds).toContain(legacyId)
    host.ctx.emit('agent-preset/selected', primary.sessionId, 'standard')
    await vi.waitFor(() => expect(host.agentPresets.select).toHaveBeenCalledWith(host.agents.get(primary.sessionId), PROJECT_PRESET))
  })

  it('replaces a legacy mixed primary with a clean chat Session, archives the old one and moves the brain to the hidden Session', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Clean Chat', rootPath: host.dir('clean-chat') })
    const cell = await host.host.ensureCell(project.id)
    const oldId = 'session-legacy-mixed-primary'
    await host.controller.create({ sessionId: oldId, cwd: project.rootPath, agentPreset: PROJECT_PRESET })
    cell.store.set(KV.dsh.sessions, { primary: oldId, entries: [], roles: { [oldId]: 'primary' } })
    cell.store.set(KV.dsh.lease, { projectId: project.id, logicalMasterId: cell.logicalMasterId,
      activeSessionId: oldId, role: 'primary', epoch: 1, leaseToken: 'legacy' })
    const clean = await host.host.ensurePrimarySession(project.id)
    expect(clean.created).toBe(true)
    expect(clean.sessionId).not.toBe(oldId)
    const state = cell.store.get(KV.dsh.sessions)!
    expect(state.chatVersion).toBe(2)
    expect(state.primary).toBe(clean.sessionId)
    expect(state.retired).toContain(oldId)
    expect(state.roles[oldId]).toBeUndefined()
    expect(host.workspaceRegistry.archivedSessionIds).toContain(oldId)
    expect(host.host.entryBindings.find('dsh-session', oldId)).toBeUndefined()
    expect(host.host.entryBindings.find('dsh-session', clean.sessionId)).toBe(project.id)
    const lease = host.host.projectSessions.lease(project.id)!
    expect(lease).toMatchObject({ role: 'fallback', activeSessionId: state.fallback })
    expect(lease.activeSessionId).not.toBe(oldId)
    expect(cell.masterId).toBe(state.fallback)
    expect(host.tools.get(clean.sessionId)?.has('orchestrator_request')).toBe(true)
    expect(host.tools.get(clean.sessionId)?.has('orchestrator_route')).not.toBe(true)
    await expect(host.host.ensurePrimarySession(project.id)).resolves.toEqual({ sessionId: clean.sessionId, created: false })
    expect(host.sessionHeaders.get(clean.sessionId)).toMatchObject({ cwd: project.rootPath, agentPreset: PROJECT_PRESET })
    expect(host.workspaceSessions.get(realpathSync(project.rootPath!))).toContain(clean.sessionId)
  })

  it('replaces a legacy mixed primary when its cell reloads after a host restart', async () => {
    const first = await startHostRuntime({ keepDirectory: true })
    const directory = first.directory
    let projectId = ''
    try {
      projectId = first.registry.create({ name: 'Load Migrate', rootPath: first.dir('load-migrate') }).id
      const cell = await first.host.ensureCell(projectId)
      await first.controller.create({ sessionId: 'session-legacy-on-load', cwd: cell.project.rootPath, agentPreset: PROJECT_PRESET })
      cell.store.set(KV.dsh.sessions, { primary: 'session-legacy-on-load', entries: [], roles: { 'session-legacy-on-load': 'primary' } })
    } finally {
      await first.stop()
    }
    const second = await startHostRuntime({ directory, keepDirectory: true })
    h = second
    try {
      const cell = await second.host.ensureCell(projectId)
      const state = cell.store.get(KV.dsh.sessions)!
      expect(state.chatVersion).toBe(2)
      expect(state.primary).not.toBe('session-legacy-on-load')
      expect(state.retired).toContain('session-legacy-on-load')
      expect(second.workspaceRegistry.archivedSessionIds).toContain('session-legacy-on-load')
      expect(second.tools.get(state.primary!)?.has('orchestrator_request')).toBe(true)
      expect(second.tools.get(state.primary!)?.has('orchestrator_route')).not.toBe(true)
    } finally {
      await second.stop()
      h = undefined
      rmSync(directory, { recursive: true, force: true })
    }
  }, 15_000)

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
    await host.host.ensurePrimarySession(project.id)
    const brain = await host.host.ensureFallback(project.id)
    const leaseBefore = host.host.projectSessions.lease(project.id)!
    const sessionsBefore = structuredClone(cell.store.get(KV.dsh.sessions))
    await expect(host.host.projectSessions.handoff(project.id, { sessionId: 'ghost', role: 'fallback' }))
      .rejects.toThrow(/not available|missing|unknown/i)
    expect(host.host.projectSessions.lease(project.id)).toEqual(leaseBefore)
    expect(cell.store.get(KV.dsh.sessions)).toEqual(sessionsBefore)
    expect(host.host.projectSessions.sessionRole('ghost')).toBeUndefined()
    expect(cell.sessions.sessionRole('ghost')).toBeUndefined()

    await host.controller.create({ sessionId: 'session-seed-fail', cwd: project.rootPath, agentPreset: PROJECT_PRESET })
    const sessionsBeforeSeed = structuredClone(cell.store.get(KV.dsh.sessions))
    const prompt = vi.spyOn(cell.sessions, 'prompt').mockRejectedValueOnce(new Error('seed prompt failed'))
    await expect(host.host.projectSessions.handoff(project.id, { sessionId: 'session-seed-fail', role: 'fallback' }))
      .rejects.toThrow('seed prompt failed')
    prompt.mockRestore()
    expect(host.host.projectSessions.lease(project.id)).toEqual(leaseBefore)
    expect(cell.masterId).toBe(brain)
    expect(cell.contextGovernor.session().physicalSessionId).toBe(brain)
    expect(cell.store.get(KV.dsh.sessions)).toEqual(sessionsBeforeSeed)
    expect(host.host.projectSessions.sessionRole('session-seed-fail')).toBe('entry')
    expect(cell.sessions.sessionRole('session-seed-fail')).toBe('entry')
    // The failed target is re-decorated back to its entry role and keeps no fallback/main brain tools.
    expect(host.tools.get('session-seed-fail')?.has('orchestrator_route')).not.toBe(true)
    expect(host.tools.get('session-seed-fail')?.has('orchestrator_reply')).not.toBe(true)
    expect(host.tools.get('session-seed-fail')?.has('orchestrator_request')).toBe(true)
  })

  it('keeps the logical master identity and hidden brain lease while reopening the visible chat Session', async () => {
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
    expect(leaseTwo).toEqual(leaseOne)
    expect(cell.contextGovernor.session().logicalMasterId).toBe(cell.logicalMasterId)
    expect(cell.contextGovernor.session().physicalSessionId).toBe(fallback)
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
    expect(cell.masterId).not.toBe(primary.sessionId)
  })
})
