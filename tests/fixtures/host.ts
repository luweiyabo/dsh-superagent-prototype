/**
 * In-memory DSH host fixture (as in tests/runtime.spec.ts) running a configured Runtime with GitHub and Feishu sources,
 * allowed member Alice (`ou_alice`), listened chat `oc_team`, and `auto` eval mode. Stop it with `stop()`.
 */
import { Context } from '@deepseek-ai/cordis'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { vi, type Mock } from 'vitest'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import { HostRuntime } from '../../src/app/host.ts'
import { registerHostHttp } from '../../src/app/host-http.ts'
import { Runtime } from '../../src/app/runtime.ts'
import { Store } from '../../src/app/store.ts'
import { SettingsSchema } from '../../src/policy.ts'
import { feishuKind, feishuTrigger } from '../../src/sources/feishu.ts'
import { githubKind } from '../../src/sources/github.ts'
import { Commands } from '../../src/infra/commands.ts'
import { credentialHelper, workerGitConfig } from '../../src/infra/environment.ts'
import type { Trigger } from '../../src/core/index.ts'
import { testMachine } from './deployment.ts'

export const MEMBER = 'ou_alice'
export const CHAT = 'oc_team'

/** Build a Feishu mention trigger from Alice in `oc_team`, using the digits in `id` as the timestamp offset in seconds. */
export function feishu(id: string, text: string, overrides: Record<string, unknown> = {}): Trigger {
  const at = String(Date.parse('2026-09-09T00:00:00Z') + Number(id.replace(/\D/g, '') || 0) * 1000)
  return feishuTrigger({ message_id: `om_${id}`, chat_id: CHAT, chat_type: 'group', sender_id: MEMBER, sender_type: 'user', content: text, create_time: at,
    mentions: [{ id: 'ou_bot' }], ...overrides }, 'ou_bot', 'cli_bot')!
}

type RegisteredTool = { name: string; execute: (args: unknown, execution: { signal: AbortSignal }) => Promise<unknown> }
type FakeAgent = {
  id: string; status: string; inbox: { nextTurn: UserMessage[]; nextStep: UserMessage[] }
  cancel: Mock; inject: Mock<(message: UserMessage) => void>; steer: Mock<(message: UserMessage) => void>; followup: Mock<(message: UserMessage) => void>
  whenIdle: () => Promise<void>
}
/** A text message, as DSH's job tools and subagents send their notices. */
const notice = (id: string, text: string) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'tool-jobs', form: 'notice' } }) as unknown as UserMessage
type HttpHandler = (req: unknown, res: unknown) => Promise<void>
type Delivery = { sessionId: string; mode: 'queue' | 'steer'; id: string; text: string }

/**
 * DSH's job registry as the Executor uses it, with DSH's job tools: the jobs a Session can see, their events, a wait and a
 * kill. `run` starts a job a Session owns, `output` has one print, and `end` ends one, as its process does; an end no wait
 * collected reaches its owner, which it wakes when idle, as the job tools deliver it. `released` counts the waits ends
 * released.
 * @param owner - the agent of a Session, which an end reaches.
 */
export function jobRegistry(owner: (sessionId: string) => FakeAgent | undefined = () => undefined) {
  type Job = { id: string; owner: string; status: string; label?: string }
  const jobs = new Map<string, Job>()
  const listeners = new Set<{ owner: string; listener: (event: { type: string }) => void }>()
  const waits = new Map<string, ((job: Job) => void)[]>()
  let released = 0
  const emit = (job: Job, type: string) => { for (const listener of [...listeners]) if (listener.owner === job.owner) listener.listener({ type }) }
  const end = (id: string, status = 'completed') => {
    const job = jobs.get(id)!
    job.status = status
    const waiting = waits.get(id) ?? []
    waits.delete(id); released += waiting.length
    for (const wake of waiting) wake({ ...job })
    emit(job, 'settled')
    const agent = waiting.length ? undefined : owner(job.owner)
    const ended = notice(`notice-${id}`, `Job ${id} ended: ${status}`)
    if (agent?.status === 'idle') agent.followup(ended)
    else agent?.inject(ended)
  }
  const service = {
    list: vi.fn((caller: string) => [...jobs.values()].filter(job => job.owner === caller)),
    // A wait ends with the job, or fails once its signal aborts, which leaves the job's end uncollected.
    wait: vi.fn((id: string, _timeoutMs: number, _caller: string, signal?: AbortSignal) => new Promise<Job>((resolve, reject) => {
      const wake = (job: Job) => { signal?.removeEventListener('abort', abort); resolve(job) }
      const abort = () => { waits.set(id, (waits.get(id) ?? []).filter(item => item !== wake)); reject(new Error('wait aborted')) }
      waits.set(id, [...waits.get(id) ?? [], wake])
      signal?.addEventListener('abort', abort, { once: true })
    })),
    // A killed job ends a moment later, as its process does, also under a test's fake timers.
    kill: vi.fn((id: string) => { queueMicrotask(() => { end(id, 'killed') }); return 'requested' }) as Mock<(id: string) => string>,
    events: { subscribe: (filter: { owner: string }, listener: (event: { type: string }) => void) => {
      const entry = { owner: filter.owner, listener }
      listeners.add(entry)
      return () => { listeners.delete(entry) }
    } },
  }
  return { service, end, output: (id: string) => { emit(jobs.get(id)!, 'output') }, get released() { return released },
    run: (owner: string, label?: string) => { const id = `bash-${jobs.size + 1}`; jobs.set(id, { id, owner, status: 'running', label }); return id } }
}

/**
 * DSH's subagents as the Executor uses them. `spawn` starts a child of a Session, an agent while it lives, which a drain of
 * the Session's descendants refuses from then on; `settle` ends one, whose end wakes its idle parent or steers a running one
 * before a wait for the parent's children returns. Releasing or interrupting a child settles it; a drain of descendants
 * injects their ends. The catalog lists every child a Session had.
 */
export function subagentRuntime(agents: Map<string, FakeAgent>) {
  const children = new Map<string, { parent: string; live: boolean; settled: PromiseWithResolvers<void> }>()
  const closed = new Set<string>()
  const settle = (id: string, wake = true) => {
    const child = children.get(id)
    if (!child?.live) return
    child.live = false
    agents.delete(id)
    const parent = agents.get(child.parent), ended = notice(`settled-${id}`, `Subagent ${id} settled`)
    if (!wake) parent?.inject(ended)
    else if (parent?.status === 'idle') parent.followup(ended)
    else parent?.steer(ended)
    child.settled.resolve()
  }
  const service = {
    waitForChildren: vi.fn(async (parent: { id: string }) => {
      const live = [...children.values()].filter(child => child.parent === parent.id && child.live)
      await Promise.all(live.map(child => child.settled.promise))
      return live.length > 0
    }),
    listChildren: vi.fn(async (id: string) => [...children].filter(([, child]) => child.parent === id).map(([childId]) => ({ id: childId }))),
    drainChildren: vi.fn(async (_parent: { id: string }, ids: readonly string[]) => { for (const id of ids) settle(id) }),
    drainDescendants: vi.fn(async (parents: readonly { id: string }[]) => {
      for (const parent of parents) {
        closed.add(parent.id)
        for (const [id, child] of children) if (child.parent === parent.id) settle(id, false)
      }
    }),
    interrupt: vi.fn((id: string) => { settle(id) }),
  }
  const spawn = (parent: string) => {
    if (closed.has(parent)) throw new Error('DRAINING: the Session admits no new subagents')
    const id = `child-${children.size + 1}`
    children.set(id, { parent, live: true, settled: Promise.withResolvers<void>() })
    agents.set(id, { id, status: 'running', session: { header: { parentSession: parent } } } as never)
    return id
  }
  return { service, settle, spawn, live: (id: string) => !!children.get(id)?.live }
}

/** @param seed - writes to the database before the Runtime opens it, such as records an earlier version stored. */
export async function startRuntime(seed?: (store: Store) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'orchestrator-host-'))
  const AGENT = join(directory, 'agent-gh'), BOT = join(directory, 'lark-bot')
  const repository = { default_branch: 'master', permissions: { push: true } }
  vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => args[1] === 'user' ? { login: 'agent-bot' } : repository)
  vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ users: [{ member_id: MEMBER, name: 'Alice' }], has_more: false })
  vi.spyOn(Commands.prototype, 'git').mockResolvedValue('')
  vi.spyOn(Commands.prototype, 'run').mockResolvedValue('{"ok":true,"data":{}}')
  const scoped = 'git config -z --show-scope --get-regexp ^(credential\\..*|http\\..*extraheader)$'
  const answers: Record<string, string> = {
    [`${AGENT} api user`]: '{"login":"agent-bot","id":7}',
    [`${AGENT} api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}`]: '{"name":"acme/widgets","push":true}\n',
    [`${BOT} auth status`]: JSON.stringify({ appId: 'cli_bot', brand: 'feishu', identities: { bot: { status: 'ready' } } }),
    [`${BOT} config strict-mode`]: 'strict-mode: bot (source: profile)',
    [`${BOT} api GET /open-apis/bot/v3/info --as bot --format ndjson`]: '{"bot":{"open_id":"ou_bot"},"code":0,"msg":"ok"}',
    ['git config -z --show-origin --get-all credential.https://github.com.helper']: `file:${workerGitConfig(directory)}\0${credentialHelper(AGENT)}\0`,
    [scoped]: `global\0credential.helper\n\0global\0credential.https://github.com.helper\n${credentialHelper(AGENT)}\0`,
  }
  /** A prepare command (`sh -c`) waits for this while it is set. */
  const hooks: { prepare?: Promise<void> } = {}
  const subprocess = { spawn: vi.fn((spec: { argv: readonly string[] }) => {
    const argv = [...spec.argv]
    while (argv[0] === 'env' || /^[A-Z_]+=/.test(argv[0] ?? '')) argv.shift()
    const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
    const exited = { exitCode: 0, signal: null }
    const done = argv[0] === 'sh' && hooks.prepare ? hooks.prepare.then(() => exited) : Promise.resolve(exited)
    return { done, collected: { stdout: reader(answers[argv.join(' ')] ?? ''), stderr: reader('') } }
  }) }
  const agents = new Map<string, FakeAgent>()
  const announced = new Set<string>()
  /** Each Session's next step, which takes the messages that wait for one. */
  const steps = new Map<string, () => void>(), claims = new Map<string, () => void>()
  const tools = new Map<string, Map<string, RegisteredTool>>()
  const deliveries = vi.fn<(request: Delivery) => void>()
  let http!: HttpHandler
  // As in DSH, agent/created is a serial awaited dispatch; an agent is announced once live and on resume.
  const announceAgent = async (id: string, source: 'startup' | 'resume'): Promise<void> => {
    if (announced.has(id)) return
    const agent = agents.get(id)
    if (!agent) return
    announced.add(id)
    try { await ctx.serial('agent/created', { agent, source } as never) }
    catch (error) { announced.delete(id); throw error }
  }
  const resolveDefault = async (id: string) => {
    if (!agents.has(id)) return { error: { code: 'session/not-found' } }
    await announceAgent(id, 'resume')
    return { agent: agents.get(id) }
  }
  const catalog: ModelCatalog = { default: { provider: 'host', model: 'default' }, routableProviders: [], groups: [], failures: [] }
  const modelController = { catalog: vi.fn(async (): Promise<ModelCatalog> => catalog) }
  const controller = {
    create: vi.fn(async ({ sessionId }: { sessionId: string }) => {
      if (agents.has(sessionId)) return
      const agentCtx = new Context()
      const sessionTools = new Map<string, RegisteredTool>()
      tools.set(sessionId, sessionTools)
      const register = (tool: RegisteredTool) => { sessionTools.set(tool.name, tool); return () => sessionTools.delete(tool.name) }
      agentCtx.reflect.provide('tools', { register, get: () => undefined, restrict: vi.fn(() => () => {}), guard: vi.fn(() => () => {}) })
      agentCtx.reflect.provide('skills', { register: () => () => {} })
      agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
      const inbox = { nextTurn: [] as UserMessage[], nextStep: [] as UserMessage[],
        // A pending message taken out, as DSH's inbox does by its id.
        remove: (id: string) => [inbox.nextTurn, inbox.nextStep].some(list => {
          const at = list.findIndex(message => message.id === id)
          if (at >= 0) list.splice(at, 1)
          return at >= 0
        }) }
      // A step claims each message once, all that wait for a step and, as a turn starts, the next queued one, and takes them into
      // the Session's history, unless it is `cut` off before, as a cancel in its pre-step does; DSH says each.
      const taken = new Set<string>()
      let turn = 0
      const take = (starts: boolean, cut = false) => {
        const agent = agents.get(sessionId)!
        const queued = starts ? inbox.nextTurn.filter(message => !taken.has(message.id)).slice(0, 1) : []
        for (const message of [...inbox.nextStep.filter(item => !taken.has(item.id)), ...queued]) {
          taken.add(message.id)
          ctx.emit('agent/inbox/claimed', { agent, message, turn } as never)
          if (!cut) ctx.emit('session/event', session as never, { type: 'user/message', data: message } as never)
        }
      }
      steps.set(sessionId, () => { take(false) })
      claims.set(sessionId, () => { take(false, true) })
      const deliver = (mode: 'queue' | 'steer') => vi.fn((message: UserMessage) => {
        inbox[mode === 'queue' ? 'nextTurn' : 'nextStep'].push(message)
        deliveries({ sessionId, mode, id: message.id, text: message.content.map(block => block.type === 'text' ? block.text : '').join('') })
        // A message wakes an idle agent: its turn starts at once, and DSH says so, and its first step takes what waits.
        const agent = agents.get(sessionId)!
        if (agent.status !== 'idle') return
        agent.status = 'running'
        ctx.emit('agent/status', { agent, status: 'running' } as never)
        turn++
        take(true)
      })
      const appended: { type: string; seq: number; time: number; data: unknown; surfaceOp?: string }[] = []
      const session = { id: sessionId, appended, snapshotEvents: () => appended, readEvents: async () => appended, requestHeader: () => undefined,
        append: vi.fn((type: string, data: unknown, opts?: { surfaceOp?: string }) => {
          const event = { type, seq: appended.length, time: Date.now(), data, ...(opts ?? {}) }
          appended.push(event)
          return event
        }) }
      let status = 'idle'
      const idle: (() => void)[] = []
      // A cancel drops the inbox unless kept, and the turn it stops ends a moment later, which DSH says.
      const cancel = vi.fn((_cause: unknown, options?: { keepInbox?: boolean }) => {
        if (!options?.keepInbox) { inbox.nextTurn.length = 0; inbox.nextStep.length = 0 }
        if (status === 'idle') return
        queueMicrotask(() => {
          const agent = agents.get(sessionId)!
          if (agent.status === 'idle') return
          agent.status = 'idle'
          ctx.emit('agent/status', { agent, status: 'idle' } as never)
        })
      })
      agents.set(sessionId, { id: sessionId, ctx: agentCtx, inbox, followup: deliver('queue'), steer: deliver('steer'), inject: vi.fn(),
        model: { current: () => undefined, select: vi.fn() }, session, cancel,
        get status() { return status }, set status(next: string) { status = next; if (next === 'idle') for (const wake of idle.splice(0)) wake() },
        // Once its turn ended, as DSH's does.
        whenIdle: () => status === 'idle' ? Promise.resolve() : new Promise<void>(resolve => { idle.push(resolve) }) } as never)
      await announceAgent(sessionId, 'startup')
    }),
    selectModel: vi.fn(async () => {}), resolveAgent: vi.fn(resolveDefault), rename: vi.fn(async () => {}),
    prompt: vi.fn(() => { throw new Error('Plugin delivery must not use user RPC') }),
    inspect: vi.fn(async () => ({ events: [] })),
  }
  const reader = { read: vi.fn(async () => ({ events: [] })), [Symbol.asyncDispose]: async () => {} }
  const persistence = { flush: vi.fn(async () => {}), open: vi.fn(async () => reader) }
  const webServer = { host: '127.0.0.1', port: 3082, register: (route: { handler: HttpHandler }) => { http = route.handler; return () => {} } }
  const jobs = jobRegistry(id => agents.get(id))
  const subagents = subagentRuntime(agents)
  const services = { agents, llm: { resolveCallConfig: vi.fn(async (value: unknown) => value) }, sessionController: controller,
    modelController, sessionPersistence: persistence, workspaceRegistry: { create: async (cwd: string) => ({ id: cwd }) }, permissionPresets: { set: () => {} }, subprocess, webServer,
    jobs: jobs.service, subagents: subagents.service }
  const ctx = new Context()
  for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
  for (const cli of [AGENT, BOT]) writeFileSync(cli, '#!/bin/sh\n', { mode: 0o755 })
  const seeded = new Store(join(directory, 'orchestrator.sqlite'))
  const sources = { github: { enabled: true, config: { repository: 'acme/widgets', cli: AGENT } }, feishu: { enabled: true, config: { cli: BOT } } }
  seeded.saveSettings(SettingsSchema.parse({ ...seeded.settings(), sources }))
  seed?.(seeded)
  seeded.close()
  const runtime = new Runtime(ctx, testMachine({ stateDir: directory }), vi.fn())
  await runtime.ready
  runtime.sources.register(feishuKind); runtime.sources.register(githubKind)
  const settings = runtime.store.settings()
  runtime.store.saveSettings({ ...settings, eval: { ...settings.eval, mode: 'auto' },
    policy: { ...settings.policy, sources: { feishu: { allowed: [{ id: MEMBER, name: 'Alice' }], syncChat: CHAT }, github: { allowed: [{ id: 'alice' }] } } },
    sources: { ...sources, feishu: { enabled: true, config: { cli: BOT, chats: [{ chatId: CHAT, listen: 'all' }], directMessages: true } } } })
  deliveries.mockClear()

  /** Parsed JSON payloads delivered to `sessionId`. */
  const relays = (sessionId: string) => deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId)
    .map(call => JSON.parse(call.text) as Record<string, unknown>)
  const candidates = () => relays(runtime.masterId).filter(item => item.kind === 'candidate').map(item => item.trigger_id)
  const runTool = async (sessionId: string, name: string, args: unknown) => {
    const tool = tools.get(sessionId)?.get(name)
    if (!tool) throw new Error(`Tool ${name} is not registered for ${sessionId}`)
    return await tool.execute(args, { signal: new AbortController().signal }) as Record<string, unknown>
  }
  /** Route one decision with the main Session's orchestrator_route, answering its result; a refused one throws its reason. */
  async function route(item: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { results } = await runTool(runtime.masterId, 'orchestrator_route', { decisions: [item] }) as { results: Record<string, unknown>[] }
    if (results[0]!.refused) throw new Error(String(results[0]!.refused))
    return results[0]!
  }
  async function acceptedTicket(trigger: Trigger) {
    runtime.receive(trigger)
    await runtime.idle()
    const result = await route({ kind: 'accept', trigger_id: trigger.id, title: `Fix ${trigger.id}`, worktree_name: 'fix-regression', acknowledgement: '收到，修复回归。' })
    await runtime.idle()
    const ticket = runtime.store.tickets.get((result.ticket as { ticket_id: string }).ticket_id)!
    return { trigger, ticket, sessionId: `worker-${ticket.id}` }
  }
  async function api(method: string, path: string, json?: unknown) {
    let status = 0, text = ''
    const chunks = json === undefined ? [] : [Buffer.from(JSON.stringify(json))]
    const req = { method, url: `/orchestrator/api/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' }, async *[Symbol.asyncIterator]() { yield* chunks } }
    await http(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
  async function stop() { await runtime.stop(); vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }) }
  /** The Session's model takes its next step, which takes the messages steered in since its last. */
  const step = (sessionId: string) => { steps.get(sessionId)!() }
  /** A step of the worker claims what waits for it, and is cut off before the Session took it. */
  const claim = (sessionId: string) => { claims.get(sessionId)!() }
  return { runtime, ctx, directory, agents, tools, deliveries, relays, candidates, runTool, route, acceptedTicket, api, controller, modelController, persistence,
    subprocess, hooks, resolveDefault, stop, jobs, subagents, step, claim }
}
export type Host = Awaited<ReturnType<typeof startRuntime>>

/**
 * Simulated DeepSeek Harness host with a fresh host state directory, no preset GitHub/Feishu Source configuration,
 * DSH session/workspace/archive mocks, and a running `HostRuntime`. Helpers create project directories and load cells;
 * `originalPath` is the host process PATH after the shared host environment was installed.
 */
export async function startHostRuntime(options: {
  seed?: (directory: string) => void
  /** Answers a project setup probe argv, as the host's worker subprocess would. */
  probe?: (argv: readonly string[]) => string | Promise<string>
  /** Simulates DSH returning a different actual Session ID for a requested create. */
  actualSessionId?: (requested: string) => string
  /** Reuses an existing host state directory instead of creating a fresh one. */
  directory?: string
  /** Leaves the host state directory in place on stop, for restart tests. */
  keepDirectory?: boolean
} = {}) {
  const directory = options.directory
    ? realpathSync(options.directory)
    : realpathSync(mkdtempSync(join(tmpdir(), 'orchestrator-host-runtime-')))
  options.seed?.(directory)
  const agents = new Map<string, FakeAgent>()
  const announced = new Set<string>()
  const tools = new Map<string, Map<string, RegisteredTool>>()
  /** Calls received by the inherited parent `bash`/`pwsh` tools, proving how worker shell wrappers rewrite commands. */
  const shellCalls: { sessionId: string; tool: 'bash' | 'pwsh'; args: Record<string, unknown> }[] = []
  const deliveries = vi.fn<(request: Delivery) => void>()
  const steps = new Map<string, () => void>(), claims = new Map<string, () => void>()
  const sessionHeaders = new Map<string, { cwd?: string; agentPreset?: string; workspaceId?: string }>()
  const workspaceSessions = new Map<string, string[]>()
  const workspaces = new Map<string, {
    id: string; path: string; title: string; createdAt: string; updatedAt: string; sessionIds: string[]
    getSessionHeaders(): { cwd?: string; agentPreset?: string; workspaceId?: string }[]
    setTitle(title: string): Promise<void>
    attachSession(sessionId: string): Promise<void>
    detachSession(sessionId: string): Promise<void>
    insertSessionBefore(sessionId: string, beforeSessionId?: string): Promise<void>
  }>()
  const archivedSessions = new Set<string>()
  const turnCounters = new Map<string, number>()
  const agentPresets = { select: vi.fn(async (_agent: unknown, preset: string) => preset) }
  const canonical = (path: string): string => {
    try { return realpathSync(path) } catch { return resolve(path) }
  }
  const createWorkspace = (cwd: string) => {
    const path = canonical(cwd)
    const existing = workspaces.get(path)
    if (existing) return existing
    const sessionIds: string[] = []
    workspaceSessions.set(path, sessionIds)
    const at = new Date().toISOString()
    const entity = {
      id: path, path, title: basename(path) || path, createdAt: at, updatedAt: at, sessionIds,
      getSessionHeaders: () => sessionIds.map(id => sessionHeaders.get(id)).filter((header): header is NonNullable<typeof header> => header !== undefined),
      setTitle: async (title: string) => { entity.title = title },
      attachSession: async (sessionId: string) => { if (!sessionIds.includes(sessionId)) sessionIds.unshift(sessionId) },
      detachSession: async (sessionId: string) => { const index = sessionIds.indexOf(sessionId); if (index >= 0) sessionIds.splice(index, 1) },
      insertSessionBefore: async () => {},
    }
    workspaces.set(path, entity)
    return entity
  }
  const workspaceRegistry = {
    create: vi.fn(async (cwd: string) => createWorkspace(cwd)),
    resolveByPath: vi.fn(async (path: string) => workspaces.get(canonical(path))),
    list: vi.fn(() => [...workspaces.values()]),
    get: vi.fn((id: string) => workspaces.get(id)),
    delete: vi.fn(async (id: string) => workspaces.delete(id)),
    attachSession: vi.fn(async (workspaceId: string, sessionId: string) => {
      const workspace = workspaces.get(workspaceId)
      if (!workspace) throw new Error(`Unknown workspace: ${workspaceId}`)
      await workspace.attachSession(sessionId)
    }),
    archiveSession: vi.fn(async (sessionId: string, options?: { stopActivity?: boolean }) => {
      if (archivedSessions.has(sessionId)) return
      const agent = agents.get(sessionId)
      if (agent && agent.status !== 'idle' && !options?.stopActivity) {
        throw Object.assign(new Error(`Session ${sessionId} is active`), { name: 'WorkspaceActiveSessionError' })
      }
      archivedSessions.add(sessionId)
    }),
    unarchiveSession: vi.fn(async (sessionId: string) => {
      archivedSessions.delete(sessionId)
      ctx.emit('workspace/session-unarchiving', { sessionId } as never)
    }),
    get archivedSessionIds() { return [...archivedSessions] },
  }
  // As in DSH, agent/created is a serial awaited dispatch; an agent is announced once live and on resume.
  const announceAgent = async (id: string, source: 'startup' | 'resume'): Promise<void> => {
    if (announced.has(id)) return
    const agent = agents.get(id)
    if (!agent) return
    announced.add(id)
    try { await ctx.serial('agent/created', { agent, source } as never) }
    catch (error) { announced.delete(id); throw error }
  }
  const resolveDefault = async (id: string) => {
    if (!agents.has(id)) return { error: { code: 'session/not-found' } }
    await announceAgent(id, 'resume')
    return { agent: agents.get(id) }
  }
  const catalog: ModelCatalog = { default: { provider: 'host', model: 'default' }, routableProviders: [], groups: [], failures: [] }
  const modelController = { catalog: vi.fn(async (): Promise<ModelCatalog> => catalog) }
  const controller = {
    create: vi.fn(async (request: { sessionId: string; cwd?: string; agentPreset?: string; workspaceId?: string }) => {
      const requestedId = request.sessionId
      const sessionId = options.actualSessionId ? options.actualSessionId(requestedId) : requestedId
      const workspace = request.workspaceId ? workspaces.get(request.workspaceId) : undefined
      const effectiveCwd = request.cwd ?? workspace?.path
      sessionHeaders.set(sessionId, {
        ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
        ...(request.agentPreset !== undefined ? { agentPreset: request.agentPreset } : {}),
        ...(request.workspaceId !== undefined ? { workspaceId: request.workspaceId } : {}),
      })
      if (workspace) {
        if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.unshift(sessionId)
      } else if (request.cwd) {
        const own = workspaces.get(canonical(request.cwd))
        if (own && !own.sessionIds.includes(sessionId)) own.sessionIds.unshift(sessionId)
      }
      if (agents.has(sessionId)) return { sessionId, agentPreset: request.agentPreset }
      const agentCtx = new Context()
      const sessionTools = new Map<string, RegisteredTool>()
      tools.set(sessionId, sessionTools)
      const register = (tool: RegisteredTool) => { sessionTools.set(tool.name, tool); return () => sessionTools.delete(tool.name) }
      const parentShell = (tool: 'bash' | 'pwsh') => ({
        name: tool, description: `${tool} shell`,
        parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }] },
        execute: async (args: unknown) => {
          shellCalls.push({ sessionId, tool, args: structuredClone(args) as Record<string, unknown> })
          return { stdout: '', stderr: '', exitCode: 0 }
        },
      })
      const parentTools = new Map<string, unknown>([['bash', parentShell('bash')], ['pwsh', parentShell('pwsh')]])
      agentCtx.reflect.provide('tools', { register, get: (name: string) => parentTools.get(name), restrict: vi.fn(() => () => {}), guard: vi.fn(() => () => {}) })
      agentCtx.reflect.provide('skills', { register: () => () => {} })
      agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
      const inbox = { nextTurn: [] as UserMessage[], nextStep: [] as UserMessage[],
        remove: (id: string) => [inbox.nextTurn, inbox.nextStep].some(list => {
          const at = list.findIndex(message => message.id === id)
          if (at >= 0) list.splice(at, 1)
          return at >= 0
        }) }
      const taken = new Set<string>()
      let turn = 0
      const appended: { type: string; seq: number; time: number; data: unknown; surfaceOp?: string }[] = []
      const session = {
        id: sessionId,
        header: {
          ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
          ...(request.agentPreset !== undefined ? { agentPreset: request.agentPreset } : {}),
          ...(request.workspaceId !== undefined ? { workspaceId: request.workspaceId } : {}),
        },
        appended,
        snapshotEvents: () => appended, readEvents: async () => appended, requestHeader: () => undefined,
        append: vi.fn((type: string, data: unknown, opts?: { surfaceOp?: string }) => {
          const event = { type, seq: appended.length, time: Date.now(), data, ...(opts ?? {}) }
          appended.push(event)
          return event
        }),
      }
      const take = (starts: boolean, cut = false) => {
        const agent = agents.get(sessionId)!
        const queued = starts ? inbox.nextTurn.filter(message => !taken.has(message.id)).slice(0, 1) : []
        for (const message of [...inbox.nextStep.filter(item => !taken.has(item.id)), ...queued]) {
          taken.add(message.id)
          ctx.emit('agent/inbox/claimed', { agent, message, turn } as never)
          if (!cut) ctx.emit('session/event', session as never, { type: 'user/message', data: message } as never)
        }
      }
      steps.set(sessionId, () => { take(false) })
      claims.set(sessionId, () => { take(false, true) })
      // An outbox reply opens a real turn through the agent loop's pre-step hook, without calling a model.
      const pendingOutboxMarkers: UserMessage[] = []
      const runOutboxMarker = (message: UserMessage): void => {
        const agent = agents.get(sessionId)!
        agent.status = 'running'
        ctx.emit('agent/status', { agent, status: 'running' } as never)
        void (async () => {
          const markerTurn = (turnCounters.get(sessionId) ?? 0) + 1
          turnCounters.set(sessionId, markerTurn)
          session.append('turn/start', { turn: markerTurn })
          let reason: { kind: string } = { kind: 'completed' }
          try {
            const decision = await ctx.waterfall('agent/pre-step', {
              agent, messages: [message], turn: markerTurn, step: 1, signal: new AbortController().signal,
              modelSelection: { provider: 'host', model: 'default' },
            } as never, async () => ({ kind: 'enter', messages: [message] }) as never) as { kind: string; messages?: unknown[] }
            if (decision.kind === 'reject') reason = { kind: 'blocked' }
            else if (decision.messages && decision.messages.length > 0) {
              for (const entry of decision.messages) ctx.emit('session/event', session as never, { type: 'user/message', data: entry } as never)
            }
          } finally {
            session.append('turn/end', { turn: markerTurn, reason })
            agent.status = 'idle'
            ctx.emit('agent/status', { agent, status: 'idle' } as never)
          }
        })()
      }
      const deliver = (mode: 'queue' | 'steer') => vi.fn((message: UserMessage) => {
        if ((message.source as { kind?: unknown } | undefined)?.kind === 'dsh-superagent-outbox') {
          const agent = agents.get(sessionId)!
          if (agent.status !== 'idle') pendingOutboxMarkers.push(message)
          else runOutboxMarker(message)
          return
        }
        inbox[mode === 'queue' ? 'nextTurn' : 'nextStep'].push(message)
        deliveries({ sessionId, mode, id: message.id, text: message.content.map(block => block.type === 'text' ? block.text : '').join('') })
        const agent = agents.get(sessionId)!
        if (agent.status !== 'idle') return
        agent.status = 'running'
        ctx.emit('agent/status', { agent, status: 'running' } as never)
        turn++
        take(true)
      })
      let status = 'idle'
      const idle: (() => void)[] = []
      const cancel = vi.fn((_cause: unknown, options?: { keepInbox?: boolean }) => {
        if (!options?.keepInbox) { inbox.nextTurn.length = 0; inbox.nextStep.length = 0; pendingOutboxMarkers.length = 0 }
        if (status === 'idle') return
        queueMicrotask(() => {
          const agent = agents.get(sessionId)!
          if (agent.status === 'idle') return
          agent.status = 'idle'
          ctx.emit('agent/status', { agent, status: 'idle' } as never)
        })
      })
      agents.set(sessionId, {
        id: sessionId, ctx: agentCtx, inbox, followup: deliver('queue'), steer: deliver('steer'), inject: vi.fn(),
        model: { current: () => undefined, select: vi.fn() }, session, cancel,
        get status() { return status },
        set status(next: string) {
          status = next
          if (next !== 'idle') return
          for (const wake of idle.splice(0)) wake()
          const marker = pendingOutboxMarkers.shift()
          if (marker) runOutboxMarker(marker)
        },
        whenIdle: () => status === 'idle' ? Promise.resolve() : new Promise<void>(resolveIdle => { idle.push(resolveIdle) }),
      } as never)
      await announceAgent(sessionId, 'startup')
      return { sessionId, agentPreset: request.agentPreset }
    }),
    selectModel: vi.fn(async () => {}), resolveAgent: vi.fn(resolveDefault), rename: vi.fn(async () => {}),
    prompt: vi.fn(() => { throw new Error('Plugin delivery must not use user RPC') }),
    inspect: vi.fn(async () => ({ events: [] })),
  }
  const reader = { read: vi.fn(async () => ({ events: [] })), [Symbol.asyncDispose]: async () => {} }
  const persistence = { flush: vi.fn(async () => {}), open: vi.fn(async () => reader) }
  let http: HttpHandler | undefined
  const webServer = {
    host: '127.0.0.1', port: 3082,
    register: vi.fn((route: { handler: HttpHandler }) => { http = route.handler; return () => { http = undefined } }),
  }
  const subprocess = { spawn: vi.fn((spec: { argv: readonly string[] }) => {
    let stdout = ''
    const stdoutReader = { readFrom: () => ({ text: stdout, nextOffset: stdout.length, lossy: false }) }
    const stderr = { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) }
    const answer = options.probe ? options.probe([...spec.argv]) : ''
    const done = Promise.resolve(answer).then(text => { stdout = text; return { exitCode: 0, signal: null } })
    return { done, collected: { stdout: stdoutReader, stderr } }
  }) }
  const jobs = jobRegistry(id => agents.get(id))
  const subagents = subagentRuntime(agents)
  const minimalTools = { register: () => () => {}, get: () => undefined, restrict: () => () => {}, guard: () => () => {} }
  const services = {
    agents, llm: { resolveCallConfig: vi.fn(async (value: unknown) => value) }, sessionController: controller,
    modelController, sessionPersistence: persistence, workspaceRegistry, permissionPresets: { set: vi.fn() }, subprocess, webServer,
    jobs: jobs.service, subagents: subagents.service, tools: minimalTools, systemPrompt: { section: () => () => {} }, skills: { register: () => () => {} },
    agentPresets,
  }
  const ctx = new Context()
  for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
  const restarts = vi.fn<() => void>()
  const host = new HostRuntime(ctx, testMachine({ stateDir: directory }), restarts)
  await host.ready
  const disposeHttp = registerHostHttp(ctx, host)
  const registry = host.registry
  // Capture the host PATH after host environment installation so cells can be checked against it.
  const originalPath = process.env.PATH ?? ''
  const dir = (name: string): string => { const path = join(directory, name); mkdirSync(path, { recursive: true }); return path }
  const api = async (method: string, path: string, json?: unknown, headers: Record<string, string | undefined> = {}) => {
    if (!http) throw new Error('HostRuntime registered no HTTP route handler')
    let status = 0, text = ''
    const chunks = json === undefined ? [] : [Buffer.from(JSON.stringify(json))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers })
      .filter(([, value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await http(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
  const runTool = async (sessionId: string, name: string, args: unknown) => {
    const tool = tools.get(sessionId)?.get(name)
    if (!tool) throw new Error(`Tool ${name} is not registered for ${sessionId}`)
    return await tool.execute(args, { signal: new AbortController().signal }) as Record<string, unknown>
  }
  const archiveSession = async (sessionId: string, options: { stopActivity?: boolean } = { stopActivity: true }) => {
    await workspaceRegistry.archiveSession(sessionId, options)
  }
  const unarchiveSession = (sessionId: string) => workspaceRegistry.unarchiveSession(sessionId)
  /** Records a DSH user message as a new turn's claimed message and emits its session events. */
  const userMessage = (sessionId: string, messageId: string, text: string, seq?: number): void => {
    const agent = agents.get(sessionId)
    if (!agent) throw new Error(`Unknown agent: ${sessionId}`)
    const turn = (turnCounters.get(sessionId) ?? 0) + 1
    turnCounters.set(sessionId, turn)
    const message = { id: messageId, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } as unknown as UserMessage
    const session = (agent as unknown as { session: unknown }).session
    ctx.emit('session/event', session as never, { type: 'turn/start', data: { turn }, ...(seq !== undefined ? { seq } : {}) } as never)
    ctx.emit('agent/inbox/claimed', { agent, message, turn } as never)
    ctx.emit('session/event', session as never, { type: 'user/message', data: message, ...(seq !== undefined ? { seq } : {}) } as never)
  }
  /** Records a steered DSH message claimed by the current turn without starting a new turn. */
  const steerMessage = (sessionId: string, messageId: string, text: string, seq?: number): void => {
    const agent = agents.get(sessionId)
    if (!agent) throw new Error(`Unknown agent: ${sessionId}`)
    const turn = turnCounters.get(sessionId) ?? 1
    const message = { id: messageId, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } as unknown as UserMessage
    const session = (agent as unknown as { session: unknown }).session
    ctx.emit('agent/inbox/claimed', { agent, message, turn } as never)
    ctx.emit('session/event', session as never, { type: 'user/message', data: message, ...(seq !== undefined ? { seq } : {}) } as never)
  }
  /** Delivers a trigger to a loaded project cell synchronously. */
  const receiveInCell = (projectId: string, trigger: Trigger) => {
    const cell = host.cell(projectId)
    if (!cell) throw new Error(`No loaded cell for project: ${projectId}`)
    return cell.receive(trigger)
  }
  /** Re-announces an existing DSH agent as DSH does when a Session is reopened, without creating a new agent. */
  const emitAgentCreated = async (sessionId: string): Promise<void> => {
    const agent = agents.get(sessionId)
    if (!agent) throw new Error(`Unknown agent: ${sessionId}`)
    await ctx.serial('agent/created', { agent, source: 'resume' } as never)
  }
  /** Announces a live Session as `session/created`, as DSH does when a persisted Session is loaded. */
  const emitSessionCreated = (sessionId: string): void => {
    const agent = agents.get(sessionId) as unknown as { session?: unknown } | undefined
    if (!agent?.session) throw new Error(`Unknown Session: ${sessionId}`)
    ctx.emit('session/created', agent.session as never)
  }
  const stop = async () => {
    try { await host.stop() } finally {
      disposeHttp()
      vi.restoreAllMocks()
      if (!options.keepDirectory) rmSync(directory, { recursive: true, force: true })
    }
  }
  return {
    directory, dir, host, registry, originalPath, api, stop, ctx, agents, tools, deliveries, runTool, controller, modelController,
    persistence, subprocess, webServer, jobs, subagents, workspaceRegistry, workspaceSessions, sessionHeaders, archiveSession,
    unarchiveSession, userMessage, steerMessage, receiveInCell, agentPresets, restarts,
    shellCalls, emitAgentCreated, emitSessionCreated,
  }
}
export type HostRuntimeHost = Awaited<ReturnType<typeof startHostRuntime>>
