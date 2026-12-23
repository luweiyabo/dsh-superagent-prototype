/** FeishuRouter consumer grouping, explicit/wildcard precedence, conflicts, DM defaults and archived/paused status. */
import { describe, expect, it } from 'vitest'
import { FeishuRouter, type FeishuBindingProject } from '../src/sources/feishu-router.ts'
import { feishuKind, type FeishuConfig } from '../src/sources/feishu.ts'

function config(overrides: { chats?: string[]; otherChats?: 'none' | 'mentions'; directMessages?: boolean } = {}): FeishuConfig {
  return feishuKind.schema.parse({
    chats: (overrides.chats ?? []).map(chatId => ({ chatId, listen: 'mentions' })),
    otherChats: overrides.otherChats ?? 'none',
    directMessages: overrides.directMessages ?? false,
  })
}
const project = (projectId: string, overrides: Partial<FeishuBindingProject> = {}): FeishuBindingProject => ({
  projectId,
  status: 'active',
  botKey: 'cli_1',
  cli: '/opt/lark',
  config: config(),
  ...overrides,
})

describe('FeishuRouter', () => {
  it('groups the same resolved bot across projects and CLI wrappers into one consumer and routes chats', () => {
    const router = new FeishuRouter()
    const result = router.configure([
      project('a', { cli: '/opt/z-lark', config: config({ chats: ['oc_a'] }) }),
      project('b', { status: 'paused', cli: '/opt/a-lark', config: config({ chats: ['oc_b'] }) }),
    ])
    expect(result.consumers).toEqual([{ botKey: 'cli_1', cli: '/opt/a-lark', projectIds: ['a', 'b'] }])
    expect(result.conflicts).toEqual([])
    expect(result.chatToProject.get('cli_1:oc_a')).toBe('a')
    expect(result.chatToProject.get('cli_1:oc_b')).toBe('b')
    expect(router.route('cli_1', 'oc_a', false)).toBe('a')
    expect(router.route('cli_1', 'oc_b', false)).toBe('b')
    expect(router.route('cli_1', 'oc_other', false)).toBeUndefined()
    expect(router.chatBinding('cli_1', 'oc_a')).toBe('a')
    expect(router.chatBinding('cli_1', 'oc_other')).toBeUndefined()
  })

  it('allows explicit chats and a wildcard on the same project with explicit precedence', () => {
    const router = new FeishuRouter()
    const result = router.configure([project('a', { config: config({ chats: ['oc_a'], otherChats: 'mentions' }) })])
    expect(result.conflicts).toEqual([])
    expect(result.chatToProject.get('cli_1:oc_a')).toBe('a')
    expect(result.chatToProject.get('cli_1:*')).toBe('a')
    expect(router.route('cli_1', 'oc_a', false)).toBe('a')
    expect(router.route('cli_1', 'oc_other', false)).toBe('a')
    expect(router.chatBinding('cli_1', 'oc_a')).toBe('a')
    expect(router.chatBinding('cli_1', 'oc_other')).toBe('a')
  })

  it('reports an explicit chat and wildcard conflict across projects and never routes the ambiguous chat', () => {
    const router = new FeishuRouter()
    const result = router.configure([
      project('a', { config: config({ chats: ['oc_a'] }) }),
      project('b', { config: config({ otherChats: 'mentions' }) }),
    ])
    expect(result.conflicts).toEqual(expect.arrayContaining([expect.stringContaining('conflict')]))
    expect(router.route('cli_1', 'oc_a', false)).toBeUndefined()
    expect(router.chatBinding('cli_1', 'oc_a')).toBeUndefined()
    // A second wildcard project also conflicts and cannot route its chats.
    const duplicate = new FeishuRouter()
    const both = duplicate.configure([
      project('a', { config: config({ otherChats: 'mentions' }) }),
      project('b', { config: config({ otherChats: 'mentions' }) }),
    ])
    expect(both.conflicts.length).toBeGreaterThan(0)
    expect(duplicate.route('cli_1', 'oc_other', false)).toBeUndefined()
  })

  it('reports duplicate explicit chats across projects and drops their routing', () => {
    const router = new FeishuRouter()
    const result = router.configure([
      project('a', { config: config({ chats: ['oc_same'] }) }),
      project('b', { config: config({ chats: ['oc_same'] }) }),
    ])
    expect(result.conflicts).toEqual(expect.arrayContaining([expect.stringContaining('conflict')]))
    expect(router.conflictsFor('cli_1').length).toBeGreaterThan(0)
    expect(router.conflictsFor('cli_2')).toEqual([])
    expect(router.route('cli_1', 'oc_same', false)).toBeUndefined()
    expect(router.chatBinding('cli_1', 'oc_same')).toBeUndefined()
  })

  it('releases archived projects while paused projects retain bindings and routing', () => {
    const router = new FeishuRouter()
    const archived = router.configure([project('a', { status: 'archived', config: config({ chats: ['oc_a'] }) })])
    expect(archived.consumers).toEqual([])
    expect(archived.chatToProject.size).toBe(0)
    expect(router.route('cli_1', 'oc_a', false)).toBeUndefined()
    expect(router.chatBinding('cli_1', 'oc_a')).toBeUndefined()

    const paused = router.configure([project('a', { status: 'paused', config: config({ chats: ['oc_a'] }) })])
    expect(paused.consumers).toEqual([{ botKey: 'cli_1', cli: '/opt/lark', projectIds: ['a'] }])
    expect(router.route('cli_1', 'oc_a', false)).toBe('a')

    const mixed = router.configure([
      project('a', { status: 'archived', config: config({ chats: ['oc_a'] }) }),
      project('b', { status: 'active', config: config({ chats: ['oc_b'] }) }),
      project('c', { status: 'paused', config: config({ chats: ['oc_c'] }) }),
    ])
    expect(mixed.consumers).toEqual([{ botKey: 'cli_1', cli: '/opt/lark', projectIds: ['b', 'c'] }])
    expect(router.route('cli_1', 'oc_a', false)).toBeUndefined()
    expect(router.route('cli_1', 'oc_b', false)).toBe('b')
    expect(router.route('cli_1', 'oc_c', false)).toBe('c')
  })

  it('routes direct messages to the unique DM project or explicit default and reports ambiguity', () => {
    const router = new FeishuRouter()
    let result = router.configure([project('a', { config: config({ directMessages: true }) })])
    expect(result.conflicts).toEqual([])
    expect(router.route('cli_1', 'oc_dm', true)).toBe('a')

    result = router.configure([
      project('a', { config: config({ directMessages: true }) }),
      project('b', { config: config({ directMessages: true }) }),
    ])
    expect(result.conflicts).toEqual(expect.arrayContaining([expect.stringContaining('conflict')]))
    expect(router.route('cli_1', 'oc_dm', true)).toBeUndefined()

    result = router.configure([
      project('a', { config: config({ directMessages: true }) }),
      project('b', { config: config({ directMessages: true }) }),
    ], { cli_1: 'a' })
    expect(result.conflicts).toEqual([])
    expect(router.route('cli_1', 'oc_dm', true)).toBe('a')

    result = router.configure([
      project('a', { config: config({ directMessages: true }) }),
      project('b', { config: config({ directMessages: true }) }),
    ], { cli_1: 'c' })
    expect(result.conflicts).toEqual(expect.arrayContaining([expect.stringContaining('conflict')]))
    expect(router.route('cli_1', 'oc_dm', true)).toBeUndefined()

    // A default pointing at a project without direct messages enabled does not receive DMs.
    result = router.configure([
      project('a', { config: config({ directMessages: true }) }),
      project('b', { config: config({ directMessages: false }) }),
    ], { cli_1: 'b' })
    expect(result.conflicts).toEqual(expect.arrayContaining([expect.stringContaining('conflict')]))
    expect(router.route('cli_1', 'oc_dm', true)).toBeUndefined()

    // Only one project enables DMs, so no default is needed.
    result = router.configure([
      project('a', { config: config({ directMessages: true }) }),
      project('b', { config: config({ directMessages: false }) }),
    ])
    expect(result.conflicts).toEqual([])
    expect(router.route('cli_1', 'oc_dm', true)).toBe('a')
    // An archived default project is released.
    result = router.configure([
      project('a', { status: 'archived', config: config({ directMessages: true }) }),
      project('b', { config: config({ directMessages: true }) }),
    ], { cli_1: 'a' })
    expect(result.conflicts).toEqual(expect.arrayContaining([expect.stringContaining('conflict')]))
    expect(router.route('cli_1', 'oc_dm', true)).toBeUndefined()
  })

  it('returns undefined for unbound bots and chats and models catch-all otherChats', () => {
    const router = new FeishuRouter()
    expect(router.route('cli_1', 'oc_a', false)).toBeUndefined()
    const result = router.configure([project('a', { config: config({ otherChats: 'mentions' }) })])
    expect(result.conflicts).toEqual([])
    expect(router.route('cli_1', 'oc_unlisted', false)).toBe('a')
    expect(router.route('cli_2', 'oc_unlisted', false)).toBeUndefined()
    expect(router.route('cli_1', 'oc_unlisted', true)).toBeUndefined()
    expect(router.chatBinding('cli_1', 'oc_unlisted')).toBe('a')
    const none = router.configure([project('a', { config: config({ otherChats: 'none' }) })])
    expect(none.chatToProject.size).toBe(0)
    expect(router.route('cli_1', 'oc_unlisted', false)).toBeUndefined()
  })
})
