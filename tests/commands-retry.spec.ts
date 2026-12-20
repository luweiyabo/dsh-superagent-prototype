import { describe, expect, it, vi } from 'vitest'
import { CliError, Commands, backoffDelay, isTransientCliError } from '../src/infra/commands.ts'
import { testDeployment } from './fixtures/deployment.ts'

const commands = () => new Commands(() => testDeployment(), {}, new AbortController().signal)

describe('isTransientCliError', () => {
  it('retries HTTP 429, 5xx, and network/timeout errors', () => {
    expect(isTransientCliError(new CliError('rate limited', 429))).toBe(true)
    expect(isTransientCliError(new CliError('server error', 500))).toBe(true)
    expect(isTransientCliError(new CliError('bad gateway', 502))).toBe(true)
    expect(isTransientCliError(new CliError('gh: Server Error (HTTP 503)', 503))).toBe(true)
    expect(isTransientCliError(Object.assign(new Error('getaddrinfo ENOTFOUND api.github.com'), { code: 'ENOTFOUND' }))).toBe(true)
    expect(isTransientCliError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(true)
    expect(isTransientCliError(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }))).toBe(true)
    expect(isTransientCliError(new Error('lark-bot timed out after 90 s'))).toBe(true)
    expect(isTransientCliError(Object.assign(new Error('TLS handshake failed'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }))).toBe(true)
    expect(isTransientCliError(Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }))).toBe(true)
  })

  it('does not retry authentication, other 4xx, cancellations, or ordinary exit failures', () => {
    expect(isTransientCliError(new CliError('Bad credentials', 401))).toBe(false)
    expect(isTransientCliError(new CliError('Forbidden', 403))).toBe(false)
    expect(isTransientCliError(new CliError('Not Found', 404))).toBe(false)
    expect(isTransientCliError(new CliError('Validation failed', 422))).toBe(false)
    expect(isTransientCliError(new CliError('gh: Not Found (HTTP 404)', 404, 1))).toBe(false)
    expect(isTransientCliError(new CliError('gh exited with code 1', undefined, 1))).toBe(false)
    expect(isTransientCliError(new CliError('not in chat', 232011, 1))).toBe(false)
    expect(isTransientCliError(Object.assign(new Error('program could not run: ENOENT'), { code: 'ENOENT' }))).toBe(false)
    expect(isTransientCliError(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))).toBe(false)
    expect(isTransientCliError(new Error('unexpected failure'))).toBe(false)
  })
})

describe('backoffDelay', () => {
  it('grows exponentially from 5 seconds by default and respects custom bounds', () => {
    expect(backoffDelay(1)).toBe(5000)
    expect(backoffDelay(2)).toBe(10_000)
    expect(backoffDelay(3)).toBe(20_000)
    expect(backoffDelay(100)).toBe(300_000)
    expect(backoffDelay(1, 1000, 5000)).toBe(1000)
    expect(backoffDelay(2, 1000, 5000)).toBe(2000)
    expect(backoffDelay(4, 1000, 5000)).toBe(5000)
    expect(backoffDelay(1, 0)).toBe(0)
    expect(backoffDelay(0)).toBe(5000)
  })
})

describe('Commands.runWithRetry', () => {
  it('returns the first successful output without sleeping', async () => {
    const value = commands()
    const run = vi.spyOn(value, 'run').mockResolvedValue('ok')
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {})
    expect(await value.runWithRetry('gh', ['api', 'user'], { sleep })).toBe('ok')
    expect(run).toHaveBeenCalledWith('gh', ['api', 'user'])
    expect(sleep).not.toHaveBeenCalled()
  })

  it('retries transient failures with exponential backoff and reports each retry', async () => {
    const value = commands()
    const failure = new CliError('gh: Server Error (HTTP 503)', 503)
    const run = vi.spyOn(value, 'run').mockRejectedValueOnce(failure).mockResolvedValueOnce('ok')
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {})
    const onRetry = vi.fn()
    expect(await value.runWithRetry('gh', ['api'], { attempts: 3, baseDelayMs: 1000, sleep, onRetry })).toBe('ok')
    expect(run).toHaveBeenCalledTimes(2)
    expect(onRetry).toHaveBeenCalledWith(1, failure)
    expect(sleep).toHaveBeenCalledTimes(1)
    expect(sleep.mock.calls[0]![0]).toBe(1000)
  })

  it('throws immediately for non-retryable errors without waiting', async () => {
    const value = commands()
    const failure = new CliError('Bad credentials', 401)
    const run = vi.spyOn(value, 'run').mockRejectedValue(failure)
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {})
    const onRetry = vi.fn()
    await expect(value.runWithRetry('gh', ['api'], { attempts: 3, sleep, onRetry })).rejects.toBe(failure)
    expect(run).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
    expect(onRetry).not.toHaveBeenCalled()
  })

  it('throws the last error after exhausting attempts', async () => {
    const value = commands()
    const failure = new CliError('gh: Server Error (HTTP 500)', 500)
    const run = vi.spyOn(value, 'run').mockRejectedValue(failure)
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {})
    const onRetry = vi.fn()
    await expect(value.runWithRetry('gh', ['api'], { attempts: 3, baseDelayMs: 1000, maxDelayMs: 1500, sleep, onRetry }))
      .rejects.toBe(failure)
    expect(run).toHaveBeenCalledTimes(3)
    expect(onRetry.mock.calls.map(call => call[0])).toEqual([1, 2])
    expect(sleep.mock.calls.map(call => call[0])).toEqual([1000, 1500])
  })

  it('supports custom cwd, retry predicate, and delay calculation', async () => {
    const value = commands()
    const run = vi.spyOn(value, 'run').mockRejectedValueOnce(new Error('custom transient')).mockResolvedValueOnce('done')
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {})
    expect(await value.runWithRetry('git', ['status'], {
      cwd: '/tmp/repo', attempts: 2, isRetryable: () => true, delayMs: attempt => attempt * 100, sleep,
    })).toBe('done')
    expect(run).toHaveBeenCalledWith('git', ['status'], '/tmp/repo')
    expect(sleep.mock.calls[0]![0]).toBe(100)
  })

  it('does not start or retry after its abort signal is aborted', async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    const value = commands()
    const run = vi.spyOn(value, 'run').mockResolvedValue('ok')
    await expect(value.runWithRetry('gh', ['api'], { signal: preAborted.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(run).not.toHaveBeenCalled()

    const duringWait = new AbortController()
    const failure = new CliError('server error', 503)
    const retryRun = vi.spyOn(value, 'run').mockRejectedValue(failure)
    const sleep = vi.fn(async (_ms: number, signal?: AbortSignal) => {
      duringWait.abort()
      if (signal?.aborted) throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    })
    await expect(value.runWithRetry('gh', ['api'], { attempts: 3, signal: duringWait.signal, sleep }))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(retryRun).toHaveBeenCalledTimes(1)
    expect(sleep).toHaveBeenCalledTimes(1)
  })
})
