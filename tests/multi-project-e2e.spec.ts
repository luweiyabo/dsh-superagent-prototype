/** End-to-end acceptance for the multi-project host: spec §15 items 1–7 across HostRuntime, cells, DSH, sources, dispatcher, and migration. */
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { SecurityService } from '../src/app/security.ts'
import { Store } from '../src/app/store.ts'
import { PROJECT_PRESET } from '../src/app/dsh-sessions.ts'
import { projectOfSession, workerSessionId } from '../src/app/session-ids.ts'
import type { Runtime } from '../src/app/runtime.ts'
import { KV } from '../src/kv.ts'
import { apply as applyFeishu, feishuKind, feishuTriggerId } from '../src/sources/feishu.ts'
import { feishuBotKey } from '../src/sources/feishu-router.ts'
import { feishu, startHostRuntime, type HostRuntimeHost } from './fixtures/host.ts'
import { gitEnv } from './fixtures/git.ts'

// Multi-project end-to-end flows can exceed 5s under a parallel full-suite run.
vi.setConfig({ testTimeout: 15_000 })
const NOW = '2026-06-01T00:00:00.000Z'
const FEISHU_KEY = feishuBotKey({ appId: 'cli_bot', botId: 'ou_bot' })

let h: HostRuntimeHost | undefined
const unmounts: (() => unknown)[] = []

afterEach(async () => {
  for (const unmount of unmounts.splice(0).reverse()) {
    try { await unmount() } catch { /* Best effort plugin disposal before host stop. */ }
  }
  try { await h?.stop() } finally { h = undefined; vi.restoreAllMocks() }
})

function manual(id: string, text = `request ${id}`): Trigger {
  return { id, source: 'manual', threads: [{ source: 'manual', id }], actor: { source: 'manual', id: 'alice' },
    human: true, addressed: 'direct', at: NOW, text, meta: {} }
}

function allowManual(cell: { store: Pick<Store, 'settings' | 'saveSettings'> }): void {
  const settings = cell.store.settings()
  cell.store.saveSettings({ ...settings, policy: { ...settings.policy,
    sources: { ...settings.policy.sources, manual: { allowed: [{ id: 'alice', name: 'Alice' }], admission: {} } } } })
}

function seedProjectSettings(host: HostRuntimeHost, projectId: string, mutate: (settings: Settings) => Settings): void {
  const store = new Store(join(host.registry.stateDirOf(projectId), 'orchestrator.sqlite'))
  try { store.saveSettings(SettingsSchema.parse(mutate(store.settings()))) } finally { store.close() }
}

function program(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

/** Answers worker setup probes for both GitHub and Feishu capabilities. */
function setupProbe(argv: readonly string[]): string {
  const command = argv.join(' ')
  if (command.includes('api user')) return '{"login":"agent-bot","id":7}'
  if (command.includes('repos/')) {
    const repository = /repos\/([^\s/]+\/[^\s/]+)/.exec(command)?.[1] ?? 'acme/widgets'
    return JSON.stringify({ name: repository, push: true })
  }
  if (command.includes('auth status')) return JSON.stringify({ appId: 'cli_bot', brand: 'feishu', identities: { bot: { status: 'ready' } } })
  if (command.includes('config strict-mode')) return 'strict-mode: bot (source: profile)'
  if (command.includes('api GET /open-apis/bot/v3/info')) return JSON.stringify({ bot: { open_id: 'ou_bot', app_name: 'Widgets Bot' }, code: 0, msg: 'ok' })
  return ''
}

function mountPlugin(apply: (ctx: never) => void, host: HostRuntimeHost): void {
  const disposers: unknown[] = []
  apply({ orchestrator: host.host, effect: (callback: () => unknown) => { const dispose = callback(); disposers.push(dispose); return dispose } } as never)
  unmounts.push(async () => { for (const dispose of disposers.reverse()) if (typeof dispose === 'function') await (dispose as () => unknown)() })
}

function saveFeishu(cell: Runtime, cli: string, chats: string[]) {
  const block = cell.settings.block('source:feishu')
  return cell.settings.save('source:feishu', { enabled: true, config: {
    cli, chats: chats.map(chatId => ({ chatId, listen: 'mentions' as const })), directMessages: false,
  } }, block.revision, 'panel')
}

/** Accepts one trigger from the cell's active brain and returns its ticket and namespaced worker Session ID. */
async function acceptTrigger(h: HostRuntimeHost, cell: Runtime, triggerId: string, text = `request ${triggerId}`) {
  const worktreeName = `fix-${triggerId.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`.slice(0, 60).replace(/-+$/g, '') || 'fix-task'
  const routed = await h.runTool(cell.masterId, 'orchestrator_route', {
    decisions: [{ kind: 'accept', trigger_id: triggerId, title: `Fix ${triggerId}`, worktree_name: worktreeName, acknowledgement: '收到。' }],
  }) as { results: { ticket?: { ticket_id: string }; refused?: string }[] }
  expect(routed.results[0]?.refused, routed.results[0]?.refused).toBeUndefined()
  const ticketId = routed.results[0]?.ticket?.ticket_id
  expect(ticketId).toBeTruthy()
  return { ticketId: ticketId!, sessionId: workerSessionId(ticketId!, cell.project.id), text }
}

async function acceptManual(h: HostRuntimeHost, cell: Runtime, triggerId: string) {
  cell.receive(manual(triggerId))
  await cell.idle()
  const accepted = await acceptTrigger(h, cell, triggerId)
  await cell.idle()
  return accepted
}

function idleAgent(host: HostRuntimeHost, sessionId: string): void {
  const agent = host.agents.get(sessionId)
  if (!agent) throw new Error(`Unknown agent: ${sessionId}`)
  agent.status = 'idle'
  host.ctx.emit('agent/status', { agent, status: 'idle' } as never)
}

function runShim(binDir: string, cmd: string, args: string[], cwd: string, projectId?: string): string {
  const env: NodeJS.ProcessEnv = { ...gitEnv() }
  if (projectId !== undefined) env.SUPERAGENT_PROJECT_ID = projectId
  else delete env.SUPERAGENT_PROJECT_ID
  return execFileSync(join(binDir, cmd), args, { cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })
}

describe('multi-project end-to-end acceptance', () => {
  it('accepts two projects in parallel with isolated state, shared worker scheduling, and pause independence (spec §15.1)', async () => {
    h = await startHostRuntime()
    const host = h
    host.host.hostConfig.update({ globalMaxWorkers: 2 })
    const alpha = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha') })
    const beta = host.registry.create({ name: 'Beta', rootPath: host.dir('beta') })
    const ca = await host.host.ensureCell(alpha.id), cb = await host.host.ensureCell(beta.id)
    allowManual(ca); allowManual(cb)

    // Both projects accept the same Trigger ID in their own databases concurrently.
    const [acceptedA, acceptedB] = await Promise.all([
      (async () => { ca.receive(manual('shared-request', 'alpha request')); await ca.idle(); return await acceptTrigger(host, ca, 'shared-request') })(),
      (async () => { cb.receive(manual('shared-request', 'beta request')); await cb.idle(); return await acceptTrigger(host, cb, 'shared-request') })(),
    ])
    await ca.idle(); await cb.idle()

    expect(host.registry.stateDirOf(alpha.id)).not.toBe(host.registry.stateDirOf(beta.id))
    expect(existsSync(join(host.registry.stateDirOf(alpha.id), 'orchestrator.sqlite'))).toBe(true)
    expect(existsSync(join(host.registry.stateDirOf(beta.id), 'orchestrator.sqlite'))).toBe(true)
    expect(ca.store.triggers.get('shared-request')).toMatchObject({ text: 'alpha request' })
    expect(cb.store.triggers.get('shared-request')).toMatchObject({ text: 'beta request' })
    expect(ca.store.tickets.list().map(ticket => ticket.id)).toEqual([acceptedA.ticketId])
    expect(cb.store.tickets.list().map(ticket => ticket.id)).toEqual([acceptedB.ticketId])

    // Worker Sessions are namespaced per project, run in each project's own execution directory, and are isolated even for the same ticket key.
    expect(acceptedA.sessionId).toBe(workerSessionId(acceptedA.ticketId, alpha.id))
    expect(acceptedB.sessionId).toBe(workerSessionId(acceptedB.ticketId, beta.id))
    expect(acceptedA.sessionId).not.toBe(acceptedB.sessionId)
    expect(projectOfSession(acceptedA.sessionId)).toBe(alpha.id)
    expect(projectOfSession(acceptedB.sessionId)).toBe(beta.id)
    expect(workerSessionId('shared-ticket', alpha.id)).not.toBe(workerSessionId('shared-ticket', beta.id))
    expect(host.agents.get(acceptedA.sessionId)?.status).toBe('running')
    expect(host.agents.get(acceptedB.sessionId)?.status).toBe('running')
    expect(ca.sessions.sessionRole(acceptedA.sessionId)).toBe('worker')
    expect(cb.sessions.sessionRole(acceptedB.sessionId)).toBe('worker')
    expect(ca.store.tickets.get(acceptedA.ticketId)!.execution?.directory).toContain(join(host.registry.stateDirOf(alpha.id), 'work'))
    expect(cb.store.tickets.get(acceptedB.ticketId)!.execution?.directory).toContain(join(host.registry.stateDirOf(beta.id), 'work'))
    expect(host.host.scheduler.active()).toBe(2)
    expect(host.host.scheduler.active(alpha.id)).toBe(1)
    expect(host.host.scheduler.active(beta.id)).toBe(1)

    // Worker shell tools inject only the owning project's identity.
    await host.runTool(acceptedA.sessionId, 'bash', { command: 'echo alpha' })
    await host.runTool(acceptedB.sessionId, 'bash', { command: 'echo beta' })
    expect(host.shellCalls).toContainEqual({ sessionId: acceptedA.sessionId, tool: 'bash',
      args: { command: `export SUPERAGENT_PROJECT_ID='${alpha.id}'; echo alpha` } })
    expect(host.shellCalls).toContainEqual({ sessionId: acceptedB.sessionId, tool: 'bash',
      args: { command: `export SUPERAGENT_PROJECT_ID='${beta.id}'; echo beta` } })

    // Pausing alpha gates alpha's incoming work while beta continues evaluating and recording decisions.
    await host.host.projectAction(alpha.id, 'pause')
    ca.receive(manual('alpha-paused', 'wait until resume'))
    await ca.idle()
    expect(ca.store.triggers.get('alpha-paused')).toBeTruthy()
    expect(ca.store.threads.get('manual:alpha-paused')?.evaluating).toBeUndefined()

    cb.receive(manual('beta-while-alpha-paused', 'still active'))
    await cb.idle()
    const betaDecision = await host.runTool(cb.masterId, 'orchestrator_route', {
      decisions: [{ kind: 'ignore', trigger_id: 'beta-while-alpha-paused', reason: 'no change needed' }],
    }) as { results: { decision?: string }[] }
    expect(betaDecision.results[0]?.decision).toBe('ignore')
    expect(cb.store.decisions.byThread('manual:beta-while-alpha-paused')).toHaveLength(1)
    expect(ca.store.decisions.byThread('manual:alpha-paused')).toEqual([])

    await host.host.projectAction(alpha.id, 'resume')
    await ca.idle()
    const resumedDecision = await host.runTool(ca.masterId, 'orchestrator_route', {
      decisions: [{ kind: 'ignore', trigger_id: 'alpha-paused', reason: 'resumed and settled' }],
    }) as { results: { decision?: string }[] }
    expect(resumedDecision.results[0]?.decision).toBe('ignore')
    expect(ca.store.decisions.byThread('manual:alpha-paused')).toHaveLength(1)
  }, 30_000)

  it('wakes a waiting project when scheduler.refresh sees higher global capacity', async () => {
    h = await startHostRuntime()
    const host = h
    host.host.hostConfig.update({ globalMaxWorkers: 1 })
    const alpha = host.registry.create({ name: 'Alpha Limit', rootPath: host.dir('alpha-limit') })
    const beta = host.registry.create({ name: 'Beta Limit', rootPath: host.dir('beta-limit') })
    const ca = await host.host.ensureCell(alpha.id), cb = await host.host.ensureCell(beta.id)
    allowManual(ca); allowManual(cb)
    const acceptedA = await acceptManual(host, ca, 'alpha-limit')
    const acceptedB = await acceptManual(host, cb, 'beta-limit')
    expect(host.agents.get(acceptedA.sessionId)?.status).toBe('running')
    expect(host.agents.has(acceptedB.sessionId)).toBe(false)
    expect(host.host.scheduler.active()).toBe(1)
    expect(host.host.scheduler.queued(beta.id)).toBe(1)
    expect(cb.store.tickets.get(acceptedB.ticketId)!.assignments[0]!.state).toBe('pending')

    host.host.hostConfig.update({ globalMaxWorkers: 2 })
    host.host.scheduler.refresh()
    await vi.waitFor(() => expect(host.agents.get(acceptedB.sessionId)?.status).toBe('running'), { timeout: 2000 })
    expect(host.host.scheduler.active()).toBe(2)
    expect(host.host.scheduler.queued(beta.id)).toBe(0)
    expect(cb.store.tickets.get(acceptedB.ticketId)!.assignments[0]!.state).toBe('running')
  }, 30_000)

  it('shares one project state across DSH and Feishu entries with idempotent duplicates and reply routing (spec §15.2)', async () => {
    let lark!: string
    h = await startHostRuntime({ probe: setupProbe, seed: directory => { lark = program(join(directory, 'lark-bot'), 'exit 0') } })
    const host = h
    host.host.sources.register(feishuKind)
    const larkCall = vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ ok: true, data: {} } as never)
    const project = host.registry.create({ name: 'Shared', rootPath: host.dir('shared') })
    seedProjectSettings(host, project.id, settings => ({ ...settings,
      sources: { ...settings.sources, feishu: { enabled: true, config: {
        cli: lark, chats: [{ chatId: 'oc_team', listen: 'mentions' }], directMessages: false,
      } } },
      policy: { ...settings.policy, sources: { ...settings.policy.sources,
        feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }], admission: {} } } },
    }))
    const cell = await host.host.ensureCell(project.id)
    expect(cell.configured()).toBe(true)
    const primary = await host.host.ensurePrimarySession(project.id)

    await host.userMessage(primary.sessionId, 'm1', '请修复 DSH 请求的问题')
    const [first, second] = await Promise.all([
      host.runTool(primary.sessionId, 'orchestrator_request', {}) as Promise<{ trigger_id: string }>,
      host.runTool(primary.sessionId, 'orchestrator_request', {}) as Promise<{ trigger_id: string }>,
    ])
    expect(second.trigger_id).toBe(first.trigger_id)
    const dshTrigger = cell.store.triggers.get(first.trigger_id)!
    expect(dshTrigger).toMatchObject({ source: 'dsh', actor: { source: 'dsh', id: 'local-operator' } })

    const feishuTrigger = feishu('11', '@bot 请修复飞书请求的问题')
    expect(cell.receive(feishuTrigger)).toBe('stored')
    expect(cell.receive(feishuTrigger)).toBe('duplicate')
    expect(cell.store.triggers.get(feishuTrigger.id)?.source).toBe('feishu')
    expect(cell.store.read.recentTriggers(0, 50).filter(item => [dshTrigger.id, feishuTrigger.id].includes(item.id))).toHaveLength(2)
    // Both entries share the project's one database, engine and tickets.
    expect(cell.store.receipts).toBeDefined()
    expect(host.host.cell(project.id)).toBe(cell)

    const routed = await host.runTool(primary.sessionId, 'orchestrator_route', {
      decisions: [
        { kind: 'accept', trigger_id: dshTrigger.id, title: 'Fix DSH request', worktree_name: 'fix-dsh', acknowledgement: '收到，修复 DSH 请求。' },
        { kind: 'accept', trigger_id: feishuTrigger.id, title: 'Fix Feishu request', worktree_name: 'fix-feishu', acknowledgement: '收到，修复飞书请求。' },
      ],
    }) as { results: { ticket?: { ticket_id: string } }[] }
    await cell.idle()
    const tickets = routed.results.map(result => result.ticket?.ticket_id)
    expect(tickets).toHaveLength(2)
    expect(new Set(tickets).size).toBe(2)
    expect(cell.store.tickets.list()).toHaveLength(2)

    // A duplicate submission/accept of the same trigger never creates another ticket.
    const duplicate = await host.runTool(primary.sessionId, 'orchestrator_route', {
      decisions: [{ kind: 'accept', trigger_id: dshTrigger.id, title: 'Fix DSH request', worktree_name: 'fix-dsh', acknowledgement: '收到，修复 DSH 请求。' }],
    }) as { results: { ticket?: { ticket_id: string }; reason?: string }[] }
    expect(duplicate.results[0]?.ticket?.ticket_id).toBe(tickets[0])
    expect(cell.store.tickets.list()).toHaveLength(2)

    // Replies go back to the originating channel: DSH delivers into the Session; Feishu posts a threaded reply.
    const dshReply: OutboundMessage = { id: 'dsh-reply-1', channel: dshTrigger.channel!, text: 'DSH 修复完成', kind: 'reply' }
    cell.outbox.send(dshReply)
    await cell.outbox.sent()
    expect(cell.outbox.status(dshReply.id)).toBe('sent')
    expect(host.deliveries.mock.calls.some(([delivery]) => delivery.sessionId === primary.sessionId && delivery.text === 'DSH 修复完成')).toBe(true)

    larkCall.mockClear()
    const feishuReply: OutboundMessage = { id: 'feishu-reply-1', channel: feishuTrigger.channel!, text: '飞书修复完成', kind: 'reply' }
    cell.outbox.send(feishuReply)
    await cell.outbox.sent()
    expect(cell.outbox.status(feishuReply.id)).toBe('sent')
    expect(JSON.stringify(larkCall.mock.calls)).toContain('+messages-reply')
    expect(JSON.stringify(larkCall.mock.calls)).toContain('om_11')
    expect(JSON.stringify(larkCall.mock.calls)).toContain('飞书修复完成')
  }, 30_000)

  it('filters revoked DSH operators via policy and synchronizes operatorId changes with the allowlist and audit', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Operator', rootPath: host.dir('operator') })
    const cell = await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    expect(cell.store.settings().operatorId).toBe('local-operator')

    await host.userMessage(primary.sessionId, 'm1', 'first request')
    const first = await host.runTool(primary.sessionId, 'orchestrator_request', {}) as { trigger_id: string }
    await cell.idle()
    await host.runTool(primary.sessionId, 'orchestrator_route', {
      decisions: [{ kind: 'ignore', trigger_id: first.trigger_id, reason: 'first handled' }],
    })

    // Revoking the operator from the dsh allowlist filters their next DSH request under the normal Policy gate.
    const settings = cell.store.settings()
    const dsh = settings.policy.sources.dsh ?? { allowed: [], admission: {} }
    await cell.settings.save('policy', {
      ...settings.policy,
      sources: { ...settings.policy.sources, dsh: { ...dsh, allowed: dsh.allowed.filter(entry => entry.id !== 'local-operator') } },
    }, cell.store.blockRevision('policy'), 'panel')
    expect(cell.store.settings().policy.sources.dsh?.allowed.some(entry => entry.id === 'local-operator')).toBe(false)

    host.deliveries.mockClear()
    await host.userMessage(primary.sessionId, 'm2', 'revoked request')
    const revoked = await host.runTool(primary.sessionId, 'orchestrator_request', {}) as { trigger_id: string }
    await cell.idle()
    const revokedTrigger = cell.store.triggers.get(revoked.trigger_id)!
    expect(revokedTrigger.actor).toEqual({ source: 'dsh', id: 'local-operator' })
    const threadKey = `dsh:${primary.sessionId}`
    expect(cell.store.decisions.byThread(threadKey)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'ignore', reason: expect.arrayContaining([expect.objectContaining({ code: 'not_a_member', triggerId: revoked.trigger_id })]) }),
    ]))
    expect(host.deliveries.mock.calls.some(([delivery]) => delivery.text.includes(revoked.trigger_id))).toBe(false)

    // Changing operatorId updates settings, the dsh allowlist, and writes exactly one operator audit event.
    const saved = await cell.settings.save('operator', { operatorId: 'bob' }, cell.store.blockRevision('operator'), 'panel')
    expect(saved.saved).toBe(true)
    expect(cell.store.settings().operatorId).toBe('bob')
    expect(cell.store.settings().policy.sources.dsh?.allowed).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'bob' })]))
    const audit = new SecurityService({ kv: cell.store }).events({ action: 'settings.operator' })
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ action: 'settings.operator', subject: 'bob', outcome: 'ok',
      detail: { previous: 'local-operator', operatorId: 'bob', origin: 'panel' } })

    host.deliveries.mockClear()
    await host.userMessage(primary.sessionId, 'm3', 'bob request')
    const asBob = await host.runTool(primary.sessionId, 'orchestrator_request', {}) as { trigger_id: string }
    expect(cell.store.triggers.get(asBob.trigger_id)?.actor).toEqual({ source: 'dsh', id: 'bob' })
    await cell.idle()
    expect(host.deliveries.mock.calls.some(([delivery]) => delivery.text.includes(asBob.trigger_id))).toBe(true)
    await host.runTool(primary.sessionId, 'orchestrator_route', {
      decisions: [{ kind: 'ignore', trigger_id: asBob.trigger_id, reason: 'bob handled' }],
    })
  }, 30_000)

  it('restores the primary DSH brain from fallback with held reply replay, checkpoint context, and stale lease rejection (spec §15.3)', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Fallback', rootPath: host.dir('fallback') })
    const cell = await host.host.ensureCell(project.id)
    allowManual(cell)
    const primary = await host.host.ensurePrimarySession(project.id)
    expect(host.sessionHeaders.get(primary.sessionId)).toMatchObject({ cwd: project.rootPath, agentPreset: PROJECT_PRESET })
    expect(host.workspaceSessions.get(realpathSync(project.rootPath!))).toContain(primary.sessionId)
    expect(cell.sessions.sessionRole(primary.sessionId)).toBe('primary')
    expect(host.host.projectSessions.lease(project.id)).toMatchObject({ activeSessionId: primary.sessionId, role: 'primary' })

    await host.userMessage(primary.sessionId, 'm1', 'please fix the primary task')
    const request = await host.runTool(primary.sessionId, 'orchestrator_request', {}) as { trigger_id: string }
    const accepted = await host.runTool(primary.sessionId, 'orchestrator_route', {
      decisions: [{ kind: 'accept', trigger_id: request.trigger_id, title: 'Fix primary task', worktree_name: 'fix-primary', acknowledgement: '收到，修复主任务。' }],
    }) as { results: { ticket?: { ticket_id: string } }[] }
    await cell.idle()
    const t1 = accepted.results[0]?.ticket?.ticket_id
    expect(t1).toBeTruthy()

    const logical = cell.logicalMasterId
    await host.archiveSession(primary.sessionId)
    expect(host.workspaceRegistry.archivedSessionIds).toContain(primary.sessionId)

    const held: OutboundMessage = { id: 'held-primary-reply', channel: { source: 'dsh', thread: `dsh:${primary.sessionId}`,
      address: { sessionId: primary.sessionId } }, text: '待恢复后发送的结果', kind: 'reply' }
    cell.outbox.send(held)
    await cell.outbox.sent()
    expect(cell.outbox.status(held.id)).toBe('pending')
    expect((await host.api('GET', `projects/${project.id}/state`)).body).toMatchObject({ held: [expect.objectContaining({ id: held.id, sessionId: primary.sessionId })] })
    expect(host.deliveries.mock.calls.some(([delivery]) => delivery.text === held.text)).toBe(false)

    // A background trigger automatically activates the headless fallback brain and is processed there.
    host.receiveInCell(project.id, manual('bg-after-archive', 'background work'))
    await cell.idle()
    const fallback = cell.masterId
    expect(fallback).not.toBe(primary.sessionId)
    expect(host.host.projectSessions.lease(project.id)).toMatchObject({ activeSessionId: fallback, role: 'fallback', logicalMasterId: logical })
    expect(host.deliveries.mock.calls.some(([delivery]) => delivery.sessionId === fallback && delivery.text.includes('bg-after-archive'))).toBe(true)
    const bgAccepted = await host.runTool(fallback, 'orchestrator_route', {
      decisions: [{ kind: 'accept', trigger_id: 'bg-after-archive', title: 'Fix background work', worktree_name: 'fix-bg', acknowledgement: '收到，处理后台任务。' }],
    }) as { results: { ticket?: { ticket_id: string } }[] }
    await cell.idle()
    const t2 = bgAccepted.results[0]?.ticket?.ticket_id
    expect(t2).toBeTruthy()
    expect(cell.store.decisions.byThread('manual:bg-after-archive')).toHaveLength(1)

    host.receiveInCell(project.id, manual('bg-stale'))
    await cell.idle()
    expect(cell.store.decisions.byThread('manual:bg-stale')).toEqual([])
    const fallbackAgent = host.agents.get(fallback)!
    fallbackAgent.status = 'running'
    const leaseBefore = host.host.projectSessions.lease(project.id)!

    const reopening = host.host.ensurePrimarySession(project.id)
    // A tool call from the old brain that reaches the mailbox during handoff must fail stale and record no decision.
    const staleCall = host.runTool(fallback, 'orchestrator_route', {
      decisions: [{ kind: 'ignore', trigger_id: 'bg-stale', reason: 'old brain' }],
    })
    await expect(staleCall).rejects.toThrow(/stale|not the active brain/i)
    await expect(reopening).resolves.toEqual({ sessionId: primary.sessionId, created: false })

    const leaseAfter = host.host.projectSessions.lease(project.id)!
    expect(cell.masterId).toBe(primary.sessionId)
    expect(cell.logicalMasterId).toBe(logical)
    expect(cell.contextGovernor.session()).toMatchObject({ logicalMasterId: logical, physicalSessionId: primary.sessionId })
    expect(leaseAfter).toMatchObject({ activeSessionId: primary.sessionId, role: 'primary', logicalMasterId: logical })
    expect(leaseAfter.epoch).toBeGreaterThan(leaseBefore.epoch)
    expect(leaseAfter.leaseToken).not.toBe(leaseBefore.leaseToken)
    expect(host.workspaceRegistry.archivedSessionIds).toContain(fallback)
    expect(host.workspaceRegistry.archivedSessionIds).not.toContain(primary.sessionId)
    expect(cell.contextGovernor.checkpoints().length).toBeGreaterThan(0)
    expect(cell.store.decisions.byThread('manual:bg-after-archive')).toHaveLength(1)
    expect(cell.store.decisions.byThread('manual:bg-stale')).toEqual([])

    const primaryDeliveries = host.deliveries.mock.calls.map(([delivery]) => delivery).filter(delivery => delivery.sessionId === primary.sessionId)
    const restorations = primaryDeliveries.map(delivery => {
      try { return JSON.parse(delivery.text) as { kind?: string; checkpoint_id?: string; snapshot?: { active_tickets?: { id: string }[] } } }
      catch { return undefined }
    }).filter(payload => payload?.kind === 'router_context_restored')
    expect(restorations.length).toBeGreaterThan(0)
    const restoration = restorations.at(-1)
    expect(restoration).toMatchObject({ kind: 'router_context_restored', checkpoint_id: expect.any(String) })
    expect(restoration?.snapshot?.active_tickets?.map(ticket => ticket.id)).toEqual(expect.arrayContaining([t1, t2]))

    // The held reply was retained while archived and replayed exactly once after reopening.
    expect(cell.outbox.status(held.id)).toBe('sent')
    expect(primaryDeliveries.filter(delivery => delivery.text === held.text)).toHaveLength(1)
    await cell.outbox.replayPending('dsh')
    expect(host.deliveries.mock.calls.map(([delivery]) => delivery).filter(delivery => delivery.sessionId === primary.sessionId && delivery.text === held.text)).toHaveLength(1)

    // The stale brain stays fenced after handoff; the active primary brain records exactly one decision.
    await expect(host.runTool(fallback, 'orchestrator_route', {
      decisions: [{ kind: 'ignore', trigger_id: 'bg-stale', reason: 'stale again' }],
    })).rejects.toThrow(/stale|not the active brain/i)
    expect(cell.store.decisions.byThread('manual:bg-stale')).toEqual([])
    const decided = await host.runTool(primary.sessionId, 'orchestrator_route', {
      decisions: [{ kind: 'ignore', trigger_id: 'bg-stale', reason: 'handled by primary' }],
    }) as { results: { decision?: string }[] }
    expect(decided.results[0]?.decision).toBe('ignore')
    expect(cell.store.decisions.byThread('manual:bg-stale')).toHaveLength(1)
  }, 30_000)

  it('keeps entry Sessions workspace-bound and limited to request/read/status tools without conflicting with the primary Session', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Entry', rootPath: host.dir('entry-project') })
    const cell = await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    const root = realpathSync(project.rootPath!)
    expect(host.workspaceSessions.get(root)).toContain(primary.sessionId)
    expect(host.sessionHeaders.get(primary.sessionId)).toMatchObject({ cwd: project.rootPath, workspaceId: root, agentPreset: PROJECT_PRESET })
    expect(host.host.entryBindings.find('dsh-session', primary.sessionId)).toBe(project.id)

    await host.controller.create({ sessionId: 'session-entry-1', cwd: project.rootPath, agentPreset: PROJECT_PRESET })
    await host.emitAgentCreated('session-entry-1')
    await vi.waitFor(() => expect(host.tools.get('session-entry-1')?.has('orchestrator_request')).toBe(true))
    expect(cell.sessions.sessionRole('session-entry-1')).toBe('entry')
    expect(host.host.projectSessions.bindSession('session-entry-1', project.rootPath!)).toEqual({
      projectId: project.id, sessionId: 'session-entry-1', role: 'entry',
    })
    expect([...host.tools.get('session-entry-1')!.keys()].sort()).toEqual([
      'orchestrator_read', 'orchestrator_request', 'orchestrator_ticket_request_status',
    ])
    expect(host.workspaceSessions.get(root)).toContain('session-entry-1')
    await expect(host.runTool('session-entry-1', 'orchestrator_route', { decisions: [] })).rejects.toThrow(/not registered/i)
    await expect(host.runTool('session-entry-1', 'orchestrator_reply', { ticket_id: 'missing', purpose: 'answer', text: 'x' })).rejects.toThrow(/not registered/i)

    await host.userMessage('session-entry-1', 'e1', '请查看这个问题')
    const entryRequest = await host.runTool('session-entry-1', 'orchestrator_request', {}) as { trigger_id: string }
    const trigger = cell.store.triggers.get(entryRequest.trigger_id)!
    expect(trigger).toMatchObject({ source: 'dsh', actor: { source: 'dsh', id: 'local-operator' }, meta: { messageId: 'e1' } })
    await host.runTool(primary.sessionId, 'orchestrator_route', {
      decisions: [{ kind: 'accept', trigger_id: trigger.id, title: 'Fix entry request', worktree_name: 'fix-entry', acknowledgement: '收到，查看入口请求。' }],
    })
    await cell.idle()
    expect(cell.store.tickets.list()).toHaveLength(1)
    await expect(host.host.ensurePrimarySession(project.id)).resolves.toEqual({ sessionId: primary.sessionId, created: false })
  }, 30_000)

  it('enforces binding conflicts on pause/archive/restore and rejects overlapping project/execution roots (spec §15.4)', async () => {
    let lark!: string
    h = await startHostRuntime({ probe: setupProbe, seed: directory => { lark = program(join(directory, 'lark-bot'), 'exit 0') } })
    const host = h
    host.host.sources.register(feishuKind)
    const alpha = host.registry.create({ name: 'Alpha Bind', rootPath: host.dir('alpha-bind'), repository: 'acme/a' })
    const beta = host.registry.create({ name: 'Beta Bind', rootPath: host.dir('beta-bind'), repository: 'acme/b' })
    const ca = await host.host.ensureCell(alpha.id), cb = await host.host.ensureCell(beta.id)

    // Conflicting repository bindings are rejected by the registry and HTTP API.
    expect(() => host.registry.create({ name: 'Duplicate', rootPath: host.dir('duplicate'), repository: 'ACME/A' })).toThrow(/repository|bound/i)
    const duplicateApi = await host.api('POST', 'projects', { name: 'Duplicate API', rootPath: host.dir('duplicate-api'), repository: 'ACME/A' })
    expect(duplicateApi.status).toBe(409)
    expect(String(duplicateApi.body.error)).toMatch(/repository|bound/i)

    // Conflicting Feishu chat bindings are rejected atomically.
    await saveFeishu(ca, lark, ['oc_shared'])
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_shared`)).toBe(alpha.id)
    const beforeBeta = host.host.cell(beta.id)
    await expect(saveFeishu(cb, lark, ['oc_shared'])).rejects.toThrow(/conflict/i)
    expect(host.host.cell(beta.id)).toBe(beforeBeta)
    expect(host.host.cell(beta.id)!.store.settings().sources.feishu).toBeUndefined()
    expect(host.host.entryBindings.list().filter(binding => binding.projectId === beta.id).map(binding => binding.kind)).toEqual(['github-repo'])
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_shared`)).toBe(alpha.id)
    await saveFeishu(cb, lark, ['oc_b'])
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBe(beta.id)

    // Paused projects retain their bindings; archival releases repository and Feishu bindings and env wiring.
    await host.host.projectAction(beta.id, 'pause')
    expect(host.host.entryBindings.find('github-repo', 'acme/b')).toBe(beta.id)
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBe(beta.id)
    await host.host.projectAction(beta.id, 'archive')
    expect(host.host.entryBindings.find('github-repo', 'acme/b')).toBeUndefined()
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBeUndefined()
    expect(existsSync(join(host.registry.stateDirOf(beta.id), 'env.json'))).toBe(false)

    // Alpha claims the released repository/chat; restoring beta then fails with a visible conflict and stays archived.
    host.registry.update(alpha.id, { repository: 'acme/b' })
    await host.host.reloadCell(alpha.id)
    const caReloaded = await host.host.ensureCell(alpha.id)
    await saveFeishu(caReloaded, lark, ['oc_shared', 'oc_b'])
    expect(host.host.entryBindings.find('github-repo', 'acme/b')).toBe(alpha.id)
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBe(alpha.id)
    await expect(host.host.projectAction(beta.id, 'restore')).rejects.toThrow(/conflict/i)
    expect(host.registry.get(beta.id)?.status).toBe('archived')
    expect(host.host.cell(beta.id)).toBeUndefined()
    expect(host.host.entryBindings.find('github-repo', 'acme/b')).toBe(alpha.id)
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBe(alpha.id)

    // Once the conflicts are released, restore reclaims beta's bindings in paused state; removing it releases them again.
    host.registry.update(alpha.id, { repository: 'acme/a2' })
    await host.host.reloadCell(alpha.id)
    const caAgain = await host.host.ensureCell(alpha.id)
    await saveFeishu(caAgain, lark, ['oc_shared'])
    const restored = await host.host.projectAction(beta.id, 'restore')
    expect(restored.status).toBe('paused')
    expect(host.host.cell(beta.id)).toBeUndefined()
    expect(host.host.entryBindings.find('github-repo', 'acme/b')).toBe(beta.id)
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBe(beta.id)
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_shared`)).toBe(alpha.id)
    host.registry.remove(beta.id)
    expect(host.host.entryBindings.list().filter(binding => binding.projectId === beta.id)).toEqual([])
    expect(host.host.entryBindings.find('github-repo', 'acme/b')).toBeUndefined()
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBeUndefined()

    // Root and execution-root overlaps/nesting are rejected before changing another project.
    const nested = join(alpha.rootPath!, 'nested-project')
    mkdirSync(nested)
    expect(() => host.registry.create({ name: 'Nested', rootPath: nested })).toThrow(/overlap/i)
    const nestedApi = await host.api('POST', 'projects', { name: 'Nested API', rootPath: nested })
    expect(nestedApi.status).toBe(409)
    expect(String(nestedApi.body.error)).toMatch(/overlap/i)
    const gamma = host.registry.create({ name: 'Gamma Overlap', rootPath: host.dir('gamma-overlap') })
    const gammaCell = await host.host.ensureCell(gamma.id)
    const nestedExecutionRootPath = join(host.registry.stateDirOf(alpha.id), 'work', 'nested-project-root')
    mkdirSync(nestedExecutionRootPath, { recursive: true })
    const patchedRoot = await host.api('PATCH', `projects/${gamma.id}`, { rootPath: nestedExecutionRootPath })
    expect(patchedRoot.status).toBe(409)
    expect(String(patchedRoot.body.error)).toMatch(/overlap/i)
    expect(host.registry.get(gamma.id)?.rootPath).toBe(gamma.rootPath)
    const createdNested = await host.api('POST', 'projects', { name: 'Nested In Work', rootPath: nestedExecutionRootPath })
    expect(createdNested.status).toBe(409)
    expect(String(createdNested.body.error)).toMatch(/overlap/i)
    expect(host.registry.list().map(project => project.id)).not.toContain('nested-in-work')
    const overlapExec = join(alpha.rootPath!, 'overlapping-work')
    mkdirSync(overlapExec)
    const executorBlock = gammaCell.settings.block('executor')
    await expect(gammaCell.settings.save('executor', { ...executorBlock.value as Record<string, unknown>, directory: overlapExec },
      executorBlock.revision, 'panel')).rejects.toThrow(/overlap/i)
    expect(gammaCell.store.settings().executor.directory).toBe('')
    const nestedExec = join(alpha.rootPath!, 'nested-work')
    mkdirSync(nestedExec)
    await expect(gammaCell.settings.save('executor', { ...executorBlock.value as Record<string, unknown>, directory: nestedExec },
      executorBlock.revision, 'panel')).rejects.toThrow(/overlap/i)
    expect(gammaCell.store.settings().executor.directory).toBe('')
  }, 30_000)

  it('routes generated gh/lark-cli/git via per-project environments and rejects cross-project mismatches without mutating global env (spec §15.5)', async () => {
    let ghA!: string, ghB!: string, larkA!: string, larkB!: string
    h = await startHostRuntime({ probe: setupProbe, seed: directory => {
      ghA = program(join(directory, 'gh-a'), 'echo A "$@"')
      ghB = program(join(directory, 'gh-b'), 'echo B "$@"')
      larkA = program(join(directory, 'lark-a'), 'echo LA "$@"')
      larkB = program(join(directory, 'lark-b'), 'echo LB "$@"')
    } })
    const host = h
    host.host.sources.register(feishuKind)
    const alpha = host.registry.create({ name: 'Alpha Env', rootPath: host.dir('alpha-env'), repository: 'acme/one' })
    const beta = host.registry.create({ name: 'Beta Env', rootPath: host.dir('beta-env'), repository: 'acme/two' })
    for (const [id, gh, lark, chat] of [
      [alpha.id, ghA, larkA, 'oc_a'], [beta.id, ghB, larkB, 'oc_b'],
    ] as const) {
      seedProjectSettings(host, id, settings => ({ ...settings, sources: { ...settings.sources,
        github: { enabled: true, config: { repository: '', cli: gh } },
        feishu: { enabled: true, config: { cli: lark, chats: [{ chatId: chat, listen: 'mentions' }], directMessages: false } } } }))
    }
    const ca = await host.host.ensureCell(alpha.id), cb = await host.host.ensureCell(beta.id)
    expect(ca.configured()).toBe(true)
    expect(cb.configured()).toBe(true)
    const rootA = realpathSync(alpha.rootPath!), rootB = realpathSync(beta.rootPath!)
    const workA = join(host.registry.stateDirOf(alpha.id), 'work'), workB = join(host.registry.stateDirOf(beta.id), 'work')
    const binDir = join(host.directory, 'worker-bin')
    const envA = JSON.parse(readFileSync(join(host.registry.stateDirOf(alpha.id), 'env.json'), 'utf8')) as Record<string, unknown>
    const envB = JSON.parse(readFileSync(join(host.registry.stateDirOf(beta.id), 'env.json'), 'utf8')) as Record<string, unknown>
    expect(envA).toMatchObject({ projectId: alpha.id, rootPath: rootA, executionRoot: workA, githubCli: ghA, feishuCli: larkA })
    expect(envB).toMatchObject({ projectId: beta.id, rootPath: rootB, executionRoot: workB, githubCli: ghB, feishuCli: larkB })

    expect(runShim(binDir, 'gh', ['api', 'user'], rootA, alpha.id)).toContain('A api user')
    expect(runShim(binDir, 'gh', ['api', 'user'], rootB, beta.id)).toContain('B api user')
    expect(runShim(binDir, 'lark-cli', ['im', '+chat-list'], rootA, alpha.id)).toContain('LA im +chat-list')
    expect(runShim(binDir, 'lark-cli', ['im', '+chat-list'], rootB, beta.id)).toContain('LB im +chat-list')
    expect(runShim(binDir, 'gh', ['api', 'user'], workA, alpha.id)).toContain('A api user')
    expect(runShim(binDir, 'gh', ['api', 'user'], workB, beta.id)).toContain('B api user')

    // A worker `cd` into another project (or unknown dir/missing identity) fails closed before reaching any CLI.
    expect(() => runShim(binDir, 'gh', ['api', 'user'], rootB, alpha.id)).toThrow()
    expect(() => runShim(binDir, 'gh', ['api', 'user'], rootA, beta.id)).toThrow()
    expect(() => runShim(binDir, 'lark-cli', ['im'], rootB, alpha.id)).toThrow()
    expect(() => runShim(binDir, 'gh', ['api', 'user'], workB, alpha.id)).toThrow()
    expect(() => runShim(binDir, 'gh', ['api', 'user'], rootA)).toThrow()
    expect(() => runShim(binDir, 'gh', ['api', 'user'], host.dir('unknown-env'), alpha.id)).toThrow()

    const hostGit = join(host.directory, 'worker-gitconfig')
    const gitConfig = readFileSync(hostGit, 'utf8')
    expect(gitConfig).toContain(`includeIf "gitdir:${rootA}/"`)
    expect(gitConfig).toContain(`includeIf "gitdir:${rootB}/"`)
    expect(gitConfig).toContain(`includeIf "gitdir:${workA}/"`)
    expect(gitConfig).toContain(`includeIf "gitdir:${workB}/"`)
    const safeGit = gitEnv({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
    execFileSync('git', ['init', '-q', rootA], { env: safeGit })
    execFileSync('git', ['init', '-q', rootB], { env: safeGit })
    const helper = (root: string): string => execFileSync('git',
      ['-C', root, 'config', '--file', hostGit, '--includes', '--get', 'credential.https://github.com.helper'],
      { encoding: 'utf8', env: safeGit }).trim()
    expect(helper(rootA)).toContain(ghA)
    expect(helper(rootB)).toContain(ghB)

    // Project cell settings changes never rewrite the host process environment.
    const path = host.originalPath
    const globalGit = process.env.GIT_CONFIG_GLOBAL
    const block = cb.settings.block('executor')
    await cb.settings.save('executor', { ...block.value as Record<string, unknown>, blockedCommands: ['curl'] }, block.revision, 'panel')
    expect(existsSync(join(binDir, 'curl'))).toBe(true)
    expect(process.env.PATH).toBe(path)
    expect(process.env.GIT_CONFIG_GLOBAL).toBe(globalGit)
    expect(process.env.SUPERAGENT_PROJECT_ID).toBeUndefined()
  }, 30_000)

  it('initializes and processes Manual and DSH requests in a non-code local project without GitHub (spec §15.5)', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Local Notes', rootPath: host.dir('local-notes') })
    expect(project.repository).toBeUndefined()
    const cell = await host.host.ensureCell(project.id)
    expect(cell.configured()).toBe(true)
    expect(cell.setupProblem).toBeUndefined()
    const env = JSON.parse(readFileSync(join(host.registry.stateDirOf(project.id), 'env.json'), 'utf8')) as Record<string, unknown>
    expect(env).toMatchObject({ projectId: project.id, rootPath: realpathSync(project.rootPath!), executionRoot: join(host.registry.stateDirOf(project.id), 'work') })
    expect(env.githubCli).toBeUndefined()
    expect(env.feishuCli).toBeUndefined()

    allowManual(cell)
    const primary = await host.host.ensurePrimarySession(project.id)
    await host.userMessage(primary.sessionId, 'local-m1', '整理本周项目笔记')
    const dshRequest = await host.runTool(primary.sessionId, 'orchestrator_request', {}) as { trigger_id: string }
    cell.receive(manual('local-manual', '整理会议记录'))
    await cell.idle()
    const routed = await host.runTool(primary.sessionId, 'orchestrator_route', {
      decisions: [
        { kind: 'accept', trigger_id: dshRequest.trigger_id, title: '整理项目笔记', worktree_name: 'study-notes', acknowledgement: '收到，整理笔记。' },
        { kind: 'accept', trigger_id: 'local-manual', title: '整理会议记录', worktree_name: 'meeting-notes', acknowledgement: '收到，整理会议记录。' },
      ],
    }) as { results: { ticket?: { ticket_id: string } }[] }
    await cell.idle()
    const tickets = routed.results.map(result => result.ticket?.ticket_id).filter((id): id is string => typeof id === 'string')
    expect(tickets).toHaveLength(2)
    expect(cell.store.tickets.list()).toHaveLength(2)
    expect(cell.store.triggers.get(dshRequest.trigger_id)?.source).toBe('dsh')
    expect(cell.store.triggers.get('local-manual')?.source).toBe('manual')
    for (const ticketId of tickets) {
      const worker = workerSessionId(ticketId, project.id)
      expect(worker).toContain(project.id)
      expect(host.agents.get(worker)?.status).toBe('running')
      expect(cell.store.tickets.get(ticketId)!.execution?.directory).toContain(join(host.registry.stateDirOf(project.id), 'work'))
    }
    // A non-code project without a GitHub CLI still fails closed in the dispatcher instead of borrowing another project's CLI.
    const binDir = join(host.directory, 'worker-bin')
    expect(() => runShim(binDir, 'gh', ['api', 'user'], project.rootPath!, project.id)).toThrow()
  }, 30_000)

  it('starts only one Feishu event consumer for one resolved bot shared by two project CLI wrappers and routes events (spec §15.6)', async () => {
    let larkA!: string, larkB!: string, eventsFile!: string, runsFile!: string, pidsFile!: string
    h = await startHostRuntime({ probe: setupProbe, seed: directory => {
      eventsFile = join(directory, 'feishu-events')
      runsFile = join(directory, 'lark-runs')
      pidsFile = join(directory, 'lark-pids')
      writeFileSync(eventsFile, '')
      const body = `if [ "$1" = event ]; then
  echo $$ >> '${pidsFile}'
  echo 1 >> '${runsFile}'
  echo '[event] ready' >&2
  exec tail -n +1 -f '${eventsFile}'
fi
exit 0`
      larkA = program(join(directory, 'lark-a'), body)
      larkB = program(join(directory, 'lark-b'), body)
    } })
    const host = h
    const larkRuns = () => existsSync(runsFile) ? readFileSync(runsFile, 'utf8').trim().split('\n').filter(Boolean).length : 0
    const larkPids = () => existsSync(pidsFile) ? readFileSync(pidsFile, 'utf8').trim().split('\n').filter(Boolean).map(Number) : []
    vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ chats: [], items: [], has_more: false } as never)
    const alpha = host.registry.create({ name: 'Alpha Bot', rootPath: host.dir('alpha-bot') })
    const beta = host.registry.create({ name: 'Beta Bot', rootPath: host.dir('beta-bot') })
    mountPlugin(applyFeishu, host)
    const ca = await host.host.ensureCell(alpha.id), cb = await host.host.ensureCell(beta.id)
    await saveFeishu(ca, larkA, ['oc_a'])
    await saveFeishu(cb, larkB, ['oc_b'])
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_a`)).toBe(alpha.id)
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBe(beta.id)
    await vi.waitFor(() => expect(larkRuns()).toBe(1), { timeout: 6000 })
    const fresh = (id: string) => {
      const cell = host.host.cell(id)
      try { return cell?.deployment.feishu?.appId === 'cli_bot' ? cell : undefined } catch { return undefined }
    }
    await vi.waitFor(() => { expect(fresh(alpha.id)).toBeTruthy(); expect(fresh(beta.id)).toBeTruthy() }, { timeout: 6000 })
    const cellA = fresh(alpha.id)!, cellB = fresh(beta.id)!
    await vi.waitFor(() => expect(larkRuns()).toBe(1))
    const event = (id: string, chatId: string) => JSON.stringify({ message_id: id, chat_id: chatId, chat_type: 'group',
      sender_id: 'ou_alice', sender_type: 'user', content: 'fix it', create_time: String(Date.now()),
      mentions: [{ id: 'ou_bot', name: 'Bot' }] })
    appendFileSync(eventsFile, [event('om_e2e_a', 'oc_a'), event('om_e2e_b', 'oc_b'), event('om_e2e_unknown', 'oc_unknown')].join('\n') + '\n')
    await vi.waitFor(() => expect(cellA.store.triggers.get(feishuTriggerId('om_e2e_a'))).toBeTruthy(), { timeout: 6000 })
    await vi.waitFor(() => expect(cellB.store.triggers.get(feishuTriggerId('om_e2e_b'))).toBeTruthy(), { timeout: 6000 })
    expect(cellA.store.triggers.get(feishuTriggerId('om_e2e_b'))).toBeUndefined()
    expect(cellB.store.triggers.get(feishuTriggerId('om_e2e_a'))).toBeUndefined()
    expect(cellA.store.triggers.get(feishuTriggerId('om_e2e_unknown'))).toBeUndefined()
    expect(cellB.store.triggers.get(feishuTriggerId('om_e2e_unknown'))).toBeUndefined()
    expect(new Set(larkPids()).size).toBe(1)
    expect(larkRuns()).toBe(1)
  }, 30_000)

  it('migrates legacy state through HostRuntime and serves project-scoped and legacy APIs (spec §15.7)', async () => {
    h = await startHostRuntime({ seed: directory => {
      const alphaDir = join(directory, 'workspaces', 'alpha')
      mkdirSync(alphaDir, { recursive: true })
      writeFileSync(join(directory, 'workspaces.json'), JSON.stringify({ version: 1, activeId: 'default', workspaces: [
        { id: 'default', name: 'Default', status: 'active', stateDir: directory, createdAt: NOW, updatedAt: NOW },
        { id: 'alpha', name: 'Alpha', status: 'paused', stateDir: alphaDir, createdAt: NOW, updatedAt: NOW },
      ] }))
      const def = new Store(join(directory, 'orchestrator.sqlite'))
      try {
        const current = def.settings()
        def.saveSettings(SettingsSchema.parse({ ...current,
          sources: { 'chat-intake': { enabled: true, config: { operatorId: 'alice' } } },
          executor: { ...current.executor, maxWorkers: 4 } }))
        def.triggers.save(manual('legacy-seed', '迁移前的请求'))
        def.threads.save({ key: 'manual:legacy-seed', ref: { source: 'manual', id: 'legacy-seed' }, createdAt: NOW,
          subscriptions: [], correlated: [], pending: [], meta: {} })
        def.set('metrics:quota', { globalMaxWorkers: 2, workspaceQuotas: { default: { maxWorkers: 3 } } })
      } finally { def.close() }
      const alpha = new Store(join(alphaDir, 'orchestrator.sqlite'))
      try {
        const current = alpha.settings()
        alpha.saveSettings(SettingsSchema.parse({ ...current,
          sources: { 'chat-intake': { enabled: true, config: { operatorId: 'bob' } } },
          executor: { ...current.executor, maxWorkers: 5 } }))
      } finally { alpha.close() }
    } })
    const host = h
    expect(host.registry.get('default')).toMatchObject({ id: 'default', status: 'active' })
    expect(host.registry.get('alpha')).toMatchObject({ id: 'alpha', status: 'paused', maxWorkers: 5 })
    expect(host.host.hostConfig.get().globalMaxWorkers).toBe(2)
    const cell = host.host.cell('default')
    expect(cell).toBeDefined()
    expect(cell!.store.triggers.get('legacy-seed')?.text).toBe('迁移前的请求')
    expect(cell!.store.settings()).toMatchObject({ operatorId: 'alice' })
    expect(cell!.store.settings().policy.sources.dsh?.allowed).toEqual([{ id: 'alice' }])
    expect(existsSync(join(host.registry.stateDirOf('default'), 'env.json'))).toBe(true)
    expect(existsSync(join(host.directory, 'orchestrator.sqlite'))).toBe(false)

    // Project-scoped routes serve both migrated projects; legacy unprefixed routes still delegate to default.
    const defaultState = await host.api('GET', 'projects/default/state')
    expect(defaultState.status).toBe(200)
    expect(defaultState.body).toMatchObject({ masterId: cell!.masterId })
    const alphaState = await host.api('GET', `projects/alpha/state`)
    expect(alphaState.status).toBe(200)
    expect(alphaState.body).toMatchObject({ masterId: expect.any(String) })
    const alphaCell = host.host.cell('alpha')!
    expect(alphaCell.store.settings()).toMatchObject({ operatorId: 'bob' })
    const legacyState = await host.api('GET', 'state')
    expect(legacyState.status).toBe(200)
    expect(legacyState.body).toMatchObject({ masterId: cell!.masterId,
      projects: expect.arrayContaining([expect.objectContaining({ id: 'default' }), expect.objectContaining({ id: 'alpha' })]) })
    const legacyOverview = await host.api('GET', 'overview')
    expect(legacyOverview.status).toBe(200)
    const legacyThread = await host.api('GET', 'threads/manual:legacy-seed')
    expect(legacyThread.status).toBe(200)
    expect(JSON.stringify(legacyThread.body)).toContain('legacy-seed')
    const projectThread = await host.api('GET', 'projects/default/threads/manual:legacy-seed')
    expect(projectThread.status).toBe(200)
    expect(JSON.stringify(projectThread.body)).toContain('legacy-seed')
    const legacyTrigger = await host.api('GET', 'search?q=legacy-seed')
    expect(legacyTrigger.status).toBe(200)
  }, 30_000)

  it('consumes actual DSH Session IDs for remapped workers and entries across decoration, prompts, views, usage, resources, cleanup, and active work', async () => {
    let remap = false
    const remapped = new Map<string, string>()
    let sequence = 0
    h = await startHostRuntime({ actualSessionId: requested => {
      if (!remap) return requested
      if (!requested.startsWith('worker-') && !(requested.startsWith('superagent-') && requested.includes('-entry-'))) return requested
      const existing = remapped.get(requested)
      if (existing) return existing
      const actual = requested.startsWith('worker-') ? `session-actual-worker-${++sequence}` : `session-actual-entry-${++sequence}`
      remapped.set(requested, actual)
      return actual
    } })
    const host = h
    const project = host.registry.create({ name: 'Remapped IDs', rootPath: host.dir('remapped-ids') })
    const cell = await host.host.ensureCell(project.id)
    allowManual(cell)
    const primary = await host.host.ensurePrimarySession(project.id)
    await cell.idle()
    idleAgent(host, primary.sessionId)
    expect(cell.hasActiveWork()).toBe(false)
    remap = true

    // A DSH-remapped entry Session is persisted with its role, listed, opened, transcribed, and counted as active work.
    const entryRequested = `superagent-${project.id}-entry-e1`
    await host.controller.create({ sessionId: entryRequested, cwd: project.rootPath, agentPreset: PROJECT_PRESET })
    const entryActual = remapped.get(entryRequested)!
    expect(entryActual).toMatch(/^session-actual-entry-/)
    await vi.waitFor(() => expect(host.tools.get(entryActual)?.has('orchestrator_request')).toBe(true))
    expect(cell.sessions.sessionRole(entryActual)).toBe('entry')
    expect(cell.store.get(KV.dsh.sessions)?.entries).toContain(entryActual)
    expect(host.host.entryBindings.find('dsh-session', entryActual)).toBe(project.id)
    const listedEntries = await cell.sessionView.listSessions()
    expect(listedEntries.find(session => session.id === entryActual)).toMatchObject({ role: 'entry', sessionAvailable: true })
    expect(await cell.sessionView.open(entryActual)).toMatchObject({ kind: 'session', sessionId: entryActual })
    expect(await cell.sessionView.transcript(entryActual)).toMatchObject({ sessionId: entryActual, role: 'entry' })
    host.agents.get(entryActual)!.status = 'running'
    expect(cell.hasActiveWork()).toBe(true)
    idleAgent(host, entryActual)
    await cell.idle()
    expect(cell.hasActiveWork()).toBe(false)

    // A DSH-remapped worker Session is still decorated, prompted under its actual ID, visible in ticket views, and accounted.
    const accepted = await acceptManual(host, cell, 'remap-worker')
    const workerRequested = accepted.sessionId
    const workerActual = remapped.get(workerRequested) ?? cell.sessions.sessionIdForTicket(accepted.ticketId)
    expect(workerActual).toMatch(/^session-actual-worker-/)
    expect(cell.sessions.resolveSessionId(workerRequested)).toBe(workerActual)
    expect(cell.sessions.sessionIdForTicket(accepted.ticketId)).toBe(workerActual)
    expect(cell.sessions.ticketForSession(workerActual)).toBe(accepted.ticketId)
    expect(cell.sessions.sessionRole(workerActual)).toBe('worker')
    expect(host.agents.get(workerActual)?.status).toBe('running')
    expect(host.tools.get(workerActual)?.has('orchestrator_report')).toBe(true)
    expect(host.tools.get(workerActual)?.has('orchestrator_request')).not.toBe(true)
    expect(host.deliveries.mock.calls.some(([delivery]) => delivery.sessionId === workerActual && delivery.text.includes(accepted.ticketId))).toBe(true)
    expect(JSON.stringify(await host.runTool(workerActual, 'orchestrator_read', { resource: `ticket/${accepted.ticketId}` }))).toContain(accepted.ticketId)
    const listedWorker = await cell.sessionView.listSessions()
    expect(listedWorker.find(session => session.id === workerActual)).toMatchObject({ role: 'worker', ticketId: accepted.ticketId })
    expect(await cell.sessionView.transcript(workerActual)).toMatchObject({ sessionId: workerActual, ticketId: accepted.ticketId, role: 'worker' })
    expect((await host.api('GET', `projects/${project.id}/tickets/${accepted.ticketId}`)).body)
      .toMatchObject({ sessionId: workerActual, assignments: [expect.objectContaining({ ref: workerActual })] })
    const workerAgent = host.agents.get(workerActual)!
    host.ctx.emit('session/event', (workerAgent as unknown as { session: unknown }).session as never,
      { type: 'assistant/message', data: { usage: { inputTokens: 11, outputTokens: 7 } } } as never)
    expect(cell.metrics.usageRecords({ sessionId: workerActual })).toEqual([
      expect.objectContaining({ sessionId: workerActual, ticketId: accepted.ticketId, inputTokens: 11, outputTokens: 7 }),
    ])

    // Workspace cleanup recognizes the remapped actual worker ID and archives it when idle.
    const workerDirectory = cell.store.tickets.get(accepted.ticketId)!.execution!.directory!
    const workspace = await host.workspaceRegistry.create(workerDirectory)
    await workspace.attachSession(workerActual)
    idleAgent(host, workerActual)
    expect(await cell.cleanupWorkerWorkspaces(false)).toContain(workerDirectory)
    expect(host.workspaceRegistry.archivedSessionIds).toContain(workerActual)
    expect((await host.api('GET', `projects/${project.id}/sessions`)).body)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: workerActual, role: 'worker' }),
        expect.objectContaining({ id: entryActual, role: 'entry' })]))
  }, 30_000)

  it('serializes project registry mutations with settings saves so conflicting path changes never both persist', async () => {
    h = await startHostRuntime()
    const host = h
    const alpha = host.registry.create({ name: 'Lock Alpha', rootPath: host.dir('lock-alpha') })
    const beta = host.registry.create({ name: 'Lock Beta', rootPath: host.dir('lock-beta') })
    const ca = await host.host.ensureCell(alpha.id)
    await host.host.ensureCell(beta.id)
    const shared = host.dir('lock-shared')
    const nested = host.dir('lock-shared/nested')
    const block = ca.settings.block('executor')
    const [patched, saved] = await Promise.allSettled([
      host.api('PATCH', `projects/${beta.id}`, { rootPath: nested }),
      ca.settings.save('executor', { ...block.value as Record<string, unknown>, directory: shared }, block.revision, 'panel'),
    ])
    const patchOk = patched.status === 'fulfilled' && patched.value.status === 200
    const saveOk = saved.status === 'fulfilled'
    expect(patchOk).not.toBe(saveOk)
    if (patchOk) {
      expect(host.registry.get(beta.id)?.rootPath).toBe(realpathSync(nested))
      expect(ca.store.settings().executor.directory).toBe('')
      expect(saved.status).toBe('rejected')
    } else {
      expect(patched.status).toBe('fulfilled')
      expect((patched as PromiseFulfilledResult<{ status: number }>).value.status).toBe(409)
      expect(host.registry.get(beta.id)?.rootPath).toBe(realpathSync(beta.rootPath!))
      expect(ca.store.settings().executor.directory).toBe(shared)
    }
  }, 30_000)

  it('unloads an idle project cell and wakes it from a DSH Session event with its database intact (spec §15.6)', async () => {
    h = await startHostRuntime()
    const host = h
    const project = host.registry.create({ name: 'Hibernate', rootPath: host.dir('hibernate') })
    const cell = await host.host.ensureCell(project.id)
    const primary = await host.host.ensurePrimarySession(project.id)
    idleAgent(host, primary.sessionId)
    cell.store.triggers.save(manual('kept-while-unloaded', 'still stored'))
    await host.host.unloadCell(project.id)
    expect(host.host.cell(project.id)).toBeUndefined()
    expect(existsSync(join(host.registry.stateDirOf(project.id), 'orchestrator.sqlite'))).toBe(true)

    await host.emitAgentCreated(primary.sessionId)
    await vi.waitFor(() => expect(host.host.cell(project.id)).toBeDefined())
    await vi.waitFor(() => expect(host.tools.get(primary.sessionId)?.has('orchestrator_request')).toBe(true))
    const reloaded = host.host.cell(project.id)!
    expect(reloaded.store.triggers.get('kept-while-unloaded')?.text).toBe('still stored')
    expect(reloaded.masterId).toBe(primary.sessionId)
  }, 30_000)
})
