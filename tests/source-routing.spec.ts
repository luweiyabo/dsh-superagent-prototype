/** Shared source ingress host integration: bindings, atomic settings validation, restore/delete release, per-project GitHub/Feishu routing. */
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Commands } from '../src/infra/commands.ts'
import { Store } from '../src/app/store.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import { KV } from '../src/kv.ts'
import { apply as applyFeishu, feishuKind, feishuTriggerId } from '../src/sources/feishu.ts'
import { apply as applyGithub, githubKind, pollRound } from '../src/sources/github.ts'
import { issueTrigger, type GithubIssue } from '../src/sources/github-trigger.ts'
import { feishuBotKey } from '../src/sources/feishu-router.ts'
import { startHostRuntime, type HostRuntimeHost } from './fixtures/host.ts'

// Source ingress and consumer startup can exceed 5s under a parallel full-suite run.
vi.setConfig({ testTimeout: 15_000 })
const NOW = '2030-01-01T00:00:00.000Z'
const FEISHU_KEY = feishuBotKey({ appId: 'cli_bot', botId: 'ou_bot' })

let h: HostRuntimeHost | undefined
const unmounts: (() => unknown)[] = []

afterEach(async () => {
  for (const unmount of unmounts.splice(0).reverse()) {
    try { await unmount() } catch { /* Best effort plugin disposal before host stop. */ }
  }
  try { await h?.stop() } finally { h = undefined; vi.restoreAllMocks() }
})

function program(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}
function seedProjectSettings(host: HostRuntimeHost, projectId: string, mutate: (settings: Settings) => Settings): void {
  const store = new Store(join(host.registry.stateDirOf(projectId), 'orchestrator.sqlite'))
  try { store.saveSettings(SettingsSchema.parse(mutate(store.settings()))) } finally { store.close() }
}
function projectHasTrigger(host: HostRuntimeHost, projectId: string, triggerId: string): boolean {
  const store = new Store(join(host.registry.stateDirOf(projectId), 'orchestrator.sqlite'))
  try { return store.triggers.get(triggerId) !== undefined } finally { store.close() }
}
/** Answers worker setup probes for both GitHub and Feishu capabilities. */
function setupProbe(argv: readonly string[]): string {
  const command = argv.join(' ')
  if (command.includes('api user')) return '{"login":"agent-bot","id":7}'
  if (command.includes('repos/')) {
    const repository = /repos\/([^\s/]+\/[^\s/]+)/.exec(command)?.[1] ?? 'acme/widgets'
    return JSON.stringify({ name: repository, push: true })
  }
  if (command.includes('auth status')) return JSON.stringify({ appId: 'cli_bot', brand: 'feishu', identities: { bot: { status: 'ready' } } })
  if (command.includes('config strict-mode')) return 'strict-mode: bot (source: profile)'
  if (command.includes('api GET /open-apis/bot/v3/info')) return JSON.stringify({ bot: { open_id: 'ou_bot', app_name: 'Widgets Bot' }, code: 0, msg: 'ok' })
  return ''
}
function mountPlugin(apply: (ctx: never) => void, host: HostRuntimeHost): void {
  const disposers: unknown[] = []
  apply({ orchestrator: host.host, effect: (callback: () => unknown) => { const dispose = callback(); disposers.push(dispose); return dispose } } as never)
  unmounts.push(async () => { for (const dispose of disposers.reverse()) if (typeof dispose === 'function') await (dispose as () => unknown)() })
}
function issue(number: number, repository: string): GithubIssue {
  return { id: 1000 + number, number, title: `Issue ${number}`, body: 'details', state: 'open', created_at: NOW, updated_at: NOW,
    html_url: `https://github.com/${repository}/issues/${number}`, user: { login: 'alice', type: 'User' } }
}
const triggerId = (number: number, repository = 'acme/one') => issueTrigger(issue(number, repository), 'agent-bot').id
const cachedBots = (host: HostRuntimeHost) =>
  (host.host as unknown as { projectFeishuBots: Map<string, unknown> }).projectFeishuBots

describe('source bindings and routing on HostRuntime', () => {
  it('rejects conflicting Feishu settings atomically, claims per-project bindings, and releases them on delete', async () => {
    let lark!: string
    h = await startHostRuntime({ probe: setupProbe, seed: directory => {
      lark = program(join(directory, 'lark-bot'), 'exit 0')
    } })
    const host = h
    host.host.sources.register(feishuKind)
    const a = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha') })
    const b = host.registry.create({ name: 'Beta', rootPath: host.dir('beta') })
    const ca = await host.host.ensureCell(a.id)
    const cb = await host.host.ensureCell(b.id)
    const saveFeishu = (cell: typeof ca, chats: string[]) => {
      const block = cell.settings.block('source:feishu')
      return cell.settings.save('source:feishu', { enabled: true, config: {
        cli: lark, chats: chats.map(chatId => ({ chatId, listen: 'mentions' })), directMessages: false,
      } }, block.revision, 'panel')
    }
    await saveFeishu(ca, ['oc_shared'])
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_shared`)).toBe(a.id)
    expect(host.host.entryBindings.find('feishu-dm', FEISHU_KEY)).toBeUndefined()

    const before = host.host.cell(b.id)!
    const conflict = saveFeishu(cb, ['oc_shared'])
    await expect(conflict).rejects.toThrow(/conflict/i)
    expect(host.host.cell(b.id)).toBe(before)
    expect(host.host.cell(b.id)!.store.settings().sources.feishu).toBeUndefined()
    expect(host.host.entryBindings.list().filter(binding => binding.projectId === b.id)).toEqual([])
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_shared`)).toBe(a.id)
    // A rejected save must not leave validation-time Feishu bot metadata cached for the project.
    expect(cachedBots(host).get(b.id)).toBeUndefined()

    await saveFeishu(cb, ['oc_b'])
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBe(b.id)
    expect(cachedBots(host).get(b.id)).toBeDefined()
    await host.host.projectAction(b.id, 'pause')
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBe(b.id)
    host.registry.remove(b.id)
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBeUndefined()
    expect(host.host.entryBindings.list().filter(binding => binding.projectId === b.id)).toEqual([])
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_shared`)).toBe(a.id)
  }, 30_000)

  it('serializes concurrent conflicting Feishu saves so exactly one persists and the binding store matches persisted settings', async () => {
    let lark!: string
    const slowProbe = async (argv: readonly string[]): Promise<string> => {
      if (argv.join(' ').includes('auth status')) await new Promise(resolve => setTimeout(resolve, 20))
      return setupProbe(argv)
    }
    h = await startHostRuntime({ probe: slowProbe, seed: directory => {
      lark = program(join(directory, 'lark-bot'), 'exit 0')
    } })
    const host = h
    host.host.sources.register(feishuKind)
    const a = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha') })
    const b = host.registry.create({ name: 'Beta', rootPath: host.dir('beta') })
    const ca = await host.host.ensureCell(a.id)
    const cb = await host.host.ensureCell(b.id)
    const saveFeishu = (cell: typeof ca) => {
      const block = cell.settings.block('source:feishu')
      return cell.settings.save('source:feishu', { enabled: true, config: {
        cli: lark, chats: [{ chatId: 'oc_race', listen: 'mentions' }], directMessages: false,
      } }, block.revision, 'panel')
    }
    const results = await Promise.allSettled([saveFeishu(ca), saveFeishu(cb)])
    const fulfilled = results.filter(result => result.status === 'fulfilled')
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(String(rejected[0]!.reason)).toMatch(/conflict/i)
    const winner = results[0]?.status === 'fulfilled' ? a : b
    const loser = winner.id === a.id ? b : a
    const stored = (projectId: string) => {
      const store = new Store(join(host.registry.stateDirOf(projectId), 'orchestrator.sqlite'))
      try { return store.settings() } finally { store.close() }
    }
    expect(stored(winner.id).sources.feishu?.config).toMatchObject({ chats: [{ chatId: 'oc_race' }] })
    expect(stored(loser.id).sources.feishu).toBeUndefined()
    const key = `${FEISHU_KEY}:oc_race`
    expect(host.host.entryBindings.find('feishu-chat', key)).toBe(winner.id)
    expect(host.host.entryBindings.list().filter(binding => binding.kind === 'feishu-chat' && binding.key === key))
      .toEqual([{ kind: 'feishu-chat', key, projectId: winner.id }])
    expect(cachedBots(host).get(winner.id)).toBeDefined()
    expect(cachedBots(host).get(loser.id)).toBeUndefined()
  }, 30_000)

  it('fails restore when a configured Feishu bot cannot be resolved instead of claiming zero bindings', async () => {
    let larkBroken!: string
    const probe = async (argv: readonly string[]): Promise<string> => {
      const command = argv.join(' ')
      if (command.includes('lark-broken') && command.includes('auth status')) return ''
      return setupProbe(argv)
    }
    h = await startHostRuntime({ probe, seed: directory => {
      larkBroken = program(join(directory, 'lark-broken'), 'exit 0')
    } })
    const host = h
    const b = host.registry.create({ name: 'Broken Bot', rootPath: host.dir('broken-bot'), repository: 'acme/b' })
    await host.host.projectAction(b.id, 'archive')
    expect(host.host.entryBindings.find('github-repo', 'acme/b')).toBeUndefined()
    seedProjectSettings(host, b.id, settings => ({ ...settings, sources: { ...settings.sources, feishu: {
      enabled: true, config: { cli: larkBroken, chats: [{ chatId: 'oc_x', listen: 'mentions' }], directMessages: false },
    } } }))
    await expect(host.host.projectAction(b.id, 'restore')).rejects.toThrow(/Feishu bot resolution failed/i)
    expect(host.registry.get(b.id)?.status).toBe('archived')
    expect(host.host.cell(b.id)).toBeUndefined()
    expect(host.host.entryBindings.list().filter(binding => binding.projectId === b.id)).toEqual([])
  }, 30_000)

  it('fails restore on conflicting project bindings, then reclaims repository and Feishu bindings from the project DB', async () => {
    let lark!: string
    h = await startHostRuntime({ probe: setupProbe, seed: directory => {
      lark = program(join(directory, 'lark-bot'), 'exit 0')
    } })
    const host = h
    host.host.sources.register(feishuKind)
    const a = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha'), repository: 'acme/a' })
    const b = host.registry.create({ name: 'Beta', rootPath: host.dir('beta'), repository: 'acme/b' })
    expect(host.host.entryBindings.find('github-repo', 'ACME/A')).toBe(a.id)
    expect(host.host.entryBindings.find('github-repo', 'acme/b')).toBe(b.id)
    const ca = await host.host.ensureCell(a.id)
    const saveFeishu = (cell: { settings: typeof ca.settings }, chats: string[]) => {
      const block = cell.settings.block('source:feishu')
      return cell.settings.save('source:feishu', { enabled: true, config: {
        cli: lark, chats: chats.map(chatId => ({ chatId, listen: 'mentions' })), directMessages: false,
      } }, block.revision, 'panel')
    }
    await saveFeishu(ca, ['oc_shared'])
    await host.host.projectAction(b.id, 'archive')
    expect(host.host.entryBindings.find('github-repo', 'acme/b')).toBeUndefined()
    seedProjectSettings(host, b.id, settings => ({ ...settings, sources: { ...settings.sources, feishu: { enabled: true, config: {
      cli: lark, chats: [{ chatId: 'oc_shared', listen: 'mentions' }], directMessages: false,
    } } } }))
    await expect(host.host.projectAction(b.id, 'restore')).rejects.toThrow(/conflict/i)
    expect(host.registry.get(b.id)?.status).toBe('archived')
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_shared`)).toBe(a.id)
    expect(host.host.entryBindings.list().filter(binding => binding.projectId === b.id)).toEqual([])

    seedProjectSettings(host, b.id, settings => ({ ...settings, sources: { ...settings.sources, feishu: { enabled: true, config: {
      cli: lark, chats: [{ chatId: 'oc_b', listen: 'mentions' }], directMessages: false,
    } } } }))
    const restored = await host.host.projectAction(b.id, 'restore')
    expect(restored.status).toBe('paused')
    expect(host.host.cell(b.id)).toBeUndefined()
    expect(host.host.entryBindings.find('github-repo', 'ACME/B')).toBe(b.id)
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBe(b.id)
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_shared`)).toBe(a.id)
    // Paused projects retain their bindings; deleting removes them.
    await host.host.projectAction(b.id, 'pause')
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBe(b.id)
    host.registry.remove(b.id)
    expect(host.host.entryBindings.find('github-repo', 'acme/b')).toBeUndefined()
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBeUndefined()
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_shared`)).toBe(a.id)
  }, 30_000)

  it('keeps registry repository authoritative, rejects repository writes, and reloads the poller after a registry update', async () => {
    let gh!: string
    h = await startHostRuntime({ probe: setupProbe, seed: directory => {
      gh = program(join(directory, 'gh-bot'), 'exit 0')
    } })
    const host = h
    const a = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha'), repository: 'acme/one' })
    const b = host.registry.create({ name: 'Beta', rootPath: host.dir('beta') })
    expect(() => host.registry.create({ name: 'Duplicate', rootPath: host.dir('dup'), repository: 'ACME/ONE' })).toThrow(/repository/)
    expect(() => host.registry.update(b.id, { repository: 'ACME/ONE' })).toThrow(/repository/)
    seedProjectSettings(host, a.id, settings => ({ ...settings, sources: { ...settings.sources, github: {
      enabled: true, config: { repository: 'ignored/config', cli: gh },
    } } }))
    const requests: string[] = []
    const nextIssues: Record<string, number> = { 'acme/one': 11, 'acme/three': 31 }
    vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
      const path = args[1] ?? ''
      if (path === 'user') return '{"login":"agent-bot","id":7}'
      const match = /^repos\/([^/]+\/[^/]+)(?:\/(.*))?$/.exec(path)
      if (!match) return JSON.stringify(args.includes('--slurp') ? [[]] : [])
      const repository = match[1]!, rest = (match[2] ?? '').split('?')[0]!
      requests.push(`${repository}/${rest}`)
      const number = nextIssues[repository.toLowerCase()]
      if (rest === 'notifications') {
        const notifications = number ? [{ id: `n-${number}`, updated_at: NOW, reason: 'mention', repository: { full_name: repository },
          subject: { url: `https://api.github.com/repos/${repository}/issues/${number}`, type: 'Issue', title: `Issue ${number}` } }] : []
        return `HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n${JSON.stringify(notifications)}`
      }
      if (/^issues\/\d+$/.test(rest)) return JSON.stringify(issue(Number(rest.split('/')[1]), repository))
      if (/^issues\/\d+\/comments$/.test(rest) || rest.startsWith('pulls/')) {
        return JSON.stringify(args.includes('--slurp') ? [[]] : [])
      }
      return JSON.stringify(args.includes('--slurp') ? [[]] : [])
    })
    mountPlugin(applyGithub, host)
    const cell = await host.host.ensureCell(a.id)
    expect(cell.setup.deployment.repository).toBe('acme/one')
    expect(cell.configured()).toBe(true)
    const block = cell.settings.block('source:github')
    await expect(cell.settings.save('source:github', { ...block.value as { enabled: boolean; config: Record<string, unknown> },
      config: { ...(block.value as { config: Record<string, unknown> }).config, repository: 'acme/other' } }, block.revision, 'panel'))
      .rejects.toThrow(/read-only/i)
    expect(cell.store.settings().sources.github!.config.repository).toBe('ignored/config')
    // Unrelated saves that keep the stored repository value are allowed.
    await cell.settings.save('source:github', { ...block.value as { enabled: boolean; config: Record<string, unknown> },
      config: { ...(block.value as { config: Record<string, unknown> }).config, pollSeconds: 120 } }, block.revision, 'panel')
    expect(cell.store.settings().sources.github!.config.pollSeconds).toBe(120)
    await vi.waitFor(() => expect(host.host.cell(a.id)?.store.triggers.get(triggerId(11))).toBeTruthy(), { timeout: 6000 })
    expect(host.host.entryBindings.find('github-repo', 'ACME/ONE')).toBe(a.id)
    expect(requests).toEqual(expect.arrayContaining(['acme/one/issues/11']))

    // Updating the registry repository updates the binding, reloads the cell deployment, and polls the new repository.
    host.registry.update(a.id, { repository: 'ACME/Three' })
    expect(host.host.entryBindings.find('github-repo', 'acme/one')).toBeUndefined()
    expect(host.host.entryBindings.find('github-repo', 'ACME/THREE')).toBe(a.id)
    await vi.waitFor(() => {
      const current = host.host.cell(a.id)
      expect(current).toBeDefined()
      expect(current!.setup.deployment.repository).toBe('ACME/Three')
      expect(current!.store.triggers.get(triggerId(31, 'ACME/Three'))).toBeTruthy()
    }, { timeout: 8000 })
    const reloaded = host.host.cell(a.id)!
    expect(requests.map(path => path.toLowerCase())).toEqual(expect.arrayContaining(['acme/three/notifications', 'acme/three/issues/31']))

    // A paused project still records a polled trigger but does not evaluate it.
    await host.host.projectAction(a.id, 'pause')
    nextIssues['acme/three'] = 13
    await pollRound(reloaded.context(githubKind))
    await reloaded.idle()
    expect(reloaded.store.triggers.get(triggerId(13, 'ACME/Three'))).toBeTruthy()
    expect(reloaded.store.threads.get('github:13')?.evaluating).toBeUndefined()
  }, 30_000)

  it('stops archived projects receiving updates and releases their bindings', async () => {
    let gh!: string
    h = await startHostRuntime({ probe: setupProbe, seed: directory => {
      gh = program(join(directory, 'gh-bot'), 'exit 0')
    } })
    const host = h
    const a = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha'), repository: 'acme/one' })
    const b = host.registry.create({ name: 'Beta', rootPath: host.dir('beta'), repository: 'acme/two' })
    seedProjectSettings(host, a.id, settings => ({ ...settings, sources: { ...settings.sources, github: {
      enabled: true, config: { cli: gh },
    } } }))
    seedProjectSettings(host, b.id, settings => ({ ...settings, sources: { ...settings.sources, github: {
      enabled: true, config: { cli: gh },
    } } }))
    vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
      const path = args[1] ?? ''
      if (path === 'user') return '{"login":"agent-bot","id":7}'
      const match = /^repos\/([^/]+\/[^/]+)(?:\/(.*))?$/.exec(path)
      if (!match) return JSON.stringify(args.includes('--slurp') ? [[]] : [])
      const repository = match[1]!, rest = (match[2] ?? '').split('?')[0]!
      const number = repository.toLowerCase() === 'acme/one' ? 11 : 22
      if (rest === 'notifications') return `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify([{ id: `n${number}`, updated_at: NOW, reason: 'mention',
        repository: { full_name: repository }, subject: { url: `https://api.github.com/repos/${repository}/issues/${number}`, type: 'Issue', title: '' } }])}`
      if (/^issues\/\d+$/.test(rest)) return JSON.stringify(issue(Number(rest.split('/')[1]), repository))
      return JSON.stringify(args.includes('--slurp') ? [[]] : [])
    })
    mountPlugin(applyGithub, host)
    await vi.waitFor(() => expect(host.host.cell(a.id)?.store.triggers.get(triggerId(11))).toBeTruthy(), { timeout: 6000 })
    await vi.waitFor(() => expect(host.host.cell(b.id)?.store.triggers.get(triggerId(22, 'acme/two'))).toBeTruthy(), { timeout: 6000 })
    expect(host.host.cell(a.id)!.store.triggers.get(triggerId(22, 'acme/two'))).toBeUndefined()
    expect(host.host.cell(b.id)!.store.triggers.get(triggerId(11))).toBeUndefined()

    await host.host.projectAction(b.id, 'archive')
    expect(host.host.cell(b.id)).toBeUndefined()
    expect(host.host.entryBindings.find('github-repo', 'acme/two')).toBeUndefined()
    await expect(host.host.contextFor(b.id, githubKind)).rejects.toThrow(/archived/i)
    expect(host.host.projects().find(project => project.id === b.id)?.status).toBe('archived')
  }, 30_000)

  it('does not load project cells without configured Sources during ingress recompute', async () => {
    h = await startHostRuntime()
    const host = h
    const a = host.registry.create({ name: 'No Source A', rootPath: host.dir('no-source-a') })
    const b = host.registry.create({ name: 'No Source B', rootPath: host.dir('no-source-b') })
    mountPlugin(applyGithub, host)
    mountPlugin(applyFeishu, host)
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(host.host.cell(a.id)).toBeUndefined()
    expect(host.host.cell(b.id)).toBeUndefined()
    expect(host.host.cells.size).toBe(0)
    host.registry.create({ name: 'No Source C', rootPath: host.dir('no-source-c') })
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(host.host.cells.size).toBe(0)
  }, 15_000)

  it('reloads a hibernated GitHub-enabled project during ingress recompute so pull polling continues', async () => {
    let gh!: string
    h = await startHostRuntime({ probe: setupProbe, seed: directory => {
      gh = program(join(directory, 'gh-hibernate'), 'exit 0')
    } })
    const host = h
    const a = host.registry.create({ name: 'GitHub Hibernated', rootPath: host.dir('github-hibernated'), repository: 'acme/one' })
    const b = host.registry.create({ name: 'No Source Hibernated', rootPath: host.dir('no-source-hibernated') })
    seedProjectSettings(host, a.id, settings => ({ ...settings, sources: { ...settings.sources, github: {
      enabled: true, config: { cli: gh },
    } } }))
    // Pausing keeps polling active while preventing a candidate from holding active work during unload.
    await host.host.projectAction(a.id, 'pause')
    let issueNumber = 11
    vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
      const path = args[1] ?? ''
      if (path === 'user') return '{"login":"agent-bot","id":7}'
      const match = /^repos\/([^/]+\/[^/]+)(?:\/(.*))?$/.exec(path)
      if (!match) return JSON.stringify(args.includes('--slurp') ? [[]] : [])
      const repository = match[1]!, rest = (match[2] ?? '').split('?')[0]!
      if (rest === 'notifications') {
        return `HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n${JSON.stringify([{ id: `n-${issueNumber}`, updated_at: NOW, reason: 'mention',
          repository: { full_name: repository }, subject: { url: `https://api.github.com/repos/${repository}/issues/${issueNumber}`, type: 'Issue', title: `Issue ${issueNumber}` } }])}`
      }
      if (/^issues\/\d+$/.test(rest)) return JSON.stringify(issue(Number(rest.split('/')[1]), repository))
      return JSON.stringify(args.includes('--slurp') ? [[]] : [])
    })
    mountPlugin(applyGithub, host)
    await vi.waitFor(() => expect(host.host.cell(a.id)?.store.triggers.get(triggerId(11))).toBeTruthy(), { timeout: 6000 })
    expect(host.host.cell(b.id)).toBeUndefined()
    const first = host.host.cell(a.id)!

    await host.host.unloadCell(a.id)
    expect(host.host.cell(a.id)).toBeUndefined()
    issueNumber = 12

    // A registry change triggers ingress recompute; the hibernated GitHub-enabled cell must reload and keep polling.
    host.registry.create({ name: 'Trigger Recompute', rootPath: host.dir('trigger-recompute') })
    await vi.waitFor(() => {
      const current = host.host.cell(a.id)
      expect(current).toBeDefined()
      expect(current!.store.triggers.get(triggerId(12))).toBeTruthy()
    }, { timeout: 8000 })
    const reloaded = host.host.cell(a.id)!
    expect(reloaded).not.toBe(first)
    expect(reloaded.store.triggers.get(triggerId(11))).toBeTruthy()
    expect(host.host.cell(b.id)).toBeUndefined()
    expect(host.host.cell('trigger-recompute')).toBeUndefined()
  }, 30_000)

  it('does not reload a hibernated project cell during ingress recompute and wakes it lazily on a routed Feishu event', async () => {
    let lark!: string
    let eventsFile!: string
    let runsFile!: string
    h = await startHostRuntime({ probe: setupProbe, seed: directory => {
      eventsFile = join(directory, 'wake-events')
      runsFile = join(directory, 'wake-runs')
      writeFileSync(eventsFile, '')
      lark = program(join(directory, 'lark-wake'), `if [ "$1" = event ]; then
  echo 1 >> '${runsFile}'
  echo '[event] ready' >&2
  exec tail -n +1 -f '${eventsFile}'
fi
exit 0`)
    } })
    const host = h
    const larkRuns = () => existsSync(runsFile) ? readFileSync(runsFile, 'utf8').trim().split('\n').filter(Boolean).length : 0
    vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ chats: [], items: [], has_more: false } as never)
    const project = host.registry.create({ name: 'Hibernated Ingress', rootPath: host.dir('hibernated-ingress') })
    mountPlugin(applyFeishu, host)
    seedProjectSettings(host, project.id, settings => ({ ...settings, sources: { ...settings.sources,
      feishu: { enabled: true, config: { cli: lark, chats: [{ chatId: 'oc_wake', listen: 'mentions' }], directMessages: false } } } }))
    await host.host.ensureCell(project.id)
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_wake`)).toBe(project.id)
    await vi.waitFor(() => expect(larkRuns()).toBe(1), { timeout: 6000 })
    await host.host.unloadCell(project.id)
    expect(host.host.cell(project.id)).toBeUndefined()

    // A registry change triggers ingress recompute; the hibernated cell must stay unloaded unless an event arrives.
    host.registry.create({ name: 'Other Empty', rootPath: host.dir('other-empty-ingress') })
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(host.host.cell(project.id)).toBeUndefined()
    expect(host.host.cell('other-empty-ingress')).toBeUndefined()

    appendFileSync(eventsFile, JSON.stringify({ message_id: 'om_wake', chat_id: 'oc_wake', chat_type: 'group',
      sender_id: 'ou_alice', sender_type: 'user', content: 'fix it', create_time: String(Date.now()),
      mentions: [{ id: 'ou_bot', name: 'Bot' }] }) + '\n')
    await vi.waitFor(() => expect(host.host.cell(project.id)).toBeDefined(), { timeout: 6000 })
    const reloaded = host.host.cell(project.id)!
    await vi.waitFor(() => expect(reloaded.store.triggers.get(feishuTriggerId('om_wake'))).toBeTruthy(), { timeout: 6000 })
  }, 30_000)

  it('runs host-side cell command wrappers against real CLIs outside the worker shim directory', async () => {
    const originalPath = process.env.PATH
    try {
      h = await startHostRuntime({ probe: setupProbe })
      const host = h
      const workerBinDir = join(host.directory, 'worker-bin')
      const fakeBin = host.dir('fake-bin')
      const log = join(host.directory, 'fake-cli.log')
      program(join(fakeBin, 'gh'), `echo "gh $*" >> '${log}'\necho '{"login":"real-bot","id":7}'`)
      program(join(fakeBin, 'lark-cli'), `echo "lark-cli $*" >> '${log}'\necho '{"ok":true,"data":{"chats":[],"items":[],"has_more":false}}'`)
      const ghWrapper = program(join(host.directory, 'gh-agent'), `GH_CONFIG_DIR="${join(host.directory, 'gh-config')}" exec gh "$@"`)
      const larkWrapper = program(join(host.directory, 'lark-bot'),
        `export LARKSUITE_CLI_CONFIG_DIR="${join(host.directory, 'lark-config')}"\nexec lark-cli "$@"`)
      // Add the real CLIs after host installation while the worker shim directory stays first on the host PATH.
      const hostPath = (process.env.PATH ?? '').split(delimiter)
      expect(hostPath[0]).toBe(workerBinDir)
      process.env.PATH = [hostPath[0], fakeBin, ...hostPath.slice(1)].join(delimiter)
      const project = host.registry.create({ name: 'Command Wrappers', rootPath: host.dir('command-wrappers'), repository: 'acme/widgets' })
      seedProjectSettings(host, project.id, settings => ({ ...settings, sources: { ...settings.sources,
        github: { enabled: true, config: { repository: 'acme/widgets', cli: ghWrapper } },
        feishu: { enabled: true, config: { cli: larkWrapper, chats: [], directMessages: false } } } }))
      const cell = await host.host.ensureCell(project.id)
      expect(cell.setup.deployment.github.cli).toBe(ghWrapper)
      expect(cell.setup.deployment.feishu?.cli).toBe(larkWrapper)
      expect(cell.setup.commandEnvironment.PATH?.split(delimiter)).not.toContain(workerBinDir)
      expect(await cell.commands.gh(['api', 'user'])).toEqual({ login: 'real-bot', id: 7 })
      expect(await cell.commands.lark(['im', '+chat-list'])).toEqual({ chats: [], items: [], has_more: false })
      const calls = readFileSync(log, 'utf8').trim().split('\n')
      expect(calls).toEqual(expect.arrayContaining([
        expect.stringMatching(/^gh api user$/),
        expect.stringMatching(/^lark-cli im \+chat-list /),
      ]))
    } finally {
      process.env.PATH = originalPath
    }
  }, 30_000)

  it('runs the shared Feishu consumer through a wrapper resolving lark-cli outside the worker shim directory', async () => {
    const originalPath = process.env.PATH
    try {
      h = await startHostRuntime({ probe: setupProbe })
      const host = h
      const workerBinDir = join(host.directory, 'worker-bin')
      const fakeBin = host.dir('fake-bin')
      const runsFile = join(host.directory, 'consumer-runs')
      program(join(fakeBin, 'lark-cli'), `if [ "$1" = event ]; then
  echo 1 >> '${runsFile}'
  echo '[event] ready' >&2
  exec sleep 60
fi
echo '{"ok":true,"data":{"chats":[],"items":[],"has_more":false}}'`)
      const wrapper = program(join(host.directory, 'lark-bot'),
        `export LARKSUITE_CLI_CONFIG_DIR="${join(host.directory, 'lark-config')}"\nexec lark-cli "$@"`)
      // Add the real CLI after host installation while the worker shim directory stays first on the host PATH.
      const hostPath = (process.env.PATH ?? '').split(delimiter)
      expect(hostPath[0]).toBe(workerBinDir)
      process.env.PATH = [hostPath[0], fakeBin, ...hostPath.slice(1)].join(delimiter)
      const larkRuns = () => existsSync(runsFile) ? readFileSync(runsFile, 'utf8').trim().split('\n').filter(Boolean).length : 0
      vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ chats: [], items: [], has_more: false } as never)
      const project = host.registry.create({ name: 'Feishu Wrapper', rootPath: host.dir('feishu-wrapper') })
      mountPlugin(applyFeishu, host)
      seedProjectSettings(host, project.id, settings => ({ ...settings, sources: { ...settings.sources,
        feishu: { enabled: true, config: { cli: wrapper, chats: [{ chatId: 'oc_wrapper', listen: 'mentions' }], directMessages: false } } } }))
      const cell = await host.host.ensureCell(project.id)
      await vi.waitFor(() => expect(larkRuns()).toBe(1), { timeout: 6000 })
      await vi.waitFor(() => expect(cell.health.feishu).toMatchObject({ state: 'ready', detail: 'Listening for bot events' }), { timeout: 6000 })
      expect(cell.health.feishu?.detail).not.toContain('SUPERAGENT_PROJECT_ID')
    } finally {
      process.env.PATH = originalPath
    }
  }, 30_000)

  it('starts one Feishu consumer for a resolved bot shared by two CLI wrappers, routes live events to the owning cell, and stops it after archive', async () => {
    let larkA!: string, larkB!: string, eventsFile!: string, runsFile!: string, pidsFile!: string
    h = await startHostRuntime({ probe: setupProbe, seed: directory => {
      eventsFile = join(directory, 'feishu-events')
      runsFile = join(directory, 'lark-runs')
      pidsFile = join(directory, 'lark-pids')
      writeFileSync(eventsFile, '')
      const body = `if [ "$1" = event ]; then
  echo $$ >> '${pidsFile}'
  echo 1 >> '${runsFile}'
  echo '[event] ready' >&2
  exec tail -n +1 -f '${eventsFile}'
fi
exit 0`
      larkA = program(join(directory, 'lark-a'), body)
      larkB = program(join(directory, 'lark-b'), body)
    } })
    const host = h
    const larkRuns = () => existsSync(runsFile) ? readFileSync(runsFile, 'utf8').trim().split('\n').filter(Boolean).length : 0
    const larkPids = () => existsSync(pidsFile) ? readFileSync(pidsFile, 'utf8').trim().split('\n').filter(Boolean).map(Number) : []
    const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
    const larkCalls: string[] = []
    vi.spyOn(Commands.prototype, 'lark').mockImplementation(async function (this: Commands) {
      larkCalls.push(this.deployment.feishu?.cli ?? '')
      return { chats: [], items: [], has_more: false } as never
    })
    const a = host.registry.create({ name: 'Alpha', rootPath: host.dir('alpha') })
    const b = host.registry.create({ name: 'Beta', rootPath: host.dir('beta') })
    mountPlugin(applyFeishu, host)
    const ca = await host.host.ensureCell(a.id), cb = await host.host.ensureCell(b.id)
    const saveFeishu = (cell: typeof ca, cli: string, chatId: string) => {
      const block = cell.settings.block('source:feishu')
      return cell.settings.save('source:feishu', { enabled: true, config: {
        cli, chats: [{ chatId, listen: 'mentions' }], directMessages: false,
      } }, block.revision, 'panel')
    }
    await saveFeishu(ca, larkA, 'oc_a')
    await saveFeishu(cb, larkB, 'oc_b')
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_a`)).toBe(a.id)
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBe(b.id)
    await vi.waitFor(() => expect(larkRuns()).toBe(1), { timeout: 6000 })
    const fresh = (id: string) => {
      const cell = host.host.cell(id)
      try { return cell?.deployment.feishu?.appId === 'cli_bot' ? cell : undefined } catch { return undefined }
    }
    await vi.waitFor(() => { expect(fresh(a.id)).toBeTruthy(); expect(fresh(b.id)).toBeTruthy() }, { timeout: 6000 })
    const cellA = fresh(a.id)!, cellB = fresh(b.id)!
    await vi.waitFor(() => expect(larkRuns()).toBe(1))
    await vi.waitFor(() => expect(new Set(larkCalls)).toEqual(new Set([larkA, larkB])), { timeout: 6000 })

    const event = (id: string, chatId: string, type: 'group' | 'p2p' = 'group') => JSON.stringify({ message_id: id, chat_id: chatId,
      chat_type: type, sender_id: 'ou_alice', sender_type: 'user', content: 'fix it', create_time: String(Date.now()),
      ...(type === 'group' ? { mentions: [{ id: 'ou_bot', name: 'Bot' }] } : {}) })
    appendFileSync(eventsFile, [event('om_a', 'oc_a'), event('om_b', 'oc_b'), event('om_unknown', 'oc_unknown')].join('\n') + '\n')
    await vi.waitFor(() => expect(cellA.store.triggers.get(feishuTriggerId('om_a'))).toBeTruthy(), { timeout: 6000 })
    await vi.waitFor(() => expect(cellB.store.triggers.get(feishuTriggerId('om_b'))).toBeTruthy(), { timeout: 6000 })
    expect(cellA.store.triggers.get(feishuTriggerId('om_b'))).toBeUndefined()
    expect(cellB.store.triggers.get(feishuTriggerId('om_a'))).toBeUndefined()
    expect(cellA.store.triggers.get(feishuTriggerId('om_unknown'))).toBeUndefined()
    expect(cellB.store.triggers.get(feishuTriggerId('om_unknown'))).toBeUndefined()
    await vi.waitFor(() => expect(cellA.health.feishu).toMatchObject({ state: 'error', detail: expect.stringContaining('oc_unknown') }), { timeout: 6000 })
    // Dropped events report health but must not terminate/restart the shared Feishu consumer.
    await new Promise(resolve => setTimeout(resolve, 1200))
    expect(larkRuns()).toBe(1)
    expect(larkPids()).toHaveLength(1)

    // Paused projects retain their binding and record events without evaluating them.
    await host.host.projectAction(a.id, 'pause')
    appendFileSync(eventsFile, event('om_paused', 'oc_a') + '\n')
    await vi.waitFor(() => expect(cellA.store.triggers.get(feishuTriggerId('om_paused'))).toBeTruthy(), { timeout: 6000 })
    await cellA.idle()
    expect(cellA.store.threads.get('feishu:oc_a:om_paused')?.evaluating).toBeUndefined()

    // Archived projects release their binding and stop receiving events.
    await host.host.projectAction(b.id, 'archive')
    expect(host.host.entryBindings.find('feishu-chat', `${FEISHU_KEY}:oc_b`)).toBeUndefined()
    appendFileSync(eventsFile, event('om_archived', 'oc_b') + '\n')
    await vi.waitFor(() => expect(cellA.health.feishu).toMatchObject({ state: 'error', detail: expect.stringContaining('oc_b') }), { timeout: 6000 })
    expect(projectHasTrigger(host, b.id, feishuTriggerId('om_archived'))).toBe(false)
    host.registry.remove(b.id)
    expect(host.host.entryBindings.list().filter(binding => binding.projectId === b.id)).toEqual([])

    // Removing the last project with this bot stops the shared consumer process.
    await host.host.projectAction(a.id, 'archive')
    expect(host.host.entryBindings.list()).toEqual([])
    await vi.waitFor(() => expect(larkPids().length).toBe(1), { timeout: 6000 })
    await vi.waitFor(() => expect(larkPids().some(alive)).toBe(false), { timeout: 6000 })
    expect(larkRuns()).toBe(1)
  }, 30_000)
})
