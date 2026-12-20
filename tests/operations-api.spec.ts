/** Integration tests for the governance and operations management API on a running Runtime. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

it('exposes context governance, checkpointing, and physical Session epoch rollover', async () => {
  const first = await h.api('GET', 'context')
  expect(first.status).toBe(200)
  expect(first.body).toMatchObject({ session: { logicalMasterId: h.runtime.masterId, epoch: 1, physicalSessionId: h.runtime.masterId },
    pendingCandidates: [] })
  const resource = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'context' })
  expect(resource).toMatchObject({ snapshot: { logicalMasterId: h.runtime.logicalMasterId, epoch: 1 }, session: { epoch: 1 } })
  const checkpoint = await h.api('POST', 'context/checkpoint', { reason: 'test' })
  expect(checkpoint.status).toBe(200)
  expect(checkpoint.body).toMatchObject({ reason: 'test' })
  const nextPhysicalId = `${h.runtime.logicalMasterId}-e2`
  const rollover = await h.api('POST', 'context/rollover', { nextPhysicalId })
  expect(rollover.status).toBe(200)
  expect(rollover.body).toMatchObject({ to: nextPhysicalId, epoch: 2,
    session: { logicalMasterId: h.runtime.logicalMasterId, physicalSessionId: nextPhysicalId, epoch: 2 } })
  const after = await h.api('GET', 'context')
  expect(after.body).toMatchObject({ session: { logicalMasterId: h.runtime.logicalMasterId, physicalSessionId: nextPhysicalId, epoch: 2 } })
  expect((after.body.checkpoints as unknown[]).length).toBeGreaterThanOrEqual(2)
  expect(h.runtime.masterId).toBe(nextPhysicalId)
  const audit = await h.api('GET', 'security')
  expect((audit.body.events as { action: string }[]).some(event => event.action === 'context.rollover')).toBe(true)
})

it('rejects invalid rollover targets and rolls back the mapping when restoring the new Session fails', async () => {
  const before = h.runtime.contextGovernor.session()
  await expect(h.runtime.rolloverMasterSession('unexpected-id')).rejects.toThrow('nextPhysicalId must be')
  expect(h.runtime.contextGovernor.session()).toEqual(before)
  const ensure = vi.spyOn(h.runtime.sessions, 'ensure').mockRejectedValueOnce(new Error('session create failed'))
  try {
    await expect(h.runtime.rolloverMasterSession(`${before.logicalMasterId}-e${before.epoch + 1}`)).rejects.toThrow('session create failed')
    expect(h.runtime.contextGovernor.session()).toEqual(before)
    expect(h.runtime.masterId).toBe(before.physicalSessionId)
  } finally { ensure.mockRestore() }
})

it('creates, switches, pauses, archives, restores, exports/imports and removes isolated workspaces', async () => {
  const created = await h.api('POST', 'workspaces', { name: 'Docs Project', domain: 'knowledge' })
  expect(created.status).toBe(200)
  const workspace = created.body as { id: string; stateDir: string; status: string }
  expect(workspace).toMatchObject({ id: 'docs-project', status: 'active', domain: 'knowledge' })
  expect(workspace.stateDir).toContain('workspaces/docs-project')
  expect((await h.api('GET', 'workspaces')).body).toMatchObject({ active: { id: 'default' } })
  expect((await h.api('POST', 'workspaces/docs-project/switch')).status).toBe(200)
  expect((await h.api('GET', 'workspaces')).body).toMatchObject({ active: { id: 'docs-project' } })
  expect((await h.api('POST', 'workspaces/docs-project/action', { action: 'pause' })).body).toMatchObject({ workspace: { status: 'paused' } })
  expect((await h.api('POST', 'workspaces/docs-project/action', { action: 'resume' })).body).toMatchObject({ workspace: { status: 'active' } })
  expect((await h.api('POST', 'workspaces/docs-project/action', { action: 'archive' })).body).toMatchObject({ workspace: { status: 'archived' }, restarting: true })
  expect((await h.api('GET', 'workspaces')).body).toMatchObject({ active: { id: 'default' } })
  expect((await h.api('POST', 'workspaces/docs-project/action', { action: 'restore' })).body).toMatchObject({ workspace: { status: 'paused' } })
  const exported = await h.api('POST', 'workspaces/docs-project/export')
  expect(exported.status).toBe(200)
  expect((await h.api('POST', 'workspaces/import', { data: exported.body, overwrite: true })).status).toBe(200)
  expect((await h.api('DELETE', 'workspaces/docs-project')).body).toMatchObject({ removed: { id: 'docs-project' } })
})

it('runs the idempotent operator-only Chat Intake conversation flow', async () => {
  const notAllowed = await h.api('PUT', 'intake/config', { operatorId: 'local-operator' })
  expect(notAllowed.body).toMatchObject({ operatorId: 'local-operator', allowed: false })
  expect(h.runtime.store.settings().policy.sources['chat-intake']?.allowed ?? []).toEqual([])
  const config = await h.api('PUT', 'intake/config', { operatorId: 'local-operator', allowOperator: true })
  expect(config.body).toMatchObject({ operatorId: 'local-operator', allowed: true })
  const session = (await h.api('POST', 'intake/sessions')).body as { id: string }
  expect((await h.api('POST', `intake/sessions/${session.id}/message`, { text: 'Please add a study plan' })).body)
    .toMatchObject({ id: session.id, state: 'clarifying' })
  const proposal = (await h.api('POST', `intake/sessions/${session.id}/propose`, { title: 'Study plan', summary: 'Plan two study sessions' })).body as { token: string }
  const confirmed = await h.api('POST', `intake/sessions/${session.id}/confirm`, { token: proposal.token })
  expect(confirmed.status).toBe(200)
  expect(confirmed.body).toMatchObject({ status: 'created' })
  const duplicate = await h.api('POST', `intake/sessions/${session.id}/confirm`, { token: proposal.token })
  expect(duplicate.body).toEqual({ ...confirmed.body, status: 'duplicate' })
  const triggerId = (confirmed.body as { triggerId: string }).triggerId
  expect(h.runtime.store.triggers.get(triggerId)?.source).toBe('chat-intake')
  expect(h.runtime.store.triggers.get(triggerId)?.channel).toEqual({ source: 'chat-intake', thread: `chat-intake:${session.id}`,
    address: { sessionId: session.id } })
  await h.runtime.sources.send({ id: 'intake-out-1', channel: { source: 'chat-intake', thread: `chat-intake:${session.id}`,
    address: { sessionId: session.id } }, text: 'reply', kind: 'notice' }, h.runtime.commands)
  expect((await h.api('GET', 'intake')).body).toMatchObject({ operatorId: 'local-operator', registered: true, allowed: true,
    outbox: [expect.objectContaining({ id: 'intake-out-1' })] })
})

it('submits manual non-code domain requests and stores outbound channel messages', async () => {
  const unconfigured = await h.api('PUT', 'manual/config', { actorId: 'bob' })
  expect(unconfigured.body).toMatchObject({ actorId: 'bob', allowed: false })
  expect(h.runtime.store.settings().policy.sources.manual?.allowed.some(entry => entry.id === 'bob') ?? false).toBe(false)
  await h.api('PUT', 'manual/config', { actorId: 'alice', allowActor: true })
  expect(h.runtime.store.settings().policy.sources.manual?.allowed.some(entry => entry.id === 'alice')).toBe(true)
  const response = await h.api('POST', 'manual/triggers', { text: '整理本周学习笔记', actorId: 'alice' })
  expect(response.status).toBe(200)
  const triggerId = (response.body as { triggerId: string }).triggerId
  expect(['stored', 'duplicate']).toContain((response.body as { result: string }).result)
  expect(h.runtime.store.triggers.get(triggerId)).toMatchObject({ source: 'manual', human: true, actor: { source: 'manual', id: 'alice' } })
  const accepted = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: triggerId,
    title: '整理学习笔记', worktree_name: 'study-notes', acknowledgement: '好的，我开始整理。' }] })
  expect((accepted.results as { decision?: string }[])[0]).toMatchObject({ decision: 'accept' })
  await h.runtime.idle()
  expect(h.runtime.store.tickets.list().some(ticket => ticket.origin.triggerId === triggerId)).toBe(true)
  expect((await h.api('GET', 'manual/messages')).status).toBe(200)
})

it('reports metrics, security audit, notifications, watchdog, cleanup, ops backups, sessions and GitHub diagnostics', async () => {
  h.runtime.receive({ id: 'metrics-trigger', source: 'github', threads: [{ source: 'github', id: '1' }],
    actor: { source: 'github', id: 'alice' }, human: true, addressed: 'mention', at: new Date().toISOString(), text: 'hello',
    meta: { kind: 'issue', number: 1 } })
  await h.runtime.idle()
  h.ctx.emit('session/event', { id: 'user-private' } as never,
    { type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 80 } } } as never)
  h.ctx.emit('session/event', { id: h.runtime.masterId } as never,
    { type: 'assistant/message', data: { usage: { inputTokens: 7, outputTokens: 3 } } } as never)
  expect(h.runtime.metrics.usageSummary()).toMatchObject({ inputTokens: 7, outputTokens: 3, requests: 1 })
  expect((await h.api('GET', 'metrics')).body).toMatchObject({ quota: {}, usage: { inputTokens: 7, outputTokens: 3 } })
  expect((await h.api('PUT', 'metrics/quota', { globalMaxWorkers: 2, softLimit: true })).body).toMatchObject({ globalMaxWorkers: 2 })
  expect((await h.api('PUT', 'security/config', { untrustedMarking: false })).body).toMatchObject({ untrustedMarking: false })
  expect((await h.api('GET', 'security')).body).toMatchObject({ config: { untrustedMarking: false } })
  expect((await h.api('PUT', 'notifications/config', { defaultLevel: 'results' })).body).toMatchObject({ defaultLevel: 'results' })
  expect((await h.api('GET', 'notifications')).body).toMatchObject({ config: { defaultLevel: 'results' }, summary: { total: 0 } })
  expect((await h.api('GET', 'watchdog')).body).toMatchObject({ config: { enabled: true } })
  expect((await h.api('POST', 'watchdog/scan')).status).toBe(200)
  expect((await h.api('GET', 'cleanup')).body).toMatchObject({ config: { retentionDays: 14 } })
  expect((await h.api('POST', 'cleanup/plan', { includeOrphans: false })).status).toBe(200)
  expect((await h.api('POST', 'cleanup/run', { dryRun: true })).body).toMatchObject({ dryRun: true })
  const backup = await h.api('POST', 'ops/backup', { label: 'test' })
  expect(backup.status).toBe(200)
  const backupId = (backup.body as { id: string }).id
  expect((await h.api('GET', 'ops')).body).toMatchObject({ backups: [{ id: backupId }] })
  expect((await h.api('POST', `ops/backups/${backupId}/verify`)).body).toMatchObject({ ok: true })
  expect((await h.api('POST', `ops/backups/${backupId}/restore`, { dryRun: true })).body).toMatchObject({ restored: false })
  expect((await h.api('GET', 'ops/upgrade-check')).body).toMatchObject({ ok: true })
  const sessions = await h.api('GET', 'sessions')
  expect(sessions.status).toBe(200)
  expect((sessions.body as unknown as { role: string }[])[0]).toMatchObject({ role: 'master', id: h.runtime.masterId })
  expect((await h.api('GET', `sessions/${h.runtime.masterId}/transcript`)).body).toMatchObject({ sessionId: h.runtime.masterId, role: 'master' })
  expect((await h.api('GET', 'github/diagnostics')).status).toBe(200)
})

it('enforces notification levels and deduplicates outbound messages with secret redaction', async () => {
  await h.api('PUT', 'notifications/config', { defaultLevel: 'results' })
  const before = h.runtime.store.keys('').length
  h.runtime.outbox.send({ id: 'ack-suppressed', channel: { source: 'feishu', thread: 'feishu:oc_team:om_1', address: { chat: 'oc_team', root: 'om_1' } },
    text: 'will not send', kind: 'acknowledgement', purpose: 'acknowledgement', ticketId: 't1' })
  expect(h.runtime.outbox.status('ack-suppressed')).toBe('dropped')
  expect(h.runtime.store.receipts.get('ack-suppressed')).toMatchObject({ dropped: { reason: 'notificationPolicy' } })
  expect(h.runtime.store.keys('').length).toBeGreaterThanOrEqual(before)
  h.runtime.outbox.send({ id: 'result-token', channel: { source: 'feishu', thread: 'feishu:oc_team:om_1', address: { chat: 'oc_team', root: 'om_1' } },
    text: 'done token=ghp_abcdefghijklmnopqrstuvwxyz0123456789', kind: 'reply', purpose: 'result', ticketId: 't1' })
  expect(h.runtime.store.receipts.get('result-token')?.text).toContain('[REDACTED]')
  const history = (await h.api('GET', 'notifications')).body as { history: { messageId?: string; sent: boolean; workspace?: string }[]; summary: { suppressed: number } }
  expect(history.history.some(item => item.messageId === 'ack-suppressed' && !item.sent && item.workspace === 'default')).toBe(true)
  expect(history.summary.suppressed).toBeGreaterThanOrEqual(1)
  await h.runtime.sendReplies()
  const messages = (await h.api('GET', 'manual/messages')).body as unknown as unknown[]
  expect(messages).toEqual([])

  await h.api('PUT', 'notifications/config', { workspaceLevels: { default: 'silent' } })
  h.runtime.outbox.send({ id: 'workspace-silent', channel: { source: 'feishu', thread: 'feishu:oc_team:om_2', address: { chat: 'oc_team', root: 'om_2' } },
    text: 'workspace policy suppressed', kind: 'reply', purpose: 'result', ticketId: 't1' })
  expect(h.runtime.outbox.status('workspace-silent')).toBe('dropped')
  expect(h.runtime.store.receipts.get('workspace-silent')).toMatchObject({ dropped: { reason: 'notificationPolicy' } })

  await h.api('PUT', 'notifications/config', { defaultLevel: 'results', workspaceLevels: { default: 'all' },
    quietHours: [{ start: '00:00', end: '00:00' }] })
  const digestBefore = h.runtime.notifications.pendingDigest().length
  h.runtime.outbox.send({ id: 'quiet-result', channel: { source: 'feishu', thread: 'feishu:oc_team:om_3', address: { chat: 'oc_team', root: 'om_3' } },
    text: 'quiet result', kind: 'reply', purpose: 'result', ticketId: 't1' })
  expect(h.runtime.notifications.pendingDigest()).toHaveLength(digestBefore + 1)
  const notify = vi.spyOn(h.runtime.sessions, 'notify')
  try {
    await h.runtime.pump()
    expect(h.runtime.notifications.pendingDigest()).toEqual([])
    expect(notify.mock.calls.some(([name]) => name === 'notification-digest')).toBe(true)
  } finally { notify.mockRestore() }
})

