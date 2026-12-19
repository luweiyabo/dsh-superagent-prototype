import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AgentModel, type Agent, type ModelSelection, type ModelSelectionProjectionState } from '@deepseek-ai/dsh-agent'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel } from '../src/app/role-models.ts'

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })

interface RecordedEvent { type: string; data: unknown }
function fixture(initial: RecordedEvent[] = [], options: { provider?: string; model?: string } = { provider: 'host', model: 'default' }) {
  const ctx = new Context(); contexts.push(ctx)
  const resolve = vi.fn(async (value: ModelSelection) => ({ ...value }))
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  const events: RecordedEvent[] = [...initial]
  const header = () => [...events].reverse().find(event => event.type === 'request/header')?.data as
    { header: { config: ModelSelection } } | undefined
  const session = {
    id: SessionId('role-model'),
    requestHeader: () => header(),
    readEvents: async () => events.map((event, index) => ({ ...event, seq: index })) as unknown as readonly SessionEvent[],
    append: vi.fn((type: string, data: unknown) => {
      events.push({ type, data })
      return { type, data, seq: events.length - 1 }
    }),
  }
  const readState = (): ModelSelectionProjectionState => {
    let lastUsed: ModelSelection | null = null
    let pending: ModelSelection | null = null
    for (const event of events) {
      if (event.type === 'model/selection') pending = event.data as ModelSelection
      else if (event.type === 'request/header') {
        lastUsed = (event.data as { header: { config: ModelSelection } }).header.config
        if (pending && pending.provider === lastUsed.provider && pending.model === lastUsed.model
          && pending.reasoningEffort === lastUsed.reasoningEffort) pending = null
      }
    }
    return { lastUsed, pending }
  }
  const model = new AgentModel(readState, session as never, options)
  const agent = { ctx, session, model } as unknown as Agent
  return { ctx, agent, resolve, flush, events }
}

it('records the configured role model as a durable selection and makes it the next step model', async () => {
  const { ctx, agent, resolve, flush, events } = fixture()
  resolve.mockResolvedValueOnce({ provider: 'resolved-provider', model: 'resolved-model', reasoningEffort: ReasoningEffortId('high') })
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model', reasoningEffort: 'high' })
  expect(resolve).toHaveBeenCalledWith({ provider: 'worker-provider', model: 'worker-model', reasoningEffort: ReasoningEffortId('high') })
  expect(events).toEqual([{ type: 'model/selection', data: { provider: 'resolved-provider', model: 'resolved-model', reasoningEffort: ReasoningEffortId('high') } }])
  expect(agent.model.current()).toEqual({ provider: 'resolved-provider', model: 'resolved-model', reasoningEffort: ReasoningEffortId('high') })
  expect(flush).toHaveBeenCalledOnce()
  // A repeated initialization sees the recorded selection and leaves it alone.
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  expect(resolve).toHaveBeenCalledOnce()
  expect(events).toHaveLength(1)
  expect(flush).toHaveBeenCalledOnce()
})

it('inherits the host route while no role model is configured', async () => {
  const { ctx, agent, resolve, flush, events } = fixture()
  await initializeRoleModel(ctx, agent, null)
  expect(resolve).not.toHaveBeenCalled()
  expect(events).toEqual([])
  expect(flush).not.toHaveBeenCalled()
  expect(agent.model.current()).toEqual({ provider: 'host', model: 'default' })
})

it.each(['header', 'selection'] as const)('preserves a resumed Session with an existing %s', async kind => {
  const existing = { provider: 'existing', model: 'keep' }
  const initial: RecordedEvent[] = kind === 'header'
    ? [{ type: 'request/header', data: { header: { config: existing }, reason: 'initial' } }]
    : [{ type: 'model/selection', data: existing }]
  const { ctx, agent, resolve, flush, events } = fixture(initial)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
  expect(events).toEqual(initial)
  expect(flush).not.toHaveBeenCalled()
})

it('fails an unavailable route before recording a selection', async () => {
  const { ctx, agent, resolve, flush, events } = fixture()
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(events).toEqual([])
  expect(flush).not.toHaveBeenCalled()
})
