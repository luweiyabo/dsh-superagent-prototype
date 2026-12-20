import { describe, expect, it, vi } from 'vitest'
import { CliError, Commands } from '../src/infra/commands.ts'
import { SettingsSchema } from '../src/policy.ts'
import {
  classifyNetworkError, GithubDiagnosticsService, parseResponseHeaders, parseTokenScopes, retryDelayMs,
  type GithubDiagnosticsHost,
} from '../src/app/github-diagnostics.ts'
import { testDeployment } from './fixtures/deployment.ts'

const deployment = testDeployment({
  repository: 'acme/widgets',
  github: { cli: '/path/gh-agent', login: 'agent-bot', noreply: '7+agent-bot@users.noreply.github.com' },
})

const settings = (config: Record<string, unknown> = {}) => SettingsSchema.parse({
  sources: { github: { enabled: true, config } },
})

const headersOutput = (headers: Record<string, string>, body = '{"login":"agent-bot"}') =>
  `HTTP/2 200\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n${body}`

function makeHost(run: (program: string, args: string[]) => Promise<string>, options: {
  configured?: boolean; config?: Record<string, unknown>; repository?: string | null
} = {}) {
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const spy = vi.spyOn(commands, 'run').mockImplementation(run)
  const host: GithubDiagnosticsHost = {
    commands: () => commands,
    settings: () => settings(options.config),
    configured: () => options.configured ?? true,
  }
  if (options.repository !== null) host.repository = options.repository ?? deployment.repository
  return { host, spy }
}

describe('parseTokenScopes', () => {
  it('parses gh auth status lines across accounts, deduplicates, and sorts', () => {
    const output = [
      'github.com',
      '  ✓ Logged in to github.com account agent-bot',
      "  - Token scopes: 'repo', 'workflow'",
      'ghe.example.com',
      "  - Token scopes: 'notifications' 'repo'",
    ].join('\n')
    expect(parseTokenScopes(output)).toEqual(['notifications', 'repo', 'workflow'])
  })

  it('parses x-oauth-scopes headers and handles empty or none scopes', () => {
    const raw = headersOutput({ 'X-OAuth-Scopes': 'repo, notifications, repo, read:org' })
    expect(parseTokenScopes(raw)).toEqual(['notifications', 'read:org', 'repo'])
    expect(parseTokenScopes('Token scopes: none')).toEqual([])
    expect(parseTokenScopes('HTTP/2 200\r\nX-OAuth-Scopes:\r\n\r\n{}')).toEqual([])
    expect(parseTokenScopes('')).toEqual([])
  })
})

describe('parseResponseHeaders', () => {
  it('normalizes header names and ignores status lines and body content', () => {
    const raw = headersOutput({
      'Server': 'GitHub.com',
      'X-RateLimit-Remaining': '4999',
      'X-RateLimit-Reset': '1730000000',
      'ETag': 'W/"abc"',
      'X-OAuth-Scopes': 'repo, notifications',
    }, '{"login":"agent-bot","x-ratelimit-remaining":0}')
    const headers = parseResponseHeaders(raw)
    expect(headers).toMatchObject({
      server: 'GitHub.com',
      'x-ratelimit-remaining': '4999',
      'x-ratelimit-reset': '1730000000',
      etag: 'W/"abc"',
      'x-oauth-scopes': 'repo, notifications',
    })
    expect(headers['content-type']).toBeUndefined()
    expect(parseResponseHeaders('{"login":"agent-bot"}')).toEqual({})
    expect(parseResponseHeaders('')).toEqual({})
  })
})

describe('classifyNetworkError', () => {
  it('classifies HTTP, DNS, TLS, timeout, and generic network failures', () => {
    expect(classifyNetworkError(new CliError('rate limited', 429))).toBe('rate-limit')
    expect(classifyNetworkError(new Error('API rate limit exceeded'))).toBe('rate-limit')
    expect(classifyNetworkError(new CliError('Bad credentials', 401))).toBe('auth')
    expect(classifyNetworkError(new CliError('gh: Forbidden (HTTP 403)', 403))).toBe('auth')
    expect(classifyNetworkError(new CliError('gh: Not Found (HTTP 404)', 404))).toBe('not-found')
    expect(classifyNetworkError(new CliError('gh: Server Error (HTTP 500)', 500))).toBe('network')
    expect(classifyNetworkError(Object.assign(new Error('getaddrinfo ENOTFOUND api.github.com'), { code: 'ENOTFOUND' }))).toBe('dns')
    expect(classifyNetworkError(new Error('TLS handshake failed'))).toBe('tls')
    expect(classifyNetworkError(Object.assign(new Error('self-signed certificate'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }))).toBe('tls')
    expect(classifyNetworkError(new Error('lark-bot timed out after 90 s'))).toBe('timeout')
    expect(classifyNetworkError(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }))).toBe('timeout')
    expect(classifyNetworkError(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))).toBe('timeout')
    expect(classifyNetworkError(new Error('read ECONNRESET'))).toBe('network')
    expect(classifyNetworkError(new Error('something odd'))).toBe('unknown')
    expect(classifyNetworkError('socket hang up')).toBe('network')
  })
})

describe('retryDelayMs', () => {
  it('uses 5 second exponential backoff capped at 5 minutes by default', () => {
    expect(retryDelayMs(1)).toBe(5000)
    expect(retryDelayMs(2)).toBe(10_000)
    expect(retryDelayMs(3)).toBe(20_000)
    expect(retryDelayMs(20)).toBe(300_000)
    expect(retryDelayMs(3, 1000, 4000)).toBe(4000)
  })
})

describe('GithubDiagnosticsService', () => {
  it('reports an error diagnostic when GitHub is not configured', async () => {
    const { host, spy } = makeHost(async () => '', { configured: false, config: { repository: 'acme/widgets' } })
    const result = await new GithubDiagnosticsService(host).check()
    expect(result).toMatchObject({
      configured: false,
      repository: 'acme/widgets',
      scopes: [],
      missingScopes: [],
      notificationsScope: false,
      push: false,
      authMode: 'unknown',
      observe: { issues: false, pulls: false, comments: false, ci: false },
    })
    expect(result.health.state).toBe('error')
    expect(result.health.detail.toLowerCase()).toContain('not configured')
    expect(result.checks.some(check => check.state === 'error')).toBe(true)
    expect(spy).not.toHaveBeenCalled()
  })

  it('reports ready notifications mode, scopes, push access, and rate limit headers', async () => {
    const output = headersOutput({
      'X-OAuth-Scopes': 'repo, notifications, workflow',
      'X-RateLimit-Remaining': '4999',
      'X-RateLimit-Reset': '1730000000',
    })
    const { host, spy } = makeHost(async () => output)
    const result = await new GithubDiagnosticsService(host).check()
    expect(spy).toHaveBeenCalledWith('/path/gh-agent', ['api', '-i', 'user'])
    expect(result).toMatchObject({
      configured: true,
      repository: 'acme/widgets',
      scopes: ['notifications', 'repo', 'workflow'],
      missingScopes: [],
      notificationsScope: true,
      push: true,
      authMode: 'notifications',
      observe: { issues: false, pulls: false, comments: false, ci: false },
      rateLimit: { remaining: 4999, resetAt: new Date(1_730_000_000 * 1000).toISOString() },
      health: { state: 'ready' },
    })
    expect(result.checks.map(check => check.id)).toEqual(['token-scopes', 'push', 'notifications-mode', 'rate-limit', 'network'])
    expect(result.checks.every(check => check.state === 'ok')).toBe(true)
  })

  it('diagnoses missing notifications scope and mixed observe mode with a refresh command', async () => {
    const { host } = makeHost(async () => headersOutput({ 'X-OAuth-Scopes': 'repo, workflow' }), {
      config: { observeIssues: true, observeComments: true },
    })
    const result = await new GithubDiagnosticsService(host).check()
    expect(result.missingScopes).toEqual(['notifications'])
    expect(result.notificationsScope).toBe(false)
    expect(result.push).toBe(true)
    expect(result.authMode).toBe('mixed')
    expect(result.observe).toEqual({ issues: true, pulls: false, comments: true, ci: false })
    expect(result.health.state).toBe('error')
    expect(result.health.detail).toContain('gh-agent auth refresh -h github.com -s notifications')
    const scopes = result.checks.find(check => check.id === 'token-scopes')
    expect(scopes?.state).toBe('error')
    expect(scopes?.detail).toContain('gh-agent auth refresh -h github.com -s notifications')
    expect(result.checks.find(check => check.id === 'notifications-mode')?.detail).toContain('mixed')
    expect(result.checks.find(check => check.id === 'rate-limit')?.state).toBe('warn')
  })

  it('diagnoses a missing repo scope and reports observe-all and unknown modes', async () => {
    const missingRepo = await new GithubDiagnosticsService(
      makeHost(async () => headersOutput({ 'X-OAuth-Scopes': 'notifications' })).host).check()
    expect(missingRepo.missingScopes).toEqual(['repo'])
    expect(missingRepo.push).toBe(false)
    expect(missingRepo.authMode).toBe('notifications')
    expect(missingRepo.health.state).toBe('error')
    expect(missingRepo.checks.find(check => check.id === 'push')?.state).toBe('error')

    const allObserve = await new GithubDiagnosticsService(makeHost(
      async () => headersOutput({ 'X-OAuth-Scopes': 'repo, notifications' }),
      { config: { observeIssues: true, observePulls: true, observeComments: true, observeCi: true } },
    ).host).check()
    expect(allObserve.authMode).toBe('observe-all')
    expect(allObserve.observe).toEqual({ issues: true, pulls: true, comments: true, ci: true })
    expect(allObserve.health.state).toBe('ready')
    expect(allObserve.checks.find(check => check.id === 'notifications-mode')?.detail).toContain('observe-all')

    const unknown = await new GithubDiagnosticsService(
      makeHost(async () => headersOutput({ 'X-OAuth-Scopes': 'repo' })).host).check()
    expect(unknown.authMode).toBe('unknown')
    expect(unknown.checks.find(check => check.id === 'notifications-mode')?.state).toBe('error')
  })

  it('turns CLI and network failures into actionable classified diagnostics', async () => {
    const cases: [Error, RegExp][] = [
      [new CliError('gh: Server Error (HTTP 503)', 503), /network|retry|proxy/i],
      [Object.assign(new Error('getaddrinfo ENOTFOUND api.github.com'), { code: 'ENOTFOUND' }), /DNS|proxy|retry/i],
      [new Error('lark-bot timed out after 90 s'), /timed out|timeout|retry|proxy/i],
      [Object.assign(new Error('TLS handshake failed'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }), /TLS|proxy|retry/i],
      [new CliError('API rate limit exceeded', 429), /rate limit/i],
      [new CliError('Bad credentials', 401), /authentication|auth/i],
      [new CliError('gh: Not Found (HTTP 404)', 404), /not found/i],
    ]
    for (const [failure, pattern] of cases) {
      const { host } = makeHost(async () => { throw failure })
      const result = await new GithubDiagnosticsService(host).check()
      expect(result.configured).toBe(true)
      expect(result.scopes).toEqual([])
      expect(result.missingScopes).toEqual([])
      expect(result.authMode).toBe('unknown')
      expect(result.rateLimit).toBeUndefined()
      expect(result.health.state).toBe('error')
      expect(result.health.detail).toMatch(pattern)
      const network = result.checks.find(check => check.id === 'network')
      expect(network?.state).toBe('error')
      expect(network?.detail).toMatch(pattern)
    }
  })

  it('rejects with AbortError when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const { host, spy } = makeHost(async () => headersOutput({ 'X-OAuth-Scopes': 'repo, notifications' }))
    await expect(new GithubDiagnosticsService(host).check(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(spy).not.toHaveBeenCalled()
  })
})
