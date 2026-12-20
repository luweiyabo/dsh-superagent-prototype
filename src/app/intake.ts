/** Chat Intake sessions: operator-clarified proposals, deterministic confirmation, and idempotent Trigger creation. */
import { randomUUID } from 'node:crypto'
import { key, type ThreadRef, type Trigger } from '../core/index.ts'
import { chatIntakeTrigger } from '../sources/chat-intake.ts'
import type { ContextKV } from './context-governance.ts'

/** One message in an intake conversation. */
export interface IntakeMessage {
  role: 'user' | 'assistant'
  text: string
  at: string
}

/** A concrete proposal awaiting explicit operator confirmation. */
export interface IntakeProposal {
  token: string
  title: string
  summary: string
  scope?: string
  createdAt: string
}

/** Durable state of one intake conversation. */
export interface IntakeSession {
  id: string
  operatorId: string
  state: 'clarifying' | 'proposed' | 'created'
  messages: IntakeMessage[]
  proposal?: IntakeProposal
  triggerId?: string
  receiptId?: string
  rejection?: { reason: string; at: string }
  createdAt: string
  updatedAt: string
}

/** A Chat Intake Trigger, narrowed to the source's human, directly addressed shape. */
export interface IntakeTrigger extends Trigger {
  source: 'chat-intake'
  human: true
  addressed: 'direct'
  thread: ThreadRef
}

/** Audit receipt for a confirmation attempt. */
export interface IntakeReceipt {
  id: string
  sessionId: string
  operatorId: string
  proposalToken: string
  triggerId: string
  title: string
  summary: string
  scope?: string
  status: 'created' | 'duplicate' | 'filtered'
  submitResult: string
  trigger: IntakeTrigger
  createdAt: string
}

/** Result of confirming an intake proposal. */
export interface IntakeConfirmResult {
  status: 'created' | 'duplicate' | 'filtered'
  triggerId: string
  receiptId: string
}

/** Construction options for ChatIntake. */
export interface ChatIntakeOptions {
  kv: ContextKV
  operatorId: string
  submit: (trigger: Trigger) => string
  now?: () => string
  idFactory?: () => string
}

const SESSION_PREFIX = 'intake:session:'
const RECEIPT_PREFIX = 'intake:receipt:'
const clone = <T>(value: T): T => structuredClone(value)

/**
 * Manages operator-only Chat Intake conversations, proposals, confirmation tokens, and idempotent Trigger submission.
 * The operator identity is fixed at construction and cannot be changed per message, proposal, or confirmation.
 * All sessions and receipts are persisted in ContextKV under the `intake:` prefix.
 */
export class ChatIntake {
  readonly operatorId: string
  private readonly kv: ContextKV
  private readonly submit: (trigger: Trigger) => string
  private readonly now: () => string
  private readonly idFactory: () => string

  constructor(options: ChatIntakeOptions) {
    const operatorId = options.operatorId.trim()
    if (!operatorId) throw new Error('operatorId must not be empty')
    this.operatorId = operatorId
    this.kv = options.kv
    this.submit = options.submit
    this.now = options.now ?? (() => new Date().toISOString())
    this.idFactory = options.idFactory ?? (() => randomUUID())
  }

  /** Starts an empty clarifying session with an id from the configured factory. */
  createSession(): IntakeSession {
    const id = this.idFactory()
    if (!id || !id.trim()) throw new Error('Intake session ID factory returned an empty ID')
    if (this.kv.get<IntakeSession>(this.sessionKey(id))) throw new Error(`Intake session already exists: ${id}`)
    const at = this.now()
    const session: IntakeSession = {
      id,
      operatorId: this.operatorId,
      state: 'clarifying',
      messages: [],
      createdAt: at,
      updatedAt: at,
    }
    this.saveSession(session)
    return clone(session)
  }

  /** Appends an operator message, creating the session if needed, and returns it in the clarifying state. */
  message(sessionId: string, text: string): IntakeSession {
    this.requireSessionId(sessionId)
    if (!text.trim()) throw new Error('Intake message text must not be empty')
    const stored = this.kv.get<IntakeSession>(this.sessionKey(sessionId))
    if (stored?.state === 'created') throw new Error('Intake session is already created')
    const at = this.now()
    const session: IntakeSession = stored
      ? clone(stored)
      : { id: sessionId, operatorId: this.operatorId, state: 'clarifying', messages: [], createdAt: at, updatedAt: at }
    this.assertOwned(session)
    session.messages.push({ role: 'user', text, at })
    if (session.messages.length > 200) session.messages = session.messages.slice(-200)
    session.state = 'clarifying'
    delete session.proposal
    delete session.rejection
    session.updatedAt = at
    this.saveSession(session)
    return clone(session)
  }

  /** Saves a proposal with a deterministic confirmation token and moves the session to the proposed state. */
  propose(sessionId: string, input: { title: string; summary: string; scope?: string }): IntakeProposal {
    this.requireSessionId(sessionId)
    const title = input.title.trim()
    const summary = input.summary.trim()
    const scope = input.scope?.trim()
    if (!title) throw new Error('Proposal title must not be empty')
    if (!summary) throw new Error('Proposal summary must not be empty')
    const stored = this.kv.get<IntakeSession>(this.sessionKey(sessionId))
    if (stored?.state === 'created') throw new Error('Intake session is already created')
    const at = this.now()
    const session: IntakeSession = stored
      ? clone(stored)
      : { id: sessionId, operatorId: this.operatorId, state: 'clarifying', messages: [], createdAt: at, updatedAt: at }
    this.assertOwned(session)
    const token = key('chat-intake-proposal', sessionId, this.operatorId, title, summary, scope ?? '')
    const proposal: IntakeProposal = {
      token,
      title,
      summary,
      ...(scope ? { scope } : {}),
      createdAt: at,
    }
    session.proposal = proposal
    session.state = 'proposed'
    delete session.rejection
    session.updatedAt = at
    this.saveSession(session)
    return clone(proposal)
  }

  /**
   * Confirms the proposal token and submits a deterministic Trigger once.
   * Repeating confirmation after creation returns duplicate without submitting again; a filtered submission leaves the
   * session proposed so it can be retried.
   */
  confirm(sessionId: string, token: string): IntakeConfirmResult {
    this.requireSessionId(sessionId)
    const stored = this.kv.get<IntakeSession>(this.sessionKey(sessionId))
    if (!stored) throw new Error(`Unknown intake session: ${sessionId}`)
    this.assertOwned(stored)
    const session = clone(stored)
    const proposal = session.proposal
    if (!proposal) throw new Error('Intake session has no proposal to confirm')
    if (token !== proposal.token) throw new Error('Invalid intake confirmation token')
    if (session.state === 'created') {
      if (!session.triggerId || !session.receiptId) throw new Error('Created intake session is missing its trigger or receipt')
      return { status: 'duplicate', triggerId: session.triggerId, receiptId: session.receiptId }
    }
    if (session.state !== 'proposed') throw new Error('Intake session has no proposal to confirm')
    const at = this.now()
    const trigger = chatIntakeTrigger({
      sessionId,
      proposalToken: proposal.token,
      title: proposal.title,
      summary: proposal.summary,
      operatorId: this.operatorId,
      ...(proposal.scope ? { scope: proposal.scope } : {}),
      at,
    })
    const triggerId = trigger.id
    const receiptId = key('chat-intake-receipt', sessionId, proposal.token)
    const submitted = this.submit(trigger)
    const submitResult = typeof submitted === 'string' ? submitted : String(submitted)
    const status: IntakeConfirmResult['status'] = submitResult === 'filtered' ? 'filtered'
      : submitResult === 'duplicate' ? 'duplicate' : 'created'
    const receipt: IntakeReceipt = {
      id: receiptId,
      sessionId,
      operatorId: this.operatorId,
      proposalToken: proposal.token,
      triggerId,
      title: proposal.title,
      summary: proposal.summary,
      ...(proposal.scope ? { scope: proposal.scope } : {}),
      status,
      submitResult,
      trigger,
      createdAt: at,
    }
    this.kv.set(this.receiptKey(receiptId), receipt)
    if (status === 'filtered') return { status, triggerId, receiptId }
    session.state = 'created'
    session.triggerId = triggerId
    session.receiptId = receiptId
    session.updatedAt = at
    this.saveSession(session)
    return { status, triggerId, receiptId }
  }

  /** Rejects the current proposal, returning the session to clarification while recording the reason. */
  reject(sessionId: string, reason: string): IntakeSession {
    this.requireSessionId(sessionId)
    const stored = this.kv.get<IntakeSession>(this.sessionKey(sessionId))
    if (!stored) throw new Error(`Unknown intake session: ${sessionId}`)
    this.assertOwned(stored)
    if (stored.state === 'created') throw new Error('Created intake sessions cannot be rejected')
    const session = clone(stored)
    const at = this.now()
    delete session.proposal
    session.state = 'clarifying'
    session.rejection = { reason, at }
    session.updatedAt = at
    this.saveSession(session)
    return clone(session)
  }

  /** Returns a session owned by this operator, or undefined for unknown or other operators' sessions. */
  get(sessionId: string): IntakeSession | undefined {
    const session = this.kv.get<IntakeSession>(this.sessionKey(sessionId))
    return session && session.operatorId === this.operatorId ? clone(session) : undefined
  }

  /** Returns the message history of an owned session, or an empty list when unknown or owned by another operator. */
  history(sessionId: string): IntakeMessage[] {
    const session = this.kv.get<IntakeSession>(this.sessionKey(sessionId))
    return session && session.operatorId === this.operatorId ? clone(session.messages) : []
  }

  /** All persisted sessions owned by this operator, oldest first. */
  sessions(): IntakeSession[] {
    return this.kv.keys(SESSION_PREFIX)
      .flatMap(name => {
        const session = this.kv.get<IntakeSession>(name)
        return session && session.operatorId === this.operatorId ? [clone(session)] : []
      })
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
  }

  /** All persisted confirmation receipts owned by this operator, oldest first. */
  receipts(): IntakeReceipt[] {
    return this.kv.keys(RECEIPT_PREFIX)
      .flatMap(name => {
        const receipt = this.kv.get<IntakeReceipt>(name)
        return receipt && receipt.operatorId === this.operatorId ? [clone(receipt)] : []
      })
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
  }

  /** Returns one receipt by id. */
  receipt(receiptId: string): IntakeReceipt | undefined {
    const receipt = this.kv.get<IntakeReceipt>(this.receiptKey(receiptId))
    return receipt ? clone(receipt) : undefined
  }

  private sessionKey(sessionId: string): string {
    return `${SESSION_PREFIX}${sessionId}`
  }

  private receiptKey(receiptId: string): string {
    return `${RECEIPT_PREFIX}${receiptId}`
  }

  private requireSessionId(sessionId: string): void {
    if (!sessionId || !sessionId.trim()) throw new Error('Intake session ID must not be empty')
  }

  private assertOwned(session: IntakeSession): void {
    if (session.operatorId !== this.operatorId) throw new Error('Intake session belongs to another operator')
  }

  private saveSession(session: IntakeSession): void {
    this.kv.set(this.sessionKey(session.id), session)
  }
}
