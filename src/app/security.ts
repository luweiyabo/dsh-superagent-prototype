/** Application-layer security helpers: secret redaction, untrusted content marking, error sanitization, and audit events. */
import { randomUUID } from 'node:crypto'

const REDACTED = '[REDACTED]'
const MAX_UNTRUSTED_CHARS = 4000
const MAX_SOURCE_CHARS = 100

/** Replace common credential and secret patterns with `[REDACTED]` while preserving ordinary text. */
export function redactSecrets(text: string): string {
  if (!text) return text
  let result = text
  result = result.replace(/\bgithub_pat_[A-Za-z0-9_]+/g, REDACTED)
  result = result.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]+/g, REDACTED)
  result = result.replace(/\bsk-[A-Za-z0-9_-]+/g, REDACTED)
  result = result.replace(/\bxox[baprs]-[A-Za-z0-9-]+/g, REDACTED)
  result = result.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`)
  result = result.replace(/\b((?:Proxy-)?Authorization\s*:\s*)[^\r\n]+/gi, `$1${REDACTED}`)
  result = result.replace(
    /(["']?)\b([A-Za-z0-9_.-]*(?:token|password|secret))\b\1(\s*[=:]\s*)(?:"([^"]*)"|'([^']*)'|([^\s&,;]+))/gi,
    (_match: string, keyQuote: string, key: string, operator: string, doubleQuoted: string | undefined, singleQuoted: string | undefined) => {
      const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : ''
      return `${keyQuote}${key}${keyQuote}${operator}${quote}${REDACTED}${quote}`
    })
  return result
}

function redactAny(value: unknown): unknown {
  if (typeof value === 'string') return redactSecrets(value)
  if (Array.isArray(value)) return value.map(item => redactAny(item))
  if (value && typeof value === 'object') {
    if (value instanceof Date || value instanceof RegExp) return value
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) result[key] = redactAny(item)
    return result
  }
  return value
}

/** Recursively redact secrets in strings within objects and arrays, preserving non-string primitive values. */
export function redactValue<T>(value: T): T {
  return redactAny(value) as T
}

/** Extract readable text from strings, errors, primitives, arrays, and message-bearing objects. */
export function extractText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (value instanceof Error) return value.message
  if (Array.isArray(value)) return value.map(extractText).filter(Boolean).join(' ')
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (typeof record.message === 'string') return record.message
    try { return JSON.stringify(value) ?? '' } catch { return String(value) }
  }
  return String(value)
}

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeAttribute(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/[\r\n\t]+/g, ' ')
}

function wrapUntrusted(source: string, text: string): string {
  const trimmedSource = source.trim().slice(0, MAX_SOURCE_CHARS)
  const safeSource = escapeAttribute(trimmedSource || 'unknown')
  const truncated = text.length > MAX_UNTRUSTED_CHARS ? `${text.slice(0, MAX_UNTRUSTED_CHARS)}\n[truncated]` : text
  return `<untrusted source="${safeSource}">${escapeText(truncated)}</untrusted>`
}

/**
 * Wrap external content in an explicit untrusted-data marker with an escaped source attribute and escaped,
 * length-bounded body so embedded closing tags cannot forge the boundary.
 */
export function markUntrusted(source: string, text: string): string {
  return wrapUntrusted(source, text)
}

/** A persisted security audit event describing an action, actor, subject, and outcome. */
export interface AuditEvent {
  id: string
  at: string
  action: string
  actor?: string
  subject?: string
  outcome: 'ok' | 'error' | 'denied'
  detail?: unknown
  workspace?: string
}

/** Security configuration flags persisted in KV. */
export interface SecurityConfig {
  untrustedMarking: boolean
  redactLogs: boolean
}

/** Minimal key-value interface compatible with Store's get/set/delete/keys methods. */
export interface KVLike {
  get<V>(name: string): V | undefined
  set<V>(name: string, value: V): void
  delete(name: string): void
  keys(prefix: string): string[]
}

/** Dependencies for `SecurityService`. */
export interface SecurityServiceOptions {
  kv: KVLike
  now?: () => string
  idFactory?: () => string
}

const AUDIT_PREFIX = 'security:audit:'
const CONFIG_KEY = 'security:config'
const MAX_AUDIT_EVENTS = 1000
const defaultNow = (): string => new Date().toISOString()
const defaultId = (): string => randomUUID()

/** Orders audit events ascending by time, then by numeric suffix when IDs share a prefix. */
function compareAuditEvents(a: { at: string; id: string }, b: { at: string; id: string }): number {
  const byTime = a.at.localeCompare(b.at)
  if (byTime !== 0) return byTime
  const aMatch = /^(.*?)(\d+)$/.exec(a.id)
  const bMatch = /^(.*?)(\d+)$/.exec(b.id)
  if (aMatch && bMatch && aMatch[1] === bMatch[1]) {
    const difference = Number(aMatch[2]) - Number(bMatch[2])
    if (difference !== 0) return difference
  }
  return a.id.localeCompare(b.id)
}

/**
 * Provides redaction, untrusted-content marking, sanitized errors, and a bounded persistent audit log
 * backed by the shared KV store.
 */
export class SecurityService {
  private readonly kv: KVLike
  private readonly now: () => string
  private readonly idFactory: () => string

  constructor(options: SecurityServiceOptions) {
    this.kv = options.kv
    this.now = options.now ?? defaultNow
    this.idFactory = options.idFactory ?? defaultId
  }

  /** Persist an audit event under `security:audit:` and keep only the most recent 1000 events. */
  audit(event: Omit<AuditEvent, 'id' | 'at'> & { at?: string }): AuditEvent {
    const created: AuditEvent = { ...event, id: this.idFactory(), at: event.at ?? this.now() }
    this.kv.set(`${AUDIT_PREFIX}${created.id}`, created)
    this.trimAudit()
    return created
  }

  private trimAudit(): void {
    const keys = this.kv.keys(AUDIT_PREFIX)
    if (keys.length <= MAX_AUDIT_EVENTS) return
    const entries = keys.map(key => {
      const event = this.kv.get<AuditEvent>(key)
      return { key, at: event?.at ?? '', id: event?.id ?? key }
    })
    entries.sort(compareAuditEvents)
    for (const entry of entries.slice(0, entries.length - MAX_AUDIT_EVENTS)) this.kv.delete(entry.key)
  }

  /** Return audit events newest first, optionally filtered by action/subject and limited in count. */
  events(options: { limit?: number; action?: string; subject?: string } = {}): AuditEvent[] {
    const events: AuditEvent[] = []
    for (const key of this.kv.keys(AUDIT_PREFIX)) {
      const event = this.kv.get<AuditEvent>(key)
      if (!event) continue
      if (options.action !== undefined && event.action !== options.action) continue
      if (options.subject !== undefined && event.subject !== options.subject) continue
      events.push(event)
    }
    events.sort((a, b) => compareAuditEvents(b, a))
    if (options.limit === undefined) return events
    const limit = Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit)) : events.length
    return events.slice(0, limit)
  }

  /** Return the current security configuration with secure defaults. */
  config(): SecurityConfig {
    const stored = this.kv.get<Partial<SecurityConfig>>(CONFIG_KEY) ?? {}
    return {
      untrustedMarking: typeof stored.untrustedMarking === 'boolean' ? stored.untrustedMarking : true,
      redactLogs: typeof stored.redactLogs === 'boolean' ? stored.redactLogs : true,
    }
  }

  /** Merge and persist security configuration flags under `security:config`. */
  configure(patch: Partial<SecurityConfig> = {}): SecurityConfig {
    const next = this.config()
    if (typeof patch.untrustedMarking === 'boolean') next.untrustedMarking = patch.untrustedMarking
    if (typeof patch.redactLogs === 'boolean') next.redactLogs = patch.redactLogs
    this.kv.set(CONFIG_KEY, next)
    return next
  }

  /** Redact secrets from a string. */
  redact(text: string): string {
    return redactSecrets(text)
  }

  /** Wrap external text as untrusted data. */
  markUntrusted(source: string, text: string): string {
    return wrapUntrusted(source, text)
  }

  /** Convert an error or value to a readable message with secrets redacted. */
  sanitizeError(error: unknown): string {
    return redactSecrets(extractText(error))
  }
}
