/**
 * Per-project execution environments: the on-disk environment records, canonical dispatch index, per-project
 * gitconfig fragments, host command dispatcher shims and git credential routing.
 */
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { chmod, mkdir, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { lock } from 'proper-lockfile'
import {
  MARKER, WORKER_COMMANDS, gitQuote, shellQuote, workerBin, workerGitConfig, writeOwnedFile, writtenBySuperagent,
} from '../infra/environment.ts'
import { SetupError } from '../setup.ts'

/** One project's resolved execution environment, stored at `<hostStateDir>/projects/<id>/env.json`. */
export interface ProjectEnvironment {
  projectId: string
  rootPath?: string
  executionRoot: string
  githubCli?: string
  githubLogin?: string
  feishuCli?: string
  blockedCommands: string[]
  gitConfigPath: string
  workerBinDir: string
  managedCheckout?: string
}

/** Input accepted by `ProjectEnvironmentStore.write`; state paths, blocked commands and CLIs default when omitted. */
export interface ProjectEnvironmentInput {
  projectId: string
  rootPath?: string
  executionRoot: string
  githubCli?: string
  githubLogin?: string
  feishuCli?: string
  blockedCommands?: string[]
  gitConfigPath?: string
  workerBinDir?: string
  managedCheckout?: string
}

/** Paths of the host-wide worker command dispatcher and git configuration. */
export interface HostDispatcherPaths {
  workerBinDir: string
  gitConfigPath: string
}

interface DispatchIndexEntry {
  projectId: string
  rootPath?: string
  executionRoot: string
  managedCheckout: string
}

interface DispatchIndexFile {
  version: 1
  projects: DispatchIndexEntry[]
}

const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const COMMAND_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/
const INDEX_FILENAME = 'dispatch-index.json'
const LOCK_FILENAME = '.project-env.lock'
const RESERVED_SHIM_NAMES: ReadonlySet<string> = new Set(['dispatch.mjs'])

function validateProjectId(id: string): void {
  if (typeof id !== 'string' || !PROJECT_ID_PATTERN.test(id)) throw new Error(`Invalid project id: ${String(id)}`)
}

function validateOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${field} must be a non-empty string`)
  return value
}

function validateBlockedCommands(commands: readonly string[]): string[] {
  if (!Array.isArray(commands)) throw new Error('blockedCommands must be an array')
  const unique = new Set<string>()
  for (const command of commands) {
    if (typeof command !== 'string' || !COMMAND_PATTERN.test(command)) {
      throw new Error(`Invalid blocked command: ${String(command)}`)
    }
    if (RESERVED_SHIM_NAMES.has(command)) throw new Error(`Reserved blocked command: ${command}`)
    unique.add(command)
  }
  return [...unique]
}

/** Canonicalizes the existing ancestor of a path and appends any missing tail components. */
function canonicalLoose(path: string): string {
  const absolute = resolve(path)
  if (existsSync(absolute)) {
    try { return realpathSync(absolute) } catch { /* Fall through to ancestor resolution. */ }
  }
  const tail: string[] = []
  let current = absolute
  while (true) {
    const parent = dirname(current)
    if (parent === current) return absolute
    tail.unshift(basename(current))
    current = parent
    if (existsSync(current)) {
      let base: string
      try { base = realpathSync(current) } catch { base = current }
      return resolve(base, ...tail)
    }
  }
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function isSameOrWithin(root: string, candidate: string): boolean {
  return root === candidate || isWithin(root, candidate)
}

/** Rejects candidate project paths that overlap or nest inside another stored project's root, execution root, or managed checkout. */
function assertPathsDisjoint(host: string, projectId: string, paths: { rootPath?: string; executionRoot: string; managedCheckout: string }): void {
  const index = readIndexFile(host)
  const candidates = [paths.rootPath, paths.executionRoot, paths.managedCheckout].filter((path): path is string => path !== undefined)
  for (const other of index.projects) {
    if (other.projectId === projectId) continue
    const others = [other.rootPath, other.executionRoot, other.managedCheckout]
      .filter((path): path is string => typeof path === 'string' && path.length > 0)
    for (const candidate of candidates) {
      for (const existing of others) {
        if (isSameOrWithin(existing, candidate) || isSameOrWithin(candidate, existing)) {
          throw new Error(`Project ${projectId} path ${candidate} overlaps project ${other.projectId} path ${existing}`)
        }
      }
    }
  }
}

function indexPath(hostStateDir: string): string {
  return join(hostStateDir, INDEX_FILENAME)
}

function readIndexFile(hostStateDir: string): DispatchIndexFile {
  const file = indexPath(hostStateDir)
  if (!existsSync(file)) return { version: 1, projects: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`Invalid dispatch index at ${file}`, { cause: error })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Invalid dispatch index at ${file}`)
  const candidate = parsed as { version?: unknown; projects?: unknown }
  if (candidate.version !== 1 || !Array.isArray(candidate.projects)) throw new Error(`Invalid dispatch index at ${file}`)
  const projects: DispatchIndexEntry[] = []
  for (const item of candidate.projects) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`Invalid dispatch index entry at ${file}`)
    const entry = item as Record<string, unknown>
    if (typeof entry.projectId !== 'string' || typeof entry.executionRoot !== 'string' || typeof entry.managedCheckout !== 'string') {
      throw new Error(`Invalid dispatch index entry at ${file}`)
    }
    if (entry.rootPath !== undefined && typeof entry.rootPath !== 'string') {
      throw new Error(`Invalid dispatch index entry at ${file}`)
    }
    const normalized: DispatchIndexEntry = {
      projectId: entry.projectId,
      executionRoot: entry.executionRoot,
      managedCheckout: entry.managedCheckout,
    }
    if (entry.rootPath !== undefined) normalized.rootPath = entry.rootPath
    projects.push(normalized)
  }
  return { version: 1, projects }
}

function parseEnvironment(raw: unknown, path: string, expectedId: string): ProjectEnvironment {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Invalid project environment at ${path}`)
  const record = raw as Record<string, unknown>
  const required = (field: string): string => {
    const value = record[field]
    if (typeof value !== 'string' || value.length === 0) throw new Error(`Invalid project environment at ${path}: ${field}`)
    return value
  }
  const optional = (field: string): string | undefined => {
    const value = record[field]
    if (value === undefined) return undefined
    if (typeof value !== 'string') throw new Error(`Invalid project environment at ${path}: ${field}`)
    return value
  }
  const projectId = required('projectId')
  if (projectId !== expectedId) throw new Error(`Project environment at ${path} belongs to ${projectId}, not ${expectedId}`)
  if (!Array.isArray(record.blockedCommands) || record.blockedCommands.some(command => typeof command !== 'string')) {
    throw new Error(`Invalid project environment at ${path}: blockedCommands`)
  }
  const environment: ProjectEnvironment = {
    projectId,
    executionRoot: required('executionRoot'),
    blockedCommands: [...(record.blockedCommands as string[])],
    gitConfigPath: required('gitConfigPath'),
    workerBinDir: required('workerBinDir'),
  }
  const rootPath = optional('rootPath'); if (rootPath !== undefined) environment.rootPath = rootPath
  const githubCli = optional('githubCli'); if (githubCli !== undefined) environment.githubCli = githubCli
  const githubLogin = optional('githubLogin'); if (githubLogin !== undefined) environment.githubLogin = githubLogin
  const feishuCli = optional('feishuCli'); if (feishuCli !== undefined) environment.feishuCli = feishuCli
  const managedCheckout = optional('managedCheckout'); if (managedCheckout !== undefined) environment.managedCheckout = managedCheckout
  return environment
}

function readEnvironmentFile(hostStateDir: string, projectId: string): ProjectEnvironment | undefined {
  const file = join(hostStateDir, 'projects', projectId, 'env.json')
  if (!existsSync(file)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`Invalid project environment at ${file}`, { cause: error })
  }
  return parseEnvironment(parsed, file, projectId)
}

function readIndexWithEnvironments(hostStateDir: string): Array<{ entry: DispatchIndexEntry; environment: ProjectEnvironment }> {
  const index = readIndexFile(hostStateDir)
  const result: Array<{ entry: DispatchIndexEntry; environment: ProjectEnvironment }> = []
  for (const entry of index.projects) {
    try {
      const environment = readEnvironmentFile(hostStateDir, entry.projectId)
      if (environment) result.push({ entry, environment })
    } catch { /* Treat an invalid project record as absent: fail closed rather than dispatch with bad state. */ }
  }
  return result
}

async function ensureDirectory(dir: string, dirMode: number, alwaysChmod = false): Promise<void> {
  const created = !existsSync(dir)
  await mkdir(dir, { recursive: true, mode: dirMode })
  if (created || alwaysChmod) {
    try { await chmod(dir, dirMode) } catch { /* Best effort on filesystems without POSIX modes. */ }
  }
}

async function writeTextAtomic(file: string, text: string, fileMode: number): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    await writeFile(temporary, text, { encoding: 'utf8', mode: fileMode })
    try { await chmod(temporary, fileMode) } catch { /* Best effort. */ }
    await rename(temporary, file)
    try { await chmod(file, fileMode) } catch { /* Best effort. */ }
  } catch (error) {
    try { await unlink(temporary) } catch { /* Best effort cleanup. */ }
    throw error
  }
}

/** Pending mutation tail per canonical host state directory. */
const hostStateQueues = new Map<string, Promise<void>>()

function withHostStateQueue<T>(hostStateDir: string, task: () => Promise<T>): Promise<T> {
  const previous = hostStateQueues.get(hostStateDir) ?? Promise.resolve()
  const run = previous.then(task, task)
  const tail = run.then(() => undefined, () => undefined)
  hostStateQueues.set(hostStateDir, tail)
  return run.finally(() => {
    if (hostStateQueues.get(hostStateDir) === tail) hostStateQueues.delete(hostStateDir)
  })
}

/** Serializes every host-state mutation within this process and across processes through a lock file beside the index. */
async function withHostStateMutation<T>(hostStateDir: string, task: () => Promise<T>): Promise<T> {
  return withHostStateQueue(hostStateDir, async () => {
    await ensureDirectory(hostStateDir, 0o700, true)
    const lockfilePath = join(hostStateDir, LOCK_FILENAME)
    const release = await lock(join(hostStateDir, INDEX_FILENAME), {
      realpath: false,
      lockfilePath,
      stale: 30_000,
      retries: { retries: 100, factor: 1.2, minTimeout: 10, maxTimeout: 250 },
    })
    try {
      return await task()
    } finally {
      await release()
    }
  })
}

function withTrailingSlash(path: string): string {
  return path.endsWith('/') ? path : `${path}/`
}

function gitConditionEscape(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

function credentialDispatcherHelper(hostStateDir: string, projectId: string, cli: string): string {
  const dispatcher = join(hostStateDir, 'worker-bin', 'dispatch.mjs')
  return `!${shellQuote(process.execPath)} ${shellQuote(dispatcher)} credential ${shellQuote(projectId)} ${shellQuote(cli)}`
}

function buildProjectGitConfig(hostStateDir: string, environment: ProjectEnvironment): string {
  const lines = [MARKER]
  if (environment.githubCli !== undefined) {
    lines.push(
      '[credential]', '\thelper =',
      '[credential "https://github.com"]', `\thelper = ${gitQuote(credentialDispatcherHelper(hostStateDir, environment.projectId, environment.githubCli))}`,
    )
  } else {
    lines.push('[credential]', '\thelper =')
  }
  lines.push(
    '[url "https://github.com/"]', '\tinsteadOf = git@github.com:', '\tinsteadOf = ssh://git@github.com/',
    // Include Git LFS filters because the operator's global gitconfig (which usually holds them) is ignored.
    '[filter "lfs"]', '\tclean = git-lfs clean -- %f', '\tsmudge = git-lfs smudge -- %f', '\tprocess = git-lfs filter-process', '\trequired = true',
  )
  return lines.join('\n') + '\n'
}

function buildHostGitConfig(entries: Array<{ entry: DispatchIndexEntry; environment: ProjectEnvironment }>): string {
  const lines = [
    MARKER,
    // Make git refuse to commit without an explicit identity set by the worker instead of guessing from the operator's OS user.
    '[user]', '\tuseConfigOnly = true',
    '[credential]', '\thelper =',
  ]
  for (const { entry, environment } of entries) {
    const roots: string[] = []
    for (const root of [entry.rootPath, entry.executionRoot, entry.managedCheckout]) {
      if (typeof root === 'string' && root.length > 0 && !roots.includes(root)) roots.push(root)
    }
    for (const root of roots) {
      lines.push(
        `[includeIf "gitdir:${gitConditionEscape(withTrailingSlash(root))}"]`,
        `\tpath = ${gitQuote(environment.gitConfigPath)}`,
      )
    }
  }
  return lines.join('\n') + '\n'
}

function buildDispatchScript(hostStateDir: string): string {
  return `#!/usr/bin/env node
// ${MARKER}
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const HOST_STATE_DIR = ${JSON.stringify(hostStateDir)}
const SHIM_DIR = join(HOST_STATE_DIR, 'worker-bin')

function fail(message) {
  process.stderr.write(message + '\\n')
  process.exit(1)
}

function canonicalLoose(path) {
  const absolute = resolve(path)
  if (existsSync(absolute)) {
    try { return realpathSync(absolute) } catch {}
  }
  const tail = []
  let current = absolute
  while (true) {
    const parent = dirname(current)
    if (parent === current) return absolute
    tail.unshift(basename(current))
    current = parent
    if (existsSync(current)) {
      let base = current
      try { base = realpathSync(current) } catch {}
      return resolve(base, ...tail)
    }
  }
}

function isWithin(root, candidate) {
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

function isSameOrWithin(root, candidate) {
  return root === candidate || isWithin(root, candidate)
}

function loadIndex() {
  const file = join(HOST_STATE_DIR, 'dispatch-index.json')
  if (!existsSync(file)) return []
  let parsed
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { fail('Invalid dispatch index') }
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.projects)) fail('Invalid dispatch index')
  return parsed.projects
}

function loadEnvironment(projectId) {
  const file = join(HOST_STATE_DIR, 'projects', projectId, 'env.json')
  if (!existsSync(file)) return undefined
  let parsed
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined }
  if (!parsed || typeof parsed !== 'object' || parsed.projectId !== projectId) return undefined
  return parsed
}

function matchProjectId(cwd, index) {
  const candidate = canonicalLoose(cwd)
  const matched = new Set()
  for (const entry of index) {
    if (!entry || typeof entry.projectId !== 'string') continue
    for (const root of [entry.rootPath, entry.executionRoot, entry.managedCheckout]) {
      if (typeof root !== 'string' || root.length === 0) continue
      if (isSameOrWithin(root, candidate) || isSameOrWithin(canonicalLoose(root), candidate)) {
        matched.add(entry.projectId)
      }
    }
  }
  if (matched.size !== 1) return undefined
  return matched.values().next().value
}

function resolveContext(index) {
  const projectId = process.env.SUPERAGENT_PROJECT_ID
  if (!projectId) fail('SUPERAGENT_PROJECT_ID is not set')
  const entry = index.find(item => item && item.projectId === projectId)
  if (!entry) fail('Unknown project: ' + projectId)
  const cwdProjectId = matchProjectId(process.cwd(), index)
  if (!cwdProjectId || cwdProjectId !== projectId) fail('Working directory does not belong to project ' + projectId)
  const environment = loadEnvironment(projectId)
  if (!environment) fail('Missing environment for project ' + projectId)
  return environment
}

function realDirectory(path) {
  try { return realpathSync(path) } catch { return resolve(path) }
}

function stripShimPath(pathValue) {
  const self = realDirectory(SHIM_DIR)
  return (pathValue || '').split(delimiter).filter(entry => entry.length > 0 && realDirectory(entry) !== self).join(delimiter)
}

function findExecutable(command, pathValue) {
  if (command.includes('/')) {
    try {
      const stats = statSync(command)
      if (!stats.isFile()) return undefined
      accessSync(command, constants.X_OK)
      return command
    } catch { return undefined }
  }
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, command)
    try {
      const stats = statSync(candidate)
      if (!stats.isFile()) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {}
  }
  return undefined
}

function exitWith(result, label) {
  if (result.error) fail('Failed to run ' + label + ': ' + result.error.message)
  if (typeof result.status === 'number') process.exit(result.status)
  process.exit(1)
}

const args = process.argv.slice(2)
const mode = args[0]
if (mode === 'run') {
  const command = args[1]
  const commandArgs = args.slice(2)
  if (!command) fail('Missing command name')
  const index = loadIndex()
  const environment = resolveContext(index)
  const pathValue = stripShimPath(process.env.PATH)
  const runEnv = { ...process.env, PATH: pathValue }
  if (command === 'gh') {
    if (typeof environment.githubCli !== 'string' || !environment.githubCli) fail('gh is not configured for project ' + environment.projectId)
    const executable = findExecutable(environment.githubCli, pathValue)
    if (!executable) fail('gh CLI not found for project ' + environment.projectId)
    exitWith(spawnSync(executable, commandArgs, { stdio: 'inherit', env: runEnv }), command)
  }
  if (command === 'lark-cli') {
    if (typeof environment.feishuCli !== 'string' || !environment.feishuCli) fail('lark-cli is unavailable for project ' + environment.projectId + ': this project has no Feishu bot.')
    const executable = findExecutable(environment.feishuCli, pathValue)
    if (!executable) fail('lark-cli not found for project ' + environment.projectId)
    exitWith(spawnSync(executable, commandArgs, { stdio: 'inherit', env: runEnv }), command)
  }
  if (command === 'git') fail('git is not dispatched by project shims')
  const blocked = Array.isArray(environment.blockedCommands) ? environment.blockedCommands : []
  if (blocked.includes(command)) {
    const who = typeof environment.githubLogin === 'string' && environment.githubLogin ? '; use gh, which acts as ' + environment.githubLogin : ''
    fail(command + ' is blocked in project ' + environment.projectId + who + '.')
  }
  const executable = findExecutable(command, pathValue)
  if (!executable) fail(command + ': command not found')
  exitWith(spawnSync(executable, commandArgs, { stdio: 'inherit', env: runEnv }), command)
}
if (mode === 'credential') {
  const expectedProjectId = args[1]
  const expectedCli = args[2]
  const credentialArgs = args.slice(3)
  if (!expectedProjectId || !expectedCli) fail('Invalid credential dispatcher arguments')
  if (process.env.SUPERAGENT_PROJECT_ID !== expectedProjectId) fail('SUPERAGENT_PROJECT_ID does not match the project of this git configuration')
  const index = loadIndex()
  const environment = resolveContext(index)
  if (typeof environment.githubCli !== 'string' || !environment.githubCli) fail('No GitHub CLI configured for project ' + environment.projectId)
  if (expectedCli !== environment.githubCli) fail('Credential helper CLI does not match project ' + environment.projectId)
  const pathValue = stripShimPath(process.env.PATH)
  const runEnv = { ...process.env, PATH: pathValue }
  const gitExecutable = findExecutable('git', pathValue)
  if (!gitExecutable) fail('git was not found on PATH')
  const gitPath = gitArgs => {
    const result = spawnSync(gitExecutable, gitArgs, { cwd: process.cwd(), env: runEnv, encoding: 'utf8' })
    if (result.error || result.status !== 0) fail('Unable to verify the repository for the credential helper')
    return result.stdout.trim()
  }
  const top = gitPath(['rev-parse', '--show-toplevel'])
  const gitDir = gitPath(['rev-parse', '--absolute-git-dir'])
  const commonRaw = gitPath(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const common = isAbsolute(commonRaw) ? commonRaw : resolve(process.cwd(), commonRaw)
  for (const ownedPath of [top, gitDir, common]) {
    if (!ownedPath || matchProjectId(ownedPath, index) !== environment.projectId) {
      fail('Repository path does not belong to project ' + environment.projectId)
    }
  }
  const executable = findExecutable(environment.githubCli, pathValue)
  if (!executable) fail('GitHub CLI not found for project ' + environment.projectId)
  exitWith(spawnSync(executable, ['auth', 'git-credential', ...credentialArgs], { stdio: 'inherit', env: runEnv }), 'credential helper')
}
fail('Unknown dispatcher mode')
`
}

/**
 * Stores each project's execution environment, canonical root index and gitconfig fragment under the host state
 * directory, rejects overlapping project paths, and resolves a canonical working directory to its project.
 */
export class ProjectEnvironmentStore {
  readonly hostStateDir: string

  constructor(options: { hostStateDir: string }) {
    if (!options || typeof options.hostStateDir !== 'string' || !options.hostStateDir.trim()) throw new Error('hostStateDir is required')
    this.hostStateDir = canonicalLoose(resolve(options.hostStateDir))
    mkdirSync(this.hostStateDir, { recursive: true, mode: 0o700 })
    try { chmodSync(this.hostStateDir, 0o700) } catch { /* Best effort on filesystems without POSIX modes. */ }
  }

  /** All active project environments in dispatch index order. */
  list(): ProjectEnvironment[] {
    let pairs: Array<{ entry: DispatchIndexEntry; environment: ProjectEnvironment }>
    try {
      pairs = readIndexWithEnvironments(this.hostStateDir)
    } catch {
      return []
    }
    return pairs.map(pair => pair.environment)
  }

  /** Resolves a working directory (canonical existing ancestor plus remainder) to its project, optionally requiring an id. */
  resolveByCwd(cwd: string, projectId?: string): ProjectEnvironment | undefined {
    if (typeof cwd !== 'string' || !cwd) return undefined
    let index: DispatchIndexFile
    try {
      index = readIndexFile(this.hostStateDir)
    } catch {
      return undefined
    }
    const candidate = canonicalLoose(cwd)
    const matched = new Set<string>()
    for (const entry of index.projects) {
      const roots = [entry.rootPath, entry.executionRoot, entry.managedCheckout]
      if (roots.some(root => typeof root === 'string' && root.length > 0 && isSameOrWithin(canonicalLoose(root), candidate))) {
        matched.add(entry.projectId)
      }
    }
    if (matched.size !== 1) return undefined
    const matchedId = [...matched][0]!
    if (projectId !== undefined && matchedId !== projectId) return undefined
    try {
      return readEnvironmentFile(this.hostStateDir, matchedId)
    } catch {
      return undefined
    }
  }

  /** Creates or updates one project's environment record, gitconfig fragment and canonical dispatch entry. */
  async write(input: ProjectEnvironmentInput): Promise<void> {
    return withHostStateMutation(this.hostStateDir, () => this.writeUnlocked(input))
  }

  /** Validates candidate paths against other stored project environments without writing any state. */
  validate(input: Pick<ProjectEnvironmentInput, 'projectId' | 'rootPath' | 'executionRoot' | 'managedCheckout'>): void {
    if (!input || typeof input !== 'object') throw new Error('Invalid project environment')
    validateProjectId(input.projectId)
    if (typeof input.executionRoot !== 'string' || !input.executionRoot.trim()) throw new Error('executionRoot is required')
    const rootPath = input.rootPath === undefined ? undefined : canonicalLoose(input.rootPath)
    const executionRoot = canonicalLoose(input.executionRoot)
    const managedCheckout = canonicalLoose(input.managedCheckout ?? join(this.hostStateDir, 'projects', input.projectId, 'repo'))
    assertPathsDisjoint(this.hostStateDir, input.projectId, {
      ...(rootPath !== undefined ? { rootPath } : {}), executionRoot, managedCheckout,
    })
  }

  private async writeUnlocked(input: ProjectEnvironmentInput): Promise<void> {
    if (!input || typeof input !== 'object') throw new Error('Invalid project environment')
    validateProjectId(input.projectId)
    if (typeof input.executionRoot !== 'string' || !input.executionRoot.trim()) throw new Error('executionRoot is required')
    const host = this.hostStateDir

    let rootPath: string | undefined
    if (input.rootPath !== undefined) {
      if (typeof input.rootPath !== 'string' || !input.rootPath.trim()) throw new Error('rootPath must be a non-empty string')
      rootPath = canonicalLoose(input.rootPath)
      if (existsSync(rootPath) && !statSync(rootPath).isDirectory()) throw new Error(`rootPath is not a directory: ${input.rootPath}`)
    }
    const executionRoot = canonicalLoose(input.executionRoot)
    if (existsSync(executionRoot) && !statSync(executionRoot).isDirectory()) throw new Error(`executionRoot is not a directory: ${input.executionRoot}`)
    const configuredGitConfig = input.gitConfigPath ?? join(host, 'projects', input.projectId, 'gitconfig')
    const configuredWorkerBin = input.workerBinDir ?? join(host, 'worker-bin')
    const gitConfigPath = canonicalLoose(resolve(host, configuredGitConfig))
    const workerBinDir = canonicalLoose(resolve(host, configuredWorkerBin))
    const githubCli = validateOptionalString(input.githubCli, 'githubCli')
    const githubLogin = validateOptionalString(input.githubLogin, 'githubLogin')
    const feishuCli = validateOptionalString(input.feishuCli, 'feishuCli')
    const blockedCommands = validateBlockedCommands(input.blockedCommands ?? [])
    const explicitManagedCheckout = validateOptionalString(input.managedCheckout, 'managedCheckout')
    const managedCheckout = canonicalLoose(explicitManagedCheckout ?? join(host, 'projects', input.projectId, 'repo'))

    // Check overlaps before creating anything so a refused update leaves existing projects and directories untouched.
    const index = readIndexFile(host)
    assertPathsDisjoint(host, input.projectId, {
      ...(rootPath !== undefined ? { rootPath } : {}), executionRoot, managedCheckout,
    })

    const environment: ProjectEnvironment = {
      projectId: input.projectId,
      ...(rootPath !== undefined ? { rootPath } : {}),
      executionRoot,
      ...(githubCli !== undefined ? { githubCli } : {}),
      ...(githubLogin !== undefined ? { githubLogin } : {}),
      ...(feishuCli !== undefined ? { feishuCli } : {}),
      blockedCommands,
      gitConfigPath,
      workerBinDir,
      ...(explicitManagedCheckout !== undefined ? { managedCheckout } : {}),
    }

    const projectDir = join(host, 'projects', input.projectId)
    await ensureDirectory(projectDir, 0o700, true)
    await ensureDirectory(executionRoot, 0o700, isSameOrWithin(host, executionRoot))
    await ensureDirectory(dirname(gitConfigPath), 0o700, isSameOrWithin(host, dirname(gitConfigPath)))
    await ensureDirectory(workerBinDir, 0o700, isSameOrWithin(host, workerBinDir))

    await writeTextAtomic(join(projectDir, 'env.json'), `${JSON.stringify(environment, null, 2)}\n`, 0o600)
    await writeOwnedFile(gitConfigPath, buildProjectGitConfig(host, environment), 0o600)

    const entry: DispatchIndexEntry = {
      projectId: input.projectId,
      ...(rootPath !== undefined ? { rootPath } : {}),
      executionRoot,
      managedCheckout,
    }
    const projects = index.projects.slice()
    const at = projects.findIndex(project => project.projectId === input.projectId)
    if (at >= 0) projects[at] = entry
    else projects.push(entry)
    await writeTextAtomic(indexPath(host), `${JSON.stringify({ version: 1, projects }, null, 2)}\n`, 0o600)
    await this.refreshDispatcherIfInstalled()
  }

  /** Removes a project's environment record, gitconfig fragment and dispatch entry, and refreshes an installed host dispatcher. */
  async remove(projectId: string): Promise<void> {
    return withHostStateMutation(this.hostStateDir, () => this.removeUnlocked(projectId))
  }

  private async removeUnlocked(projectId: string): Promise<void> {
    validateProjectId(projectId)
    const host = this.hostStateDir
    const file = indexPath(host)
    const hadIndex = existsSync(file)
    let index: DispatchIndexFile = { version: 1, projects: [] }
    try {
      index = readIndexFile(host)
    } catch { /* Drop a corrupt index rather than keeping a project it names; the dispatcher then fails closed. */ }
    let environment: ProjectEnvironment | undefined
    try {
      environment = readEnvironmentFile(host, projectId)
    } catch {
      environment = undefined
    }
    const gitConfigPath = environment?.gitConfigPath ?? canonicalLoose(join(host, 'projects', projectId, 'gitconfig'))
    await unlink(join(host, 'projects', projectId, 'env.json')).catch(() => { /* Already gone. */ })
    await unlink(gitConfigPath).catch(() => { /* Already gone. */ })
    const projects = index.projects.filter(project => project.projectId !== projectId)
    if (hadIndex || projects.length !== index.projects.length) {
      await writeTextAtomic(file, `${JSON.stringify({ version: 1, projects }, null, 2)}\n`, 0o600)
    }
    await this.refreshDispatcherIfInstalled()
  }

  private async refreshDispatcherIfInstalled(): Promise<void> {
    if (!existsSync(join(this.hostStateDir, 'worker-bin', 'dispatch.mjs'))) return
    await writeHostDispatcherUnlocked(this.hostStateDir)
  }
}

/**
 * Writes the host-wide worker dispatcher (`dispatch.mjs`, `gh`, `lark-cli`, and the union of project blocked-command
 * shims) and the host git configuration with per-project `includeIf` fragments.
 */
export async function writeHostDispatcher(options: { hostStateDir: string }): Promise<HostDispatcherPaths> {
  if (!options || typeof options.hostStateDir !== 'string' || !options.hostStateDir.trim()) throw new Error('hostStateDir is required')
  const hostStateDir = canonicalLoose(resolve(options.hostStateDir))
  return withHostStateMutation(hostStateDir, () => writeHostDispatcherUnlocked(hostStateDir))
}

async function writeHostDispatcherUnlocked(hostStateDir: string): Promise<HostDispatcherPaths> {
  await ensureDirectory(hostStateDir, 0o700, true)
  const binDir = canonicalLoose(workerBin(hostStateDir))
  const gitConfigPath = canonicalLoose(workerGitConfig(hostStateDir))
  await ensureDirectory(binDir, 0o700, true)

  const before = await readdir(binDir).catch(() => [] as string[])
  for (const name of before) {
    const file = join(binDir, name)
    let owned = false
    try {
      owned = await writtenBySuperagent(file)
    } catch {
      owned = false
    }
    if (!owned) throw new SetupError('foreignFile', { file })
  }

  const pairs = readIndexWithEnvironments(hostStateDir)
  const kept = new Set<string>()
  const writeShim = async (name: string, text: string): Promise<void> => {
    await writeOwnedFile(join(binDir, name), text, 0o755)
    kept.add(name)
  }
  await writeShim('dispatch.mjs', buildDispatchScript(hostStateDir))
  const dispatchPath = join(binDir, 'dispatch.mjs')
  const launcher = (command: string): string =>
    `#!/bin/sh\n${MARKER}\nexec ${shellQuote(process.execPath)} ${shellQuote(dispatchPath)} run ${shellQuote(command)} "$@"\n`
  await writeShim('gh', launcher('gh'))
  await writeShim('lark-cli', launcher('lark-cli'))

  const blockedNames = new Set<string>()
  for (const { environment } of pairs) {
    for (const name of environment.blockedCommands) {
      if (!WORKER_COMMANDS.includes(name) && !RESERVED_SHIM_NAMES.has(name) && COMMAND_PATTERN.test(name)) blockedNames.add(name)
    }
  }
  for (const name of [...blockedNames].sort()) await writeShim(name, launcher(name))
  for (const name of before) {
    if (!kept.has(name)) await unlink(join(binDir, name)).catch(() => { /* Already gone. */ })
  }

  await writeOwnedFile(gitConfigPath, buildHostGitConfig(pairs), 0o600)
  return { workerBinDir: binDir, gitConfigPath }
}
