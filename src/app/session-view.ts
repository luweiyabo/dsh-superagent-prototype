/** Read projections and safe opening boundaries for the main Session and per-ticket worker Sessions. */
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { Ticket } from '../core/index.ts'
import { isManagedSession, ticketOfSession, workerSessionId, type SessionRole } from './session-ids.ts'
import { KV, type Key } from '../kv.ts'
import { transcriptEntry } from './context.ts'

/** One row shown in the Session view: the main Session, a ticket's worker Session, or an entry project chat Session. */
export interface SessionSummary {
  id: string
  role: 'master' | 'worker' | 'entry'
  ticketId?: string
  state: 'running' | 'idle' | 'unknown' | 'ended'
  model?: string
  lastActivityAt?: string
  directory?: string
  worktreeName?: string
  logicalMasterId?: string
  physicalSessionId?: string
  epoch?: number
  sessionAvailable: boolean
}

/** One message retained by the transcript projection. */
export interface TranscriptMessage {
  type: string
  message: { role: string; content: unknown[] }
}

/** A bounded, read-only transcript view of one Session. */
export interface TranscriptView {
  sessionId: string
  ticketId?: string
  role: 'master' | 'worker' | 'entry'
  messages: TranscriptMessage[]
  truncated?: boolean
}

/** How the panel should open a Session: as a DSH Session or through the safe transcript fallback. */
export interface OpenSessionResult {
  kind: 'session' | 'transcript'
  sessionId: string
  reason?: string
}

/** Live agent metadata read by the view; a structural subset of DSH's Agent. */
export interface SessionViewAgent {
  id?: string
  status?: string
  options?: { model?: string }
  model?: { current?(): { model?: string } | undefined }
  lastActivityAt?: string
  session?: {
    header?: { cwd?: string; createdAt?: number }
    snapshotEvents?(): readonly { type?: string; time?: number | string }[]
  }
}

/** Agent lookup used by the view; DSH's AgentRegistry and a plain Map both satisfy it. */
export interface SessionViewAgents {
  get(id: SessionId): SessionViewAgent | undefined
}

/** Minimal read handle exposed by DSH Session persistence. */
export interface SessionPersistenceHandleLike {
  read(offset?: number, length?: number): Promise<{ events: readonly SessionEvent[] }>
  close?(): Promise<void>
  [Symbol.asyncDispose]?(): PromiseLike<void>
}

/** Minimal persistence service needed to flush and read a Session transcript. */
export interface SessionPersistenceLike {
  flush(): Promise<void>
  open(id: SessionId, access: 'read'): Promise<SessionPersistenceHandleLike>
}

/** Minimal Session controller lookup used to check catalog availability. */
export interface SessionControllerLike {
  resolveAgent(id: SessionId): Promise<unknown>
}

/** DSH context subset used by SessionViewService. */
export interface SessionViewContext {
  readonly agents?: SessionViewAgents
  readonly sessionPersistence?: SessionPersistenceLike
  readonly sessionController?: SessionControllerLike
  readonly workspaceRegistry?: unknown
}

/** Ticket store subset used by SessionViewService; `get` mirrors the Store surface for future metadata reads. */
export interface SessionViewStore {
  readonly tickets: { list(): Ticket[] }
  get<V = unknown>(key: Key<V>): V | undefined
}

/** Logical and physical identity of the main Session, optionally governed across epochs. */
export interface LogicalMaster {
  logicalMasterId: string
  physicalSessionId: string
  epoch?: number
}

/** Optional governor exposing the current logical and physical main Session identity. */
export interface SessionGovernorLike {
  session(): Partial<LogicalMaster> | undefined
}

/** Project-scoped Session identity resolution backed by persisted logical-to-actual ID mappings. */
export interface SessionIdentityResolver {
  resolve(sessionId: string): string
  sessionIdForTicket(ticketId: string): string
  ticketForSession(sessionId: string): string | undefined
  isManaged(sessionId: string): boolean
  roleOf(sessionId: string): SessionRole | undefined
}

/** Constructor options for SessionViewService. */
export interface SessionViewOptions {
  store: SessionViewStore
  ctx: SessionViewContext
  masterId: string
  governor?: SessionGovernorLike
  now?: () => string
  knownSessionIds?: (id: string) => boolean
  /** Project namespace for worker Session IDs; omitted means the legacy default project. */
  projectId?: string
  /** Optional resolver for DSH-remapped and entry Session IDs persisted by the cell. */
  resolver?: SessionIdentityResolver
}

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** Converts a numeric epoch or string timestamp into an ISO string when possible. */
function timeToIso(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
  }
  if (typeof value === 'string' && value) return value
  return undefined
}

/** Maps a live agent's status into the view's Session state vocabulary. */
function agentState(agent: SessionViewAgent | undefined): SessionSummary['state'] {
  if (agent?.status === 'running') return 'running'
  if (agent?.status === 'idle') return 'idle'
  if (agent?.status === 'ended') return 'ended'
  return 'unknown'
}

/** Reads the model from the agent's current selection or route options. */
function agentModel(agent: SessionViewAgent | undefined): string | undefined {
  if (!agent) return undefined
  try {
    const current = agent.model?.current?.()
    if (typeof current?.model === 'string' && current.model) return current.model
  } catch { /* An unreadable model selection leaves the model unknown. */ }
  return typeof agent.options?.model === 'string' && agent.options.model ? agent.options.model : undefined
}

/** Reads the latest activity time from an agent or its Session event snapshot. */
function agentLastActivity(agent: SessionViewAgent | undefined): string | undefined {
  if (!agent) return undefined
  if (typeof agent.lastActivityAt === 'string' && agent.lastActivityAt) return agent.lastActivityAt
  const events = agent.session?.snapshotEvents?.()
  const last = events?.at(-1)
  const eventTime = timeToIso(last?.time)
  if (eventTime) return eventTime
  return timeToIso(agent.session?.header?.createdAt)
}

/** Reads the working directory from the agent's Session header. */
function agentDirectory(agent: SessionViewAgent | undefined): string | undefined {
  const directory = agent?.session?.header?.cwd
  return typeof directory === 'string' && directory ? directory : undefined
}

/** Extracts an agent from either `{ agent }` or `{ error }` resolveAgent results. */
function unwrapAgent(result: unknown): SessionViewAgent | undefined {
  if (!result || typeof result !== 'object') return undefined
  if ('error' in result) return undefined
  if ('agent' in result) {
    const agent = (result as { agent?: unknown }).agent
    return agent && typeof agent === 'object' ? agent as SessionViewAgent : undefined
  }
  if ('status' in result || 'id' in result || 'session' in result) return result as SessionViewAgent
  return undefined
}

/** Releases a persistence handle through its async disposer, falling back to close. */
async function releaseHandle(handle: SessionPersistenceHandleLike): Promise<void> {
  const dispose = handle[Symbol.asyncDispose]
  if (typeof dispose === 'function') { await dispose.call(handle); return }
  if (typeof handle.close === 'function') await handle.close()
}

/**
 * Projects the main Session and every ticket's worker Session for the management panel, reads bounded transcripts from
 * DSH persistence, and decides whether a Session can be opened directly or should stay in the read-only transcript view.
 */
export class SessionViewService {
  private readonly store: SessionViewStore
  private readonly ctx: SessionViewContext
  private readonly masterId: string
  private readonly governor?: SessionGovernorLike
  private readonly knownSessionIds?: (id: string) => boolean
  private readonly projectId: string
  private readonly now: () => string
  private readonly resolver?: SessionIdentityResolver

  constructor(options: SessionViewOptions) {
    this.store = options.store
    this.ctx = options.ctx
    this.masterId = options.masterId
    this.governor = options.governor
    this.knownSessionIds = options.knownSessionIds
    this.projectId = options.projectId ?? 'default'
    this.now = options.now ?? (() => new Date().toISOString())
    this.resolver = options.resolver
  }

  private resolveId(sessionId: string): string { return this.resolver?.resolve(sessionId) ?? sessionId }
  private workerIdForTicket(ticketId: string): string {
    return this.resolver?.sessionIdForTicket(ticketId) ?? workerSessionId(ticketId, this.projectId)
  }
  private ticketOf(sessionId: string): string | undefined {
    return this.resolver?.ticketForSession(sessionId) ?? ticketOfSession(sessionId, this.projectId)
  }
  private roleOf(sessionId: string): SessionRole | undefined { return this.resolver?.roleOf(sessionId) }
  private managed(sessionId: string): boolean {
    return this.resolver?.isManaged(sessionId) ?? isManagedSession(sessionId, this.projectId)
  }
  private entryIds(): string[] {
    const state = this.store.get<{ entries?: string[]; roles?: Record<string, SessionRole> }>(KV.dsh.sessions)
    if (!state) return []
    const ids = new Set<string>(state.entries ?? [])
    for (const [id, role] of Object.entries(state.roles ?? {})) if (role === 'entry') ids.add(id)
    return [...ids]
  }

  /** Returns the governor's logical/physical main Session identity, or `masterId` for both when no governor exists. */
  resolveLogicalMaster(): LogicalMaster {
    const info = this.governor?.session()
    const logicalMasterId = info?.logicalMasterId ?? this.masterId
    const physicalSessionId = info?.physicalSessionId ?? logicalMasterId
    return {
      logicalMasterId,
      physicalSessionId,
      ...info?.epoch !== undefined ? { epoch: info.epoch } : {},
    }
  }

  /** Synchronous Session list: the main Session first, one worker Session per stored ticket, then entry Sessions. */
  sessions(): SessionSummary[] {
    const summaries = [this.masterSummary(), ...this.store.tickets.list().map(ticket => this.workerSummary(ticket))]
    const master = this.resolveLogicalMaster()
    const seen = new Set([...summaries.map(summary => summary.id), this.masterId, master.logicalMasterId, master.physicalSessionId])
    for (const id of this.entryIds()) {
      if (seen.has(id)) continue
      seen.add(id)
      const agent = this.getAgent(id)
      summaries.push({
        id, role: 'entry', state: agentState(agent),
        ...(agentModel(agent) ? { model: agentModel(agent)! } : {}),
        ...(agentLastActivity(agent) ? { lastActivityAt: agentLastActivity(agent)! } : {}),
        ...(agentDirectory(agent) ? { directory: agentDirectory(agent)! } : {}),
        sessionAvailable: !!agent,
      })
    }
    return summaries
  }

  /** Async Session list that checks `resolveAgent` for entries not currently loaded in `ctx.agents`. */
  async listSessions(): Promise<SessionSummary[]> {
    const summaries = this.sessions()
    if (!this.ctx.sessionController) return summaries
    return Promise.all(summaries.map(async summary => {
      if (summary.sessionAvailable) return summary
      const agent = await this.resolveAgent(summary.id)
      return agent ? this.withAgent(summary, agent) : summary
    }))
  }

  /**
   * Reads a bounded transcript through Session persistence, omitting stream chunks, usage records, and reasoning blocks.
   * @throws When persistence is unavailable, the Session cannot be opened, or reading fails.
   */
  async transcript(requestedId: string, options: { limit?: number } = {}): Promise<TranscriptView> {
    const sessionId = this.resolveId(requestedId)
    const master = this.resolveLogicalMaster()
    const masterIds = [this.masterId, master.logicalMasterId, master.physicalSessionId]
    const isMaster = masterIds.includes(requestedId) || masterIds.includes(sessionId)
    if (!isMaster && !this.managed(sessionId) && !this.managed(requestedId)) throw new Error(`Session is not managed by dsh-superagent: ${requestedId}`)
    const roleHint = this.roleOf(sessionId)
    const isEntry = !isMaster && (roleHint === 'entry' || this.entryIds().includes(sessionId))
    const ticketId = isMaster || isEntry ? undefined : this.ticketOf(sessionId)
    const role: SessionSummary['role'] = isMaster || roleHint === 'primary' || roleHint === 'fallback' ? 'master' : isEntry ? 'entry' : 'worker'
    const persistence = this.ctx.sessionPersistence
    if (!persistence) throw new Error('Session persistence is not available')
    const limit = options.limit === undefined ? 200 : Math.max(0, Math.floor(options.limit))
    await persistence.flush()
    let handle: SessionPersistenceHandleLike
    try {
      handle = await persistence.open(sessionId as SessionId, 'read')
    } catch (error) {
      throw new Error(`Unable to open session ${sessionId}: ${errorMessage(error)}`, { cause: error })
    }
    const messages: TranscriptMessage[] = []
    let truncated = false
    try {
      for (let offset = 0; !truncated;) {
        let page: { events: readonly SessionEvent[] }
        try {
          page = await handle.read(offset, 512)
        } catch (error) {
          throw new Error(`Unable to read transcript for session ${sessionId}: ${errorMessage(error)}`, { cause: error })
        }
        if (!page.events.length) break
        for (const event of page.events) {
          const entry = transcriptEntry(event)
          if (!entry) continue
          if (messages.length >= limit) { truncated = true; break }
          messages.push({ type: entry.type, message: { role: entry.message.role, content: entry.message.content } })
        }
        offset += page.events.length
      }
    } finally {
      await releaseHandle(handle)
    }
    return {
      sessionId,
      ...ticketId !== undefined ? { ticketId } : {},
      role,
      messages,
      ...truncated ? { truncated: true } : {},
    }
  }

  /**
   * Checks whether a Session is known to the catalog, live agents, or the Session controller. Unknown or unlisted
   * Sessions fall back to a read-only transcript instead of opening a DSH user Session.
   */
  async open(requestedId: string): Promise<OpenSessionResult> {
    const sessionId = this.resolveId(requestedId)
    const master = this.resolveLogicalMaster()
    const masterIds = [this.masterId, master.logicalMasterId, master.physicalSessionId]
    const managed = masterIds.includes(requestedId) || masterIds.includes(sessionId)
      || this.managed(sessionId) || this.managed(requestedId)
    if (!managed) throw new Error(`Session is not managed by dsh-superagent: ${requestedId}`)
    const known = this.knownSessionIds
      ? this.knownSessionIds(sessionId)
      : !!this.getAgent(sessionId) || !!(await this.resolveAgent(sessionId))
    return known
      ? { kind: 'session', sessionId }
      : { kind: 'transcript', sessionId, reason: 'not-listed' }
  }

  private masterSummary(): SessionSummary {
    const master = this.resolveLogicalMaster()
    const id = master.physicalSessionId || this.masterId
    const agent = this.getAgent(id)
      ?? (master.logicalMasterId !== id ? this.getAgent(master.logicalMasterId) : undefined)
      ?? (this.masterId !== id ? this.getAgent(this.masterId) : undefined)
    const model = agentModel(agent)
    const lastActivityAt = agentLastActivity(agent)
    const directory = agentDirectory(agent)
    return {
      id,
      role: 'master',
      state: agentState(agent),
      ...model ? { model } : {},
      ...lastActivityAt ? { lastActivityAt } : {},
      ...directory ? { directory } : {},
      logicalMasterId: master.logicalMasterId,
      physicalSessionId: master.physicalSessionId,
      ...master.epoch !== undefined ? { epoch: master.epoch } : {},
      sessionAvailable: !!agent,
    }
  }

  private workerSummary(ticket: Ticket): SessionSummary {
    const id = this.workerIdForTicket(ticket.id)
    const agent = this.getAgent(id)
    const state = ticket.ended ? 'ended' : agentState(agent)
    const execution = ticket.execution as { model?: unknown } | undefined
    const model = typeof execution?.model === 'string' ? execution.model : agentModel(agent)
    const lastActivityAt = this.ticketLastActivity(ticket)
    return {
      id,
      role: 'worker',
      ticketId: ticket.id,
      state,
      ...model ? { model } : {},
      ...lastActivityAt ? { lastActivityAt } : {},
      ...ticket.execution?.directory ? { directory: ticket.execution.directory } : {},
      ...ticket.execution?.name ? { worktreeName: ticket.execution.name } : {},
      sessionAvailable: !!agent,
    }
  }

  private withAgent(summary: SessionSummary, agent: SessionViewAgent): SessionSummary {
    const resolved = agentState(agent)
    const state = summary.role === 'worker' && summary.state === 'ended' ? 'ended' : resolved === 'unknown' ? summary.state : resolved
    const model = summary.model ?? agentModel(agent)
    const lastActivityAt = summary.lastActivityAt ?? agentLastActivity(agent)
    const directory = summary.directory ?? agentDirectory(agent)
    return {
      ...summary,
      state,
      sessionAvailable: true,
      ...model ? { model } : {},
      ...lastActivityAt ? { lastActivityAt } : {},
      ...directory ? { directory } : {},
    }
  }

  private ticketLastActivity(ticket: Ticket): string {
    const times: string[] = []
    const add = (value: unknown) => { if (typeof value === 'string' && value) times.push(value) }
    add(ticket.updatedAt)
    add(ticket.ended?.at)
    for (const assignment of ticket.assignments) {
      add(assignment.createdAt)
      add(assignment.startedAt)
      add(assignment.endedAt)
      add(assignment.report?.at)
    }
    return times.sort().at(-1) ?? this.now()
  }

  private getAgent(sessionId: string): SessionViewAgent | undefined {
    return this.ctx.agents?.get(sessionId as SessionId)
  }

  private async resolveAgent(sessionId: string): Promise<SessionViewAgent | undefined> {
    const controller = this.ctx.sessionController
    if (!controller) return undefined
    try {
      return unwrapAgent(await controller.resolveAgent(sessionId as SessionId))
    } catch {
      return undefined
    }
  }
}
