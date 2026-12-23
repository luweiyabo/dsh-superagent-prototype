/** Project-aware DSH Session ID formats, reverse lookup, and ownership checks. */
import { describe, expect, it } from 'vitest'
import { isManagedSession, masterSessionId, projectOfSession, ticketOfSession, workerSessionId } from '../src/app/session-ids.ts'

const HEX = '0123456789abcdef0123456789abcdef'

describe('Session IDs', () => {
  it('keeps legacy default Worker IDs compatible', () => {
    expect(workerSessionId('t1')).toBe('worker-t1')
    expect(workerSessionId('t1', 'default')).toBe('worker-t1')
    expect(ticketOfSession('worker-t1')).toBe('t1')
    expect(ticketOfSession('worker-t1', 'default')).toBe('t1')
    expect(ticketOfSession(`worker-${HEX}`)).toBe(HEX)
    expect(projectOfSession('worker-t1')).toBe('default')
    expect(projectOfSession(`worker-${HEX}`)).toBe('default')
    expect(isManagedSession('worker-t1', 'default')).toBe(true)
    expect(isManagedSession('worker-t1', 'alpha')).toBe(false)
  })

  it('namespaces non-default Worker IDs and rejects cross-project lookups', () => {
    expect(workerSessionId('t1', 'alpha')).toBe('worker-alpha-t1')
    expect(ticketOfSession('worker-alpha-t1', 'alpha')).toBe('t1')
    expect(ticketOfSession('worker-alpha-t1', 'beta')).toBeUndefined()
    expect(ticketOfSession('worker-alpha-t1', 'default')).toBeUndefined()
    expect(ticketOfSession('worker-t1', 'alpha')).toBeUndefined()
    expect(projectOfSession('worker-alpha-t1')).toBe('alpha')
    expect(isManagedSession('worker-alpha-t1', 'alpha')).toBe(true)
    expect(isManagedSession('worker-alpha-t1', 'beta')).toBe(false)
    expect(isManagedSession('worker-alpha-t1', 'default')).toBe(false)
    // Hyphenated project ids and real 32-hex ticket ids resolve by the trailing ticket segment.
    expect(projectOfSession(`worker-my-proj-${HEX}`)).toBe('my-proj')
    expect(ticketOfSession(`worker-my-proj-${HEX}`, 'my-proj')).toBe(HEX)
    expect(projectOfSession('worker-my-proj-t1')).toBe('my-proj')
    expect(ticketOfSession('worker-my-proj-t1', 'my-proj')).toBe('t1')
    expect(ticketOfSession(`worker-my-proj-${HEX}`)).toBe(HEX)
    // Malformed IDs are not managed.
    expect(projectOfSession('worker-')).toBeUndefined()
    expect(projectOfSession('worker-alpha-')).toBeUndefined()
    expect(projectOfSession('worker--t1')).toBeUndefined()
    expect(ticketOfSession('worker-')).toBeUndefined()
  })

  it('namespaces non-default master and entry Sessions and recognizes legacy master ids', () => {
    expect(masterSessionId('alpha', 2, 'primary')).toBe('superagent-alpha-primary-2')
    expect(masterSessionId('alpha', 2, 'fallback')).toBe('superagent-alpha-fallback-2')
    expect(() => masterSessionId('default', 1, 'primary')).toThrow(/legacy/i)
    expect(projectOfSession('superagent-alpha-primary-2')).toBe('alpha')
    expect(projectOfSession('superagent-alpha-fallback-2')).toBe('alpha')
    expect(projectOfSession('superagent-alpha-entry-3b2a8f5e-1')).toBe('alpha')
    expect(projectOfSession('superagent-my-proj-primary-3')).toBe('my-proj')
    expect(projectOfSession('superagent-alpha-primary-1-e2')).toBe('alpha')
    expect(isManagedSession('superagent-alpha-primary-2', 'alpha')).toBe(true)
    expect(isManagedSession('superagent-alpha-fallback-2', 'alpha')).toBe(true)
    expect(isManagedSession('superagent-alpha-entry-3b2a8f5e-1', 'alpha')).toBe(true)
    expect(isManagedSession('superagent-alpha-primary-2', 'beta')).toBe(false)
    expect(isManagedSession('superagent-alpha-primary-2', 'default')).toBe(false)
    // Legacy logical master ids, including rollover suffixes, belong to the default project.
    expect(projectOfSession(`orchestrator-${HEX}`)).toBe('default')
    expect(projectOfSession('orchestrator-1-e2')).toBe('default')
    expect(isManagedSession(`orchestrator-${HEX}`, 'default')).toBe(true)
    expect(isManagedSession(`orchestrator-${HEX}`, 'alpha')).toBe(false)
    expect(projectOfSession('someone-else')).toBeUndefined()
    expect(isManagedSession('someone-else', 'default')).toBe(false)
  })
})
