/** GitHub connection, token scope, notification mode, and rate limit diagnostics for setup and the management panel. */
import type { Commands } from '../infra/commands.ts'
import { CliError, backoffDelay } from '../infra/commands.ts'
import type { Settings } from '../policy.ts'

export type NetworkErrorKind = 'timeout' | 'dns' | 'tls' | 'rate-limit' | 'auth' | 'not-found' | 'network' | 'unknown'

/** Extract token scopes from `gh auth status` output, `Token scopes:` lines, or `x-oauth-scopes` response headers. */
export function parseTokenScopes(output: string): string[] {
  const scopes = new Set<string>()
  const lines = output.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)
  for (const line of lines) {
    const match = /^\s*(?:[-*✓✔•]\s*)?(?:token\s+scopes|x-oauth-scopes)\s*:\s*(.*)$/i.exec(line)
    if (!match) continue
    const raw = (match[1] ?? '').replace(/['"`]/g, ' ')
    for (const token of raw.split(/[\s,]+/)) {
      const scope = token.trim()
      if (!scope || scope.toLowerCase() === 'none') continue
      if (/^[A-Za-z][A-Za-z0-9:_-]*$/.test(scope)) scopes.add(scope)
    }
  }
  return [...scopes].sort()
}

/** Parse HTTP response headers from raw `gh api --include` output, normalizing header names to lowercase. */
export function parseResponseHeaders(output: string): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) break
    if (/^HTTP\/\d/i.test(line)) continue
    const match = /^([A-Za-z0-9-]+)\s*:\s*(.*)$/.exec(line)
    if (!match) continue
    const name = match[1]!.toLowerCase()
    headers[name] = (match[2] ?? '').trim()
  }
  return headers
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    const cause = (error as { cause?: unknown }).cause
    return `${error.name} ${error.message} ${code === undefined ? '' : String(code)} ${cause === undefined ? '' : errorText(cause)}`
  }
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>
    return [record.message, record.code, record.stderr, record.cause]
      .filter(value => value !== undefined && value !== null)
      .map(value => typeof value === 'string' || typeof value === 'number' ? String(value) : errorText(value))
      .join(' ')
  }
  return String(error)
}

function httpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as { status?: unknown; statusCode?: unknown; code?: unknown }
  for (const value of [record.status, record.statusCode, record.code]) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) return value
  }
  if (error instanceof CliError && typeof error.code === 'number' && error.code >= 100 && error.code <= 599) return error.code
  const match = /\b(?:HTTP|status(?:\s+code)?)\s*[:=]?\s*(\d{3})\b/i.exec(errorText(error))
  return match ? Number(match[1]) : undefined
}

/** Classify a GitHub CLI/network failure into an actionable diagnostic category. */
export function classifyNetworkError(error: unknown): NetworkErrorKind {
  const text = errorText(error)
  const status = httpStatus(error)
  if (status === 429 || /rate.?limit|too many requests|abuse detection|secondary rate/i.test(text)) return 'rate-limit'
  if (status === 401 || status === 403
    || /bad credentials|requires authentication|authentication failed|http 401|http 403|forbidden|not authorized|permission denied|resource not accessible|token expired|missing scope/i.test(text)) return 'auth'
  if (status === 404 || status === 410 || /http 404|\bnot found\b|\bgone\b/i.test(text)) return 'not-found'
  if (/\b(?:ENOTFOUND|EAI_AGAIN|EAI_FAIL)\b|could not resolve host|name or service not known|nodename nor servname|temporary failure in name resolution|getaddrinfo|\bdns\b/i.test(text)) return 'dns'
  if (/CERT_|(?:^|[^A-Za-z])(?:TLS|SSL)(?:[^A-Za-z]|$)|self[- ]signed|certificate|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS_|SELF_SIGNED_CERT_IN_CHAIN|x509|handshake/i.test(text)) return 'tls'
  if (status === 408 || status === 504 || /ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_CONNECT_TIMEOUT|timed out|timeout|abort(?:ed)?|AbortError/i.test(text)) return 'timeout'
  if (status !== undefined && status >= 500 && status <= 599) return 'network'
  if (/ECONNRESET|ECONNREFUSED|EPIPE|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EPROTO|UND_ERR|socket hang up|fetch failed|network error|connection (?:reset|refused|closed|failed)/i.test(text)) return 'network'
  return 'unknown'
}

/** Exponential retry delay for GitHub network operations: 5 seconds by default, capped at 5 minutes. */
export function retryDelayMs(attempt: number, baseMs?: number, maxMs?: number): number {
  return backoffDelay(attempt, baseMs ?? 5000, maxMs ?? 300_000)
}

export interface GithubDiagnostics {
  at: string
  configured: boolean
  repository?: string
  scopes: string[]
  missingScopes: string[]
  notificationsScope: boolean
  push: boolean
  authMode: 'notifications' | 'observe-all' | 'mixed' | 'unknown'
  observe: { issues: boolean; pulls: boolean; comments: boolean; ci: boolean }
  rateLimit?: { remaining?: number; resetAt?: string }
  health: { state: 'ready' | 'error'; detail: string }
  checks: { id: string; state: 'ok' | 'warn' | 'error'; detail: string }[]
}

/** Host dependencies used by `GithubDiagnosticsService`. */
export interface GithubDiagnosticsHost {
  commands(): Commands
  settings(): Settings
  configured(): boolean
  repository?: string
}

const REQUIRED_SCOPES = ['notifications', 'repo'] as const
const RECOMMENDED_SCOPES = ['workflow'] as const

function observeOf(settings: Settings): GithubDiagnostics['observe'] {
  const config = settings.sources.github?.config ?? {}
  return {
    issues: config.observeIssues === true,
    pulls: config.observePulls === true,
    comments: config.observeComments === true,
    ci: config.observeCi === true,
  }
}

function authModeOf(observe: GithubDiagnostics['observe'], notificationsScope: boolean): GithubDiagnostics['authMode'] {
  const flags = [observe.issues, observe.pulls, observe.comments, observe.ci]
  if (flags.every(Boolean)) return 'observe-all'
  if (flags.some(Boolean)) return 'mixed'
  return notificationsScope ? 'notifications' : 'unknown'
}

function authModeDetail(mode: GithubDiagnostics['authMode'], observe: GithubDiagnostics['observe']): string {
  const enabled = Object.entries(observe).filter(([, on]) => on).map(([key]) => key)
  if (mode === 'observe-all') {
    return 'observe-all mode: observing all repository issues, pulls, comments and CI; expect more notification noise and higher GitHub API quota use.'
  }
  if (mode === 'mixed') {
    return `mixed mode: observing ${enabled.join(', ')}; partial repository polling increases notification noise and GitHub API quota use.`
  }
  if (mode === 'notifications') {
    return 'notifications mode: GitHub notifications only (mentions and subscriptions); lowest notification noise and API quota use.'
  }
  return 'Auth mode unknown: the notifications scope is missing, so GitHub notifications cannot be received.'
}

function parseRateLimit(headers: Record<string, string>): GithubDiagnostics['rateLimit'] {
  const remainingRaw = headers['x-ratelimit-remaining']
  const resetRaw = headers['x-ratelimit-reset']
  if (remainingRaw === undefined && resetRaw === undefined) return undefined
  const rateLimit: { remaining?: number; resetAt?: string } = {}
  if (remainingRaw !== undefined) {
    const remaining = Number(remainingRaw)
    if (Number.isFinite(remaining) && remaining >= 0) rateLimit.remaining = Math.floor(remaining)
  }
  if (resetRaw !== undefined) {
    const raw = resetRaw.trim()
    const date = /^\d+$/.test(raw) ? new Date(Number(raw) * 1000) : new Date(raw)
    if (Number.isFinite(date.getTime())) rateLimit.resetAt = date.toISOString()
  }
  return Object.keys(rateLimit).length ? rateLimit : undefined
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : errorText(error)
  return message.replace(/\s+/g, ' ').trim().slice(0, 500)
}

function networkDetail(kind: NetworkErrorKind, error: unknown): string {
  const message = errorMessage(error)
  const suffix = message ? ` (${message})` : ''
  switch (kind) {
    case 'timeout': return `GitHub CLI timed out while checking authentication${suffix}. Check network connectivity and proxy settings, then retry.`
    case 'dns': return `GitHub DNS lookup failed${suffix}. Check DNS, network connectivity and proxy settings, then retry.`
    case 'tls': return `GitHub TLS connection failed${suffix}. Check proxy, CA certificates and TLS settings, then retry.`
    case 'rate-limit': return `GitHub API rate limit exceeded${suffix}. Wait for the rate limit reset window, then retry.`
    case 'auth': return `GitHub authentication failed${suffix}. Run \`gh-agent auth refresh -h github.com -s notifications,repo\` or sign in again, then retry.`
    case 'not-found': return `GitHub user endpoint was not found${suffix}. Verify the configured GitHub CLI/host and retry.`
    case 'network': return `GitHub network request failed${suffix}. Check network connectivity, timeout and proxy settings, then retry.`
    default: return `GitHub authentication check failed${suffix}. Check the agent gh CLI, network connectivity and proxy settings, then retry.`
  }
}

function abortError(): Error {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error) })
  })
}

/**
 * Inspects the agent GitHub CLI token, scopes, push capability, notification observation mode,
 * rate limit headers, and connectivity, returning a diagnostic snapshot for setup and management views.
 */
export class GithubDiagnosticsService {
  constructor(private readonly host: GithubDiagnosticsHost) {}

  async check(signal?: AbortSignal): Promise<GithubDiagnostics> {
    if (signal?.aborted) throw abortError()
    const at = new Date().toISOString()
    const settings = this.host.settings()
    const observe = observeOf(settings)
    const config = settings.sources.github?.config ?? {}
    const configRepository = typeof config.repository === 'string' && config.repository.trim() ? config.repository.trim() : undefined
    const repository = this.host.repository ?? configRepository
    if (!this.host.configured()) {
      return {
        at, configured: false, ...(repository ? { repository } : {}),
        scopes: [], missingScopes: [], notificationsScope: false, push: false,
        authMode: 'unknown', observe,
        health: { state: 'error', detail: 'GitHub is not configured. Set the repository and agent GitHub CLI in setup.' },
        checks: [{ id: 'configuration', state: 'error', detail: 'GitHub is not configured; there is no agent CLI token to inspect.' }],
      }
    }
    const commands = this.host.commands()
    const cli = commands.deployment.github.cli
    const login = commands.deployment.github.login
    const resolvedRepository = repository ?? commands.deployment.repository
    try {
      const output = await withAbort(commands.run(cli, ['api', '-i', 'user']), signal)
      const headers = parseResponseHeaders(output)
      const scopes = parseTokenScopes(output)
      const missingScopes = REQUIRED_SCOPES.filter(scope => !scopes.includes(scope))
      const notificationsScope = scopes.includes('notifications')
      const push = scopes.includes('repo') || scopes.includes('public_repo')
      const authMode = authModeOf(observe, notificationsScope)
      const rateLimit = parseRateLimit(headers)
      const missingRecommended = RECOMMENDED_SCOPES.filter(scope => !scopes.includes(scope))
      const refresh = missingScopes.length
        ? `Run \`gh-agent auth refresh -h github.com -s ${missingScopes.join(',')}\` and retry.`
        : ''
      const scopeDetail = missingScopes.length
        ? `Missing required token scopes: ${missingScopes.join(', ')}. ${refresh}`
        : `Token scopes: ${scopes.length ? scopes.join(', ') : '(none reported)'}.${missingRecommended.length ? ` Recommended scopes missing: ${missingRecommended.join(', ')}.` : ''}`
      const pushDetail = push
        ? `Token has repository push access via the repo scope for ${resolvedRepository}.`
        : `Token lacks the repo scope required to push to ${resolvedRepository}. Run \`gh-agent auth refresh -h github.com -s repo\` and retry.`
      const rateCheck = rateLimit
        ? rateLimit.remaining === 0
          ? { id: 'rate-limit', state: 'warn' as const, detail: `GitHub API rate limit exhausted (remaining 0${rateLimit.resetAt ? `, resets at ${rateLimit.resetAt}` : ''}). Wait for the reset before retrying.` }
          : rateLimit.remaining !== undefined && rateLimit.remaining <= 100
            ? { id: 'rate-limit', state: 'warn' as const, detail: `GitHub API rate limit low (remaining ${rateLimit.remaining}${rateLimit.resetAt ? `, resets at ${rateLimit.resetAt}` : ''}).` }
            : { id: 'rate-limit', state: 'ok' as const, detail: `GitHub API rate limit remaining ${rateLimit.remaining ?? 'unknown'}${rateLimit.resetAt ? `, resets at ${rateLimit.resetAt}` : ''}.` }
        : { id: 'rate-limit', state: 'warn' as const, detail: 'GitHub did not report rate limit headers.' }
      const health = missingScopes.length
        ? { state: 'error' as const, detail: `Missing required GitHub token scopes: ${missingScopes.join(', ')}. ${refresh}` }
        : !push
          ? { state: 'error' as const, detail: `GitHub token cannot push to ${resolvedRepository}. Run \`gh-agent auth refresh -h github.com -s repo\` and retry.` }
          : { state: 'ready' as const, detail: `GitHub CLI @${login} is authenticated with ${scopes.length} scope(s); ${authMode} mode.` }
      return {
        at, configured: true, repository: resolvedRepository, scopes, missingScopes, notificationsScope, push, authMode, observe,
        ...(rateLimit ? { rateLimit } : {}), health,
        checks: [
          { id: 'token-scopes', state: missingScopes.length ? 'error' : 'ok', detail: scopeDetail },
          { id: 'push', state: push ? 'ok' : 'error', detail: pushDetail },
          { id: 'notifications-mode', state: authMode === 'unknown' ? 'error' : 'ok', detail: authModeDetail(authMode, observe) },
          rateCheck,
          { id: 'network', state: 'ok', detail: 'GitHub API reachable.' },
        ],
      }
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error
      const kind = classifyNetworkError(error)
      const detail = networkDetail(kind, error)
      return {
        at, configured: true, ...(resolvedRepository ? { repository: resolvedRepository } : {}),
        scopes: [], missingScopes: [], notificationsScope: false, push: false, authMode: 'unknown', observe,
        health: { state: 'error', detail },
        checks: [
          { id: 'token-scopes', state: 'warn', detail: 'Token scopes could not be checked because GitHub was unreachable.' },
          { id: 'push', state: 'warn', detail: 'Push access could not be verified because GitHub was unreachable.' },
          { id: 'notifications-mode', state: 'warn', detail: authModeDetail('unknown', observe) },
          { id: 'rate-limit', state: 'warn', detail: 'Rate limit headers are unavailable because GitHub could not be reached.' },
          { id: 'network', state: 'error', detail },
        ],
      }
    }
  }
}
