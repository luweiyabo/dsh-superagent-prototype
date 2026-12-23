/** Project-namespaced DSH Session IDs with legacy/default compatibility and reverse lookup. */

/** Role a managed DSH Session plays inside one project cell. */
export type SessionRole = 'primary' | 'fallback' | 'entry' | 'worker'

/** Persisted project-scoped mapping between logical/requested Session IDs and actual DSH Session IDs. */
export interface StoredSessionMappings {
  /** Requested or logical Session ID -> actual Session ID returned by DSH. */
  aliases: Record<string, string>
  /** Actual Session ID -> requested or logical Session ID. */
  logical: Record<string, string>
  /** Ticket ID -> actual worker Session ID. */
  workers: Record<string, string>
  /** Actual DSH Session ID -> explicit role assigned to it. */
  roles: Record<string, SessionRole>
}

const PROJECT_ID = /^[a-z0-9][a-z0-9-]*$/
/** Non-default master session: `superagent-<projectId>-<primary|fallback>-<epoch>`, optionally with ContextGovernor's `-e<epoch>` suffix. */
const MASTER = /^superagent-(.+)-(primary|fallback)-(\d+)(?:-e\d+)?$/
/** Non-default entry session: `superagent-<projectId>-entry-<uuid>`. */
const ENTRY = /^superagent-(.+)-entry-(.+)$/
const WORKER_PREFIX = 'worker-'
const ORCHESTRATOR_PREFIX = 'orchestrator-'

function validProjectId(projectId: string): boolean {
  return PROJECT_ID.test(projectId)
}

function parseWorker(sessionId: string): { projectId: string; ticketId: string } | undefined {
  if (!sessionId.startsWith(WORKER_PREFIX)) return undefined
  const rest = sessionId.slice(WORKER_PREFIX.length)
  if (!rest) return undefined
  const dash = rest.lastIndexOf('-')
  // `worker-<ticketId>` is the legacy/default format. Real ticket ids are 32-char hex and contain no hyphen;
  // a namespaced id is `worker-<projectId>-<ticketId>`, so the trailing segment is the ticket id.
  if (dash < 0) return { projectId: 'default', ticketId: rest }
  const projectId = rest.slice(0, dash)
  const ticketId = rest.slice(dash + 1)
  if (!ticketId || !validProjectId(projectId)) return undefined
  return { projectId, ticketId }
}

/** Build a non-default project master Session ID (`superagent-<projectId>-<role>-<epoch>`); legacy/default master IDs stay with Runtime. */
export function masterSessionId(projectId: string, epoch: number, role: 'primary' | 'fallback'): string {
  // Default keeps Runtime's persisted `orchestrator-<key(stateDir)>` identity instead of minting a superagent- id.
  if (projectId === 'default') throw new Error('Default project master Session IDs use the legacy orchestrator-<key> identity')
  if (!validProjectId(projectId)) throw new Error(`Invalid project id: ${projectId}`)
  if (!Number.isInteger(epoch) || epoch < 0) throw new Error('epoch must be a non-negative integer')
  return `superagent-${projectId}-${role}-${epoch}`
}

/**
 * Build a worker Session ID: legacy/default `worker-<ticketId>` or non-default `worker-<projectId>-<ticketId>`.
 * Real ticket ids are 32-char hex (no hyphen), so the trailing segment of a namespaced id is unambiguous.
 */
export function workerSessionId(ticketId: string, projectId?: string): string {
  if (typeof projectId !== 'string' || projectId === 'default') return `${WORKER_PREFIX}${ticketId}`
  if (!validProjectId(projectId)) throw new Error(`Invalid project id: ${projectId}`)
  return `${WORKER_PREFIX}${projectId}-${ticketId}`
}

/**
 * Return the ticket id of a worker Session owned by `projectId`, or undefined.
 * Supplying `projectId` matches that project's namespace exactly (enforcing ownership); omitting it parses any
 * legacy or namespaced worker id. Generic reverse parsing splits `worker-<projectId>-<ticketId>` at the last hyphen:
 * generated ticket ids are 32-char hex, while legacy simple ids such as `worker-t1` resolve to the default project.
 */
export function ticketOfSession(sessionId: string, projectId?: string): string | undefined {
  // With a project given, only that project's worker namespace matches. Without one, parse any legacy or namespaced worker id.
  if (projectId === undefined) return parseWorker(sessionId)?.ticketId
  if (projectId === 'default') {
    if (!sessionId.startsWith(WORKER_PREFIX)) return undefined
    const rest = sessionId.slice(WORKER_PREFIX.length)
    // A hyphenated suffix belongs to a namespaced non-default worker id, not the legacy default project.
    return rest && !rest.includes('-') ? rest : undefined
  }
  if (!validProjectId(projectId)) return undefined
  const prefix = `${WORKER_PREFIX}${projectId}-`
  if (!sessionId.startsWith(prefix)) return undefined
  const ticketId = sessionId.slice(prefix.length)
  return ticketId.length > 0 ? ticketId : undefined
}

/**
 * Reverse-lookup the project owning a managed Session ID: `superagent-<projectId>-{primary|fallback|entry}-...`
 * or `worker-<projectId>-<ticketId>` resolve to that project; legacy `orchestrator-*` and `worker-<ticketId>` resolve
 * to `default`.
 */
export function projectOfSession(sessionId: string): string | undefined {
  const worker = parseWorker(sessionId)
  if (worker) return worker.projectId
  if (sessionId.startsWith(ORCHESTRATOR_PREFIX) && sessionId.length > ORCHESTRATOR_PREFIX.length) return 'default'
  const master = MASTER.exec(sessionId)
  if (master && validProjectId(master[1]!)) return master[1]
  const entry = ENTRY.exec(sessionId)
  if (entry && validProjectId(entry[1]!)) return entry[1]
  return undefined
}

/** Whether a Session ID belongs to the project namespace `projectId`. */
export function isManagedSession(sessionId: string, projectId: string): boolean {
  if (!validProjectId(projectId)) return false
  return projectOfSession(sessionId) === projectId
}

/** Infer a Session's role from its project-namespaced or legacy ID. */
export function roleOfSession(sessionId: string): SessionRole | undefined {
  if (parseWorker(sessionId)) return 'worker'
  if (sessionId.startsWith(ORCHESTRATOR_PREFIX) && sessionId.length > ORCHESTRATOR_PREFIX.length) return 'primary'
  const master = MASTER.exec(sessionId)
  if (master && validProjectId(master[1]!)) return master[2] as 'primary' | 'fallback'
  const entry = ENTRY.exec(sessionId)
  if (entry && validProjectId(entry[1]!)) return 'entry'
  return undefined
}
