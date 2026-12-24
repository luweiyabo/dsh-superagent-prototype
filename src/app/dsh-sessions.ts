/** DSH project chat Sessions: visible primary, entry Sessions, lease-fenced fallback brain, handoff, and message/turn mapping. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { key } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { ChannelSendResult } from '../sources/kind.ts'
import type { OutboundMessage } from '../core/index.ts'
import type { HostRuntime } from './host.ts'
import { masterSessionId, projectOfSession, roleOfSession, type SessionRole } from './session-ids.ts'
import { PROJECT_PRESET, ROUTER_PRESET, createSessionInDirectory } from './sessions.ts'
import type { Runtime } from './runtime.ts'

export { PROJECT_PRESET }

/** A project chat Session bound to a project; extra visible project Sessions are entries rather than the primary brain. */
export interface ProjectSessionBinding { projectId: string; sessionId: string; role: 'primary' | 'entry' }

/** The fenced brain lease: one active physical brain Session per project with its handoff epoch and random token. */
export interface BrainLease {
  projectId: string
  logicalMasterId: string
  activeSessionId: string
  role: 'primary' | 'fallback'
  epoch: number
  leaseToken: string
}

/** Persisted per-project DSH Session bindings and explicit roles. */
export interface StoredProjectSessions {
  primary?: string
  fallback?: string
  entries: string[]
  roles: Record<string, SessionRole>
  /** 2 once the visible primary is a chat-only Session; legacy mixed primaries lack this marker and are replaced. */
  chatVersion?: number
  /** Visible Session IDs retired by the clean-chat migration; they are never rebound as project chat entries. */
  retired?: string[]
}

/** One recorded DSH user message associated with a Session and optionally a turn. */
export interface StoredSessionMessage { messageId: string; text: string; seq?: number; at: string; turn?: number }

/** One DSH turn's ordered user messages and its current request message. */
export interface StoredSessionTurn { turn: number; messageIds: string[]; currentMessageId?: string }

/** Persisted user-message/turn mapping for one DSH Session. */
export interface StoredSessionMessages {
  messages: Record<string, StoredSessionMessage>
  turns: Record<string, StoredSessionTurn>
  currentTurn?: number
  currentStep?: number
  nextSeq: number
}

interface DshWorkspaceLike {
  id: string
  path: string
  sessionIds?: readonly string[]
  attachSession(sessionId: string): Promise<void>
}

interface WorkspaceRegistryLike {
  create(path: string, title?: string): Promise<DshWorkspaceLike>
  resolveByPath?(path: string): Promise<DshWorkspaceLike | undefined>
  unarchiveSession?(sessionId: string): Promise<void>
  archiveSession?(sessionId: string, options?: { stopActivity?: boolean }): Promise<void>
  readonly archivedSessionIds?: readonly string[]
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Internal opener that asks the host to append an outbox reply as a synthetic turn without calling a model. */
    'dsh-superagent-outbox': { kind: 'dsh-superagent-outbox'; replyId: string; text: string }
  }
}

interface OutboxMarker {
  readonly replyId: string
  readonly text: string
}

interface PendingOutboxTurn {
  readonly replyId: string
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

function outboxMarker(message: UserMessage): OutboxMarker | undefined {
  const source = message.source as { kind?: unknown; replyId?: unknown; text?: unknown }
  return source?.kind === 'dsh-superagent-outbox'
    && typeof source.replyId === 'string' && typeof source.text === 'string'
    ? { replyId: source.replyId, text: source.text }
    : undefined
}

const clone = <T>(value: T): T => structuredClone(value)
const now = (): string => new Date().toISOString()

/**
 * Owns per-project DSH project chat Sessions and the fenced brain lease. It resolves or creates the visible primary
 * Session in the project root Workspace, creates/restores the hidden router-preset fallback in the project state
 * directory, hands the brain lease between them through a serialized project mailbox with checkpoint seeding, checks
 * leases inside tool execution, maps DSH user messages to turns/triggers, and delivers or holds outbound dsh replies.
 */
export class ProjectSessionManager {
  private readonly ctx: Context
  private readonly host: HostRuntime
  private readonly queues = new Map<string, Promise<void>>()
  private readonly handoffChains = new Map<string, Promise<void>>()
  private readonly frozen = new Map<string, number>()
  private readonly pendingBrain = new Set<string>()
  private readonly bound = new Map<string, { projectId: string; role: SessionRole }>()
  private readonly pendingRecords = new Map<string, Promise<void>>()
  private readonly pendingOutboxReplies = new Map<string, PendingOutboxTurn>()
  private readonly outboxTurns = new Map<string, Promise<void>>()
  private readonly disposers: (() => void)[] = []

  constructor(options: { context: Context; host: HostRuntime }) {
    this.ctx = options.context
    this.host = options.host
    const disposeEvent = this.ctx.on('session/event', (session, event) => this.onSessionEvent(session, event))
    if (typeof disposeEvent === 'function') this.disposers.push(disposeEvent)
    const disposeClaimed = this.ctx.on('agent/inbox/claimed', payload => this.onInboxClaimed(payload))
    if (typeof disposeClaimed === 'function') this.disposers.push(disposeClaimed)
    const disposePreStep = this.ctx.on('agent/pre-step', (payload, next) => this.handlePreStep(payload, next), { prepend: true })
    if (typeof disposePreStep === 'function') this.disposers.push(disposePreStep)
    const eventHost = this.ctx as unknown as { on?: (name: string, listener: (payload: { sessionId?: unknown }) => void) => (() => void) | void }
    const disposeUnarchive = eventHost.on?.('workspace/session-unarchiving', payload => {
      const projectId = this.projectForSession(String(payload?.sessionId ?? ''))
      if (!projectId) return
      setTimeout(() => { void this.replayPending(projectId) }, 0)
    })
    if (typeof disposeUnarchive === 'function') this.disposers.push(disposeUnarchive)
  }

  /** Immediately retries pending dsh outbound receipts for a project, such as after unarchiving its primary Session. */
  async replayPending(projectId: string): Promise<number> {
    const cell = this.host.cell(projectId)
    if (!cell) return 0
    try { return await cell.outbox.replayPending('dsh', 100) } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not replay held dsh replies for project %s: %s', projectId, String(error))
      return 0
    }
  }

  /** Releases the host-level DSH event listeners owned by the manager. */
  dispose(): void {
    for (const dispose of this.disposers.splice(0).reverse()) {
      try { dispose() } catch { /* Best effort listener removal. */ }
    }
  }

  private canonical(path: string): string {
    try { return realpathSync(path) } catch { return resolve(path) }
  }

  private queue<T>(projectId: string, work: () => Promise<T> | T): Promise<T> {
    const previous = this.queues.get(projectId) ?? Promise.resolve()
    const next = previous.catch(() => { /* Earlier mailbox failure does not block later work. */ }).then(work)
    const tail = next.then(() => undefined, () => undefined)
    this.queues.set(projectId, tail)
    tail.finally(() => { if (this.queues.get(projectId) === tail) this.queues.delete(projectId) })
    return next
  }

  private abortError(): Error {
    const error = new Error('Tool execution aborted')
    error.name = 'AbortError'
    return error
  }

  private freeze(projectId: string): void {
    this.frozen.set(projectId, (this.frozen.get(projectId) ?? 0) + 1)
  }

  private unfreeze(projectId: string): void {
    const count = this.frozen.get(projectId) ?? 0
    if (count <= 1) this.frozen.delete(projectId)
    else this.frozen.set(projectId, count - 1)
  }

  private async frozenOperation<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    this.freeze(projectId)
    try { return await work() } finally { this.unfreeze(projectId) }
  }

  /** Runs brain operations (ensure/handoff/fallback) one at a time per project without holding the tool mailbox during drain. */
  private withHandoffLock<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.handoffChains.get(projectId) ?? Promise.resolve()
    const next = previous.catch(() => { /* An earlier failed handoff does not block later brain operations. */ }).then(work)
    const tail = next.then(() => undefined, () => undefined)
    this.handoffChains.set(projectId, tail)
    tail.finally(() => { if (this.handoffChains.get(projectId) === tail) this.handoffChains.delete(projectId) })
    return next
  }

  /**
   * Queues a leased tool call in the project mailbox, rejecting promptly when its tool signal aborts while waiting
   * (for example when a handoff cancels the old brain's turn), so cancellation cannot leave the turn waiting.
   */
  private queueWithSignal<T>(projectId: string, signal: AbortSignal | undefined, work: () => Promise<T> | T): Promise<T> {
    let cancelled = false
    const previous = this.queues.get(projectId) ?? Promise.resolve()
    const next = previous.catch(() => { /* Earlier mailbox failure does not block later work. */ }).then(async () => {
      if (cancelled || signal?.aborted) throw this.abortError()
      return await work()
    })
    const tail = next.then(() => undefined, () => undefined)
    this.queues.set(projectId, tail)
    tail.finally(() => { if (this.queues.get(projectId) === tail) this.queues.delete(projectId) })
    if (!signal) return next
    return new Promise<T>((resolve, reject) => {
      const abort = (): void => {
        cancelled = true
        reject(this.abortError())
      }
      if (signal.aborted) { abort(); return }
      signal.addEventListener('abort', abort, { once: true })
      next.then(value => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      }, error => {
        signal.removeEventListener('abort', abort)
        reject(error)
      })
    })
  }

  private projectForCwd(cwd: string): string | undefined {
    if (typeof cwd !== 'string' || !cwd) return undefined
    try {
      const matched = this.host.registry.matchRoot(cwd)
      if (matched) return matched.id
    } catch { /* Registry can be unavailable before ready; fall through to state directories. */ }
    const candidate = this.canonical(cwd)
    try {
      for (const project of this.host.registry.list()) {
        const dir = this.canonical(this.host.registry.stateDirOf(project.id))
        if (candidate === dir || candidate.startsWith(`${dir}${sep}`)) return project.id
      }
    } catch { /* Best effort resolution. */ }
    return undefined
  }

  private projectForSession(sessionId: string): string | undefined {
    const bound = this.bound.get(sessionId)
    if (bound) return bound.projectId
    for (const cell of this.host.cells.values()) {
      const state = cell.store.get(KV.dsh.sessions)
      if (state?.primary === sessionId || state?.fallback === sessionId || state?.roles?.[sessionId]) return cell.project.id
      const lease = cell.store.get(KV.dsh.lease)
      if (lease?.activeSessionId === sessionId) return cell.project.id
      if (cell.logicalMasterId === sessionId) return cell.project.id
    }
    try {
      const owner = this.host.entryBindings.find('dsh-session', sessionId)
      if (owner) return owner
    } catch { /* Entry bindings may be unavailable before host ready. */ }
    const parsed = projectOfSession(sessionId)
    if (parsed) return parsed
    const cwd = this.ctx.agents.get(sessionId as SessionId)?.session?.header?.cwd
    if (typeof cwd === 'string' && cwd) {
      const projectId = this.projectForCwd(cwd)
      if (projectId) return projectId
    }
    return undefined
  }

  private sessionsState(cell: Runtime): StoredProjectSessions {
    const stored = cell.store.get(KV.dsh.sessions)
    return stored ? clone(stored) : { entries: [], roles: {} }
  }

  private saveSessionsState(cell: Runtime, state: StoredProjectSessions): void {
    cell.store.atomic(() => { cell.store.set(KV.dsh.sessions, state) })
  }

  private bindEntryBinding(projectId: string, sessionId: string): void {
    try {
      const existing = this.host.entryBindings.list().filter(binding => binding.projectId === projectId)
      if (existing.some(binding => binding.kind === 'dsh-session' && binding.key === sessionId)) return
      this.host.entryBindings.claim(projectId, [...existing.map(binding => ({ kind: binding.kind, key: binding.key })),
        { kind: 'dsh-session', key: sessionId }])
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not bind Session %s to project %s: %s', sessionId, projectId, String(error))
    }
  }

  private unbindEntryBinding(projectId: string, sessionId: string): void {
    try {
      const existing = this.host.entryBindings.list().filter(binding => binding.projectId === projectId)
      const kept = existing.filter(binding => !(binding.kind === 'dsh-session' && binding.key === sessionId))
      if (kept.length !== existing.length) this.host.entryBindings.claim(projectId, kept.map(binding => ({ kind: binding.kind, key: binding.key })))
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not unbind Session %s from project %s: %s', sessionId, projectId, String(error))
    }
  }

  private registry(): WorkspaceRegistryLike | undefined {
    return (this.ctx as unknown as { workspaceRegistry?: WorkspaceRegistryLike }).workspaceRegistry
  }

  private archived(sessionId: string): boolean {
    const archived = this.registry()?.archivedSessionIds
    return Array.isArray(archived) && archived.includes(sessionId)
  }

  private async agentExists(sessionId: string): Promise<boolean> {
    if (this.ctx.agents.get(sessionId as SessionId)) return true
    try {
      const found = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
      return !('error' in found)
    } catch { return false }
  }

  private roleOf(sessionId: string): SessionRole | undefined {
    const bound = this.bound.get(sessionId)
    if (bound) return bound.role
    const projectId = this.projectForSession(sessionId)
    if (!projectId) return undefined
    const cell = this.host.cell(projectId)
    if (cell) {
      const state = cell.store.get(KV.dsh.sessions)
      if (state?.retired?.includes(sessionId)) return undefined
      if (state?.roles?.[sessionId]) return state.roles[sessionId]
      if (state?.primary === sessionId) return 'primary'
      if (state?.fallback === sessionId) return 'fallback'
    }
    const parsed = roleOfSession(sessionId)
    return parsed && projectOfSession(sessionId) === projectId ? parsed : undefined
  }

  /** Resolves a Session's bound project role, including persisted primary/fallback/entry roles. */
  sessionRole(sessionId: string): SessionRole | undefined {
    return this.roleOf(sessionId)
  }

  /**
   * Resolves the project owning `cwd` and binds an extra visible project chat Session as an entry Session; the
   * persisted primary/fallback Sessions keep their brain roles and are never overridden by entry discovery.
   */
  bindSession(sessionId: string, cwd: string): ProjectSessionBinding | undefined {
    if (!sessionId || !cwd) return undefined
    const projectId = this.projectForCwd(cwd) ?? this.projectForSession(sessionId)
    if (!projectId) return undefined
    const cell = this.host.cell(projectId)
    const parsed = roleOfSession(sessionId)
    if (!cell) {
      if (parsed === 'primary' || parsed === 'entry') {
        const binding = { projectId, sessionId, role: parsed } as ProjectSessionBinding
        this.bound.set(sessionId, { projectId, role: parsed })
        return binding
      }
      return undefined
    }
    const state = this.sessionsState(cell)
    if (state.retired?.includes(sessionId)) {
      this.bound.delete(sessionId)
      return undefined
    }
    if (state.primary === sessionId || state.roles[sessionId] === 'primary' || (parsed === 'primary' && projectOfSession(sessionId) === projectId)) {
      this.bound.set(sessionId, { projectId, role: 'primary' })
      return { projectId, sessionId, role: 'primary' }
    }
    if (state.fallback === sessionId || state.roles[sessionId] === 'fallback') {
      this.bound.set(sessionId, { projectId, role: 'fallback' })
      return undefined
    }
    if (parsed === 'worker') return undefined
    if (this.pendingBrain.has(projectId)) return undefined
    if (state.roles[sessionId] === 'entry') {
      this.bound.set(sessionId, { projectId, role: 'entry' })
      return { projectId, sessionId, role: 'entry' }
    }
    const agent = this.ctx.agents.get(sessionId as SessionId)
    const preset = agent?.session?.header?.agentPreset
    if (parsed === 'entry' || preset === PROJECT_PRESET) {
      if (!state.entries.includes(sessionId)) state.entries.push(sessionId)
      state.roles[sessionId] = 'entry'
      this.saveSessionsState(cell, state)
      this.bound.set(sessionId, { projectId, role: 'entry' })
      this.bindEntryBinding(projectId, sessionId)
      return { projectId, sessionId, role: 'entry' }
    }
    return undefined
  }

  /** Returns the current persisted brain lease for a project, if any. */
  lease(projectId: string): BrainLease | undefined {
    const cell = this.host.cell(projectId)
    const lease = cell?.store.get(KV.dsh.lease)
    return lease ? clone(lease) : undefined
  }

  private assertLease(projectId: string, sessionId: string): void {
    const cell = this.host.cell(projectId)
    if (!cell) throw new Error(`Stale brain lease: project ${projectId} has no loaded cell`)
    if ((this.frozen.get(projectId) ?? 0) > 0) throw new Error(`Stale brain lease: brain handoff is in progress for project ${projectId}`)
    const lease = cell.store.get(KV.dsh.lease)
    const active = lease?.activeSessionId ?? cell.contextGovernor.session().physicalSessionId
    if (sessionId !== active) {
      throw new Error(`Stale brain lease: Session ${sessionId} is not the active brain for project ${projectId} (active: ${active})`)
    }
  }

  /** Throws a stale/not-active-brain error unless `sessionId` currently holds the project's brain lease. */
  checkLease(sessionId: string): void {
    const projectId = this.projectForSession(sessionId)
    if (!projectId) throw new Error(`Stale brain lease: Session ${sessionId} is not an active project brain`)
    this.assertLease(projectId, sessionId)
  }

  /** Serializes a main-Session tool call inside the project mailbox and checks its lease before mutating state. */
  async runWithLease<T>(sessionId: string, work: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    const projectId = this.projectForSession(sessionId)
    if (!projectId) throw new Error(`Stale brain lease: Session ${sessionId} is not an active project brain`)
    // Reject new brain calls immediately once a handoff starts, before they queue behind the mailbox commit.
    if ((this.frozen.get(projectId) ?? 0) > 0) throw new Error(`Stale brain lease: brain handoff is in progress for project ${projectId}`)
    if (signal?.aborted) throw this.abortError()
    return this.queueWithSignal(projectId, signal, async () => {
      this.assertLease(projectId, sessionId)
      if (signal?.aborted) throw this.abortError()
      return await work()
    })
  }

  private async workspaceFor(rootPath: string): Promise<DshWorkspaceLike> {
    const registry = this.registry()
    if (!registry) throw new Error('DSH workspace registry is unavailable')
    const resolved = registry.resolveByPath ? await registry.resolveByPath(rootPath) : undefined
    if (resolved) return resolved
    return registry.create(rootPath)
  }

  private async ensureWorkspaceSession(workspace: DshWorkspaceLike, sessionId: string): Promise<void> {
    if (workspace.sessionIds?.includes(sessionId)) return
    try { await workspace.attachSession(sessionId) } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not attach Session %s to workspace %s: %s', sessionId, workspace.id, String(error))
    }
  }

  private assignBrainSession(state: StoredProjectSessions, role: 'primary' | 'fallback', sessionId: string): void {
    const previous = role === 'primary' ? state.primary : state.fallback
    if (previous && previous !== sessionId) {
      delete state.roles[previous]
      state.entries = state.entries.filter(id => id !== previous)
    }
    if (role === 'primary') state.primary = sessionId
    else state.fallback = sessionId
    state.entries = state.entries.filter(id => id !== sessionId)
    state.roles[sessionId] = role
  }

  private async createPrimarySession(cell: Runtime, projectId: string, projectName: string, rootPath: string,
    workspace: DshWorkspaceLike, requested: string): Promise<string> {
    this.pendingBrain.add(projectId)
    try {
      let actual: string
      try {
        const created = await this.ctx.sessionController.create({ sessionId: requested as SessionId,
          workspaceId: workspace.id as never, agentPreset: PROJECT_PRESET })
        actual = typeof (created as { sessionId?: unknown } | undefined)?.sessionId === 'string'
          && (created as { sessionId: string }).sessionId ? (created as { sessionId: string }).sessionId : requested
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!/(workspaceId|workspace)/i.test(message) || !/(not support|unsupported|unknown|unexpected|invalid|does not accept)/i.test(message)) throw error
        actual = await createSessionInDirectory(this.ctx as never, requested as SessionId, rootPath, PROJECT_PRESET)
      }
      await this.ensureWorkspaceSession(workspace, actual)
      this.bound.set(actual, { projectId, role: 'primary' })
      cell.sessions.recordSessionId(requested, actual, 'primary')
      cell.sessions.setSessionRole(actual, 'primary')
      await cell.sessions.ensure(actual, rootPath, `${projectName} 项目对话`, 'orchestrator', PROJECT_PRESET, 'primary')
      const state = this.sessionsState(cell)
      this.assignBrainSession(state, 'primary', actual)
      state.chatVersion = 2
      this.saveSessionsState(cell, state)
      this.bindEntryBinding(projectId, actual)
      return actual
    } finally {
      this.pendingBrain.delete(projectId)
    }
  }

  private async createFallbackSession(cell: Runtime, projectId: string, requested: string): Promise<string> {
    this.pendingBrain.add(projectId)
    try {
      const stateDir = cell.machine.stateDir
      const actual = await createSessionInDirectory(this.ctx as never, requested as SessionId, stateDir, ROUTER_PRESET)
      this.bound.set(actual, { projectId, role: 'fallback' })
      cell.sessions.recordSessionId(requested, actual, 'fallback')
      cell.sessions.setSessionRole(actual, 'fallback')
      await cell.sessions.ensure(actual, stateDir, 'dsh-superagent fallback brain', 'orchestrator', ROUTER_PRESET, 'fallback')
      const state = this.sessionsState(cell)
      this.assignBrainSession(state, 'fallback', actual)
      this.saveSessionsState(cell, state)
      this.bindEntryBinding(projectId, actual)
      return actual
    } finally {
      this.pendingBrain.delete(projectId)
    }
  }

  private async seedFromCheckpoint(cell: Runtime, projectId: string, sessionId: string, checkpointId: string, epoch: number,
    snapshot: ReturnType<Runtime['snapshotContext']>): Promise<void> {
    const requestId = key('handoff-context', projectId, sessionId, String(epoch), checkpointId)
    const payload = JSON.stringify({ kind: 'router_context_restored', checkpoint_id: checkpointId,
      snapshot: { epoch: snapshot.epoch, policy_version: snapshot.policyVersion, active_tickets: snapshot.activeTickets,
        pending_questions: snapshot.pendingQuestions, human_constraints: snapshot.humanConstraints,
        recent_events: snapshot.recentEvents, references: snapshot.references } })
    await cell.sessions.prompt(sessionId, requestId, payload, 'queue')
  }

  private async handoffUnlocked(projectId: string, target: { sessionId: string; role: 'primary' | 'fallback' }): Promise<BrainLease> {
    const cell = this.host.cell(projectId)
    if (!cell) throw new Error(`Project ${projectId} has no loaded cell for brain handoff`)
    const sessionId = target.sessionId.trim()
    if (!sessionId) throw new Error('Brain handoff target sessionId must not be empty')
    if (target.role !== 'primary' && target.role !== 'fallback') throw new Error(`Invalid brain role: ${String(target.role)}`)
    if (!await this.isAvailable(sessionId)) throw new Error(`Brain handoff target Session is not available: ${sessionId}`)
    const currentLease = cell.store.get(KV.dsh.lease)
    const currentSession = cell.contextGovernor.session()
    const oldActive = currentLease?.activeSessionId ?? currentSession.physicalSessionId
    if (currentLease && currentLease.activeSessionId === sessionId && currentSession.physicalSessionId === sessionId
      && currentLease.role === target.role) {
      cell.sessions.setSessionRole(sessionId, target.role)
      const agent = this.ctx.agents.get(sessionId as SessionId)
      if (agent) await cell.sessions.adopt(agent)
      return clone(currentLease)
    }
    // Drain the old agent outside the project mailbox so a tool call that needs the mailbox can fail stale or abort
    // promptly instead of waiting behind this handoff and keeping the turn from going idle.
    const oldAgent = this.ctx.agents.get(oldActive as SessionId)
    if (oldAgent && oldActive !== sessionId) {
      oldAgent.cancel({ kind: 'user' }, { keepInbox: true })
      await oldAgent.whenIdle().catch(() => { /* The old brain may already be disposed. */ })
    }
    return await this.queue(projectId, async () => {
        const previousLease = cell.store.get(KV.dsh.lease)
        const previousSession = cell.contextGovernor.session()
        const previousSessionsState = this.sessionsState(cell)
        const previousBound = this.bound.get(sessionId)
        const checkpoint = cell.contextGovernor.checkpoint(cell.contextSnapshotInput(), 'brain-handoff')
        const lease: BrainLease = {
          projectId,
          logicalMasterId: cell.logicalMasterId,
          activeSessionId: sessionId,
          role: target.role,
          epoch: (previousLease?.epoch ?? 0) + 1,
          leaseToken: randomUUID(),
        }
        cell.store.atomic(() => {
          cell.store.set(KV.dsh.lease, lease)
          const state = this.sessionsState(cell)
          this.assignBrainSession(state, target.role, sessionId)
          cell.store.set(KV.dsh.sessions, state)
        })
        const targetAgent = this.ctx.agents.get(sessionId as SessionId)
        try {
          await cell.contextGovernor.switchActiveSession(sessionId)
          cell.sessions.setSessionRole(sessionId, target.role)
          this.bound.set(sessionId, { projectId, role: target.role })
          if (targetAgent) await cell.sessions.adopt(targetAgent)
          if (oldActive !== sessionId) await this.seedFromCheckpoint(cell, projectId, sessionId, checkpoint.id, lease.epoch, checkpoint.snapshot)
        } catch (error) {
          cell.store.atomic(() => {
            if (previousLease) cell.store.set(KV.dsh.lease, previousLease)
            else cell.store.delete(KV.dsh.lease)
            cell.store.set(KV.dsh.sessions, clone(previousSessionsState))
          })
          cell.contextGovernor.restoreSession(previousSession)
          if (previousBound) this.bound.set(sessionId, previousBound)
          else this.bound.delete(sessionId)
          const previousRole = previousBound?.role ?? previousSessionsState.roles[sessionId]
          if (previousRole) cell.sessions.setSessionRole(sessionId, previousRole)
          else cell.sessions.clearSessionRole(sessionId)
          if (targetAgent) {
            try { await cell.sessions.adopt(targetAgent) } catch { /* Re-decorating the restored role is best effort. */ }
          }
          throw error
        }
      try {
        cell.security.audit({ action: 'brain.handoff', subject: projectId, outcome: 'ok',
          detail: { from: oldActive, to: sessionId, role: target.role, epoch: lease.epoch } })
      } catch { /* Audit is best effort. */ }
      return clone(lease)
    })
  }

  /** Hands the project brain lease to an existing target Session, freezing work, draining the old agent, checkpointing, committing and activating. */
  async handoff(projectId: string, target: { sessionId: string; role: 'primary' | 'fallback' }): Promise<BrainLease> {
    if (target.role === 'primary') throw new Error('Visible project chat Sessions are not the brain')
    return this.withHandoffLock(projectId, () => this.frozenOperation(projectId, () => this.handoffUnlocked(projectId, target)))
  }

  private primaryTitle(projectName: string): string {
    return `${projectName} 项目对话`
  }

  private async retireVisibleSession(cell: Runtime, projectId: string, sessionId: string): Promise<void> {
    const agent = this.ctx.agents.get(sessionId as SessionId)
    if (agent) {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      await agent.whenIdle().catch(() => { /* Best effort retirement of the replaced chat Session. */ })
    }
    cell.sessions.retire(sessionId)
    this.bound.delete(sessionId)
    this.unbindEntryBinding(projectId, sessionId)
    try { await this.registry()?.archiveSession?.(sessionId, { stopActivity: true }) } catch { /* Best effort retirement of the legacy chat Session. */ }
  }

  private async ensurePrimaryUnlocked(projectId: string): Promise<{ sessionId: string; created: boolean }> {
    let project
    try { project = this.host.registry.get(projectId) } catch { project = undefined }
    if (!project) throw new Error(`Unknown project: ${projectId}`)
    if (project.status === 'archived') throw new Error(`Project is archived: ${projectId}`)
    if (typeof project.rootPath !== 'string' || !project.rootPath.trim()) {
      throw new Error(`Project ${projectId} has no rootPath; bind a project directory before opening the project main Session`)
    }
    const rootPath = project.rootPath
    const cell = await this.host.ensureCell(projectId)
    const workspace = await this.workspaceFor(rootPath)
    let state = this.sessionsState(cell)
    if (state.chatVersion !== 2) {
      // Legacy visible primaries were also the project brain and contain internal orchestration history; the legacy
      // default main Session (logical master) was the hidden brain before the fallback role existed. Move any brain
      // lease to the hidden brain, retire those mixed Sessions, and create a clean chat Session below.
      const leaseBefore = cell.store.get(KV.dsh.lease)
      const legacyActive = leaseBefore?.activeSessionId ?? cell.contextGovernor.session().physicalSessionId
      const legacyPrimary = state.primary
      if (legacyPrimary && (legacyActive === legacyPrimary || leaseBefore?.role === 'primary')) {
        await this.ensureFallbackUnlocked(projectId, cell)
        state = this.sessionsState(cell)
      }
      const legacy = new Set<string>()
      if (legacyPrimary) legacy.add(legacyPrimary)
      if (legacyActive && legacyActive !== state.fallback && legacyActive !== legacyPrimary
        && (this.ctx.agents.get(legacyActive as SessionId) !== undefined || await this.agentExists(legacyActive))) legacy.add(legacyActive)
      for (const id of legacy) {
        if (state.primary === id) delete state.primary
        delete state.roles[id]
        state.entries = state.entries.filter(entry => entry !== id)
        state.retired = [...new Set([...(state.retired ?? []), id])]
      }
      state.chatVersion = 2
      this.saveSessionsState(cell, state)
      for (const id of legacy) await this.retireVisibleSession(cell, projectId, id)
      state = this.sessionsState(cell)
    }
    const previousLease = cell.store.get(KV.dsh.lease)
    const activeBefore = previousLease?.activeSessionId ?? cell.contextGovernor.session().physicalSessionId
    let sessionId: string | undefined
    let created = false
    if (activeBefore && activeBefore !== state.fallback && state.primary !== activeBefore && state.roles[activeBefore] !== 'entry'
      && !state.retired?.includes(activeBefore)
      && (this.ctx.agents.get(activeBefore as SessionId) !== undefined || await this.agentExists(activeBefore))) {
      const retired = this.sessionsState(cell)
      retired.retired = [...new Set([...(retired.retired ?? []), activeBefore])]
      delete retired.roles[activeBefore]
      retired.entries = retired.entries.filter(id => id !== activeBefore)
      this.saveSessionsState(cell, retired)
      await this.retireVisibleSession(cell, projectId, activeBefore)
      state = this.sessionsState(cell)
    }
    if (state.primary) {
      const existing = state.primary
      let available = false
      if (this.archived(existing)) {
        try {
          await this.registry()?.unarchiveSession?.(existing)
        } catch (error) {
          this.ctx.logger.warn('dsh-superagent could not unarchive primary Session %s: %s', existing, String(error))
        }
      }
      if (!this.archived(existing) && await this.agentExists(existing)) available = true
      if (available) {
        await this.ensureWorkspaceSession(workspace, existing)
        this.bound.set(existing, { projectId, role: 'primary' })
        cell.sessions.setSessionRole(existing, 'primary')
        await cell.sessions.ensure(existing, rootPath, this.primaryTitle(project.name), 'orchestrator', PROJECT_PRESET, 'primary')
        state.entries = state.entries.filter(id => id !== existing)
        state.roles[existing] = 'primary'
        this.saveSessionsState(cell, state)
        this.bindEntryBinding(projectId, existing)
        sessionId = existing
      }
    }
    if (!sessionId) {
      const epoch = Math.max(cell.contextGovernor.session().epoch, previousLease?.epoch ?? 0, 1) + 1
      const requested = projectId === 'default'
        ? `${cell.logicalMasterId}-primary-${epoch}`
        : masterSessionId(projectId, epoch, 'primary')
      sessionId = await this.createPrimarySession(cell, projectId, project.name, rootPath, workspace, requested)
      created = true
    }
    // Visible project chat Sessions never hold the brain lease; the hidden fallback brain keeps orchestrating.
    cell.sessions.setSessionRole(sessionId, 'primary')
    try { await cell.outbox.replayPending('dsh', 100) } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not replay held dsh replies for project %s: %s', projectId, String(error))
    }
    return { sessionId, created }
  }

  /** Replaces a legacy mixed visible primary with a clean chat Session when its project cell loads. */
  async migrateLegacyChat(projectId: string): Promise<void> {
    const cell = this.host.cell(projectId)
    if (!cell) return
    const state = this.sessionsState(cell)
    if (state.chatVersion === 2 || !state.primary) return
    const project = this.host.registry.get(projectId)
    if (!project?.rootPath?.trim()) return
    await this.ensurePrimary(projectId)
  }

  /** Opens or creates the visible project primary Session in the project root Workspace, hands it the brain lease, and replays held replies. */
  async ensurePrimary(projectId: string): Promise<{ sessionId: string; created: boolean }> {
    return this.withHandoffLock(projectId, () => this.frozenOperation(projectId, () => this.ensurePrimaryUnlocked(projectId)))
  }

  private async ensureFallbackUnlocked(projectId: string, knownCell?: Runtime): Promise<string> {
    const project = this.host.registry.get(projectId)
    if (!project) throw new Error(`Unknown project: ${projectId}`)
    if (project.status === 'archived') throw new Error(`Project is archived: ${projectId}`)
    const cell = knownCell ?? await this.host.ensureCell(projectId)
    // A pass-triggered fallback ensure must never reload a cell that was unloaded/stopped while the pass was starting.
    if (knownCell && this.host.cell(projectId) !== knownCell) return this.sessionsState(knownCell).fallback ?? ''
    const state = this.sessionsState(cell)
    const previousLease = cell.store.get(KV.dsh.lease)
    let fallbackId: string | undefined
    if (state.fallback) {
      const existing = state.fallback
      if (this.archived(existing)) {
        try { await this.registry()?.unarchiveSession?.(existing) } catch (error) {
          this.ctx.logger.warn('dsh-superagent could not unarchive fallback Session %s: %s', existing, String(error))
        }
      }
      if (!this.archived(existing) && await this.agentExists(existing)) {
        this.bound.set(existing, { projectId, role: 'fallback' })
        cell.sessions.setSessionRole(existing, 'fallback')
        await cell.sessions.ensure(existing, cell.machine.stateDir, 'dsh-superagent fallback brain', 'orchestrator', ROUTER_PRESET, 'fallback')
        state.entries = state.entries.filter(id => id !== existing)
        state.roles[existing] = 'fallback'
        this.saveSessionsState(cell, state)
        this.bindEntryBinding(projectId, existing)
        fallbackId = existing
      }
    }
    if (!fallbackId) {
      const epoch = Math.max(cell.contextGovernor.session().epoch, previousLease?.epoch ?? 0, 1) + 1
      const requested = projectId === 'default'
        ? `${cell.logicalMasterId}-fallback-${epoch}`
        : masterSessionId(projectId, epoch, 'fallback')
      fallbackId = await this.createFallbackSession(cell, projectId, requested)
    }
    const activeLease = cell.store.get(KV.dsh.lease)
    const active = activeLease?.activeSessionId ?? cell.contextGovernor.session().physicalSessionId
    if (active !== fallbackId || activeLease?.role !== 'fallback' || cell.contextGovernor.session().physicalSessionId !== fallbackId) {
      await this.handoffUnlocked(projectId, { sessionId: fallbackId, role: 'fallback' })
    } else {
      cell.sessions.setSessionRole(fallbackId, 'fallback')
    }
    return fallbackId
  }

  /** Creates or restores the hidden router-preset fallback brain in the project state directory and leases the brain to it. */
  async ensureFallback(projectId: string): Promise<string> {
    return this.withHandoffLock(projectId, () => this.frozenOperation(projectId, () => this.ensureFallbackUnlocked(projectId)))
  }

  /** Ensures the hidden brain owns the lease and is available before a pass processes queued work. */
  async ensureBrain(projectId: string): Promise<void> {
    const existing = this.host.cell(projectId)
    if (!existing) return
    return this.withHandoffLock(projectId, async () => {
      const cell = this.host.cell(projectId)
      if (!cell || cell !== existing) return
      const state = this.sessionsState(cell)
      const lease = cell.store.get(KV.dsh.lease)
      const hidden = state.fallback
      const active = lease?.activeSessionId ?? cell.contextGovernor.session().physicalSessionId
      if (hidden && lease?.role === 'fallback' && lease.activeSessionId === hidden && active === hidden
        && cell.contextGovernor.session().physicalSessionId === hidden
        && !this.archived(hidden) && await this.agentExists(hidden)) return
      await this.frozenOperation(projectId, () => this.ensureFallbackUnlocked(projectId, existing))
    })
  }

  private messagesKey(sessionId: string) { return KV.dsh.messages(sessionId) }

  private emptyMessages(): StoredSessionMessages { return { messages: {}, turns: {}, nextSeq: 1 } }

  private readMessages(cell: Runtime, sessionId: string): StoredSessionMessages {
    const stored = cell.store.get(this.messagesKey(sessionId))
    return stored ? clone(stored) : this.emptyMessages()
  }

  private writeMessages(cell: Runtime, sessionId: string, state: StoredSessionMessages): void {
    cell.store.atomic(() => { cell.store.set(this.messagesKey(sessionId), state) })
  }

  private textOf(message: Pick<UserMessage, 'content'>): string {
    return message.content.map(block => block.type === 'text' ? block.text : '').join('')
  }

  private isHumanMessage(message: { source?: { kind?: string } } | undefined): boolean {
    return message?.source?.kind === 'user'
  }

  private associate(state: StoredSessionMessages, messageId: string, turn: number): void {
    const message = state.messages[messageId]
    if (message) message.turn = turn
    const record = state.turns[String(turn)] ?? { turn, messageIds: [] }
    if (!record.messageIds.includes(messageId)) record.messageIds.push(messageId)
    record.currentMessageId = messageId
    state.turns[String(turn)] = record
  }

  private recordMessageSync(cell: Runtime, sessionId: string, messageId: string, text: string, seq?: number, turn?: number): void {
    const state = this.readMessages(cell, sessionId)
    const existing = state.messages[messageId]
    const current = state.currentTurn
    const assigned = turn ?? existing?.turn ?? current
    state.messages[messageId] = { messageId, text, at: existing?.at ?? now(),
      ...(seq !== undefined ? { seq } : existing?.seq !== undefined ? { seq: existing.seq } : {}),
      ...(assigned !== undefined ? { turn: assigned } : {}) }
    if (seq !== undefined) state.nextSeq = Math.max(state.nextSeq, seq + 1)
    if (assigned !== undefined) this.associate(state, messageId, assigned)
    if (turn !== undefined && (state.currentTurn === undefined || turn > state.currentTurn)) state.currentTurn = turn
    this.writeMessages(cell, sessionId, state)
  }

  private onSessionEvent(session: Session, event: { type?: string; data?: unknown; seq?: unknown }): void {
    const sessionId = String(session.id)
    if (event?.type === 'step/start') {
      const step = Number((event.data as { step?: unknown } | undefined)?.step)
      if (!Number.isFinite(step)) return
      this.mutateMessages(session, sessionId, state => { state.currentStep = step })
      return
    }
    if (event?.type === 'turn/start') {
      const data = event.data as { turn?: unknown } | undefined
      const turn = Number(data?.turn)
      if (!Number.isFinite(turn)) return
      this.mutateMessages(session, sessionId, state => {
        state.currentTurn = turn
        const record = state.turns[String(turn)] ?? { turn, messageIds: [] }
        state.turns[String(turn)] = record
      })
      return
    }
    if (event?.type !== 'user/message') return
    const message = event.data as UserMessage | undefined
    if (!message || !this.isHumanMessage(message)) return
    const messageId = String(message.id)
    const text = this.textOf(message)
    const seq = typeof event.seq === 'number' ? event.seq : undefined
    this.mutateMessages(session, sessionId, state => {
      const turn = state.currentTurn
      const existing = state.messages[messageId]
      const assigned = existing?.turn ?? turn
      state.messages[messageId] = { messageId, text, at: existing?.at ?? now(),
        ...(seq !== undefined ? { seq } : existing?.seq !== undefined ? { seq: existing.seq } : {}),
        ...(assigned !== undefined ? { turn: assigned } : {}) }
      if (seq !== undefined) state.nextSeq = Math.max(state.nextSeq, seq + 1)
      if (assigned !== undefined) this.associate(state, messageId, assigned)
    })
  }

  private onInboxClaimed(payload: { agent?: Agent; message?: UserMessage; turn?: number }): void {
    const agent = payload.agent
    const message = payload.message
    if (!agent || !message || !this.isHumanMessage(message)) return
    const sessionId = String(agent.id)
    const turn = Number(payload.turn)
    this.mutateMessages(agent.session, sessionId, state => {
      const messageId = String(message.id)
      const existing = state.messages[messageId]
      const text = this.textOf(message)
      state.messages[messageId] = { messageId, text, at: existing?.at ?? now(),
        ...(existing?.seq !== undefined ? { seq: existing.seq } : {}),
        ...(Number.isFinite(turn) ? { turn } : existing?.turn !== undefined ? { turn: existing.turn } : {}) }
      if (Number.isFinite(turn)) {
        this.associate(state, messageId, turn)
        if (state.currentTurn === undefined || turn > state.currentTurn) state.currentTurn = turn
      }
    })
  }

  private mutateMessages(session: Session | undefined, sessionId: string, mutate: (state: StoredSessionMessages) => void): void {
    const cwd = typeof session?.header?.cwd === 'string' ? session.header.cwd : undefined
    const projectId = (cwd ? this.projectForCwd(cwd) : undefined) ?? this.projectForSession(sessionId)
    if (!projectId) return
    const cell = this.host.cell(projectId)
    if (!cell) {
      const pending = (this.pendingRecords.get(sessionId) ?? Promise.resolve()).then(async () => {
        const loaded = await this.host.ensureCell(projectId)
        const state = this.readMessages(loaded, sessionId)
        mutate(state)
        this.writeMessages(loaded, sessionId, state)
      }).catch(() => { /* Session events before cell load are best effort. */ })
      this.pendingRecords.set(sessionId, pending)
      void pending.finally(() => { if (this.pendingRecords.get(sessionId) === pending) this.pendingRecords.delete(sessionId) })
      return
    }
    const state = this.readMessages(cell, sessionId)
    mutate(state)
    this.writeMessages(cell, sessionId, state)
  }

  private async resolveMessagesCell(sessionId: string): Promise<Runtime | undefined> {
    const pending = this.pendingRecords.get(sessionId)
    if (pending) await pending.catch(() => undefined)
    const projectId = this.projectForSession(sessionId)
    if (!projectId) return undefined
    return this.host.cell(projectId) ?? await this.host.ensureCell(projectId)
  }

  /** Records a user message for `sessionId`, optionally ordered by its DSH event seq, for later turn/request mapping. */
  async recordUserMessage(sessionId: string, messageId: string, text: string, seq?: number): Promise<void> {
    const cell = await this.resolveMessagesCell(sessionId)
    if (!cell) throw new Error(`Unknown DSH Session for project chat mapping: ${sessionId}`)
    this.recordMessageSync(cell, sessionId, messageId, text, seq)
  }

  /** Associates a recorded user message with a DSH turn, making it that turn's current request message. */
  async recordTurn(sessionId: string, turn: number, messageId: string): Promise<void> {
    const cell = await this.resolveMessagesCell(sessionId)
    if (!cell) throw new Error(`Unknown DSH Session for project chat mapping: ${sessionId}`)
    const state = this.readMessages(cell, sessionId)
    if (!state.messages[messageId]) state.messages[messageId] = { messageId, text: '', at: now(), turn }
    state.currentTurn = turn
    this.associate(state, messageId, turn)
    this.writeMessages(cell, sessionId, state)
  }

  /** Returns the current/last user message of the current turn idempotently; queued messages only map once claimed by their turn. */
  async claimRequest(sessionId: string): Promise<{ messageId: string; text: string } | undefined> {
    const cell = await this.resolveMessagesCell(sessionId)
    if (!cell) return undefined
    const state = this.readMessages(cell, sessionId)
    const turnNumbers = Object.values(state.turns).map(record => record.turn)
    const turn = state.currentTurn ?? (turnNumbers.length ? Math.max(...turnNumbers) : undefined)
    let record = turn !== undefined ? state.turns[String(turn)] : undefined
    if (!record) {
      const messages = Object.values(state.messages).filter(message => message.turn === turn)
      if (!messages.length) return undefined
      const last = messages.at(-1)!
      return { messageId: last.messageId, text: last.text }
    }
    for (let index = record.messageIds.length - 1; index >= 0; index--) {
      const messageId = record.messageIds[index]!
      const message = state.messages[messageId]
      if (message) return { messageId: message.messageId, text: message.text }
    }
    return undefined
  }

  /** Whether `sessionId` exists and is not archived (available for delivery and brain activation). */
  async isAvailable(sessionId: string): Promise<boolean> {
    if (!sessionId || this.archived(sessionId)) return false
    return this.agentExists(sessionId)
  }

  /** Whether the Session log already holds the assistant reply delivered for `replyId`. */
  private async hasAssistantReply(agent: Agent, replyId: string): Promise<boolean> {
    try {
      const events = await agent.session.readEvents()
      return events.some(event => event.type === 'assistant/message'
        && (event.data as { message?: { id?: unknown } }).message?.id === replyId)
    } catch { return false }
  }

  /**
   * Delivers an outbound message to a DSH chat Session idempotently as its own synthetic turn with one assistant Step,
   * without calling the model. DSH keys visible assistant rows by turn and step, so reusing the last turn's Step would
   * make each reply overwrite the previous one. Archived targets hold, missing targets are gone.
   */
  async deliverToSession(sessionId: string, message: OutboundMessage): Promise<ChannelSendResult> {
    if (!sessionId) throw new Error('DSH channel message requires a sessionId address')
    if (this.archived(sessionId)) return 'held'
    let agent = this.ctx.agents.get(sessionId as SessionId)
    if (!agent) {
      try {
        const resolved = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
        if (!('error' in resolved)) agent = resolved.agent
      } catch { /* Resolution below classifies the failure. */ }
    }
    if (!agent) return 'gone'
    const projectId = this.projectForSession(sessionId)
    if (!projectId) return 'gone'
    let cell: Runtime | undefined
    try { cell = this.host.cell(projectId) ?? await this.host.ensureCell(projectId) } catch { cell = undefined }
    if (!cell) return 'gone'
    const replyId = `dsh-superagent:${message.id}`
    try {
      if (await this.hasAssistantReply(agent, replyId)) return 'sent'
      await this.deliverOutboxReply(agent, replyId, message.text)
      await this.ctx.sessionPersistence.flush()
      return 'sent'
    } catch (error) {
      if (this.archived(sessionId)) return 'held'
      if (await this.agentExists(sessionId)) throw error
      return 'gone'
    }
  }

  /** Queues one synthetic reply turn per Session so two outbox replies never open competing turns. */
  private deliverOutboxReply(agent: Agent, replyId: string, text: string): Promise<void> {
    const sessionId = String(agent.id)
    const previous = this.outboxTurns.get(sessionId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(() => this.startOutboxTurn(agent, replyId, text))
    const tail = next.then(() => undefined, () => undefined)
    this.outboxTurns.set(sessionId, tail)
    void tail.finally(() => { if (this.outboxTurns.get(sessionId) === tail) this.outboxTurns.delete(sessionId) })
    return next
  }

  /** Wakes a Session with a hidden marker whose pre-step becomes the outbox reply's own turn, without a model call. */
  private async startOutboxTurn(agent: Agent, replyId: string, text: string): Promise<void> {
    if (await this.hasAssistantReply(agent, replyId)) return
    const sessionId = String(agent.id)
    if (this.archived(sessionId)) throw new Error(`DSH Session ${sessionId} is archived`)
    const marker = freezeMessage({
      id: MessageId(`dsh-superagent-outbox:${replyId}`),
      role: 'user',
      content: [{ type: 'text', text: '' }],
      source: { kind: 'dsh-superagent-outbox', replyId, text },
    }) as UserMessage
    const deferred = Promise.withResolvers<void>()
    const pending: PendingOutboxTurn = { replyId, resolve: deferred.resolve, reject: deferred.reject }
    this.pendingOutboxReplies.set(sessionId, pending)
    try {
      agent.followup(marker)
      const outcome = await Promise.race([
        deferred.promise.then(() => 'delivered' as const),
        agent.whenIdle().then(() => 'idle' as const),
      ])
      if (outcome === 'idle' && !(await this.hasAssistantReply(agent, replyId))) {
        throw new Error(`DSH Session ${sessionId} dropped the outbox reply before it was delivered`)
      }
    } finally {
      if (this.pendingOutboxReplies.get(sessionId) === pending) this.pendingOutboxReplies.delete(sessionId)
    }
  }

  /** Appends one outbox reply into the marker turn opened by the agent loop, keeping the log's turn/step relationships valid. */
  private async handlePreStep(
    payload: { agent: Agent; messages: UserMessage[]; turn: number; step: number },
    next: () => Promise<PreStepDecision>,
  ): Promise<PreStepDecision> {
    const markerMessage = payload.messages.find(message => outboxMarker(message) !== undefined)
    if (!markerMessage) return next()
    const marker = outboxMarker(markerMessage)!
    const { agent, turn, step } = payload
    const sessionId = String(agent.id)
    const others = payload.messages.filter(message => message !== markerMessage)
    if (others.length > 0) {
      // The agent claims queued next-step context with the marker; return it to that queue once the turn is idle.
      void agent.whenIdle().then(() => {
        if (this.ctx.agents.get(agent.id) !== agent) return
        for (const message of others) agent.inject(message)
      }).catch(error => { this.ctx.logger.warn('dsh-superagent could not requeue context after an outbox reply: %s', String(error)) })
    }
    const pending = this.pendingOutboxReplies.get(sessionId)
    const matched = pending?.replyId === marker.replyId ? pending : undefined
    if (this.archived(sessionId)) {
      matched?.reject(new Error(`DSH Session ${sessionId} is archived`))
      return { kind: 'reject' }
    }
    try {
      if (!(await this.hasAssistantReply(agent, marker.replyId))) {
        agent.session.append('step/start', { turn, step })
        try { this.appendAssistantReply(agent, marker.replyId, marker.text, turn, step) }
        finally { agent.session.append('step/end', { turn, step }) }
      }
      matched?.resolve()
    } catch (error) {
      matched?.reject(error)
    }
    // Rejecting the step keeps every outer pre-step listener from turning this synthetic turn into a model call.
    return { kind: 'reject' }
  }

  private appendAssistantReply(agent: Agent, replyId: string, text: string, turn: number, step: number): void {
    agent.session.append('assistant/message', {
      turn, step,
      message: {
        id: replyId,
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { kind: 'model', provider: 'dsh-superagent', model: 'superagent' },
      } as never,
      stream: [{ type: 'text-chunks', time0: Date.now(), index: 0, dt: [], texts: [text] }],
    } as never, { surfaceOp: 'append' })
  }
}
