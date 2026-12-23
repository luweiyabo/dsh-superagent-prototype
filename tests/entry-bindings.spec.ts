/** Atomic host-level entry binding claims, release, Feishu defaults, key validation and persistence. */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BindingConflictError, EntryBindingStore } from '../src/app/entry-bindings.ts'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

function tempState(): string {
  const root = mkdtempSync(join(tmpdir(), 'entry-bindings-'))
  directories.push(root)
  return join(root, 'host')
}

describe('EntryBindingStore', () => {
  it('claims, finds case-insensitive repositories, rejects conflicts, stores Feishu defaults and releases', () => {
    const store = new EntryBindingStore({ stateDir: tempState() })
    store.claim('a', [{ kind: 'github-repo', key: 'acme/widgets' }, { kind: 'feishu-chat', key: 'cli_1:oc_a' }])
    expect(store.find('github-repo', 'ACME/Widgets')).toBe('a')
    expect(() => store.claim('b', [{ kind: 'feishu-chat', key: 'cli_1:oc_a' }])).toThrow(BindingConflictError)
    expect(() => store.claim('b', [{ kind: 'feishu-chat', key: 'cli_1:oc_a' }])).toThrow('conflict')
    expect(() => store.claim('b', [{ kind: 'feishu-wildcard', key: 'cli_1' }])).toThrow('conflict')
    store.setFeishuDefault('cli_1', 'a')
    expect(store.feishuDefault('cli_1')).toBe('a')
    expect(store.feishuDefaults()).toEqual({ cli_1: 'a' })
    store.releaseProject('a')
    expect(store.find('feishu-chat', 'cli_1:oc_a')).toBeUndefined()
    expect(store.find('github-repo', 'acme/widgets')).toBeUndefined()
    expect(store.feishuDefault('cli_1')).toBeUndefined()
  })

  it('persists atomically with 0600 permissions and validates a reload', () => {
    const stateDir = tempState()
    const first = new EntryBindingStore({ stateDir })
    first.claim('a', [{ kind: 'github-repo', key: 'Acme/Widgets' }, { kind: 'feishu-chat', key: 'cli_1:oc_a' }])
    first.setFeishuDefault('cli_1', 'a')
    const file = join(stateDir, 'entry-bindings.json')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { version: number; bindings: { kind: string; key: string; projectId: string }[] }
    expect(raw.version).toBe(1)
    expect(raw.bindings).toEqual(expect.arrayContaining([{ kind: 'github-repo', key: 'acme/widgets', projectId: 'a' }]))
    const second = new EntryBindingStore({ stateDir })
    expect(second.list()).toEqual(first.list())
    expect(second.find('github-repo', 'ACME/WIDGETS')).toBe('a')
    expect(second.find('feishu-chat', 'cli_1:oc_a')).toBe('a')
    expect(second.feishuDefault('cli_1')).toBe('a')
  })

  it('rejects malformed and corrupt stored files', () => {
    const stateDir = tempState()
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, 'entry-bindings.json'), '{not json')
    expect(() => new EntryBindingStore({ stateDir })).toThrow(/Invalid entry bindings/i)
    writeFileSync(join(stateDir, 'entry-bindings.json'), JSON.stringify({ version: 2, bindings: [] }))
    expect(() => new EntryBindingStore({ stateDir })).toThrow(/entry bindings/i)
    writeFileSync(join(stateDir, 'entry-bindings.json'), JSON.stringify({ version: 1, bindings: [{ kind: 'github-repo', key: 'bad', projectId: 'a' }] }))
    expect(() => new EntryBindingStore({ stateDir })).toThrow(/entry bindings/i)
  })

  it('validates all keys, project ids and binding kinds', () => {
    const store = new EntryBindingStore({ stateDir: tempState() })
    expect(() => store.claim('Bad Id', [{ kind: 'github-repo', key: 'acme/widgets' }])).toThrow(/project id/i)
    expect(() => store.claim('a', [{ kind: 'github-repo', key: 'not-a-repo' }])).toThrow(/binding/i)
    expect(() => store.claim('a', [{ kind: 'feishu-chat', key: 'cli_1' }])).toThrow(/binding/i)
    expect(() => store.claim('a', [{ kind: 'feishu-chat', key: 'cli_1:not-a-chat' }])).toThrow(/binding/i)
    expect(() => store.claim('a', [{ kind: 'feishu-wildcard', key: '' }])).toThrow(/binding/i)
    expect(() => store.claim('a', [{ kind: 'feishu-dm', key: 'bad bot' }])).toThrow(/binding/i)
    expect(() => store.claim('a', [{ kind: 'dsh-session', key: 'has space' }])).toThrow(/binding/i)
    expect(() => store.claim('a', [{ kind: 'other' as never, key: 'x' }])).toThrow(/binding kind/i)
    // Trims and normalizes the repository key.
    store.claim('a', [{ kind: 'github-repo', key: '  Acme/Widgets  ' }])
    expect(store.list()).toEqual([{ kind: 'github-repo', key: 'acme/widgets', projectId: 'a' }])
    expect(store.find('github-repo', 'acme/widgets')).toBe('a')
  })

  it('rejects a conflicting claim without partially mutating the store or its file', () => {
    const stateDir = tempState()
    const store = new EntryBindingStore({ stateDir })
    store.claim('a', [{ kind: 'feishu-chat', key: 'cli_1:oc_a' }])
    const before = readFileSync(join(stateDir, 'entry-bindings.json'), 'utf8')
    expect(() => store.claim('b', [
      { kind: 'github-repo', key: 'acme/two' },
      { kind: 'feishu-wildcard', key: 'cli_9' },
      { kind: 'feishu-chat', key: 'cli_1:oc_a' },
    ])).toThrow('conflict')
    expect(store.list()).toEqual([{ kind: 'feishu-chat', key: 'cli_1:oc_a', projectId: 'a' }])
    expect(store.find('github-repo', 'acme/two')).toBeUndefined()
    expect(store.find('feishu-wildcard', 'cli_9')).toBeUndefined()
    expect(readFileSync(join(stateDir, 'entry-bindings.json'), 'utf8')).toBe(before)
    // Replacing a project's own bindings also leaves them intact when any part conflicts.
    store.claim('a', [{ kind: 'feishu-chat', key: 'cli_1:oc_a' }, { kind: 'dsh-session', key: 'session-a' }])
    store.claim('c', [{ kind: 'feishu-chat', key: 'cli_1:oc_c' }])
    expect(() => store.claim('a', [{ kind: 'github-repo', key: 'acme/new' }, { kind: 'feishu-chat', key: 'cli_1:oc_c' }])).toThrow('conflict')
    expect(store.list().filter(binding => binding.projectId === 'a')).toEqual([
      { kind: 'dsh-session', key: 'session-a', projectId: 'a' },
      { kind: 'feishu-chat', key: 'cli_1:oc_a', projectId: 'a' },
    ])
  })

  it('allows explicit chats and a wildcard in the same project but rejects cross-project overlap', () => {
    const store = new EntryBindingStore({ stateDir: tempState() })
    store.claim('a', [{ kind: 'feishu-chat', key: 'cli_1:oc_a' }, { kind: 'feishu-wildcard', key: 'cli_1' }])
    expect(store.find('feishu-chat', 'cli_1:oc_a')).toBe('a')
    expect(store.find('feishu-wildcard', 'cli_1')).toBe('a')
    expect(() => store.claim('b', [{ kind: 'feishu-chat', key: 'cli_1:oc_b' }])).toThrow('conflict')
    expect(() => store.claim('b', [{ kind: 'feishu-wildcard', key: 'cli_1' }])).toThrow('conflict')
    // A wildcard on another project also overlaps any explicit chat on that bot.
    const other = new EntryBindingStore({ stateDir: tempState() })
    other.claim('a', [{ kind: 'feishu-wildcard', key: 'cli_1' }])
    expect(() => other.claim('b', [{ kind: 'feishu-chat', key: 'cli_1:oc_b' }])).toThrow('conflict')
    // Different bots do not conflict.
    other.claim('b', [{ kind: 'feishu-wildcard', key: 'cli_2' }, { kind: 'feishu-chat', key: 'cli_2:oc_b' }])
    expect(other.find('feishu-wildcard', 'cli_2')).toBe('b')
  })

  it('requires a Feishu direct-message default when several projects enable direct messages on one bot', () => {
    const store = new EntryBindingStore({ stateDir: tempState() })
    store.claim('a', [{ kind: 'feishu-dm', key: 'cli_1' }])
    expect(() => store.claim('b', [{ kind: 'feishu-dm', key: 'cli_1' }])).toThrow('conflict')
    store.setFeishuDefault('cli_1', 'a')
    expect(store.feishuDefault('cli_1')).toBe('a')
    store.claim('b', [{ kind: 'feishu-dm', key: 'cli_1' }])
    expect(store.list().filter(binding => binding.kind === 'feishu-dm').map(binding => binding.projectId)).toEqual(['a', 'b'])
    expect(() => store.setFeishuDefault('cli_1', 'c')).toThrow('conflict')
    store.releaseProject('a')
    expect(store.feishuDefault('cli_1')).toBeUndefined()
    expect(store.find('feishu-dm', 'cli_1')).toBe('b')

    // A default chosen before any direct-message binding must be among the projects once one enables DMs.
    const other = new EntryBindingStore({ stateDir: tempState() })
    other.setFeishuDefault('cli_2', 'c')
    expect(other.feishuDefault('cli_2')).toBe('c')
    expect(() => other.claim('a', [{ kind: 'feishu-dm', key: 'cli_2' }])).toThrow('conflict')
    other.claim('c', [{ kind: 'feishu-dm', key: 'cli_2' }])
    expect(other.find('feishu-dm', 'cli_2')).toBe('c')
    expect(() => other.setFeishuDefault('bad bot', 'a')).toThrow(/binding/i)
  })

  it('binds and releases dsh-session entries as replaceable project bindings', () => {
    const store = new EntryBindingStore({ stateDir: tempState() })
    store.claim('a', [{ kind: 'dsh-session', key: 'session-1' }])
    expect(store.find('dsh-session', 'session-1')).toBe('a')
    expect(() => store.claim('b', [{ kind: 'dsh-session', key: 'session-1' }])).toThrow('conflict')
    store.claim('a', [{ kind: 'github-repo', key: 'acme/widgets' }])
    expect(store.find('dsh-session', 'session-1')).toBeUndefined()
    store.claim('a', [{ kind: 'github-repo', key: 'acme/widgets' }, { kind: 'dsh-session', key: 'session-2' }])
    expect(store.find('github-repo', 'acme/widgets')).toBe('a')
    expect(store.find('dsh-session', 'session-2')).toBe('a')
    store.releaseProject('a')
    expect(store.list()).toEqual([])
  })
})
