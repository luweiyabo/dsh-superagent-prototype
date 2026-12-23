/** Worker directory, git worktree, branch, and DSH Workspace lifecycle cleanup with safety checks and dry-run reporting. */
import { execFile } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, realpathSync, statfsSync } from 'node:fs'
import { lstat, readdir, readFile, realpath, rm as removePath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { liveTicket, type Ticket } from '../core/index.ts'
import { GIT_LOCATION } from '../infra/environment.ts'
import { record } from '../kv.ts'
import { ticketOfSession } from './session-ids.ts'
import type { Store } from './store.ts'

const DAY_MS = 24 * 60 * 60 * 1000
const GIT_TIMEOUT_MS = 15_000
const GIT_MAX_BUFFER = 4 * 1024 * 1024

/** Sidecar metadata file written by a prepare command or by cleanup to declare a worker directory's worktree details. */
export const WORKTREE_METADATA_FILE = '.dsh-superagent-worktree.json'
/** KV prefix under which `CleanupService` persists its configuration. */
export const CLEANUP_CONFIG_PREFIX = 'cleanup:config'

/** Configuration for retention, startup scans, disk quotas, and conservative cleanup policies. */
export interface CleanupConfig {
  /** Days an ended ticket or orphan directory is retained before cleanup. Defaults to 14. */
  retentionDays?: number
  /** Whether startup recovery scans worker directories. Defaults to true. */
  scanOnStart?: boolean
  /** Maximum bytes the execution root may use before disk health warns. */
  diskQuotaBytes?: number
  /** Minimum free disk percentage before disk health warns. Defaults to 10. */
  lowDiskPercent?: number
  /** Whether ended tickets whose latest report failed or blocked may be cleaned. Defaults to false. */
  allowFailed?: boolean
  /** Whether dirty or untracked files may be deleted. Defaults to false. */
  allowDirty?: boolean
  /** Execution root containing worker directories. Defaults to `<stateDir>/work`. */
  executionRoot?: string
}

/** Resolved cleanup configuration with defaults applied. */
export interface ResolvedCleanupConfig {
  retentionDays: number
  scanOnStart: boolean
  diskQuotaBytes?: number
  lowDiskPercent: number
  allowFailed: boolean
  allowDirty: boolean
  executionRoot?: string
}

/** Default cleanup configuration values. */
export const DEFAULT_CLEANUP_CONFIG: ResolvedCleanupConfig = {
  retentionDays: 14,
  scanOnStart: true,
  lowDiskPercent: 10,
  allowFailed: false,
  allowDirty: false,
}

const CONFIG_KEY = record<ResolvedCleanupConfig>(CLEANUP_CONFIG_PREFIX)

function normalizeCleanupConfig(config: CleanupConfig = {}): ResolvedCleanupConfig {
  const retentionDays = config.retentionDays ?? DEFAULT_CLEANUP_CONFIG.retentionDays
  if (typeof retentionDays !== 'number' || !Number.isFinite(retentionDays) || retentionDays < 0) {
    throw new RangeError('retentionDays must be a non-negative finite number')
  }
  const lowDiskPercent = config.lowDiskPercent ?? DEFAULT_CLEANUP_CONFIG.lowDiskPercent
  if (typeof lowDiskPercent !== 'number' || !Number.isFinite(lowDiskPercent) || lowDiskPercent < 0 || lowDiskPercent > 100) {
    throw new RangeError('lowDiskPercent must be between 0 and 100')
  }
  if (config.diskQuotaBytes !== undefined
    && (typeof config.diskQuotaBytes !== 'number' || !Number.isFinite(config.diskQuotaBytes) || config.diskQuotaBytes < 0)) {
    throw new RangeError('diskQuotaBytes must be a non-negative finite number')
  }
  if (config.allowDirty === true) {
    throw new RangeError('allowDirty is not allowed for automated cleanup; back up or clean dirty directories manually')
  }
  if (config.executionRoot !== undefined) {
    throw new RangeError('executionRoot is managed by Execution settings and cannot be overridden in cleanup configuration')
  }
  return {
    retentionDays,
    scanOnStart: config.scanOnStart ?? DEFAULT_CLEANUP_CONFIG.scanOnStart,
    ...(config.diskQuotaBytes !== undefined ? { diskQuotaBytes: config.diskQuotaBytes } : {}),
    lowDiskPercent,
    allowFailed: config.allowFailed ?? DEFAULT_CLEANUP_CONFIG.allowFailed,
    allowDirty: false,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

async function canonicalPath(path: string): Promise<string> {
  try { return await realpath(path) } catch { return resolve(path) }
}

function canonicalPathSync(path: string): string {
  try { return realpathSync(path) } catch { return resolve(path) }
}

function isPathWithinSync(root: string, candidate: string): boolean {
  try { return isStrictlyInside(realpathSync(root), realpathSync(candidate)) }
  catch { return isStrictlyInside(resolve(root), resolve(candidate)) }
}

async function pathExists(path: string): Promise<boolean> {
  try { await lstat(path); return true } catch { return false }
}

/** Executes git with arguments and an optional working directory, returning stdout. */
export type GitRunner = (args: string[], cwd?: string) => Promise<string>

function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
  for (const name of GIT_LOCATION) delete env[name]
  return env
}

/** Runs local git commands with a timeout, no prompts, no optional locks, and stripped repository-location variables. */
function defaultGit(args: string[], cwd?: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, encoding: 'utf8', env: gitEnvironment() },
      (error, stdout, stderr) => {
        if (error) {
          const detail = typeof stderr === 'string' ? stderr.trim() : ''
          reject(new Error(`git ${args[0] ?? ''} failed${detail ? `: ${detail}` : `: ${error.message}`}`, { cause: error }))
          return
        }
        resolvePromise(stdout)
      })
  })
}

/** Git worktree metadata recorded by prepare commands or derived from a linked worktree's `.git` file. */
export interface WorktreeMetadata {
  repoRoot?: string
  worktree?: string
  branch?: string
}

function stringField(value: Record<string, unknown>, names: readonly string[]): string | undefined {
  for (const name of names) {
    const field = value[name]
    if (typeof field === 'string' && field.trim()) return field
  }
  return undefined
}

async function readSidecar(directory: string): Promise<WorktreeMetadata | undefined> {
  let text: string
  try { text = await readFile(join(directory, WORKTREE_METADATA_FILE), 'utf8') } catch { return undefined }
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return undefined }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const value = parsed as Record<string, unknown>
  const repoRoot = stringField(value, ['repoRoot', 'repo_root'])
  const worktree = stringField(value, ['worktree', 'worktreePath', 'worktree_path'])
  const branch = stringField(value, ['branch'])
  if (!repoRoot && !worktree && !branch) return undefined
  return {
    ...(repoRoot ? { repoRoot } : {}),
    ...(worktree ? { worktree } : {}),
    ...(branch ? { branch } : {}),
  }
}

async function readHeadBranch(headPath: string): Promise<string | undefined> {
  const text = await readFile(headPath, 'utf8').catch(() => undefined)
  if (!text) return undefined
  const match = /^ref:\s*refs\/heads\/(.+?)\s*$/m.exec(text)
  const branch = match?.[1]?.trim()
  return branch || undefined
}

async function probeGitMetadata(directory: string, git: GitRunner): Promise<WorktreeMetadata | undefined> {
  const dir = resolve(directory)
  let output: string
  try {
    output = await git(['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir', '--abbrev-ref', 'HEAD'], dir)
  } catch { return undefined }
  const lines = output.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0)
  const toplevel = lines[0]
  const gitDir = lines[1]
  const commonDir = lines[2]
  const branchLine = lines[3]
  if (!toplevel) return undefined
  // A subdirectory of another repository must not be mistaken for its own worktree.
  if (resolve(toplevel) !== dir && await canonicalPath(toplevel) !== await canonicalPath(dir)) return undefined
  const resolvedGitDir = gitDir ? (isAbsolute(gitDir) ? resolve(gitDir) : resolve(dir, gitDir)) : undefined
  const resolvedCommonDir = commonDir ? (isAbsolute(commonDir) ? resolve(commonDir) : resolve(dir, commonDir)) : resolvedGitDir
  const repoRoot = resolvedCommonDir ? (basename(resolvedCommonDir) === '.git' ? dirname(resolvedCommonDir) : resolvedCommonDir) : dir
  const branch = branchLine && branchLine !== 'HEAD' ? branchLine : undefined
  return { repoRoot, worktree: resolve(toplevel), ...(branch ? { branch } : {}) }
}

async function gitMetadata(directory: string, git: GitRunner): Promise<WorktreeMetadata | undefined> {
  const dir = resolve(directory)
  const dotGit = join(dir, '.git')
  let info
  try { info = await lstat(dotGit) } catch { return probeGitMetadata(dir, git) }
  if (info.isDirectory()) {
    const branch = await readHeadBranch(join(dotGit, 'HEAD'))
    return { repoRoot: dir, worktree: dir, ...(branch ? { branch } : {}) }
  }
  if (info.isFile()) {
    const content = await readFile(dotGit, 'utf8').catch(() => undefined)
    const match = content ? /^gitdir:\s*(.+?)\s*$/m.exec(content) : null
    if (match?.[1]) {
      const gitDir = resolve(dir, match[1])
      const commonText = await readFile(join(gitDir, 'commondir'), 'utf8').catch(() => undefined)
      let commonDir: string
      if (commonText?.trim()) commonDir = resolve(gitDir, commonText.trim())
      else if (basename(dirname(gitDir)) === 'worktrees') commonDir = dirname(dirname(gitDir))
      else commonDir = gitDir
      const repoRoot = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir
      const branch = await readHeadBranch(join(gitDir, 'HEAD'))
      return { repoRoot, worktree: dir, ...(branch ? { branch } : {}) }
    }
  }
  return probeGitMetadata(dir, git)
}

async function readWorktreeMetadataWith(directory: string, git: GitRunner): Promise<WorktreeMetadata | undefined> {
  const sidecar = await readSidecar(directory)
  if (sidecar?.repoRoot && sidecar.branch) return sidecar
  let derived: WorktreeMetadata | undefined
  try { derived = await gitMetadata(directory, git) } catch { derived = undefined }
  if (!sidecar && !derived) return undefined
  const merged: WorktreeMetadata = {}
  const repoRoot = sidecar?.repoRoot ?? derived?.repoRoot
  const worktree = sidecar?.worktree ?? derived?.worktree
  const branch = sidecar?.branch ?? derived?.branch
  if (repoRoot) merged.repoRoot = repoRoot
  if (worktree) merged.worktree = worktree
  if (branch) merged.branch = branch
  return Object.keys(merged).length ? merged : sidecar
}

/** Reads worktree metadata from the directory's sidecar file, falling back to its `.git` link and safe git probing. */
export async function readWorktreeMetadata(directory: string): Promise<WorktreeMetadata | undefined> {
  return readWorktreeMetadataWith(directory, defaultGit)
}

/** Result of checking whether a worker directory can be safely removed. */
export interface DirectorySafety {
  safe: boolean
  dirty: boolean
  untracked: boolean
  reasons: string[]
}

interface PorcelainEntry { code: string; path: string }

function parsePorcelainZ(output: string): PorcelainEntry[] {
  const fields = output.split('\0')
  const entries: PorcelainEntry[] = []
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]
    if (!field || field.length < 3) continue
    const code = field.slice(0, 2)
    const path = field.slice(3)
    entries.push({ code, path })
    if (code.includes('R') || code.includes('C')) index++
  }
  return entries
}

function isMetadataPath(path: string): boolean {
  return path.replace(/^\.\//, '') === WORKTREE_METADATA_FILE
}

async function inspectDirectorySafetyWith(directory: string, options: { allowDirty?: boolean } = {},
  git: GitRunner = defaultGit): Promise<DirectorySafety> {
  const reasons: string[] = []
  let info
  try { info = await stat(directory) } catch { return { safe: false, dirty: false, untracked: false, reasons: ['Directory does not exist'] } }
  if (!info.isDirectory()) return { safe: false, dirty: false, untracked: false, reasons: ['Path is not a directory'] }
  const dotGit = await lstat(join(directory, '.git')).catch(() => undefined)
  if (dotGit) {
    let output: string
    try { output = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching'], directory) }
    catch (error) { return { safe: false, dirty: false, untracked: false, reasons: [`git status failed: ${errorMessage(error)}`] } }
    let dirty = false
    let untracked = false
    let ignored = false
    for (const entry of parsePorcelainZ(output)) {
      if (isMetadataPath(entry.path)) continue
      if (entry.code === '??') untracked = true
      else if (entry.code === '!!') ignored = true
      else dirty = true
    }
    if (!options.allowDirty) {
      if (dirty) reasons.push('Working tree has uncommitted changes')
      if (untracked) reasons.push('Working tree has untracked files')
      if (ignored) reasons.push('Working tree has ignored files')
    }
    return { safe: reasons.length === 0, dirty, untracked, reasons }
  }
  let entries
  try { entries = await readdir(directory, { withFileTypes: true }) }
  catch (error) { return { safe: false, dirty: false, untracked: false, reasons: [`Could not read directory: ${errorMessage(error)}`] } }
  const otherEntries = entries.filter(entry => entry.name !== WORKTREE_METADATA_FILE)
  if (otherEntries.length === 0) return { safe: true, dirty: false, untracked: false, reasons: [] }
  const sidecar = await readSidecar(directory)
  if (sidecar && (sidecar.repoRoot || sidecar.worktree || sidecar.branch)) {
    return { safe: true, dirty: false, untracked: false, reasons: [] }
  }
  return { safe: false, dirty: false, untracked: true, reasons: ['Directory is not a git worktree and contains unknown files'] }
}

/** Checks whether `directory` can be safely removed: clean git worktrees, empty directories, or sidecar-marked managed directories. */
export async function inspectDirectorySafety(directory: string, options: { allowDirty?: boolean } = {}): Promise<DirectorySafety> {
  return inspectDirectorySafetyWith(directory, options, defaultGit)
}

/** Byte and file count for a directory tree. */
export interface DiskUsage { bytes: number; files: number }

async function usageAt(path: string): Promise<DiskUsage> {
  let bytes = 0
  let files = 0
  const visit = async (current: string): Promise<void> => {
    let info
    try { info = await lstat(current) } catch { return }
    if (info.isSymbolicLink()) return
    if (info.isDirectory()) {
      let entries: string[]
      try { entries = await readdir(current) } catch { return }
      for (const name of entries) await visit(join(current, name))
      return
    }
    if (info.isFile()) { bytes += info.size; files++ }
  }
  await visit(path)
  return { bytes, files }
}

function usageAtSync(path: string): DiskUsage {
  let bytes = 0
  let files = 0
  const visit = (current: string): void => {
    let info
    try { info = lstatSync(current) } catch { return }
    if (info.isSymbolicLink()) return
    if (info.isDirectory()) {
      let entries: string[]
      try { entries = readdirSync(current) } catch { return }
      for (const name of entries) visit(join(current, name))
      return
    }
    if (info.isFile()) { bytes += info.size; files++ }
  }
  visit(path)
  return { bytes, files }
}

/** Recursively calculates the total bytes and regular-file count under `path` without following symbolic links. */
export async function calculateDiskUsage(path: string): Promise<DiskUsage> {
  return usageAt(path)
}

/** Synchronous variant of `calculateDiskUsage` for health checks. */
export function calculateDiskUsageSync(path: string): DiskUsage {
  return usageAtSync(path)
}

/** Disk capacity, work-root usage, and threshold warnings for cleanup decisions. */
export interface DiskHealth {
  stateDir: string
  path: string
  free: number
  total: number
  used: number
  freeBytes: number
  totalBytes: number
  usedBytes: number
  usageRatio: number
  usage: number
  freeRatio: number
  freePercent: number
  workBytes: number
  workFiles: number
  work: { path: string; bytes: number; files: number }
  warnings: string[]
}

/** Computes filesystem free/total space, work-root usage, and low-disk or quota warnings. */
export function diskHealth(stateDir: string, config: CleanupConfig = {}): DiskHealth {
  const lowDiskPercent = config.lowDiskPercent ?? DEFAULT_CLEANUP_CONFIG.lowDiskPercent
  const warnings: string[] = []
  let totalBytes = 0
  let freeBytes = 0
  try {
    const stats = statfsSync(stateDir)
    const blockSize = Number(stats.bsize)
    totalBytes = Number(stats.blocks) * blockSize
    freeBytes = Number(stats.bavail) * blockSize
  } catch (error) {
    warnings.push(`Disk statistics unavailable: ${errorMessage(error)}`)
  }
  const usedBytes = Math.max(0, totalBytes - freeBytes)
  const usageRatio = totalBytes > 0 ? usedBytes / totalBytes : 0
  const freeRatio = totalBytes > 0 ? freeBytes / totalBytes : 0
  const freePercent = freeRatio * 100
  if (totalBytes > 0 && freePercent < lowDiskPercent) {
    warnings.push(`Free disk space is ${freePercent.toFixed(1)}%, below the ${lowDiskPercent}% threshold`)
  }
  const workPath = config.executionRoot ? resolve(config.executionRoot) : join(resolve(stateDir), 'work')
  const workUsage = existsSync(workPath) ? usageAtSync(workPath) : { bytes: 0, files: 0 }
  if (config.diskQuotaBytes !== undefined && workUsage.bytes > config.diskQuotaBytes) {
    warnings.push(`Work directory uses ${workUsage.bytes} bytes, above the ${config.diskQuotaBytes}-byte quota`)
  }
  return {
    stateDir, path: stateDir,
    free: freeBytes, total: totalBytes, used: usedBytes,
    freeBytes, totalBytes, usedBytes,
    usageRatio, usage: usageRatio, freeRatio, freePercent,
    workBytes: workUsage.bytes, workFiles: workUsage.files,
    work: { path: workPath, ...workUsage },
    warnings,
  }
}

/** Returns the worktree name of a ticket, an execution record, a directory path, or a bare name. */
export function parseTicketWorktreeName(value: string | Pick<Ticket, 'execution'> | { name?: string; directory?: string } | undefined): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') {
    const trimmed = value.replace(/[\\/]+$/, '')
    if (!trimmed) return undefined
    const name = basename(trimmed)
    return name && name !== '.' && name !== '..' ? name : undefined
  }
  const candidate = value as { execution?: { name?: string; directory?: string }; name?: string; directory?: string }
  if (candidate.execution) {
    if (candidate.execution.name) return candidate.execution.name
    return candidate.execution.directory ? parseTicketWorktreeName(candidate.execution.directory) : undefined
  }
  if (candidate.name) return candidate.name
  return candidate.directory ? parseTicketWorktreeName(candidate.directory) : undefined
}

function executionRootsFor(stateDir: string, _config: ResolvedCleanupConfig, extra: readonly string[] = []): string[] {
  const roots = [join(resolve(stateDir), 'work')]
  for (const root of extra) roots.push(resolve(root))
  return [...new Set(roots)]
}

/** Why a cleanup candidate is eligible. */
export type CleanupReason = 'ended' | 'orphaned' | 'missing'

/** A directory and optional worktree branch selected for cleanup. */
export interface CleanupCandidate {
  ticketId: string
  directory: string
  name: string
  worktree?: { repoRoot: string; branch: string }
  reason: CleanupReason
}

/** A cleanup candidate with its safety inspection, metadata, and disk usage. */
export interface CleanupPlanEntry extends CleanupCandidate {
  safety: DirectorySafety
  metadata?: WorktreeMetadata
  size?: DiskUsage
}

/** A ticket or directory skipped while planning cleanup. */
export interface CleanupSkipped {
  ticketId?: string
  directory?: string
  name?: string
  reasons: string[]
}

/** Dry-run cleanup plan with candidates, skipped items, and disk health. */
export interface CleanupPlan {
  dryRun: true
  generatedAt: string
  config: ResolvedCleanupConfig
  candidates: CleanupPlanEntry[]
  orphans: CleanupPlanEntry[]
  skipped: CleanupSkipped[]
  disk: DiskHealth
}

/** Outcome of applying cleanup to one candidate. */
export interface CleanupResult extends CleanupPlanEntry {
  dryRun: boolean
  deleted: boolean
  worktreeRemoved: boolean
  branchDeleted: boolean
  reasons: string[]
}

/** Report of a cleanup run; `dryRun` is true unless the caller explicitly passes false. */
export interface CleanupReport {
  dryRun: boolean
  generatedAt: string
  plan: CleanupPlan
  results: CleanupResult[]
  deleted: string[]
  skipped: CleanupSkipped[]
  warnings: string[]
}

async function scanOrphanDirectories(roots: readonly string[], knownDirectories: ReadonlySet<string>, now: Date,
  config: ResolvedCleanupConfig, git: GitRunner): Promise<CleanupCandidate[]> {
  const orphans: CleanupCandidate[] = []
  const retentionMs = config.retentionDays * DAY_MS
  const seen = new Set<string>()
  for (const root of roots) {
    let entries
    try { entries = await readdir(root, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const directory = resolve(join(root, entry.name))
      if (seen.has(directory) || knownDirectories.has(directory)) continue
      const info = await stat(directory).catch(() => undefined)
      if (!info?.isDirectory()) continue
      if (now.getTime() - info.mtimeMs < retentionMs) continue
      seen.add(directory)
      const metadata = await readWorktreeMetadataWith(directory, git)
      const worktree = metadata?.repoRoot && metadata.branch ? { repoRoot: metadata.repoRoot, branch: metadata.branch } : undefined
      orphans.push({ ticketId: '', directory, name: entry.name, ...(worktree ? { worktree } : {}), reason: 'orphaned' })
    }
  }
  return orphans
}

/** Options for reporting orphaned worker directories without a ticket store. */
export interface OrphanReportOptions {
  now?: Date
  config?: CleanupConfig
  /** Tickets whose execution directories must not be reported as orphans. */
  tickets?: readonly Pick<Ticket, 'execution'>[]
}

/** Reports directories under the execution root that are not referenced by a ticket and are older than the retention period. */
export async function orphanReport(stateDir: string, options: OrphanReportOptions = {}): Promise<CleanupCandidate[]> {
  const config = normalizeCleanupConfig(options.config)
  const now = options.now ?? new Date()
  const known = new Set<string>()
  for (const ticket of options.tickets ?? []) {
    if (ticket.execution?.directory) known.add(resolve(ticket.execution.directory))
  }
  return scanOrphanDirectories(executionRootsFor(stateDir, config), known, now, config, defaultGit)
}

function hasRunningAssignment(ticket: Ticket): boolean {
  return (ticket.assignments ?? []).some(assignment => assignment.state === 'running')
}

function activeAssignmentReason(ticket: Ticket): string | undefined {
  if (hasRunningAssignment(ticket)) return 'Ticket has a running Assignment'
  if ((ticket.assignments ?? []).some(assignment => assignment.state === 'pending')) return 'Ticket has a pending Assignment'
  if ((ticket.undelivered ?? []).length > 0) return 'Ticket has undelivered inputs'
  return undefined
}

function latestReportState(ticket: Ticket): string | undefined {
  return (ticket.assignments ?? []).findLast(assignment => assignment.report)?.report?.state
}

function resolveRepoRoot(directory: string, metadata: WorktreeMetadata | undefined): string | undefined {
  if (!metadata?.repoRoot) return undefined
  return isAbsolute(metadata.repoRoot) ? resolve(metadata.repoRoot) : resolve(directory, metadata.repoRoot)
}

function isTicketOwnedBranch(branch: string, entry: CleanupPlanEntry, sidecar: WorktreeMetadata | undefined): boolean {
  if (!entry.ticketId || !branch.startsWith('agent/')) return false
  if (branch.length <= 'agent/'.length || branch.includes('..') || branch.endsWith('/') || branch.endsWith('.lock')) return false
  if (!/^agent\/[A-Za-z0-9._/-]+$/.test(branch)) return false
  if (['agent/main', 'agent/master', 'agent/release', 'agent/production', 'agent/protected'].includes(branch)) return false
  if (sidecar?.branch === branch) return true
  const name = entry.name
  const shortId = entry.ticketId.slice(0, 12)
  return branch === `agent/${name}` || branch.endsWith(`/${name}`) || branch.endsWith(`-${shortId}`) || branch.endsWith(`/${shortId}`)
}

/** Host dependencies and test seams for `CleanupService`. */
export interface CleanupServiceHost {
  store: Pick<Store, 'tickets' | 'get' | 'set' | 'keys'>
  stateDir: string
  config?: CleanupConfig
  /** Additional execution root allowed for deletion and orphan scanning. */
  executionRoot?: string
  /** Additional execution roots allowed for deletion and orphan scanning. */
  executionRoots?: readonly string[]
  now?: () => string
  git?: GitRunner
  rm?: (path: string, options?: { recursive?: boolean; force?: boolean }) => Promise<void>
}

/**
 * Plans and executes safe cleanup of ended ticket directories, git worktrees, local `agent/...` branches, and orphan
 * directories under the execution root. Refuses running or open tickets, dirty or untracked worktrees, paths outside the
 * execution root, and main repository roots; `plan` and `run` default to dry-run.
 */
export class CleanupService {
  private readonly stateDir: string
  private readonly git: GitRunner
  private readonly gitInjected: boolean
  private readonly remove: (path: string, options?: { recursive?: boolean; force?: boolean }) => Promise<void>
  private readonly clock: () => string
  private readonly initialConfig: CleanupConfig

  constructor(private readonly host: CleanupServiceHost) {
    this.stateDir = resolve(host.stateDir)
    this.gitInjected = host.git !== undefined
    this.git = host.git ?? defaultGit
    this.remove = host.rm ?? (async (path, options) => { await removePath(path, options ?? { recursive: true, force: true }) })
    this.clock = host.now ?? (() => new Date().toISOString())
    this.initialConfig = host.config ?? {}
  }

  /** Returns the current persisted configuration merged with defaults, ignoring legacy unsafe fields from older saves. */
  config(): ResolvedCleanupConfig {
    const stored = { ...(this.host.store.get<CleanupConfig>(CONFIG_KEY) ?? {}) }
    delete stored.allowDirty
    delete stored.executionRoot
    return normalizeCleanupConfig({ ...this.initialConfig, ...stored })
  }

  /** Persists a partial configuration update under the `cleanup:config` KV key and returns the resolved configuration. */
  configure(partial: CleanupConfig): ResolvedCleanupConfig {
    const next = normalizeCleanupConfig({ ...this.config(), ...partial })
    this.host.store.set(CONFIG_KEY, next)
    return next
  }

  private currentDate(now?: Date): Date {
    const value = now ?? new Date(this.clock())
    if (Number.isNaN(value.getTime())) throw new Error('Cleanup clock returned an invalid date')
    return value
  }

  private allowedRoots(config: ResolvedCleanupConfig = this.config()): string[] {
    const extra = [this.host.executionRoot, ...this.host.executionRoots ?? []]
      .filter((root): root is string => typeof root === 'string' && root.length > 0)
    return executionRootsFor(this.stateDir, config, extra)
  }

  private scanRoots(config: ResolvedCleanupConfig = this.config()): string[] {
    return this.allowedRoots(config)
  }

  private async outsideExecutionRoot(directory: string, config: ResolvedCleanupConfig): Promise<string | undefined> {
    const roots = await Promise.all(this.allowedRoots(config).map(canonicalPath))
    const target = await canonicalPath(directory)
    if (!roots.some(root => isStrictlyInside(root, target))) {
      return `Directory is outside the execution root (${roots.join(', ')})`
    }
    return undefined
  }

  private async evaluateSafety(candidate: CleanupCandidate, ticket: Ticket | undefined, metadata: WorktreeMetadata | undefined,
    config: ResolvedCleanupConfig): Promise<DirectorySafety> {
    const inspected = await inspectDirectorySafetyWith(candidate.directory, { allowDirty: false }, this.git)
    const reasons = [...inspected.reasons]
    if (ticket) {
      if (liveTicket(ticket)) reasons.push('Ticket is still open')
      const activeReason = activeAssignmentReason(ticket)
      if (activeReason) reasons.push(activeReason)
      const reportState = latestReportState(ticket)
      if (!config.allowFailed && (reportState === 'failed' || reportState === 'blocked')) {
        reasons.push('Ticket last reported failed or blocked and is retained for recovery')
      }
    }
    const rootReason = await this.outsideExecutionRoot(candidate.directory, config)
    if (rootReason) reasons.push(rootReason)
    const repoRoot = resolveRepoRoot(candidate.directory, metadata)
    if (repoRoot) {
      const directory = resolve(candidate.directory), repo = resolve(repoRoot)
      if (directory === repo || isStrictlyInside(directory, repo)) {
        reasons.push('Refusing to delete the main repository or a directory that contains it')
      }
    }
    return { safe: reasons.length === 0, dirty: inspected.dirty, untracked: inspected.untracked, reasons: [...new Set(reasons)] }
  }

  /** Builds a dry-run cleanup plan with safety inspections; never deletes anything. */
  async plan(options: { ticketIds?: string[]; now?: Date; includeOrphans?: boolean } = {}): Promise<CleanupPlan> {
    const now = this.currentDate(options.now)
    const nowMs = now.getTime()
    const config = this.config()
    const retentionMs = config.retentionDays * DAY_MS
    const allTickets = this.host.store.tickets.list()
    const selectedIds = options.ticketIds ? new Set(options.ticketIds) : undefined
    const skipped: CleanupSkipped[] = []
    const candidates: CleanupPlanEntry[] = []
    const knownDirectories = new Set<string>()
    for (const ticket of allTickets) {
      if (ticket.execution?.directory) knownDirectories.add(resolve(ticket.execution.directory))
    }
    if (selectedIds) {
      const existing = new Set(allTickets.map(ticket => ticket.id))
      for (const id of selectedIds) if (!existing.has(id)) skipped.push({ ticketId: id, reasons: ['Ticket not found'] })
    }
    for (const ticket of allTickets) {
      if (selectedIds && !selectedIds.has(ticket.id)) continue
      const selected = selectedIds !== undefined
      const execution = ticket.execution
      if (!execution?.directory) {
        if (selected) skipped.push({ ticketId: ticket.id, reasons: ['Ticket has no execution directory'] })
        continue
      }
      const directory = resolve(execution.directory)
      const name = parseTicketWorktreeName(ticket) ?? basename(directory)
      if (!ticket.ended) {
        if (selected) skipped.push({ ticketId: ticket.id, directory, name, reasons: ['Ticket is still open'] })
        continue
      }
      const activeReason = activeAssignmentReason(ticket)
      if (activeReason) {
        if (selected) skipped.push({ ticketId: ticket.id, directory, name, reasons: [activeReason] })
        continue
      }
      const reportState = latestReportState(ticket)
      if (!config.allowFailed && (reportState === 'failed' || reportState === 'blocked')) {
        skipped.push({ ticketId: ticket.id, directory, name, reasons: ['Ticket last reported failed or blocked and is retained for recovery'] })
        continue
      }
      const endedAt = Date.parse(ticket.ended.at)
      if (!Number.isFinite(endedAt)) {
        skipped.push({ ticketId: ticket.id, directory, name, reasons: ['Ticket end time is invalid'] })
        continue
      }
      if (nowMs - endedAt < retentionMs) {
        skipped.push({ ticketId: ticket.id, directory, name, reasons: [`Ticket ended within the ${config.retentionDays}-day retention period`] })
        continue
      }
      const exists = await pathExists(directory)
      const metadata = exists ? await readWorktreeMetadataWith(directory, this.git) : undefined
      const worktree = metadata?.repoRoot && metadata.branch ? { repoRoot: metadata.repoRoot, branch: metadata.branch } : undefined
      const candidate: CleanupCandidate = { ticketId: ticket.id, directory, name, ...(worktree ? { worktree } : {}),
        reason: exists ? 'ended' : 'missing' }
      const safety = await this.evaluateSafety(candidate, ticket, metadata, config)
      const size = exists ? await calculateDiskUsage(directory) : undefined
      candidates.push({ ...candidate, safety, ...(metadata ? { metadata } : {}), ...(size ? { size } : {}) })
    }
    const orphans: CleanupPlanEntry[] = []
    const includeOrphans = options.includeOrphans ?? options.ticketIds === undefined
    if (includeOrphans) {
      const orphanCandidates = await scanOrphanDirectories(this.scanRoots(config), knownDirectories, now, config, this.git)
      for (const candidate of orphanCandidates) {
        const metadata = await readWorktreeMetadataWith(candidate.directory, this.git)
        const worktree = metadata?.repoRoot && metadata.branch ? { repoRoot: metadata.repoRoot, branch: metadata.branch } : undefined
        const entryCandidate: CleanupCandidate = worktree ? { ...candidate, worktree } : candidate
        const safety = await this.evaluateSafety(entryCandidate, undefined, metadata, config)
        const size = await calculateDiskUsage(entryCandidate.directory)
        orphans.push({ ...entryCandidate, safety, ...(metadata ? { metadata } : {}), size })
      }
      candidates.push(...orphans)
    }
    const diskConfig = this.host.executionRoot ? { ...config, executionRoot: this.host.executionRoot } : config
    return { dryRun: true, generatedAt: now.toISOString(), config, candidates, orphans, skipped,
      disk: diskHealth(this.stateDir, diskConfig) }
  }

  /** Reports directories under the execution roots that no ticket references and that exceed the retention period. */
  async orphanReport(stateDir: string = this.stateDir, options: { now?: Date } = {}): Promise<CleanupCandidate[]> {
    const now = this.currentDate(options.now)
    const config = this.config()
    const known = new Set<string>()
    for (const ticket of this.host.store.tickets.list()) {
      if (ticket.execution?.directory) known.add(resolve(ticket.execution.directory))
    }
    const extra = [this.host.executionRoot, ...this.host.executionRoots ?? []]
      .filter((root): root is string => typeof root === 'string' && root.length > 0)
    return scanOrphanDirectories(executionRootsFor(stateDir, config, extra), known, now, config, this.git)
  }

  private async refreshEntry(entry: CleanupPlanEntry, now: Date, config: ResolvedCleanupConfig): Promise<{ entry: CleanupPlanEntry; metadata?: WorktreeMetadata }> {
    const reasons: string[] = []
    let ticket: Ticket | undefined
    if (entry.ticketId) {
      ticket = this.host.store.tickets.get(entry.ticketId)
      if (!ticket) reasons.push('Ticket no longer exists')
      else {
        if (!ticket.ended) reasons.push('Ticket is still open')
        const activeReason = activeAssignmentReason(ticket)
        if (activeReason) reasons.push(activeReason)
        const reportState = latestReportState(ticket)
        if (!config.allowFailed && (reportState === 'failed' || reportState === 'blocked')) {
          reasons.push('Ticket last reported failed or blocked and is retained for recovery')
        }
        const endedAt = ticket.ended ? Date.parse(ticket.ended.at) : Number.NaN
        if (ticket.ended && Number.isFinite(endedAt) && now.getTime() - endedAt < config.retentionDays * DAY_MS) {
          reasons.push(`Ticket ended within the ${config.retentionDays}-day retention period`)
        }
      }
    } else {
      for (const candidateTicket of this.host.store.tickets.list()) {
        if (candidateTicket.execution?.directory && resolve(candidateTicket.execution.directory) === resolve(entry.directory)) {
          reasons.push('Directory belongs to a ticket')
          break
        }
      }
      const info = await stat(entry.directory).catch(() => undefined)
      if (info && now.getTime() - info.mtimeMs < config.retentionDays * DAY_MS) {
        reasons.push(`Directory is within the ${config.retentionDays}-day retention period`)
      }
    }
    const exists = await pathExists(entry.directory)
    const metadata = exists ? await readWorktreeMetadataWith(entry.directory, this.git) : undefined
    const candidate: CleanupCandidate = { ticketId: entry.ticketId, directory: entry.directory, name: entry.name,
      ...(entry.worktree ? { worktree: entry.worktree } : {}), reason: entry.reason }
    const freshCandidate: CleanupCandidate = metadata?.repoRoot && metadata.branch
      ? { ...candidate, worktree: { repoRoot: metadata.repoRoot, branch: metadata.branch } } : candidate
    const safety = await this.evaluateSafety(freshCandidate, ticket, metadata, config)
    const allReasons = [...new Set([...reasons, ...safety.reasons])]
    const updatedSafety: DirectorySafety = { ...safety, safe: allReasons.length === 0, reasons: allReasons }
    const size = exists ? await calculateDiskUsage(entry.directory) : entry.size
    return { entry: { ...freshCandidate, safety: updatedSafety, ...(metadata ? { metadata } : {}), ...(size ? { size } : {}) }, metadata }
  }

  private async deleteEntry(entry: CleanupPlanEntry, metadata: WorktreeMetadata | undefined): Promise<CleanupResult> {
    const reasons: string[] = []
    const directory = resolve(entry.directory)
    const repoRoot = resolveRepoRoot(directory, metadata)
    const isLinkedWorktree = !!repoRoot && resolve(repoRoot) !== directory
      && (this.gitInjected || await pathExists(repoRoot))
    const sidecar = await readSidecar(directory)
    let worktreeRemoved = false
    let branchDeleted = false
    let deleted = false
    if (isLinkedWorktree && repoRoot) {
      let removedByGit = false
      let needsPrune = false
      try {
        await this.git(['worktree', 'remove', '--force', directory], repoRoot)
        removedByGit = true
      } catch (error) {
        reasons.push(`git worktree remove failed: ${errorMessage(error)}`)
      }
      if (!await pathExists(directory)) {
        worktreeRemoved = true
        deleted = true
      } else {
        needsPrune = true
        try {
          await this.remove(directory, { recursive: true, force: true })
          deleted = true
          worktreeRemoved = true
        } catch (error) {
          return { ...entry, dryRun: false, deleted: false, worktreeRemoved, branchDeleted,
            reasons: [...reasons, `Failed to remove directory: ${errorMessage(error)}`] }
        }
      }
      if (!removedByGit || needsPrune) {
        try { await this.git(['worktree', 'prune'], repoRoot) }
        catch (error) { reasons.push(`git worktree prune failed: ${errorMessage(error)}`) }
      }
    } else {
      try {
        await this.remove(directory, { recursive: true, force: true })
        deleted = true
      } catch (error) {
        return { ...entry, dryRun: false, deleted: false, worktreeRemoved, branchDeleted,
          reasons: [...reasons, `Failed to remove directory: ${errorMessage(error)}`] }
      }
    }
    if (deleted && isLinkedWorktree && repoRoot && metadata?.branch && entry.ticketId) {
      const branch = metadata.branch
      if (isTicketOwnedBranch(branch, entry, sidecar)) {
        try {
          await this.git(['branch', '-d', branch], repoRoot)
          branchDeleted = true
        } catch (error) {
          reasons.push(`Branch ${branch} was not deleted: ${errorMessage(error)}`)
        }
      }
    }
    return { ...entry, dryRun: false, deleted, worktreeRemoved, branchDeleted, reasons }
  }

  /** Runs cleanup; reports only unless `dryRun: false` is explicitly passed. */
  async run(options: { dryRun?: boolean; ticketIds?: string[]; now?: Date } = {}): Promise<CleanupReport> {
    const dryRun = options.dryRun ?? true
    const now = this.currentDate(options.now)
    const config = this.config()
    const plan = await this.plan({ ...(options.ticketIds ? { ticketIds: options.ticketIds } : {}), now,
      includeOrphans: options.ticketIds === undefined })
    const results: CleanupResult[] = []
    const deleted: string[] = []
    const skipped: CleanupSkipped[] = []
    const warnings = [...plan.disk.warnings]
    for (const entry of plan.candidates) {
      if (dryRun) {
        const reasons = [...entry.safety.reasons]
        results.push({ ...entry, dryRun: true, deleted: false, worktreeRemoved: false, branchDeleted: false, reasons })
        if (!entry.safety.safe) skipped.push({ ticketId: entry.ticketId || undefined, directory: entry.directory, name: entry.name, reasons })
        continue
      }
      const refreshed = await this.refreshEntry(entry, now, config)
      if (!refreshed.entry.safety.safe) {
        const reasons = [...refreshed.entry.safety.reasons]
        results.push({ ...refreshed.entry, dryRun: false, deleted: false, worktreeRemoved: false, branchDeleted: false, reasons })
        skipped.push({ ticketId: entry.ticketId || undefined, directory: entry.directory, name: entry.name, reasons })
        continue
      }
      const result = await this.deleteEntry(refreshed.entry, refreshed.metadata)
      results.push(result)
      if (result.deleted) deleted.push(result.directory)
      else skipped.push({ ticketId: result.ticketId || undefined, directory: result.directory, name: result.name, reasons: result.reasons })
    }
    return { dryRun, generatedAt: now.toISOString(), plan, results, deleted, skipped, warnings }
  }
}

/** A DSH Workspace registration shape consumed by the worker workspace cleanup helpers. */
export interface WorkerDshWorkspace {
  readonly id: string
  readonly path?: string
  readonly sessionIds?: readonly string[]
}

/** DSH workspace registry surface used by the worker workspace cleanup helpers. */
export interface WorkerDshRegistry {
  list?(): readonly WorkerDshWorkspace[] | Promise<readonly WorkerDshWorkspace[]>
  delete?(id: string): boolean | void | Promise<boolean | void>
  archiveSession?(sessionId: string, options?: { stopActivity?: boolean }): Promise<void> | void
  archivedSessionIds?: readonly string[]
}

/** Context surface used by the worker DSH workspace cleanup helpers. */
export interface WorkerDshContext {
  readonly workspaceRegistry?: WorkerDshRegistry
  readonly agents?: { get?(sessionId: string): { readonly status?: string } | undefined }
  readonly sessionPersistence?: unknown
  readonly sessionController?: unknown
}

function isSkippableArchiveError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'WorkspaceActiveSessionError' || error.name === 'WorkspaceUnknownSessionError') return true
  const text = error.message.toLowerCase()
  return text.includes('is active') || text.includes('active (') || text.includes('no such session') || text.includes('not found')
}

/**
 * Archives a worker DSH Session through the Workspace registry API when it is idle or not loaded.
 * Active or unknown Sessions and contexts without `archiveSession` are skipped without error.
 */
export async function archiveWorkerDshSession(ctx: WorkerDshContext | undefined, sessionId: string): Promise<'archived' | 'skipped' | 'error'> {
  const registry = ctx?.workspaceRegistry
  if (!registry || typeof registry.archiveSession !== 'function') return 'skipped'
  const agent = ctx?.agents?.get?.(sessionId)
  if (agent && agent.status !== 'idle') return 'skipped'
  try {
    await registry.archiveSession(sessionId)
    return 'archived'
  } catch (error) {
    return isSkippableArchiveError(error) ? 'skipped' : 'error'
  }
}

/**
 * Removes DSH Workspace registrations whose paths are inside `executionRoot` through the Workspace registry API,
 * archiving their idle worker Sessions first (resolved through `options.isWorkerSession` when supplied, so remapped
 * actual Session IDs are recognized). It never deletes directories or Session logs; dry-run reports matching ids only.
 */
export async function cleanupWorkerDshWorkspaces(ctx: WorkerDshContext | undefined, executionRoot: string,
  options: { dryRun?: boolean; projectId?: string; isWorkerSession?: (sessionId: string) => boolean } = {}): Promise<string[]> {
  const registry = ctx?.workspaceRegistry
  if (!registry || typeof registry.list !== 'function') return []
  let workspaces: readonly WorkerDshWorkspace[]
  try {
    const listed = await registry.list()
    if (!Array.isArray(listed)) return []
    workspaces = listed
  } catch { return [] }
  const matching = workspaces.filter(workspace => typeof workspace?.path === 'string' && isPathWithinSync(executionRoot, workspace.path))
  if (options.dryRun) return matching.map(workspace => String(workspace.id))
  if (typeof registry.delete !== 'function') return []
  const removed: string[] = []
  const isWorker = (sessionId: string): boolean => options.isWorkerSession
    ? options.isWorkerSession(sessionId)
    : ticketOfSession(sessionId, options.projectId ?? 'default') !== undefined
  for (const workspace of matching) {
    for (const sessionId of workspace.sessionIds ?? []) {
      if (isWorker(String(sessionId))) await archiveWorkerDshSession(ctx, String(sessionId))
    }
    try {
      const result = await registry.delete(workspace.id)
      if (result !== false) removed.push(String(workspace.id))
    } catch { /* Leave this registration for a later bootstrap scan. */ }
  }
  return removed
}

/** Startup/recovery guard that removes worker DSH Workspace registrations under `executionRoot`; dry-run reports only. */
export async function bootstrapGuard(ctx: WorkerDshContext | undefined, executionRoot: string,
  options: { dryRun?: boolean; projectId?: string; isWorkerSession?: (sessionId: string) => boolean } = {}): Promise<string[]> {
  return cleanupWorkerDshWorkspaces(ctx, executionRoot, options)
}
