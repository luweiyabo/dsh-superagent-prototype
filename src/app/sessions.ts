/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dirname } from 'node:path'
import { z } from 'zod'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import { mandateInstructions } from '../executor/dsh.ts'
import { isManagedSession as isManagedSessionId, projectOfSession, roleOfSession, ticketOfSession, workerSessionId,
  type SessionRole, type StoredSessionMappings } from './session-ids.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys'> & { atomic?: <T>(work: () => T) => T }
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'composeEntry' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly lifetime: AbortSignal
  /** Project namespace of this cell's Sessions; omitted means the legacy default project. */
  readonly projectId?: string
  /** Whether this is a project cell (including a default project cell) rather than a legacy single-project Runtime. */
  readonly projectCell?: boolean
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on a Session by role: the main Session, an entry Session, or `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket, role?: SessionRole): Tool[]
}

/** Cell-level Session role accessor used by Session adoption and entry management. */
export interface SessionRoleHost {
  sessionRole(sessionId: string): SessionRole | undefined
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding {
  disposers: (() => void)[]
  role?: SessionRole
  scope?: Context
  skills?: { revision: number; dispose: () => void }
  subagent?: true
}

/** The agent presets Executor Sessions, the hidden main/fallback brain, and visible project chat Sessions use. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router',
  PROJECT_PRESET = 'dsh-superagent-project'
/** Session controller and workspace registry surface needed to create a Session in a directory. */
export interface SessionCreationContext {
  readonly sessionController: Pick<Context['sessionController'], 'create'>
  readonly workspaceRegistry: Pick<Context['workspaceRegistry'], 'create'>
}
/**
 * Creates session `id` in `cwd` as a session-owned directory without registering a DSH Workspace.
 * Older DSH versions (or fixtures) whose `sessionController.create` rejects `cwd` fall back to registering a Workspace.
 */
function unsupportedCwdError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /\b(cwd|working directory|workspace)\b/i.test(message)
    && /(not support|unsupported|does not accept|not accept|unknown|unrecognized|unexpected|invalid)/i.test(message)
}
export async function createSessionInDirectory(ctx: SessionCreationContext, id: SessionId, cwd: string, agentPreset: string): Promise<string> {
  const actual = (result: unknown, requested: string): string => {
    if (result && typeof result === 'object' && 'sessionId' in result) {
      const sessionId = (result as { sessionId?: unknown }).sessionId
      if (typeof sessionId === 'string' && sessionId) return sessionId
    }
    return requested
  }
  try {
    return actual(await ctx.sessionController.create({ sessionId: id, cwd, agentPreset }), id)
  } catch (error) {
    // Only older DSH versions that reject the `cwd` option fall back to registering a Workspace.
    if (!unsupportedCwdError(error)) throw error
    const workspace = await ctx.workspaceRegistry.create(cwd)
    return actual(await ctx.sessionController.create({ sessionId: id, workspaceId: workspace.id, agentPreset }), id)
  }
}
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
const WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
/**
 * The main Session's guard: it refuses a bash command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 5 seconds.
 */
function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions implements SessionRoleHost {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  /** Host event and service-injection disposers installed by `install`, released on `dispose`. */
  private readonly installDisposers: (() => void)[] = []
  private readonly retryHealth = new RetryHealth()
  private readonly ctx: Context
  private readonly projectId: string
  /** Explicit Session roles assigned by the cell; primary/fallback/entry and worker roles are also inferred from IDs. */
  private readonly roles = new Map<string, SessionRole>()
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.projectId = host.projectId ?? 'default'
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId, requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Explicitly assigns a role to a Session managed by this cell. */
  setSessionRole(sessionId: string, role: SessionRole): void { this.roles.set(sessionId, role) }
  /** Clears an explicitly assigned role, falling back to ID inference. */
  clearSessionRole(sessionId: string): void { this.roles.delete(sessionId) }
  /** Releases decorations and persisted role mappings for a visible Session retired by the clean-chat migration. */
  retire(sessionId: string): void {
    const mappings = this.storedMappings()
    const actual = this.resolveFromMappings(sessionId, mappings)
    let changed = false
    for (const id of new Set([sessionId, actual])) {
      if (mappings.roles[id] !== undefined) { delete mappings.roles[id]; changed = true }
      this.roles.delete(id)
    }
    if (changed) this.saveMappings(mappings)
    const agent = this.ctx.agents.get(sessionId as SessionId) ?? this.ctx.agents.get(actual as SessionId)
    if (agent) this.release(agent)
  }
  private storedMappings(): StoredSessionMappings {
    const stored = this.host.store.get<StoredSessionMappings>(KV.dsh.ids)
    return stored
      ? structuredClone(stored)
      : { aliases: {}, logical: {}, workers: {}, roles: {} }
  }
  private saveMappings(mappings: StoredSessionMappings): void {
    const save = (): void => { this.host.store.set(KV.dsh.ids, mappings) }
    if (this.host.store.atomic) this.host.store.atomic(save)
    else save()
  }
  private resolveFromMappings(sessionId: string, mappings: StoredSessionMappings): string {
    let current = sessionId
    for (let depth = 0; depth < 4; depth++) {
      const next = mappings.aliases[current]
      if (!next || next === current) break
      current = next
    }
    return current
  }
  private recordMapping(logicalId: string, actualId: string, role?: SessionRole, ticketId?: string): void {
    if (!logicalId || !actualId) return
    const mappings = this.storedMappings()
    let changed = false
    if (ticketId) {
      const previous = mappings.workers[ticketId]
      if (previous && previous !== actualId) {
        if (mappings.logical[previous] === logicalId) delete mappings.logical[previous]
        if (mappings.aliases[logicalId] === previous) delete mappings.aliases[logicalId]
        if (mappings.roles[previous] === 'worker') delete mappings.roles[previous]
      }
      if (mappings.workers[ticketId] !== actualId) { mappings.workers[ticketId] = actualId; changed = true }
    }
    if (logicalId !== actualId) {
      if (mappings.aliases[logicalId] !== actualId) { mappings.aliases[logicalId] = actualId; changed = true }
      if (mappings.logical[actualId] !== logicalId) { mappings.logical[actualId] = logicalId; changed = true }
    }
    if (role && mappings.roles[actualId] !== role) { mappings.roles[actualId] = role; changed = true }
    if (changed) this.saveMappings(mappings)
  }
  /** Records a logical/requested Session ID's mapping to the actual DSH Session ID returned for it. */
  recordSessionId(logicalId: string, actualId: string, role?: SessionRole): void {
    this.recordMapping(logicalId, actualId, role)
  }
  /** Resolves a logical/requested Session ID to the actual DSH Session ID returned for it, when remapped. */
  resolveSessionId(sessionId: string): string {
    return this.resolveFromMappings(sessionId, this.storedMappings())
  }
  /** Actual worker Session ID for a ticket, resolving any DSH remapping persisted in project state. */
  sessionIdForTicket(ticketId: string): string {
    const mappings = this.storedMappings()
    return mappings.workers[ticketId] ?? this.resolveFromMappings(workerSessionId(ticketId, this.projectId), mappings)
  }
  /** Ticket ID owning a worker Session ID (logical or actual), when it belongs to this cell. */
  ticketForSession(sessionId: string): string | undefined {
    const mappings = this.storedMappings()
    const resolved = this.resolveFromMappings(sessionId, mappings)
    for (const [ticketId, actual] of Object.entries(mappings.workers)) {
      if (actual === sessionId || actual === resolved) return ticketId
    }
    const logical = mappings.logical[sessionId] ?? sessionId
    return ticketOfSession(logical, this.projectId) ?? ticketOfSession(resolved, this.projectId)
  }
  /** All known managed Session IDs for this cell, including persisted actual primary/fallback/entry/worker IDs. */
  knownSessionIds(): string[] {
    const ids = new Set<string>()
    const add = (id: string | undefined): void => { if (id) ids.add(id) }
    add(this.host.masterId)
    add(this.host.store.get<string>(KV.runtime.masterId))
    const mappings = this.storedMappings()
    for (const id of Object.keys(mappings.aliases)) add(id)
    for (const id of Object.values(mappings.aliases)) add(id)
    for (const id of Object.keys(mappings.logical)) add(id)
    for (const id of Object.values(mappings.logical)) add(id)
    for (const id of Object.values(mappings.workers)) add(id)
    for (const id of Object.keys(mappings.roles)) add(id)
    const state = this.host.store.get<{ primary?: string; fallback?: string; entries?: string[]; roles?: Record<string, SessionRole> }>(KV.dsh.sessions)
    add(state?.primary)
    add(state?.fallback)
    for (const id of state?.entries ?? []) add(id)
    for (const id of Object.keys(state?.roles ?? {})) add(id)
    for (const ticket of this.host.store.tickets.list()) add(this.sessionIdForTicket(ticket.id))
    return [...ids]
  }
  /** Whether a Session ID (logical or actual) is managed by this project cell. */
  isManagedSession(sessionId: string): boolean {
    if (!sessionId) return false
    const mappings = this.storedMappings()
    const actual = this.resolveFromMappings(sessionId, mappings)
    if (sessionId === this.host.masterId || actual === this.host.masterId) return true
    const logicalMaster = this.host.store.get<string>(KV.runtime.masterId)
    if (logicalMaster && (sessionId === logicalMaster || actual === logicalMaster)) return true
    if (this.roles.has(sessionId) || this.roles.has(actual)) return true
    if (mappings.aliases[sessionId] || mappings.logical[sessionId] || mappings.roles[sessionId] || mappings.roles[actual]) return true
    if (Object.values(mappings.workers).includes(sessionId) || Object.values(mappings.workers).includes(actual)) return true
    const state = this.host.store.get<{ primary?: string; fallback?: string; entries?: string[]; roles?: Record<string, SessionRole> }>(KV.dsh.sessions)
    if (state) {
      if (state.primary === sessionId || state.primary === actual || state.fallback === sessionId || state.fallback === actual) return true
      if (state.entries?.includes(sessionId) || state.entries?.includes(actual)) return true
      if (state.roles?.[sessionId] || state.roles?.[actual]) return true
    }
    return isManagedSessionId(sessionId, this.projectId) || isManagedSessionId(actual, this.projectId)
  }
  /** Resolves a Session's role within this cell, including persisted actual-ID mappings, or undefined when unmanaged. */
  sessionRole(sessionId: string): SessionRole | undefined {
    const explicit = this.roles.get(sessionId)
    if (explicit) return explicit
    const mappings = this.storedMappings()
    const actual = this.resolveFromMappings(sessionId, mappings)
    const mappedRole = mappings.roles[sessionId] ?? mappings.roles[actual]
    if (mappedRole) return mappedRole
    const state = this.host.store.get<{ primary?: string; fallback?: string; entries?: string[]; roles?: Record<string, SessionRole> }>(KV.dsh.sessions)
    if (state) {
      const storedRole = state.roles?.[sessionId] ?? state.roles?.[actual]
      if (storedRole) return storedRole
      if (state.primary === sessionId || state.primary === actual) return 'primary'
      if (state.fallback === sessionId || state.fallback === actual) return 'fallback'
      if (state.entries?.includes(sessionId) || state.entries?.includes(actual)) return 'entry'
    }
    if (Object.values(mappings.workers).includes(sessionId) || Object.values(mappings.workers).includes(actual)) return 'worker'
    const parsed = roleOfSession(sessionId)
    if (parsed && parsed !== 'worker') {
      if (projectOfSession(sessionId) === this.projectId) return parsed
    }
    if (sessionId === this.host.masterId) return 'primary'
    if (parsed === 'worker' || roleOfSession(actual) === 'worker' || roleOfSession(mappings.logical[sessionId] ?? '') === 'worker') {
      return this.ticketForSession(sessionId) !== undefined ? 'worker' : undefined
    }
    return undefined
  }
  /** Public adoption hook used by HostRuntime's lazy DSH listener to decorate a reopened existing agent. */
  async adopt(agent: Agent): Promise<void> { await this.decorate(agent) }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    this.installDisposers.push(ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.roles.delete(agent.id)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
    }))
    this.installDisposers.push(ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
    }))
    this.installDisposers.push(ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined }))
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    const presetsFiber = ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const role = this.sessionRole(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ticketId = this.ticketForSession(sessionId)
        const ours = this.presetForRole(role, ticketId, sessionId)
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    this.installDisposers.push(() => { void presetsFiber.dispose().catch(() => {}) })
    this.installDisposers.push(ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    }))
  }
  /**
   * Resolves or creates session `id` (resolving any persisted logical-to-actual mapping), records the actual returned
   * Session ID in project KV, sets its explicit role before decoration, initializes its role model, decorates it with
   * prompts/skills/tools, sets `danger-full-access` permissions, and renames it to `title`.
   */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker', preset?: string,
    expectedRole?: SessionRole): Promise<Agent> {
    const ctx = this.ctx
    const roleHint = expectedRole ?? (role === 'worker' ? 'worker' : undefined)
    if (roleHint) this.roles.set(id, roleHint)
    let actualId = this.resolveSessionId(id)
    let result = await ctx.sessionController.resolveAgent(actualId as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      // Prefer a session-owned cwd so ticket directories do not become DSH projects/Workspaces.
      actualId = await createSessionInDirectory(ctx, id as SessionId, cwd, preset ?? (role === 'worker' ? WORKER_PRESET : ROUTER_PRESET))
      result = await ctx.sessionController.resolveAgent(actualId as SessionId)
    }
    if ('error' in result) throw result.error
    if (roleHint) this.roles.set(actualId, roleHint)
    const ticketId = roleHint === 'worker' ? ticketOfSession(id, this.projectId) : undefined
    this.recordMapping(id, actualId, roleHint, ticketId)
    const settings = this.host.store.settings()
    await initializeRoleModel(ctx, result.agent, role === 'orchestrator' ? settings.eval.model : settings.executor.model)
    await this.decorate(result.agent)
    ctx.permissionPresets.set(result.agent.session, 'danger-full-access')
    await ctx.sessionController.rename({ sessionId: actualId as SessionId, title })
    return result.agent
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const actualId = this.resolveSessionId(sessionId)
    let result = await this.ctx.sessionController.resolveAgent(actualId as SessionId)
    if ('error' in result && actualId !== sessionId) result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const actualId = this.resolveSessionId(sessionId)
    let result = await this.ctx.sessionController.resolveAgent(actualId as SessionId)
    if ('error' in result && actualId !== sessionId) result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.resolveSessionId(this.host.masterId) as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const actualId = this.resolveSessionId(sessionId)
    const revision = this.host.store.get(KV.sessions.prompts(actualId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    const actualId = this.resolveSessionId(sessionId)
    return revision === this.promptVersion(actualId).revision || (this.host.store.get(KV.sessions.prompts(actualId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(this.resolveSessionId(sessionId)) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = this.ticketForSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  /** Wraps an Executor Session's inherited shell tools so each command injects its non-secret project identity. */
  private wrapShellTools(agent: Agent, binding: SessionBinding): void {
    const parent = scopeParentOf(agent)
    const shells: readonly (readonly [string, string])[] = [
      ['bash', `export SUPERAGENT_PROJECT_ID='${this.projectId}'; `],
      ['pwsh', `$env:SUPERAGENT_PROJECT_ID='${this.projectId}'; `],
    ]
    for (const [name, prefix] of shells) {
      let parentTool: { execute?: (args: unknown, execution: unknown) => Promise<unknown> } | undefined
      try { parentTool = agent.ctx.tools.get(name, parent) as typeof parentTool } catch { continue }
      if (!parentTool || typeof parentTool.execute !== 'function') continue
      const execute = parentTool.execute
      const definition = {
        ...parentTool,
        execute: (args: unknown, execution: unknown) => {
          if (args && typeof args === 'object' && !Array.isArray(args)) {
            const input = args as { command?: unknown }
            if (typeof input.command === 'string') {
              return execute.call(parentTool, { ...input, command: `${prefix}${input.command}` }, execution)
            }
          }
          return execute.call(parentTool, args, execution)
        },
      }
      binding.disposers.push(agent.ctx.tools.register(definition as never))
    }
  }
  /** Whether `sessionId` is the legacy/default hidden main Session rather than the visible project primary. */
  private isLegacyHiddenPrimary(sessionId: string): boolean {
    if (this.projectId !== 'default') return false
    const state = this.host.store.get<{ primary?: string }>(KV.dsh.sessions)
    const lease = this.host.store.get<{ activeSessionId?: string; role?: string }>(KV.dsh.lease)
    const visiblePrimary = state?.primary ?? (lease?.role === 'primary' ? lease.activeSessionId : undefined)
    if (visiblePrimary !== undefined) return sessionId !== visiblePrimary
    const logical = this.host.store.get<string>(KV.runtime.masterId)
    return sessionId === logical || sessionId === this.host.masterId
  }
  /** The preset each role keeps when DSH selects another preset for it; only legacy hidden main stays on the router preset. */
  private presetForRole(role: SessionRole | undefined, ticketId: string | undefined, sessionId?: string): string | undefined {
    if (role === 'primary') {
      if (!this.host.projectCell) return ROUTER_PRESET
      return sessionId && this.isLegacyHiddenPrimary(sessionId) ? ROUTER_PRESET : PROJECT_PRESET
    }
    if (role === 'entry') return PROJECT_PRESET
    if (role === 'fallback') return ROUTER_PRESET
    if (role === 'worker' && ticketId && this.host.store.tickets.get(ticketId)) return WORKER_PRESET
    return undefined
  }
  private async decorate(agent: Agent): Promise<void> {
    const host = this.host
    const role = this.sessionRole(agent.id)
    // Project cells keep the orchestrator in the hidden fallback brain; visible primary and entry Sessions are chat entries.
    // Legacy non-cell runtimes still use their main Session as the orchestrator.
    const master = role === 'fallback' || (role === 'primary' && !host.projectCell)
    const entry = role === 'entry' || (role === 'primary' && !!host.projectCell)
    const ticket = role === 'worker' ? this.ticketOf(agent) : undefined
    const bindingRole: SessionRole | undefined = master || entry ? role : ticket ? 'worker' : undefined
    const existing = this.bindings.get(agent)
    if (existing && existing.role === bindingRole) return
    if (existing) this.release(agent)
    if (!bindingRole) { this.limitSubagent(agent); return }
    if (master) this.roles.set(agent.id, role!)
    else if (role === 'primary' || role === 'entry') this.roles.set(agent.id, role)
    else this.roles.set(agent.id, 'worker')
    const binding: SessionBinding = { disposers: [], role: bindingRole }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = ticket && host.store.tickets.get(ticket.id)
      const composed = master
        ? host.prompts.compose(version.config, 'orchestrator', current ? host.environment(current) : undefined)
        : entry ? host.prompts.composeEntry(version.config)
          : host.prompts.compose(version.config, 'worker', current ? host.environment(current) : undefined)
      return `[dsh-superagent prompt revision ${version.revision}]\n${composed}\n${current ? mandateInstructions(current.mandate) : ''}`
    }, ...(master || entry ? { complete: true } : {}) }))
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, host.prompts.current())
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    const register = this.registerTool(agent, binding)
    for (const tool of host.tools(agent, ticket, role)) register(tool.name, tool.description, tool.schema, tool.execute)
    if (master || entry) {
      binding.disposers.push(agent.ctx.tools.restrict({ allow: ['skill', 'bash', 'read', 'read_image', 'job_output', 'job_list', 'job_kill'] }),
        agent.ctx.tools.guard(execution => noWait(execution, () => this.routed(agent))))
    } else {
      // Every worker command carries its project identity for the host dispatcher; only workers get these wrappers.
      this.wrapShellTools(agent, binding)
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      binding.disposers.push(...this.workOnly(agent, ticket!.id))
    }
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private routed(agent: Agent): boolean {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      const preset = selected ?? agent.session.header.agentPreset
      return preset === ROUTER_PRESET || preset === PROJECT_PRESET
    } catch { return false }
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   */
  private workOnly(agent: Agent, ticketId: string): (() => void)[] {
    const store = this.host.store
    const parent = scopeParentOf(agent)
    const allow = WORK_TOOLS.filter(name => agent.ctx.tools.get(name, parent))
    return [agent.ctx.tools.restrict({ allow }), agent.ctx.tools.guard(() => {
      const current = store.tickets.get(ticketId)
      return !current || !liveTicket(current) ? 'Ticket ended; new work needs a new authorized ticket' : undefined
    })]
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is left as
   * it is.
   */
  private limitSubagent(agent: Agent): void {
    let parent = agent.session.header.parentSession
    // Up the subagents' parents to the worker, which are loaded while their subagents run.
    for (let depth = 0; parent !== undefined && this.ticketForSession(parent) === undefined && depth < 8; depth++) {
      parent = this.ctx.agents.get(parent)?.session.header.parentSession
    }
    const ticketId = parent === undefined ? undefined : this.ticketForSession(parent)
    if (ticketId === undefined || !this.host.store.tickets.get(ticketId)) return
    const existing = this.bindings.get(agent)
    if (existing?.subagent) return
    this.bindings.set(agent, { disposers: this.workOnly(agent, ticketId), subagent: true })
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases host listeners, prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void {
    for (const agent of [...this.bindings.keys()]) this.release(agent)
    this.roles.clear()
    for (const dispose of this.installDisposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release a Session listener: %s', String(error)) }
    }
  }
}
