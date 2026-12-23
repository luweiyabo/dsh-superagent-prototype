import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectEnvironmentStore, writeHostDispatcher } from '../src/app/project-env.ts'
import { gitEnv } from './fixtures/git.ts'

// Git and shell subprocesses can exceed the 5s default timeout when the test suite runs in parallel.
vi.setConfig({ testTimeout: 30_000 })

let host: string
let projA: string
let projB: string
let cliA: string
let cliB: string
let rootA: string
let rootB: string
let execRootA: string
let execRootB: string
let store: ProjectEnvironmentStore

const executable = (path: string, body: string): string => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

const runShim = (binDir: string, cmd: string, args: string[], cwd: string, projectId?: string): string => {
  const env: NodeJS.ProcessEnv = { ...gitEnv() }
  if (projectId !== undefined) env.SUPERAGENT_PROJECT_ID = projectId
  else delete env.SUPERAGENT_PROJECT_ID
  return execFileSync(join(binDir, cmd), args, { cwd, encoding: 'utf8', env })
}

const mode = (path: string): number => statSync(path).mode & 0o777

async function writeAB(): Promise<void> {
  await store.write({
    projectId: 'a', rootPath: rootA, executionRoot: execRootA,
    githubCli: cliA, githubLogin: 'a-bot', blockedCommands: ['rm'],
    gitConfigPath: join(host, 'projects/a/gitconfig'), workerBinDir: join(host, 'worker-bin'),
  })
  await store.write({
    projectId: 'b', rootPath: rootB, executionRoot: execRootB,
    githubCli: cliB, githubLogin: 'b-bot', blockedCommands: [],
    gitConfigPath: join(host, 'projects/b/gitconfig'), workerBinDir: join(host, 'worker-bin'),
  })
}

beforeEach(() => {
  host = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-env-')))
  projA = join(host, 'proj-a'); projB = join(host, 'proj-b')
  mkdirSync(projA); mkdirSync(projB)
  cliA = executable(join(host, 'gh-a'), 'echo A "$@"')
  cliB = executable(join(host, 'gh-b'), 'echo B "$@"')
  store = new ProjectEnvironmentStore({ hostStateDir: host })
  rootA = realpathSync(projA); rootB = realpathSync(projB)
  execRootA = join(host, 'projects/a/work'); execRootB = join(host, 'projects/b/work')
})

afterEach(() => { rmSync(host, { recursive: true, force: true }) })

describe('project environment dispatcher', () => {
  it('routes project CLIs by identity and canonical cwd, and fails closed on mismatches', async () => {
    await writeAB()
    const paths = await writeHostDispatcher({ hostStateDir: host })

    expect(runShim(paths.workerBinDir, 'gh', ['api', 'user'], rootA, 'a')).toContain('A api user')
    expect(runShim(paths.workerBinDir, 'gh', ['api', 'user'], rootB, 'b')).toContain('B api user')
    expect(() => runShim(paths.workerBinDir, 'gh', ['api', 'user'], rootB, 'a')).toThrow()
    expect(() => runShim(paths.workerBinDir, 'gh', ['api', 'user'], rootA)).toThrow()
    expect(() => runShim(paths.workerBinDir, 'gh', ['api', 'user'], tmpdir(), 'a')).toThrow()

    // A blocked command fails in project A without touching the file.
    const keep = join(rootA, 'keep.txt')
    writeFileSync(keep, 'keep')
    expect(() => runShim(paths.workerBinDir, 'rm', ['keep.txt'], rootA, 'a')).toThrow()
    expect(existsSync(keep)).toBe(true)

    // The same shim delegates to the real command where it is not blocked.
    const removeMe = join(rootB, 'x')
    writeFileSync(removeMe, 'x')
    expect(runShim(paths.workerBinDir, 'rm', ['x'], rootB, 'b')).toBe('')
    expect(existsSync(removeMe)).toBe(false)

    // Overlapping roots are rejected without changing the existing project.
    await expect(store.write({ projectId: 'b', rootPath: join(rootA, 'nested'), executionRoot: execRootB }))
      .rejects.toThrow('overlap')
    await expect(store.write({ projectId: 'b', rootPath: rootB, executionRoot: join(execRootA, 'nested') }))
      .rejects.toThrow('overlap')
    expect(store.resolveByCwd(rootB)?.projectId).toBe('b')
    expect(existsSync(join(rootA, 'nested'))).toBe(false)
  })

  it('defaults omitted environment fields and writes private state and executable shims', async () => {
    await store.write({ projectId: 'c', executionRoot: join(host, 'projects/c/work') })
    const [entry] = store.list()
    expect(entry).toEqual({
      projectId: 'c',
      executionRoot: join(host, 'projects/c/work'),
      blockedCommands: [],
      gitConfigPath: join(host, 'projects/c/gitconfig'),
      workerBinDir: join(host, 'worker-bin'),
    })
    const paths = await writeHostDispatcher({ hostStateDir: host })

    expect(mode(join(host, 'projects/c/env.json'))).toBe(0o600)
    expect(mode(join(host, 'projects/c/gitconfig'))).toBe(0o600)
    expect(mode(join(host, 'dispatch-index.json'))).toBe(0o600)
    expect(mode(paths.gitConfigPath)).toBe(0o600)
    expect(mode(join(host, 'projects/c'))).toBe(0o700)
    expect(mode(join(host, 'projects'))).toBe(0o700)
    expect(mode(paths.workerBinDir)).toBe(0o700)
    for (const name of ['dispatch.mjs', 'gh', 'lark-cli']) {
      expect(mode(join(paths.workerBinDir, name)), name).toBe(0o755)
    }
    const index = JSON.parse(readFileSync(join(host, 'dispatch-index.json'), 'utf8')) as {
      version: number
      projects: Array<Record<string, string>>
    }
    expect(index).toMatchObject({
      version: 1,
      projects: [{
        projectId: 'c',
        executionRoot: join(host, 'projects/c/work'),
        managedCheckout: join(host, 'projects/c/repo'),
      }],
    })
    // A project without a GitHub CLI fails closed instead of borrowing another project's CLI.
    expect(() => runShim(paths.workerBinDir, 'gh', ['api', 'user'], join(host, 'projects/c/work'), 'c')).toThrow()
    expect(() => runShim(paths.workerBinDir, 'lark-cli', ['im'], join(host, 'projects/c/work'), 'c')).toThrow()
  })

  it('routes git configuration and credential helpers through includeIf by project', async () => {
    await writeAB()
    const larkB = executable(join(host, 'lark-b'), 'echo L "$@"')
    await store.write({
      projectId: 'b', rootPath: rootB, executionRoot: execRootB,
      githubCli: cliB, githubLogin: 'b-bot', feishuCli: larkB, blockedCommands: [],
      gitConfigPath: join(host, 'projects/b/gitconfig'), workerBinDir: join(host, 'worker-bin'),
    })
    const paths = await writeHostDispatcher({ hostStateDir: host })
    const gitConfig = readFileSync(paths.gitConfigPath, 'utf8')
    expect(gitConfig).toContain('useConfigOnly = true')
    expect(gitConfig).toContain(`includeIf "gitdir:${rootA}/"`)
    expect(gitConfig).toContain(`includeIf "gitdir:${execRootA}/"`)
    expect(gitConfig).toContain(`includeIf "gitdir:${join(host, 'projects/a/repo')}/"`)
    expect(gitConfig).toContain(`includeIf "gitdir:${rootB}/"`)
    expect(gitConfig).toContain(`includeIf "gitdir:${execRootB}/"`)
    const fragmentA = readFileSync(join(host, 'projects/a/gitconfig'), 'utf8')
    expect(fragmentA).toContain('insteadOf = git@github.com:')
    expect(fragmentA).toContain('git-lfs filter-process')

    execFileSync('git', ['init', '-q', rootA], { env: gitEnv() })
    execFileSync('git', ['init', '-q', rootB], { env: gitEnv() })
    const helper = (root: string): string => execFileSync('git', ['-C', root, 'config', '--file', paths.gitConfigPath, '--includes', '--get', 'credential.https://github.com.helper'], {
      encoding: 'utf8', env: gitEnv(),
    }).trim()
    expect(helper(rootA)).toContain(cliA)
    expect(helper(rootB)).toContain(cliB)

    expect(runShim(paths.workerBinDir, 'lark-cli', ['im', '+chat-list'], rootB, 'b')).toContain('L im +chat-list')
    expect(() => runShim(paths.workerBinDir, 'lark-cli', ['im'], rootA, 'a')).toThrow()

    // A linked worktree under the execution root maps back to the project for config and credentials.
    execFileSync('git', ['-C', rootA, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-q', '-m', 'init'], { env: gitEnv() })
    const worktree = join(execRootA, 'wt')
    execFileSync('git', ['-C', rootA, 'worktree', 'add', '-q', worktree, '-b', 'wt'], { env: gitEnv() })
    expect(store.resolveByCwd(worktree)?.projectId).toBe('a')
    expect(store.resolveByCwd(join(worktree, 'src'))?.projectId).toBe('a')
    expect(helper(worktree)).toContain(cliA)

    const dispatch = join(paths.workerBinDir, 'dispatch.mjs')
    const credential = (cwd: string, projectId: string | undefined, cli: string, ...extra: string[]): string => {
      const env: NodeJS.ProcessEnv = { ...gitEnv() }
      if (projectId !== undefined) env.SUPERAGENT_PROJECT_ID = projectId
      else delete env.SUPERAGENT_PROJECT_ID
      return execFileSync(process.execPath, [dispatch, 'credential', 'a', cli, ...extra], { cwd, encoding: 'utf8', env })
    }
    expect(credential(worktree, 'a', cliA)).toContain('A auth git-credential')
    expect(() => credential(worktree, 'b', cliA)).toThrow()
    expect(() => credential(worktree, 'a', cliB)).toThrow()
    expect(() => credential(worktree, undefined, cliA)).toThrow()
    expect(() => credential(rootB, 'a', cliA)).toThrow()
  })

  it('rejects a linked worktree whose git common directory belongs to another project', async () => {
    await writeAB()
    const paths = await writeHostDispatcher({ hostStateDir: host })
    const safeGit = gitEnv({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' })
    execFileSync('git', ['init', '-q', rootB], { env: safeGit })
    execFileSync('git', ['-C', rootB, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-q', '-m', 'init'], { env: safeGit })
    const worktree = join(execRootA, 'cross-worktree')
    execFileSync('git', ['-C', rootB, 'worktree', 'add', '-q', worktree, '-b', 'cross-wt'], { env: safeGit })
    // The worktree path and top-level belong to project A, but its gitdir/common-dir live under project B.
    expect(store.resolveByCwd(worktree)?.projectId).toBe('a')
    const dispatch = join(paths.workerBinDir, 'dispatch.mjs')
    expect(() => execFileSync(process.execPath, [dispatch, 'credential', 'a', cliA],
      { cwd: worktree, encoding: 'utf8', env: gitEnv({ SUPERAGENT_PROJECT_ID: 'a' }), stdio: ['ignore', 'pipe', 'pipe'] }))
      .toThrow(/Repository path does not belong to project a/)
  })

  it('serves real git credential fills only for the matching project identity', async () => {
    const projC = join(host, 'proj-c'); mkdirSync(projC)
    const rootC = realpathSync(projC)
    const credCli = executable(join(host, 'gh-cred'),
      'if [ "$1" = auth ] && [ "$2" = git-credential ] && [ "$3" = get ]; then\n  cat >/dev/null\n  printf "username=bot\\npassword=token\\n"\nfi')
    await store.write({
      projectId: 'c', rootPath: rootC, executionRoot: join(host, 'projects/c/work'),
      githubCli: credCli, githubLogin: 'c-bot',
      gitConfigPath: join(host, 'projects/c/gitconfig'), workerBinDir: join(host, 'worker-bin'),
    })
    const paths = await writeHostDispatcher({ hostStateDir: host })
    execFileSync('git', ['init', '-q', rootC], { env: gitEnv() })
    const fill = (projectId?: string): string => {
      const env: NodeJS.ProcessEnv = {
        ...gitEnv(),
        GIT_CONFIG_GLOBAL: paths.gitConfigPath, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      }
      if (projectId !== undefined) env.SUPERAGENT_PROJECT_ID = projectId
      else delete env.SUPERAGENT_PROJECT_ID
      return execFileSync('git', ['-C', rootC, 'credential', 'fill'], {
        input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8', env,
      })
    }
    expect(fill('c')).toContain('username=bot')
    expect(fill('c')).toContain('password=token')
    expect(() => fill('b')).toThrow()
    expect(() => fill()).toThrow()
  })

  it('resolves root, executionRoot, managed checkout and sibling paths by path components', async () => {
    await writeAB()
    const sibling = join(host, 'proj-a-other')
    mkdirSync(sibling)
    await store.write({ projectId: 's', rootPath: sibling, executionRoot: join(host, 'projects/s/work') })
    const managed = join(host, 'checkouts/c')
    await store.write({ projectId: 'c', executionRoot: join(host, 'projects/c/work'), managedCheckout: managed })

    expect(store.resolveByCwd(rootA)?.projectId).toBe('a')
    expect(store.resolveByCwd(join(rootA, 'new', 'deep'))?.projectId).toBe('a')
    expect(store.resolveByCwd(execRootA)?.projectId).toBe('a')
    expect(store.resolveByCwd(join(execRootA, 'ticket-1'))?.projectId).toBe('a')
    expect(store.resolveByCwd(join(host, 'projects/a/repo'))?.projectId).toBe('a')
    expect(store.resolveByCwd(join(host, 'projects/a/repo/src'))?.projectId).toBe('a')
    expect(store.resolveByCwd(join(managed, 'src'))?.projectId).toBe('c')
    expect(store.resolveByCwd(sibling)?.projectId).toBe('s')
    expect(store.resolveByCwd(rootA, 'a')?.projectId).toBe('a')
    expect(store.resolveByCwd(rootA, 'b')).toBeUndefined()
    expect(store.resolveByCwd(join(rootA, '..', 'proj-a-other', 'file'))?.projectId).toBe('s')

    const paths = await writeHostDispatcher({ hostStateDir: host })
    const gitConfig = readFileSync(paths.gitConfigPath, 'utf8')
    expect(gitConfig).toContain(`includeIf "gitdir:${sibling}/"`)
    expect(gitConfig).toContain(`includeIf "gitdir:${managed}/"`)
  })

  it('removes every trace of a project so its cwd and shims fail closed', async () => {
    await writeAB()
    const paths = await writeHostDispatcher({ hostStateDir: host })
    expect(runShim(paths.workerBinDir, 'gh', ['api', 'user'], rootA, 'a')).toContain('A api user')
    expect(existsSync(join(paths.workerBinDir, 'rm'))).toBe(true)

    await store.remove('a')
    expect(store.list().map(entry => entry.projectId)).toEqual(['b'])
    expect(store.resolveByCwd(rootA)).toBeUndefined()
    expect(store.resolveByCwd(rootA, 'a')).toBeUndefined()
    expect(existsSync(join(host, 'projects/a/env.json'))).toBe(false)
    expect(existsSync(join(host, 'projects/a/gitconfig'))).toBe(false)
    expect(readFileSync(join(host, 'dispatch-index.json'), 'utf8')).not.toContain('"a"')
    expect(readFileSync(paths.gitConfigPath, 'utf8')).not.toContain(`includeIf "gitdir:${rootA}/"`)
    expect(existsSync(join(paths.workerBinDir, 'rm'))).toBe(false)
    expect(() => runShim(paths.workerBinDir, 'gh', ['api', 'user'], rootA, 'a')).toThrow()
    expect(runShim(paths.workerBinDir, 'gh', ['api', 'user'], rootB, 'b')).toContain('B api user')
  })

  it('checks blocked commands at runtime across the union of shims and refuses foreign files', async () => {
    await store.write({
      projectId: 'a', rootPath: rootA, executionRoot: execRootA,
      githubCli: cliA, blockedCommands: ['rm', 'true'],
      gitConfigPath: join(host, 'projects/a/gitconfig'), workerBinDir: join(host, 'worker-bin'),
    })
    await store.write({
      projectId: 'b', rootPath: rootB, executionRoot: execRootB,
      githubCli: cliB, blockedCommands: ['true'],
      gitConfigPath: join(host, 'projects/b/gitconfig'), workerBinDir: join(host, 'worker-bin'),
    })
    const paths = await writeHostDispatcher({ hostStateDir: host })
    expect(() => runShim(paths.workerBinDir, 'true', [], rootA, 'a')).toThrow()
    expect(() => runShim(paths.workerBinDir, 'true', [], rootB, 'b')).toThrow()
    expect(existsSync(join(paths.workerBinDir, 'rm'))).toBe(true)
    expect(existsSync(join(paths.workerBinDir, 'true'))).toBe(true)

    // Once no project blocks `true`, the shim is removed and `rm` is allowed for project B.
    await store.write({
      projectId: 'a', rootPath: rootA, executionRoot: execRootA,
      githubCli: cliA, blockedCommands: ['rm'],
      gitConfigPath: join(host, 'projects/a/gitconfig'), workerBinDir: join(host, 'worker-bin'),
    })
    await store.write({
      projectId: 'b', rootPath: rootB, executionRoot: execRootB,
      githubCli: cliB, blockedCommands: [],
      gitConfigPath: join(host, 'projects/b/gitconfig'), workerBinDir: join(host, 'worker-bin'),
    })
    await writeHostDispatcher({ hostStateDir: host })
    expect(existsSync(join(paths.workerBinDir, 'true'))).toBe(false)
    const removeMe = join(rootB, 'remove-me')
    writeFileSync(removeMe, 'x')
    expect(runShim(paths.workerBinDir, 'rm', ['remove-me'], rootB, 'b')).toBe('')
    expect(existsSync(removeMe)).toBe(false)

    writeFileSync(join(paths.workerBinDir, 'foreign'), 'not ours\n')
    await expect(writeHostDispatcher({ hostStateDir: host })).rejects.toThrow('not written by dsh-superagent')
    rmSync(join(paths.workerBinDir, 'foreign'), { force: true })

    await expect(store.write({
      projectId: 'a', rootPath: rootA, executionRoot: execRootA,
      blockedCommands: ['dispatch.mjs'],
    })).rejects.toThrow('Reserved blocked command')
  })

  it('serializes concurrent writes so overlapping roots reject one and non-overlapping entries survive', async () => {
    await Promise.all([
      store.write({ projectId: 'a', rootPath: rootA, executionRoot: execRootA, githubCli: cliA, gitConfigPath: join(host, 'projects/a/gitconfig'), workerBinDir: join(host, 'worker-bin') }),
      store.write({ projectId: 'b', rootPath: rootB, executionRoot: execRootB, githubCli: cliB, gitConfigPath: join(host, 'projects/b/gitconfig'), workerBinDir: join(host, 'worker-bin') }),
    ])
    expect(store.list().map(entry => entry.projectId).sort()).toEqual(['a', 'b'])
    expect(store.resolveByCwd(rootA)?.projectId).toBe('a')
    expect(store.resolveByCwd(rootB)?.projectId).toBe('b')

    mkdirSync(join(host, 'contested'))
    const results = await Promise.allSettled([
      store.write({ projectId: 'x', rootPath: join(host, 'contested'), executionRoot: join(host, 'projects/x/work') }),
      store.write({ projectId: 'y', rootPath: join(host, 'contested', 'nested'), executionRoot: join(host, 'projects/y/work') }),
    ])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    expect(rejected).toHaveLength(1)
    expect(String(rejected[0]!.reason)).toContain('overlap')
    const ids = store.list().map(entry => entry.projectId)
    expect(ids).toEqual(expect.arrayContaining(['a', 'b']))
    expect(ids.filter(id => id === 'x' || id === 'y')).toHaveLength(1)
  })

  it('serializes concurrent writeHostDispatcher calls without foreign-file or temp-file races', async () => {
    await writeAB()
    const results = await Promise.all(Array.from({ length: 8 }, () => writeHostDispatcher({ hostStateDir: host })))
    expect(results).toHaveLength(8)
    expect(store.list().map(entry => entry.projectId).sort()).toEqual(['a', 'b'])
    expect(mode(join(host, 'dispatch-index.json'))).toBe(0o600)
    expect(runShim(results[0]!.workerBinDir, 'gh', ['api', 'user'], rootA, 'a')).toContain('A api user')
    expect(readdirSync(results[0]!.workerBinDir).sort()).toEqual(['dispatch.mjs', 'gh', 'lark-cli', 'rm'])
    expect(existsSync(join(host, '.project-env.lock'))).toBe(false)
  })
})
