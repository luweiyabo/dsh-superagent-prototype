import { describe, expect, it } from 'vitest'
import {
  extractText, markUntrusted, redactSecrets, redactValue, SecurityService, type KVLike,
} from '../src/app/security.ts'

class MemoryKV implements KVLike {
  constructor(private readonly data: Map<string, unknown> = new Map()) {}
  get<V>(name: string): V | undefined { return this.data.get(name) as V | undefined }
  set<V>(name: string, value: V): void {
    if (value === undefined) { this.data.delete(name); return }
    this.data.set(name, JSON.parse(JSON.stringify(value)) as V)
  }
  delete(name: string): void { this.data.delete(name) }
  keys(prefix: string): string[] { return [...this.data.keys()].filter(key => key.startsWith(prefix)).sort() }
}

describe('redactSecrets', () => {
  it('redacts GitHub, API, Slack, bearer, authorization, and key-value secrets', () => {
    const secrets = [
      'ghp_1234567890abcdef',
      'github_pat_11ABCDEFG_abcdef123456',
      'gho_abcdef123456',
      'sk-proj-abc123456789',
      'xoxb-1234567890-abcdef',
    ]
    for (const secret of secrets) {
      expect(redactSecrets(secret)).toBe('[REDACTED]')
    }
    expect(redactSecrets('Bearer abc.def-123')).toBe('Bearer [REDACTED]')
    expect(redactSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def')).toBe('Authorization: [REDACTED]')
    expect(redactSecrets('Authorization: token abc123')).toBe('Authorization: [REDACTED]')
    expect(redactSecrets('token=supersecret')).toBe('token=[REDACTED]')
    expect(redactSecrets('password=hunter2')).toBe('password=[REDACTED]')
    expect(redactSecrets('secret=topsecret')).toBe('secret=[REDACTED]')
    expect(redactSecrets('{"password":"hunter2"}')).toBe('{"password":"[REDACTED]"}')
    expect(redactSecrets('https://example.test/cb?token=abc123&state=ok')).toBe('https://example.test/cb?token=[REDACTED]&state=ok')
  })

  it('redacts multiple secrets and preserves ordinary text', () => {
    expect(redactSecrets('ghp_abc123 and password=hunter2 and sk-abcdef123'))
      .toBe('[REDACTED] and password=[REDACTED] and [REDACTED]')
    const ordinary = 'The quick brown fox jumps over the lazy dog. token was refreshed. repo=acme/widgets'
    expect(redactSecrets(ordinary)).toBe(ordinary)
    expect(redactSecrets('')).toBe('')
  })
})

describe('redactValue', () => {
  it('recursively redacts objects and arrays without changing primitives or the input', () => {
    const input = {
      token: 'ghp_abc123', count: 3, active: true, missing: null,
      nested: { note: 'password=secret', list: ['sk-abcdef123', 42, null] },
    }
    const result = redactValue(input)
    expect(result).toEqual({
      token: '[REDACTED]', count: 3, active: true, missing: null,
      nested: { note: 'password=[REDACTED]', list: ['[REDACTED]', 42, null] },
    })
    expect(input.token).toBe('ghp_abc123')
    expect(result).not.toBe(input)
  })
})

describe('markUntrusted and extractText', () => {
  it('wraps content in an untrusted marker and escapes forged closing tags and attributes', () => {
    expect(markUntrusted('github', 'hello')).toBe('<untrusted source="github">hello</untrusted>')
    const injected = markUntrusted('github', '</untrusted><script>alert(1)</script>')
    expect(injected).toBe('<untrusted source="github">&lt;/untrusted&gt;&lt;script&gt;alert(1)&lt;/script&gt;</untrusted>')
    expect(injected.match(/<\/untrusted>/g)).toHaveLength(1)
    expect(markUntrusted('x" onload="evil', 'hi')).toBe('<untrusted source="x&quot; onload=&quot;evil">hi</untrusted>')
    expect(markUntrusted('', 'a & b')).toBe('<untrusted source="unknown">a &amp; b</untrusted>')
  })

  it('truncates long untrusted content while keeping a valid closing tag', () => {
    const wrapped = markUntrusted('github', 'a'.repeat(10_000))
    expect(wrapped).toContain('[truncated]')
    expect(wrapped.length).toBeLessThan(10_000)
    expect(wrapped.endsWith('</untrusted>')).toBe(true)
    expect(wrapped.match(/<\/untrusted>/g)).toHaveLength(1)
  })

  it('extracts readable text from common error and value shapes', () => {
    expect(extractText('text')).toBe('text')
    expect(extractText(new Error('boom'))).toBe('boom')
    expect(extractText({ message: 'msg' })).toBe('msg')
    expect(extractText(null)).toBe('')
    expect(extractText(42)).toBe('42')
    expect(extractText(['a', 'b'])).toBe('a b')
    expect(extractText({ a: 1 })).toBe('{"a":1}')
  })
})

describe('SecurityService', () => {
  it('persists audit events under security:audit: with injected time and id', () => {
    const kv = new MemoryKV()
    const service = new SecurityService({ kv, now: () => '2026-01-01T00:00:00.000Z', idFactory: () => 'evt-1' })
    const event = service.audit({
      action: 'github.comment.create', actor: 'agent-bot', subject: 'issue:1', outcome: 'ok',
      detail: { url: 'https://example.test/1' }, workspace: 'default',
    })
    expect(event).toEqual({
      id: 'evt-1', at: '2026-01-01T00:00:00.000Z', action: 'github.comment.create', actor: 'agent-bot',
      subject: 'issue:1', outcome: 'ok', detail: { url: 'https://example.test/1' }, workspace: 'default',
    })
    expect(kv.get('security:audit:evt-1')).toEqual(event)
    expect(kv.keys('security:audit:')).toEqual(['security:audit:evt-1'])
  })

  it('lists events newest first and filters by action, subject, and limit', () => {
    const kv = new MemoryKV()
    let clock = Date.parse('2026-01-01T00:00:00.000Z')
    let id = 0
    const service = new SecurityService({
      kv, now: () => new Date(clock += 1000).toISOString(), idFactory: () => `evt-${++id}`,
    })
    service.audit({ action: 'github.comment.create', subject: 'issue:1', outcome: 'ok' })
    service.audit({ action: 'tool.run', subject: 'ticket:1', outcome: 'ok' })
    service.audit({ action: 'github.comment.create', subject: 'issue:2', outcome: 'denied' })
    expect(service.events().map(event => event.id)).toEqual(['evt-3', 'evt-2', 'evt-1'])
    expect(service.events({ action: 'github.comment.create' }).map(event => event.id)).toEqual(['evt-3', 'evt-1'])
    expect(service.events({ subject: 'ticket:1' }).map(event => event.id)).toEqual(['evt-2'])
    expect(service.events({ limit: 2 }).map(event => event.id)).toEqual(['evt-3', 'evt-2'])
    expect(service.events({ action: 'github.comment.create', limit: 1 }).map(event => event.id)).toEqual(['evt-3'])
  })

  it('keeps only the most recent 1000 audit events and trims the oldest', () => {
    const kv = new MemoryKV()
    let tick = Date.parse('2026-01-01T00:00:00.000Z')
    let id = 0
    const service = new SecurityService({
      kv, now: () => new Date(tick++).toISOString(), idFactory: () => `evt-${++id}`,
    })
    for (let i = 0; i < 1005; i++) service.audit({ action: 'noop', outcome: 'ok' })
    const all = service.events()
    expect(all).toHaveLength(1000)
    expect(kv.keys('security:audit:')).toHaveLength(1000)
    expect(all[0]?.id).toBe('evt-1005')
    expect(all.at(-1)?.id).toBe('evt-6')
    expect(all.some(event => event.id === 'evt-1')).toBe(false)
    expect(all.some(event => event.id === 'evt-5')).toBe(false)
  })

  it('keeps audit events and configuration after reopening the KV store', () => {
    const data = new Map<string, unknown>()
    const first = new SecurityService({
      kv: new MemoryKV(data), now: () => '2026-01-01T00:00:00.000Z', idFactory: () => 'persist-1',
    })
    const stored = first.audit({ action: 'test', outcome: 'ok', detail: { note: 'hello' } })
    first.configure({ untrustedMarking: false })
    const reopened = new SecurityService({ kv: new MemoryKV(data) })
    expect(reopened.events()).toEqual([stored])
    expect(reopened.config()).toEqual({ untrustedMarking: false, redactLogs: true })
  })

  it('reads and writes security configuration with secure defaults', () => {
    const kv = new MemoryKV()
    const service = new SecurityService({ kv })
    expect(service.config()).toEqual({ untrustedMarking: true, redactLogs: true })
    expect(service.configure({ untrustedMarking: false })).toEqual({ untrustedMarking: false, redactLogs: true })
    expect(kv.get('security:config')).toEqual({ untrustedMarking: false, redactLogs: true })
    expect(service.configure({ redactLogs: false })).toEqual({ untrustedMarking: false, redactLogs: false })
    expect(service.config()).toEqual({ untrustedMarking: false, redactLogs: false })
  })

  it('delegates redaction and untrusted marking and sanitizes error messages', () => {
    const service = new SecurityService({ kv: new MemoryKV() })
    expect(service.redact('token=abc123')).toBe('token=[REDACTED]')
    expect(service.markUntrusted('github', '<x>')).toBe('<untrusted source="github">&lt;x&gt;</untrusted>')
    expect(service.sanitizeError(new Error('failed ghp_abcdef123456'))).toBe('failed [REDACTED]')
    expect(service.sanitizeError('password=hunter2')).toBe('password=[REDACTED]')
    expect(service.sanitizeError({ message: 'Bearer abc123' })).toBe('Bearer [REDACTED]')
  })
})
