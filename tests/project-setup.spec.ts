/** Per-project capability resolution, cell account reloads, and host environment installation tests. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installHostEnvironment, ProjectSetup } from '../src/app/project-setup.ts'
import type { ProjectRecord } from '../src/app/projects.ts'
import { Settings } from '../src/app/settings.ts'
import { SetupError } from '../src/setup.ts'
import { SettingsSchema } from '../src/policy.ts'
import type { Probe } from '../src/deployment.ts'
import { testMachine } from './fixtures/deployment.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const NOW = '2026-01-01T00:00:00.000Z'
const ENV_KEYS = ['PATH', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_ASKPASS', 'GIT_TERMINAL_PROMPT', 'GH_TOKEN', 'GITHUB_TOKEN',
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME', 'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_EMAIL', 'SSH_ASKPASS'] as const

const directories: string[] = []
let host: Host | undefined

afterEach(async () => {
  await host?.stop(); host = undefined
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function tempDir(prefix = 'dsh-setup-'): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  directories.push(directory)
  return directory
}

function program(path: string, body = 'exit 0'): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

function project(rootPath: string, overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return { id: 'local', name: 'Local', rootPath: realpathSync(rootPath), status: 'active', createdAt: NOW, updatedAt: NOW, ...overrides }
}

function snapshotEnv(): Record<string, string | undefined> {
  return Object.fromEntries(ENV_KEYS.map(name => [name, process.env[name]]))
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

const githubProbe = (): Probe => vi.fn(async (argv: string[]) => {
  const command = argv.join(' ')
  if (command.includes('api user')) return '{"login":"bot","id":7}'
  if (command.includes('repos/')) {
    const repository = /repos\/(\S+)/.exec(command)?.[1] ?? 'acme/widgets'
    return JSON.stringify({ name: repository, push: true })
  }
  return ''
})

const feishuAnswers: Record<string, string> = {
  'auth status': JSON.stringify({ appId: 'cli_bot', brand: 'lark', identities: { bot: { status: 'ready' } } }),
  'config strict-mode': 'strict-mode: bot (source: profile)',
  'api GET /open-apis/bot/v3/info --as bot --format ndjson': JSON.stringify({ bot: { open_id: 'ou_bot', app_name: 'Widgets Bot' }, code: 0 }),
}

const githubAndFeishuProbe = (overrides: { feishuStatus?: string } = {}): Probe => vi.fn(async (argv: string[]) => {
  const command = argv.join(' ')
  if (command.includes('api user')) return '{"login":"bot","id":7}'
  if (command.includes('repos/')) {
    const repository = /repos\/(\S+)/.exec(command)?.[1] ?? 'acme/widgets'
    return JSON.stringify({ name: repository, push: true })
  }
  for (const [suffix, answer] of Object.entries(feishuAnswers)) {
    if (command.includes(suffix)) return suffix === 'auth status' && overrides.feishuStatus !== undefined
      ? JSON.stringify({ appId: 'cli_bot', brand: 'lark', identities: { bot: { status: overrides.feishuStatus } } })
      : answer
  }
  return ''
})

describe('ProjectSetup capabilities', () => {
  it('keeps a project without GitHub configured and leaves the global environment untouched', async () => {
    const directory = tempDir()
    const proj = join(directory, 'proj'); mkdirSync(proj)
    const before = snapshotEnv()
    const probe = githubProbe()
    const noGithub = new ProjectSetup({ hostStateDir: directory, project: project(proj), probe })
    const result = await noGithub.run(SettingsSchema.parse({}))
    expect(result.configured).toBe(true)
    expect(result.capabilities.github).toBeUndefined()
    expect(result.capabilities.feishu).toBeUndefined()
    expect(result.capabilities.problems).toEqual([])
    expect(result.problem).toBeUndefined()
    expect(result.feishuProblem).toBeUndefined()
    expect(probe).not.toHaveBeenCalled()
    expect(process.env.PATH).toBe(before.PATH)
    expect(process.env.GIT_CONFIG_GLOBAL).toBe(before.GIT_CONFIG_GLOBAL)
    expect(snapshotEnv()).toEqual(before)

    // Disabling a Source also suppresses its capability and probes.
    const disabled = SettingsSchema.parse({ sources: { github: { enabled: false, config: { cli: '/missing/gh' } } } })
    const skipped = await noGithub.run(disabled)
    expect(skipped.configured).toBe(true)
    expect(skipped.capabilities.github).toBeUndefined()
    expect(skipped.problem).toBeUndefined()
    expect(probe).not.toHaveBeenCalled()
  })

  it('resolves GitHub capabilities with an absolute CLI and the authoritative registry repository', async () => {
    const directory = tempDir()
    const proj = join(directory, 'proj'); mkdirSync(proj)
    const cli = program(join(directory, 'gh-agent'))
    const before = snapshotEnv()
    const probe = githubProbe()
    const setup = new ProjectSetup({
      hostStateDir: directory,
      project: project(proj, { repository: 'acme/project' }),
      repository: 'acme/widgets',
      probe,
    })
    const settings = SettingsSchema.parse({
      sources: { github: { enabled: true, config: { cli, repository: 'ignored/config' } } },
    })
    const result = await setup.run(settings)
    expect(result.configured).toBe(true)
    expect(result.problem).toBeUndefined()
    expect(result.capabilities.github).toEqual({
      cli, login: 'bot', noreply: '7+bot@users.noreply.github.com', repository: 'acme/widgets',
    })
    expect(result.capabilities.problems).toEqual([])
    expect(vi.mocked(probe).mock.calls.map(([argv]) => argv)).toEqual([
      [cli, 'api', 'user'],
      [cli, 'api', 'repos/acme/widgets', '--jq', '{name: .full_name, push: .permissions.push}'],
    ])
    expect(snapshotEnv()).toEqual(before)

    // Without an explicit registry argument the project record repository is authoritative, not the Source config.
    const fallbackProbe = githubProbe()
    const fallback = new ProjectSetup({
      hostStateDir: directory,
      project: project(proj, { repository: 'acme/fallback' }),
      probe: fallbackProbe,
    })
    const fallbackResult = await fallback.run(settings)
    expect(fallbackResult.capabilities.github?.repository).toBe('acme/fallback')
    expect(vi.mocked(fallbackProbe).mock.calls[1]?.[0]?.slice(0, 4)).toEqual([cli, 'api', 'repos/acme/fallback', '--jq'])
  })

  it('resolves a command-name CLI outside the worker shim directory and reports missing CLI or repository', async () => {
    const directory = tempDir()
    const proj = join(directory, 'proj'); mkdirSync(proj)
    const bin = join(directory, 'bin'); mkdirSync(bin)
    const workerBin = join(directory, 'worker-bin'); mkdirSync(workerBin)
    const realCli = program(join(bin, 'gh'))
    program(join(workerBin, 'gh'))
    const original = snapshotEnv()
    try {
      process.env.PATH = [workerBin, bin, original.PATH ?? ''].join(delimiter)
      const probe = githubProbe()
      const setup = new ProjectSetup({ hostStateDir: directory, project: project(proj, { repository: 'acme/widgets' }), probe })
      const result = await setup.run(SettingsSchema.parse({
        sources: { github: { enabled: true, config: { cli: 'gh' } } },
      }))
      expect(result.capabilities.github?.cli).toBe(realCli)
      expect(vi.mocked(probe).mock.calls[0]?.[0]?.[0]).toBe(realCli)
    } finally { restoreEnv(original) }

    const noRepository = await new ProjectSetup({
      hostStateDir: directory, project: project(proj), probe: githubProbe(),
    }).run(SettingsSchema.parse({
      sources: { github: { enabled: true, config: { cli: realCli } } },
    }))
    expect(noRepository.configured).toBe(false)
    expect(noRepository.capabilities.github).toBeUndefined()
    expect(noRepository.problem).toMatchObject({ place: 'github', code: 'repositoryUnset' })
    expect(noRepository.capabilities.problems).toEqual([noRepository.problem])

    const noCli = await new ProjectSetup({
      hostStateDir: directory, project: project(proj, { repository: 'acme/widgets' }), probe: githubProbe(),
    }).run(SettingsSchema.parse({
      sources: { github: { enabled: true, config: {} } },
    }))
    expect(noCli.configured).toBe(false)
    expect(noCli.problem).toMatchObject({ place: 'github', code: 'agentCliUnset' })

    const missingCli = await new ProjectSetup({
      hostStateDir: directory, project: project(proj, { repository: 'acme/widgets' }), probe: githubProbe(),
    }).run(SettingsSchema.parse({
      sources: { github: { enabled: true, config: { cli: join(directory, 'missing-gh') } } },
    }))
    expect(missingCli.configured).toBe(false)
    expect(missingCli.problem).toMatchObject({ place: 'github', code: 'agentCliMissing' })
  })

  it('resolves Feishu independently and records Feishu failures without blocking the project', async () => {
    const directory = tempDir()
    const proj = join(directory, 'proj'); mkdirSync(proj)
    const gh = program(join(directory, 'gh-agent'))
    const lark = program(join(directory, 'lark-bot'))
    const projectRecord = project(proj, { repository: 'acme/widgets' })

    const bothProbe = githubAndFeishuProbe()
    const both = await new ProjectSetup({ hostStateDir: directory, project: projectRecord, probe: bothProbe }).run(SettingsSchema.parse({
      sources: {
        github: { enabled: true, config: { cli: gh } },
        feishu: { enabled: true, config: { cli: lark } },
      },
    }))
    expect(both.configured).toBe(true)
    expect(both.capabilities.github).toMatchObject({ cli: gh, login: 'bot', repository: 'acme/widgets' })
    expect(both.capabilities.feishu).toEqual({ cli: lark, appId: 'cli_bot', brand: 'lark', botId: 'ou_bot', name: 'Widgets Bot' })
    expect(both.capabilities.problems).toEqual([])
    expect(both.feishuProblem).toBeUndefined()

    // Feishu alone is a valid configuration for a project without GitHub.
    const feishuOnly = await new ProjectSetup({ hostStateDir: directory, project: projectRecord, probe: githubAndFeishuProbe() })
      .run(SettingsSchema.parse({ sources: { feishu: { enabled: true, config: { cli: lark } } } }))
    expect(feishuOnly.configured).toBe(true)
    expect(feishuOnly.capabilities.github).toBeUndefined()
    expect(feishuOnly.capabilities.feishu?.botId).toBe('ou_bot')

    // A broken bot records feishuProblem but leaves the project configured.
    const broken = await new ProjectSetup({ hostStateDir: directory, project: projectRecord, probe: githubAndFeishuProbe({ feishuStatus: 'missing' }) })
      .run(SettingsSchema.parse({
        sources: {
          github: { enabled: true, config: { cli: gh } },
          feishu: { enabled: true, config: { cli: lark } },
        },
      }))
    expect(broken.configured).toBe(true)
    expect(broken.problem).toBeUndefined()
    expect(broken.capabilities.github?.login).toBe('bot')
    expect(broken.capabilities.feishu).toBeUndefined()
    expect(broken.feishuProblem).toMatchObject({ place: 'feishu', code: 'feishuBotNotReady' })
    expect(broken.capabilities.problems).toEqual([broken.feishuProblem])

    const failedProbe: Probe = vi.fn(async (argv: string[]) => {
      if (argv.join(' ').includes('auth status')) throw new Error('lark failed')
      return ''
    })
    const unexpected = await new ProjectSetup({ hostStateDir: directory, project: projectRecord, probe: failedProbe })
      .run(SettingsSchema.parse({ sources: { feishu: { enabled: true, config: { cli: lark } } } }))
    expect(unexpected.configured).toBe(true)
    expect(unexpected.feishuProblem).toMatchObject({ place: 'feishu', code: 'feishuCliFailed' })
  })

  it('validates only the changed capability on account changes and reloads the cell', async () => {
    const directory = tempDir()
    const proj = join(directory, 'proj'); mkdirSync(proj)
    const gh = program(join(directory, 'gh-agent'))
    const lark = program(join(directory, 'lark-bot'))
    const reloadCell = vi.fn()
    const probe = githubAndFeishuProbe()
    const setup = new ProjectSetup({
      hostStateDir: directory,
      project: project(proj, { repository: 'acme/project' }),
      repository: 'acme/widgets',
      probe,
      reloadCell,
    })

    const validGithub = SettingsSchema.parse({
      sources: { github: { enabled: true, config: { cli: gh, repository: 'ignored/config' } } },
    })
    await setup.checkAccounts('source:github', validGithub)
    expect(reloadCell).toHaveBeenCalledTimes(1)
    expect(vi.mocked(probe).mock.calls.map(([argv]) => argv.slice(0, 3))).toEqual([
      [gh, 'api', 'user'],
      [gh, 'api', 'repos/acme/widgets'],
    ])

    // Feishu checks ignore a broken GitHub capability and probe only Feishu.
    vi.mocked(probe).mockClear()
    const brokenGithubWithFeishu = SettingsSchema.parse({
      sources: {
        github: { enabled: true, config: { cli: '/missing/gh' } },
        feishu: { enabled: true, config: { cli: lark } },
      },
    })
    await setup.checkAccounts('source:feishu', brokenGithubWithFeishu)
    expect(reloadCell).toHaveBeenCalledTimes(2)
    expect(vi.mocked(probe).mock.calls.every(([argv]) => argv.join(' ').includes(lark))).toBe(true)
    expect(vi.mocked(probe).mock.calls.some(([argv]) => argv.join(' ').includes('/missing/gh'))).toBe(false)

    // GitHub checks ignore a broken Feishu capability.
    vi.mocked(probe).mockClear()
    const brokenFeishuWithGithub = SettingsSchema.parse({
      sources: {
        github: { enabled: true, config: { cli: gh } },
        feishu: { enabled: true, config: { cli: '/missing/lark' } },
      },
    })
    await setup.checkAccounts('source:github', brokenFeishuWithGithub)
    expect(reloadCell).toHaveBeenCalledTimes(3)
    expect(vi.mocked(probe).mock.calls.every(([argv]) => argv.join(' ').includes(gh))).toBe(true)

    // A failing check throws the SetupError and does not reload the cell.
    const failingProbe: Probe = vi.fn(async () => { throw new Error('signed out') })
    const failing = new ProjectSetup({
      hostStateDir: directory,
      project: project(proj, { repository: 'acme/widgets' }),
      probe: failingProbe,
      reloadCell,
    })
    const error = await failing.checkAccounts('source:github', validGithub).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(SetupError)
    expect((error as SetupError).problem).toMatchObject({ place: 'github', code: 'agentCliSignedOut' })
    expect(reloadCell).toHaveBeenCalledTimes(3)
  })

  it('keeps two ProjectSetup instances with different CLIs independent without touching the global environment', async () => {
    const directory = tempDir()
    const projA = join(directory, 'proj-a'); mkdirSync(projA)
    const projB = join(directory, 'proj-b'); mkdirSync(projB)
    const cliA = program(join(directory, 'gh-a'))
    const cliB = program(join(directory, 'gh-b'))
    const before = snapshotEnv()
    const seen: string[][] = []
    const probe = vi.fn(async (argv: string[]) => {
      seen.push(argv)
      const command = argv.join(' ')
      if (command.includes('api user')) return '{"login":"bot","id":7}'
      if (command.includes('repos/')) {
        const repository = /repos\/(\S+)/.exec(command)?.[1] ?? 'acme/widgets'
        return JSON.stringify({ name: repository, push: true })
      }
      return ''
    })
    const a = new ProjectSetup({ hostStateDir: directory, project: project(projA, { repository: 'acme/a' }), probe })
    const b = new ProjectSetup({ hostStateDir: directory, project: project(projB, { repository: 'acme/b' }), probe })
    const settings = (cli: string) => SettingsSchema.parse({ sources: { github: { enabled: true, config: { cli } } } })
    const [resultA, resultB] = await Promise.all([a.run(settings(cliA)), b.run(settings(cliB))])
    expect(resultA.capabilities.github).toMatchObject({ cli: cliA, repository: 'acme/a' })
    expect(resultB.capabilities.github).toMatchObject({ cli: cliB, repository: 'acme/b' })
    expect(seen.filter(argv => argv.includes(cliA)).length).toBeGreaterThan(0)
    expect(seen.filter(argv => argv.includes(cliB)).length).toBeGreaterThan(0)
    expect(seen.some(argv => argv.includes(cliA) && argv.includes(cliB))).toBe(false)
    expect(snapshotEnv()).toEqual(before)
    // ProjectSetup never writes per-project or host environment files.
    expect(existsSync(join(directory, 'worker-bin'))).toBe(false)
    expect(existsSync(join(directory, 'worker-gitconfig'))).toBe(false)
    expect(existsSync(join(directory, 'projects'))).toBe(false)
  })
})

describe('installHostEnvironment', () => {
  it('installs the host dispatcher, applies the host environment once, and restores it exactly', async () => {
    const directory = tempDir()
    const original = snapshotEnv()
    try {
      process.env.GIT_CONFIG_GLOBAL = '/tmp/operator-gitconfig'
      delete process.env.GIT_CONFIG_NOSYSTEM
      delete process.env.GH_TOKEN
      delete process.env.GITHUB_TOKEN
      process.env.GIT_ASKPASS = '/tmp/askpass'
      const baseline = snapshotEnv()
      const { restore, paths } = await installHostEnvironment({ hostStateDir: directory, machine: testMachine({ stateDir: directory }) })
      expect(paths.workerBinDir).toBe(join(directory, 'worker-bin'))
      expect(paths.gitConfigPath).toBe(join(directory, 'worker-gitconfig'))
      for (const name of ['dispatch.mjs', 'gh', 'lark-cli']) {
        const file = join(paths.workerBinDir, name)
        expect(existsSync(file), name).toBe(true)
        expect(statSync(file).mode & 0o777, name).toBe(0o755)
      }
      expect(existsSync(paths.gitConfigPath)).toBe(true)
      expect(statSync(paths.gitConfigPath).mode & 0o777).toBe(0o600)
      expect(process.env.PATH).toBe([paths.workerBinDir, baseline.PATH].join(delimiter))
      expect(process.env.GIT_CONFIG_GLOBAL).toBe(paths.gitConfigPath)
      expect(process.env.GIT_CONFIG_NOSYSTEM).toBe('1')
      expect(process.env.GIT_ASKPASS).toBe('')
      expect(process.env.SSH_ASKPASS).toBeUndefined()
      expect(process.env.GIT_TERMINAL_PROMPT).toBe('0')
      expect(process.env.GH_TOKEN).toBeUndefined()
      expect(process.env.GITHUB_TOKEN).toBeUndefined()
      expect(process.env.GIT_DIR).toBeUndefined()
      expect(process.env.GIT_CONFIG_PARAMETERS).toBeUndefined()
      restore()
      expect(snapshotEnv()).toEqual(baseline)
      expect(process.env.PATH).toBe(baseline.PATH)
      expect(process.env.GIT_CONFIG_GLOBAL).toBe('/tmp/operator-gitconfig')
      expect('GIT_CONFIG_NOSYSTEM' in process.env).toBe(false)
      expect('GH_TOKEN' in process.env).toBe(false)
      expect(process.env.GIT_ASKPASS).toBe('/tmp/askpass')
    } finally { restoreEnv(original) }
  })
})

describe('Settings cell reloads', () => {
  it('calls reloadCell instead of setup.restart on a setup-read account change, keeping legacy restart without it', async () => {
    host = await startRuntime()
    const { store, sources, sessions } = host.runtime
    const reloadCell = vi.fn()
    const cellRestart = vi.fn()
    const cell = new Settings({
      store, sources, engine: { policyChanged: vi.fn() }, health: { claim: vi.fn(() => ({ set: vi.fn() })) } as never,
      context: host.ctx, lifetime: host.runtime.lifetime, sessions, sourceHost: host.runtime,
      setup: { configured: () => true, checkAccounts: vi.fn(async () => {}), blockCommands: vi.fn(async () => {}), restart: cellRestart },
      reloadCell, requestPass: vi.fn(),
    })
    const block = cell.block('source:github')
    const value = block.value as { enabled: boolean; config: Record<string, unknown> }
    const result = await cell.save('source:github', { ...value, config: { ...value.config, cli: '/opt/other-gh' } }, block.revision, 'panel')
    expect(result.restarting).toBe(true)
    expect(reloadCell).toHaveBeenCalledTimes(1)
    expect(cellRestart).not.toHaveBeenCalled()

    const restart = vi.fn()
    const checkAccounts = vi.fn(async () => {})
    const legacy = new Settings({
      store, sources, engine: { policyChanged: vi.fn() }, health: { claim: vi.fn(() => ({ set: vi.fn() })) } as never,
      context: host.ctx, lifetime: host.runtime.lifetime, sessions, sourceHost: host.runtime,
      setup: { configured: () => true, checkAccounts, blockCommands: vi.fn(async () => {}), restart },
      requestPass: vi.fn(),
    })
    const next = legacy.block('source:github')
    const nextValue = next.value as { enabled: boolean; config: Record<string, unknown> }
    await legacy.save('source:github', { ...nextValue, config: { ...nextValue.config, cli: '/opt/legacy-gh' } }, next.revision, 'panel')
    expect(checkAccounts).toHaveBeenCalledWith('source:github', expect.anything())
    expect(restart).toHaveBeenCalledTimes(1)
  })
})
