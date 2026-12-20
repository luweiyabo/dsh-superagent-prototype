/** Subprocess wrapper for running gh, lark-cli, and git commands under the deployment's configured accounts. */
import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { Deployment } from '../deployment.ts'

const exec = promisify(execFile)
const TIMEOUT_MS = 90_000
/**
 * Error thrown by Commands when a CLI invocation fails, capturing stderr diagnostics, API error codes, and exit status without echoing command arguments.
 * Source channels and pollers inspect its code to distinguish deleted conversations from retryable failures.
 */
export class CliError extends Error {
  constructor(message: string, readonly code?: number, readonly exitCode?: number) { super(message) }
}
/** Extracts a sanitized error from a failed subprocess without echoing argv, which may contain message text. */
export function commandError(error: unknown, program = 'command'): Error {
  if (error instanceof Error && error.name === 'AbortError') return error
  const exitCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'number' ? error.code : undefined
  if (error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string') {
    const stderr = error.stderr.trim()
    let parsed: { error?: { code?: number; message?: string } } | undefined
    try { parsed = JSON.parse(stderr.slice(stderr.indexOf('{'))) as typeof parsed }
    catch { /* Non-JSON CLI diagnostics are retained below. */ }
    const code = parsed?.error?.code
    if (parsed?.error?.message) return new CliError(`${parsed.error.message}${code ? ` (${code})` : ''}`, code, exitCode)
    // `gh` exits non-zero on HTTP errors (such as `gh: Not Found (HTTP 404)`) and on `gh: HTTP 304`, which ETag polling relies on.
    if (stderr) return new CliError(stderr.slice(0, 2000), Number(/\bHTTP (\d{3})\b/.exec(stderr)?.[1]) || undefined, exitCode)
  }
  return new CliError(`${basename(program)} ${ended(error)}`, undefined, exitCode)
}
function ended(error: unknown): string {
  const { killed, signal, code } = (error ?? {}) as { killed?: boolean; signal?: string | null; code?: unknown }
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'printed more output than it may'
  // `execFile` timeout terminates the process with SIGTERM and sets `killed: true`.
  if (killed && signal === 'SIGTERM') return `timed out after ${TIMEOUT_MS / 1000} s`
  if (signal) return `was stopped by ${signal}`
  if (typeof code === 'number') return `exited with code ${code}`
  return typeof code === 'string' ? `could not run: ${code}` : 'failed'
}
/** Options controlling bounded retries and exponential backoff for `Commands.runWithRetry`. */
export interface RetryOptions {
  /** Maximum number of attempts, including the first one. Defaults to 3. */
  attempts?: number
  /** Delay before the first retry in milliseconds. Defaults to 5000. */
  baseDelayMs?: number
  /** Upper bound for any single backoff delay in milliseconds. Defaults to 300000. */
  maxDelayMs?: number
  /** Aborts retries and interrupts the backoff wait when aborted. */
  signal?: AbortSignal
  /** Called with the failed attempt number (1-based) and its error before waiting to retry. */
  onRetry?: (attempt: number, error: unknown) => void
  /** Decides whether an error may be retried; defaults to `isTransientCliError`. */
  isRetryable?: (error: unknown) => boolean
  /** Waits for `ms` milliseconds; tests may replace this to avoid real delays. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Computes the delay after the failed 1-based attempt; overrides `baseDelayMs` and `maxDelayMs`. */
  delayMs?: (attempt: number) => number
}
/** Returns the HTTP status or HTTP error code carried by an error, when it looks like a valid HTTP status. */
function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as { status?: unknown; statusCode?: unknown; code?: unknown }
  for (const value of [record.status, record.statusCode, record.code]) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) return value
  }
  const message = error instanceof Error ? error.message : ''
  const match = /\bHTTP\s*(\d{3})\b/i.exec(message)
  return match ? Number(match[1]) : undefined
}
const TRANSIENT_NETWORK = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EPIPE|EPROTO|UND_ERR|(?:^|[^A-Za-z])(?:TLS|SSL)(?:[^A-Za-z]|$)|socket hang up|fetch failed|network error|timed out|timeout|temporary failure in name resolution|could not resolve host|connection reset|connection refused|certificate|self[-.]signed|handshake/i
/**
 * True when an error is transient and safe to retry: HTTP 429 or 5xx, network/DNS/TLS failures,
 * and timeouts. Authentication, other 4xx responses, cancellations, and ordinary exit-code failures are not retried.
 */
export function isTransientCliError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return false
  const status = errorStatus(error)
  if (status !== undefined) {
    if (status === 429 || status >= 500) return true
    if (status >= 400 && status < 500) return false
  }
  const text = error instanceof Error
    ? `${error.name} ${error.message} ${String((error as { code?: unknown }).code ?? '')} ${error.cause === undefined ? '' : String(error.cause)}`
    : typeof error === 'string' ? error
      : error && typeof error === 'object'
        ? `${String((error as { message?: unknown }).message ?? '')} ${String((error as { code?: unknown }).code ?? '')} ${String((error as { stderr?: unknown }).stderr ?? '')}`
        : String(error)
  if (/rate.?limit|too many requests|abuse detection|secondary rate/i.test(text)) return true
  return TRANSIENT_NETWORK.test(text)
}
/** Exponential backoff delay for a 1-based attempt number: base, base*2, base*4, ... capped at `maxMs`. */
export function backoffDelay(attempt: number, baseMs = 5000, maxMs = 300_000): number {
  const base = Number.isFinite(baseMs) ? Math.max(0, baseMs) : 5000
  const cap = Number.isFinite(maxMs) ? Math.max(0, maxMs) : 300_000
  const step = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt) - 1) : 0
  const delay = base * 2 ** step
  return Math.min(cap, Number.isFinite(delay) ? delay : cap)
}
/** Builds an AbortError for cancelled work, preserving an AbortError reason when one is provided. */
function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error && signal.reason.name === 'AbortError') return signal.reason
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}
/** Default backoff wait that stops early when its signal aborts. */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>
    const onAbort = () => { clearTimeout(timer); reject(abortError(signal)) }
    timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
export interface Tally { skipped: number }
/** Parses array elements against a schema, skipping invalid items and incrementing `tally.skipped`. */
export function validItems<T>(item: z.ZodType<T>, list: readonly unknown[], tally?: Tally): T[] {
  const items = list.flatMap(value => { const parsed = item.safeParse(value); return parsed.success ? [parsed.data] : [] })
  if (tally) tally.skipped += list.length - items.length
  return items
}
/** Rewrites Feishu error 232011 (bot not in chat) with remediation instructions. */
function membership(error: unknown): unknown {
  if (!(error instanceof CliError) || error.code !== 232011) return error
  const hint = 'The Feishu bot is not a member of the chat. Add the bot in the chat settings, then retry.'
  return new CliError(hint, error.code, error.exitCode)
}
/**
 * Executes gh, lark-cli, and git subprocesses with deployment account credentials, timeouts, and abort signals.
 * Restricts GitHub API calls to the configured repository and translates CLI failures into CliError instances for Sources, MasterAssessor, Outbox, and Settings.
 */
export class Commands {
  /**
   * @param resolved - returns the resolved deployment setup, or throws while setup is still pending.
   * @param environment - variables overriding `process.env` for every command (such as isolated git settings).
   */
  constructor(private readonly resolved: () => Deployment, private readonly environment: Record<string, string | undefined>, private readonly signal: AbortSignal) {}
  get deployment(): Deployment { return this.resolved() }
  get repository(): string { return this.deployment.repository }
  withSignal(signal?: AbortSignal): Commands { return signal ? new Commands(this.resolved, this.environment, AbortSignal.any([this.signal, signal])) : this }
  async run(program: string, args: string[], cwd?: string): Promise<string> {
    try {
      const { stdout } = await exec(program, args, { cwd, signal: this.signal, timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ...this.environment, GH_PROMPT_DISABLED: '1', LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } })
      return stdout
    } catch (error) { throw commandError(error, program) }
  }
  /**
   * Runs a command with bounded retries and exponential backoff for transient failures.
   * Respects `options.signal` before each attempt and during the backoff wait; aborted work is never retried.
   */
  async runWithRetry(program: string, args: string[], options: RetryOptions & { cwd?: string } = {}): Promise<string> {
    const requested = options.attempts ?? 3
    const attempts = Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : 3
    const retryable = options.isRetryable ?? isTransientCliError
    const sleep = options.sleep ?? defaultSleep
    const { signal, cwd } = options
    for (let attempt = 1; ; attempt++) {
      if (signal?.aborted) throw abortError(signal)
      try {
        const output = cwd === undefined ? await this.run(program, args) : await this.run(program, args, cwd)
        if (signal?.aborted) throw abortError(signal)
        return output
      } catch (error) {
        if (signal?.aborted) throw abortError(signal)
        if (error instanceof Error && error.name === 'AbortError') throw error
        if (attempt >= attempts || !retryable(error)) throw error
        const requestedDelay = options.delayMs ? options.delayMs(attempt) : backoffDelay(attempt, options.baseDelayMs, options.maxDelayMs)
        const delay = Number.isFinite(requestedDelay) ? Math.max(0, requestedDelay) : 0
        options.onRetry?.(attempt, error)
        await sleep(delay, signal)
      }
    }
  }
  /** Runs the agent's GitHub CLI and parses its JSON output; callers should prefer `api`, which is restricted to the configured repository and validates output. */
  async gh<T>(args: string[]): Promise<T> { return JSON.parse(await this.run(this.deployment.github.cli, args)) as T }
  /**
   * Calls the GitHub API on a path within the configured repository, validating JSON output when a schema is provided
   * or returning raw CLI output (such as raw files or `--include` headers) when omitted.
   * @throws CliError with GitHub's HTTP status as `code` on failure.
   */
  async api<T>(schema: z.ZodType<T>, path: string, ...flags: string[]): Promise<T>
  async api(path: string, ...flags: string[]): Promise<string>
  async api<T>(schema: z.ZodType<T> | string, ...rest: string[]): Promise<T | string> {
    if (typeof schema === 'string') return this.run(this.deployment.github.cli, ['api', this.path(schema), ...rest])
    const [path = '', ...flags] = rest
    return schema.parse(await this.gh(['api', this.path(path), ...flags]))
  }
  /** Fetches all pages of a GitHub API list within the configured repository, skipping items that fail schema validation. */
  async pages<T>(item: z.ZodType<T>, path: string, tally?: Tally): Promise<T[]> {
    const pages = z.array(z.array(z.unknown())).parse(await this.gh(['api', this.path(path), '--paginate', '--slurp']))
    return validItems(item, pages.flat(), tally)
  }
  private path(path: string): string {
    const outside = /^\/|^[a-z]+:|(^|\/)\.\.?(\/|\?|$)/i.test(path)
    if (outside) throw new Error('GitHub calls are restricted to the configured repository')
    return path ? `repos/${this.repository}/${path}` : `repos/${this.repository}`
  }
  /**
   * Runs the Feishu bot's `lark-cli` and returns the JSON `data` payload.
   * @throws CliError with Feishu's error code on failure (rewriting 232011 when the bot is not in the chat).
   */
  async lark<T>(args: string[], cwd?: string): Promise<T> {
    const bot = this.deployment.feishu
    if (!bot) throw new Error('The Feishu Source has no working bot CLI')
    const output = await this.run(bot.cli, [...args, '--as', 'bot', '--format', 'json'], cwd)
      .catch((error: unknown) => { throw membership(error) })
    const result = JSON.parse(output) as { ok: boolean; data: T; error?: { code?: number; message?: string } }
    const code = result.error?.code
    if (!result.ok) throw membership(new CliError(`${result.error?.message ?? 'Feishu command failed'}${code ? ` (${code})` : ''}`, code))
    return result.data
  }
  /** Runs `git` on PATH using the agent's isolated git environment and credential helper. */
  async git(args: string[], cwd: string): Promise<string> { return this.run('git', args, cwd) }
}
