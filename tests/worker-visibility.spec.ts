/** Verifies worker Sessions use session-owned cwds instead of registering DSH Workspaces, with a legacy fallback. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Sessions, WORKER_PRESET, type SessionsHost } from '../src/app/sessions.ts'

let roots: string[] = []

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'worker-visibility-'))
  roots.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of roots) rmSync(directory, { recursive: true, force: true })
  roots = []
})

interface Request { sessionId: string; cwd?: string; workspaceId?: string; agentPreset?: string }

function setup(options: { failFirstCreate?: boolean; firstError?: string } = {}) {
  const directory = tempDir()
  const agent = { id: 'worker-ticket-1', session: { header: { parentSession: undefined } } }
  let created = false
  const create = vi.fn(async (request: Request) => {
    if ((options.failFirstCreate || options.firstError) && create.mock.calls.length === 1) {
      throw new Error(options.firstError ?? 'session.create does not accept cwd')
    }
    created = true
    return { sessionId: request.sessionId }
  })
  const workspaceCreate = vi.fn(async (cwd: string) => ({ id: `workspace:${cwd}` }))
  const resolveAgent = vi.fn(async () => created ? { agent } : { error: { code: 'session/not-found' } })
  const rename = vi.fn(async () => ({}))
  const context = {
    on: vi.fn(() => () => {}),
    sessionController: { create, resolveAgent, rename },
    workspaceRegistry: { create: workspaceCreate },
    permissionPresets: { set: vi.fn() },
  }
  const store = {
    tickets: { get: vi.fn(() => undefined) },
    settings: () => ({ eval: { model: null }, executor: { model: null } }),
    get: vi.fn(), set: vi.fn(), keys: vi.fn(() => []),
  }
  const host = {
    context, store,
    prompts: {}, effects: { handle: vi.fn(), enqueue: vi.fn(), idle: vi.fn(), pending: vi.fn() },
    health: {}, masterId: 'master', lifetime: new AbortController().signal,
    closing: () => false, environment: () => [], tools: () => [],
  } as unknown as SessionsHost
  return { directory, agent, create, workspaceCreate, rename, context, sessions: new Sessions(host) }
}

it('creates a worker Session with cwd and no workspaceId, without registering a DSH Workspace', async () => {
  const harness = setup()
  const agent = await harness.sessions.ensure('worker-ticket-1', harness.directory, 'Fix', 'worker')
  expect(agent).toBe(harness.agent)
  expect(harness.create).toHaveBeenCalledTimes(1)
  expect(harness.create.mock.calls[0]![0]).toEqual({ sessionId: 'worker-ticket-1', cwd: harness.directory, agentPreset: WORKER_PRESET })
  expect(harness.create.mock.calls[0]![0]).not.toHaveProperty('workspaceId')
  expect(harness.workspaceCreate).not.toHaveBeenCalled()
  expect(harness.context.permissionPresets.set).toHaveBeenCalledWith(harness.agent.session, 'danger-full-access')
  expect(harness.rename).toHaveBeenCalledWith({ sessionId: 'worker-ticket-1', title: 'Fix' })
})

it('falls back to workspaceRegistry.create and workspaceId when sessionController.create rejects cwd', async () => {
  const harness = setup({ failFirstCreate: true })
  const agent = await harness.sessions.ensure('worker-ticket-1', harness.directory, 'Fix', 'worker')
  expect(agent).toBe(harness.agent)
  expect(harness.create).toHaveBeenCalledTimes(2)
  expect(harness.create.mock.calls[0]![0]).toEqual({ sessionId: 'worker-ticket-1', cwd: harness.directory, agentPreset: WORKER_PRESET })
  expect(harness.create.mock.calls[0]![0]).not.toHaveProperty('workspaceId')
  expect(harness.workspaceCreate).toHaveBeenCalledWith(harness.directory)
  expect(harness.create.mock.calls[1]![0]).toEqual({ sessionId: 'worker-ticket-1', workspaceId: `workspace:${harness.directory}`, agentPreset: WORKER_PRESET })
  expect(harness.create.mock.calls[1]![0]).not.toHaveProperty('cwd')
  expect(harness.rename).toHaveBeenCalledWith({ sessionId: 'worker-ticket-1', title: 'Fix' })
})

it('rethrows unrelated Session creation errors without falling back to a DSH Workspace', async () => {
  const harness = setup({ firstError: 'database is locked' })
  await expect(harness.sessions.ensure('worker-ticket-1', harness.directory, 'Fix', 'worker')).rejects.toThrow('database is locked')
  expect(harness.create).toHaveBeenCalledTimes(1)
  expect(harness.workspaceCreate).not.toHaveBeenCalled()
})
