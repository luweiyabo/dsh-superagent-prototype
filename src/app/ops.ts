/** Deployment operations: diagnostics, consistent SQLite backups, verification, isolated restore, and upgrade checks. */
import { createHash } from 'node:crypto'
import {
  accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, statfsSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { OLDEST_SCHEMA, SCHEMA_VERSION, tooOld } from './migration.ts'
import type { KVLike } from './metrics.ts'
import { isValidProjectId } from './projects.ts'

/** One project database entry in a multi-project host backup manifest. */
export interface BackupProjectEntry {
  id: string
  database: string
  files?: string[]
}

/** Backup manifest written inside each backup directory; version 1 is a single-project backup and version 2 is a host backup. */
export interface BackupManifest {
  version: 1 | 2
  createdAt: string
  database?: string
  wal?: string
  projects?: BackupProjectEntry[]
  stateFiles?: string[]
  checksums?: Record<string, string>
  label?: string
  schemaVersion?: number
  bytes?: number
}

/** Metadata for one backup directory. */
export interface BackupRecord {
  id: string
  label?: string
  at: string
  path: string
  bytes: number
  schemaVersion?: number
  manifest: BackupManifest
}

/** Result of one operational diagnostic check. */
export interface DiagnosticCheck {
  id: string
  state: 'ok' | 'warn' | 'error'
  detail: string
}

/** Filesystem usage snapshot for the state directory's volume. */
export interface DiskStatus {
  freeBytes?: number
  totalBytes?: number
  usedRatio?: number
  lowDisk: boolean
}

/** Diagnostics report for a deployment's state directory. */
export interface OpsDiagnostics {
  at: string
  stateDir: string
  databasePath: string
  databaseBytes: number
  walBytes: number
  disk: DiskStatus
  checks: DiagnosticCheck[]
  backups: BackupRecord[]
}

/** Editable operations configuration. */
export interface OpsConfig {
  lowDiskPercent?: number
  maxBackups?: number
  backupDir?: string
  retentionDays?: number
}

/** Effective operations configuration with defaults resolved. */
export interface ResolvedOpsConfig {
  lowDiskPercent: number
  maxBackups: number
  backupDir: string
  retentionDays?: number
}

/** Minimal store contract needed by operations; the SQLite Store satisfies it. */
export interface OpsStore {
  db: { exec(sql: string): unknown }
  get?<V>(key: string): V | undefined
  set?<V>(key: string, value: V): void
  keys?(prefix: string): string[]
}

/** Construction options for {@link OpsService}. */
export interface OpsOptions {
  stateDir: string
  store?: OpsStore
  schemaVersion?: number
  now?: () => string
  lowDiskPercent?: number
  backupDir?: string
  maxBackups?: number
  retentionDays?: number
  kv?: KVLike
  databasePath?: string
  stateFiles?: string[]
}

/** One registered project supplied to a host backup, with an optional live SQLite executor for coordinated snapshots. */
export interface HostBackupProject {
  id: string
  stateDir: string
  databasePath: string
  live?: { exec(sql: string): unknown }
}

/** Options for {@link OpsService.backupHost}. */
export interface HostBackupOptions {
  label?: string
  projects: readonly HostBackupProject[]
}

/** Options for {@link OpsService.restoreBackup}. */
export interface RestoreOptions {
  dryRun?: boolean
  restoreDir?: string
}

/** Outcome of restoring a backup into an isolated directory. */
export interface RestoreResult {
  restored: boolean
  path?: string
  checks: DiagnosticCheck[]
}

/** Outcome of checking whether this build can upgrade the database. */
export interface UpgradeCheckResult {
  ok: boolean
  requiredSchema: number
  schemaVersion?: number
  migrationStatus: 'current' | 'upgrade_required' | 'too_old' | 'too_new' | 'unknown'
  checks: DiagnosticCheck[]
}

const CONFIG_KEY = 'ops:config'
const DEFAULT_STATE_FILES = ['workspaces.json', 'ops-config.json']
const PROJECT_STATE_FILES = ['workspaces.json', 'ops-config.json', 'env.json']
const HOST_STATE_DEFAULTS: Readonly<Record<string, string>> = {
  'projects.json': `${JSON.stringify({ version: 1, projects: [] }, null, 2)}\n`,
  'host-config.json': `${JSON.stringify({ version: 1 }, null, 2)}\n`,
  'entry-bindings.json': `${JSON.stringify({ version: 1, bindings: [], feishuDefaults: {} }, null, 2)}\n`,
}
const WAL_WARN_BYTES = 64 * 1024 * 1024
const CHECKSUM_PATTERN = /^[0-9a-f]{64}$/i

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function definedFields<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Partial<T>
}

function fileSize(path: string): number {
  try {
    const stats = statSync(path)
    return stats.isFile() ? stats.size : 0
  } catch {
    return 0
  }
}

/** Accepts only a plain file name that stays inside the backup directory. */
function safeName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value !== '.' && value !== '..'
    && !value.includes('/') && !value.includes('\\') && basename(value) === value
}

/** Accepts a relative slash-separated path made only of safe basename segments. */
function safeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\\') || value.includes('\0') || isAbsolute(value)) return false
  const segments = value.split('/')
  return segments.every(segment => safeName(segment))
}

function insideDirectory(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function escapeSql(value: string): string {
  return value.replace(/'/g, "''")
}

function hashFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  try { chmodSync(path, 0o700) } catch { /* Best effort on filesystems without POSIX modes. */ }
}

function chmodPrivateFile(path: string): void {
  try { chmodSync(path, 0o600) } catch { /* Best effort on filesystems without POSIX modes. */ }
}

function writePrivateFile(path: string, content: string): void {
  writeFileSync(path, content, { encoding: 'utf8', mode: 0o600 })
  chmodPrivateFile(path)
}

function copyPrivateFile(source: string, destination: string): void {
  ensurePrivateDir(dirname(destination))
  copyFileSync(source, destination)
  chmodPrivateFile(destination)
}

/** Resolves a relative backup path through each component, rejecting symlinks and escapes from the backup root. */
function containedPath(root: string, relativePath: string): string {
  if (!safeRelativePath(relativePath)) throw new Error(`Unsafe backup path: ${String(relativePath)}`)
  const resolvedRoot = resolve(root)
  const rootStats = lstatSync(resolvedRoot)
  if (rootStats.isSymbolicLink()) throw new Error(`Refusing symbolic link at ${resolvedRoot}`)
  if (!rootStats.isDirectory()) throw new Error(`Backup path is not a directory: ${resolvedRoot}`)
  let current = resolvedRoot
  for (const segment of relativePath.split('/')) {
    current = join(current, segment)
    const stats = lstatSync(current)
    if (stats.isSymbolicLink()) throw new Error(`Refusing symbolic link at ${current}`)
  }
  const realRoot = realpathSync(resolvedRoot)
  const real = realpathSync(current)
  if (real === realRoot || !insideDirectory(realRoot, real)) throw new Error(`Backup file escapes its directory: ${relativePath}`)
  return current
}

function containedRegularFile(root: string, relativePath: string): { ok: true; path: string } | { ok: false; detail: string } {
  try {
    const path = containedPath(root, relativePath)
    const stats = lstatSync(path)
    if (!stats.isFile()) return { ok: false, detail: `Backup entry is not a regular file: ${relativePath}` }
    return { ok: true, path }
  } catch (error) {
    return { ok: false, detail: `Unsafe backup file ${relativePath}: ${errorMessage(error)}` }
  }
}

function findSymlink(root: string): string | undefined {
  try {
    const stats = lstatSync(root)
    if (stats.isSymbolicLink()) return root
    if (stats.isDirectory()) {
      for (const name of readdirSync(root)) {
        const found = findSymlink(join(root, name))
        if (found) return found
      }
    }
  } catch {
    return root
  }
  return undefined
}

/** Checks that no existing component from root through target is a symbolic link or a non-directory. */
function symlinkInPath(root: string, target: string): string | undefined {
  const rel = relative(resolve(root), resolve(target))
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  let current = resolve(root)
  try {
    if (lstatSync(current).isSymbolicLink()) return `Refusing symbolic link at ${current}`
  } catch { return undefined }
  for (const segment of rel.split(sep)) {
    current = join(current, segment)
    try {
      const stats = lstatSync(current)
      if (stats.isSymbolicLink()) return `Refusing symbolic link at ${current}`
      if (!stats.isDirectory()) return `Restore path is not a directory: ${current}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      return errorMessage(error)
    }
  }
  return undefined
}

function expectedManifestPayloads(manifest: BackupManifest): string[] {
  const paths: string[] = []
  const add = (path: string | undefined): void => {
    if (path && !paths.includes(path)) paths.push(path)
  }
  add(manifest.database)
  add(manifest.wal)
  for (const file of manifest.stateFiles ?? []) add(file)
  for (const project of manifest.projects ?? []) {
    add(`projects/${project.id}/${project.database}`)
    for (const file of project.files ?? []) add(`projects/${project.id}/${file}`)
  }
  return paths
}

function resolveOpsConfig(stateDir: string, stored: OpsConfig | undefined, explicit: OpsConfig): ResolvedOpsConfig {
  const merged: OpsConfig = { ...(stored ?? {}), ...definedFields(explicit) }
  const backupDir = merged.backupDir
    ? (isAbsolute(merged.backupDir) ? merged.backupDir : join(stateDir, merged.backupDir))
    : join(stateDir, 'backups')
  return {
    lowDiskPercent: Math.min(100, Math.max(0, merged.lowDiskPercent ?? 10)),
    maxBackups: Math.max(1, Math.floor(merged.maxBackups ?? 10)),
    backupDir,
    ...(merged.retentionDays !== undefined ? { retentionDays: Math.max(0, merged.retentionDays) } : {}),
  }
}

function readSchemaFromDatabase(path: string): number | undefined {
  if (!existsSync(path)) return undefined
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(path, { readOnly: true })
    const row = db.prepare("SELECT value FROM kv WHERE key = 'schema'").get() as { value?: unknown } | undefined
    if (!row || typeof row.value !== 'string') return undefined
    try {
      const parsed: unknown = JSON.parse(row.value)
      if (typeof parsed === 'number' && Number.isFinite(parsed)) return parsed
    } catch {
      // Legacy databases stored the plain version text.
    }
    const numeric = Number(row.value)
    return Number.isFinite(numeric) ? numeric : undefined
  } catch {
    return undefined
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

function backupPayloadBytes(path: string, manifest: Partial<BackupManifest>): number {
  let bytes = 0
  if (typeof manifest.database === 'string') bytes += fileSize(join(path, manifest.database))
  if (typeof manifest.wal === 'string') bytes += fileSize(join(path, manifest.wal))
  if (Array.isArray(manifest.stateFiles)) {
    for (const file of manifest.stateFiles) if (typeof file === 'string') bytes += fileSize(join(path, file))
  }
  if (Array.isArray(manifest.projects)) {
    for (const project of manifest.projects) {
      if (!isObject(project)) continue
      if (typeof project.id === 'string' && typeof project.database === 'string') {
        bytes += fileSize(join(path, 'projects', project.id, project.database))
      }
      if (Array.isArray(project.files)) {
        for (const file of project.files) {
          if (typeof file === 'string') bytes += fileSize(join(path, 'projects', String(project.id), file))
        }
      }
    }
  }
  return bytes
}

function diskUsage(stateDir: string): { freeBytes?: number; totalBytes?: number } {
  for (const candidate of [stateDir, dirname(stateDir)]) {
    try {
      const stats = statfsSync(candidate)
      const total = Number(stats.blocks) * Number(stats.bsize)
      const free = Number(stats.bavail) * Number(stats.bsize)
      if (Number.isFinite(total) && Number.isFinite(free) && total > 0) return { freeBytes: free, totalBytes: total }
    } catch {
      // Try the parent directory when the state directory does not exist yet.
    }
  }
  return {}
}

function diskDetail(disk: DiskStatus, thresholdPercent: number): string {
  if (disk.freeBytes === undefined || disk.totalBytes === undefined || disk.totalBytes <= 0) return 'Disk usage unavailable'
  const freePercent = (disk.freeBytes / disk.totalBytes) * 100
  const usedPercent = (disk.usedRatio ?? 0) * 100
  return `Free ${freePercent.toFixed(1)}% (${disk.freeBytes} of ${disk.totalBytes} bytes), used ${usedPercent.toFixed(1)}%, low-disk threshold ${thresholdPercent}%`
}

/**
 * Provides operational diagnostics, consistent SQLite backups via `VACUUM INTO`, backup verification, isolated restore, and upgrade checks.
 * Single-project backups use manifest version 1; host backups (`backupHost`) add version 2 manifests with per-project databases,
 * checksums and private permissions. Restores never overwrite the live database: they restore into a separate directory for a clean
 * deployment and reject path traversal and symlink escapes.
 */
export class OpsService {
  private readonly stateDir: string
  private readonly databasePath: string
  private readonly store?: OpsStore
  private readonly kv?: KVLike
  private readonly clock: () => string
  private readonly schemaVersionOverride?: number
  private readonly stateFiles: string[]
  private current: ResolvedOpsConfig

  constructor(options: OpsOptions) {
    this.stateDir = options.stateDir
    this.databasePath = options.databasePath ?? join(options.stateDir, 'orchestrator.sqlite')
    this.store = options.store
    this.kv = options.kv
    this.clock = options.now ?? (() => new Date().toISOString())
    this.schemaVersionOverride = options.schemaVersion
    this.stateFiles = options.stateFiles ?? DEFAULT_STATE_FILES
    const stored = this.readStoredConfig()
    const explicit: OpsConfig = {
      ...(options.lowDiskPercent !== undefined ? { lowDiskPercent: options.lowDiskPercent } : {}),
      ...(options.maxBackups !== undefined ? { maxBackups: options.maxBackups } : {}),
      ...(options.backupDir !== undefined ? { backupDir: options.backupDir } : {}),
      ...(options.retentionDays !== undefined ? { retentionDays: options.retentionDays } : {}),
    }
    this.current = resolveOpsConfig(this.stateDir, stored, explicit)
  }

  private readStoredConfig(): OpsConfig | undefined {
    try {
      if (this.kv) return this.kv.get<OpsConfig>(CONFIG_KEY)
      if (this.store?.get) return this.store.get<OpsConfig>(CONFIG_KEY)
    } catch {
      // Fall back to defaults when configuration storage is unavailable.
    }
    return undefined
  }

  private writeStoredConfig(config: ResolvedOpsConfig): void {
    const stored: OpsConfig = {
      lowDiskPercent: config.lowDiskPercent,
      maxBackups: config.maxBackups,
      backupDir: config.backupDir,
      ...(config.retentionDays !== undefined ? { retentionDays: config.retentionDays } : {}),
    }
    if (this.kv) this.kv.set(CONFIG_KEY, stored)
    else if (this.store?.set) this.store.set(CONFIG_KEY, stored)
  }

  /** Returns a copy of the effective operations configuration. */
  config(): ResolvedOpsConfig {
    return { ...this.current }
  }

  /** Merges a partial operations configuration, persists it when KV or store KV is available, and returns the effective configuration. */
  configure(partial: OpsConfig): ResolvedOpsConfig {
    const next = resolveOpsConfig(this.stateDir, this.current, definedFields(partial))
    this.writeStoredConfig(next)
    this.current = next
    return this.config()
  }

  private stateDirCheck(): DiagnosticCheck {
    try {
      const stats = statSync(this.stateDir)
      if (!stats.isDirectory()) return { id: 'stateDir', state: 'error', detail: `State path is not a directory: ${this.stateDir}` }
      accessSync(this.stateDir, constants.W_OK)
      return { id: 'stateDir', state: 'ok', detail: `State directory is writable: ${this.stateDir}` }
    } catch (error) {
      return { id: 'stateDir', state: 'error', detail: `State directory is not writable: ${errorMessage(error)}` }
    }
  }

  private diskStatus(): DiskStatus {
    const usage = diskUsage(this.stateDir)
    if (usage.freeBytes === undefined || usage.totalBytes === undefined || usage.totalBytes <= 0) return { lowDisk: false }
    const freeRatio = usage.freeBytes / usage.totalBytes
    const usedRatio = Math.max(0, Math.min(1, 1 - freeRatio))
    return {
      freeBytes: usage.freeBytes,
      totalBytes: usage.totalBytes,
      usedRatio,
      lowDisk: freeRatio * 100 < this.current.lowDiskPercent,
    }
  }

  private currentSchemaVersion(): number | undefined {
    if (this.schemaVersionOverride !== undefined) return this.schemaVersionOverride
    try {
      if (this.store?.get) {
        const value = this.store.get<unknown>('schema')
        if (typeof value === 'number' && Number.isFinite(value)) return value
        if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
      }
      if (this.kv) {
        const value = this.kv.get<unknown>('schema')
        if (typeof value === 'number' && Number.isFinite(value)) return value
      }
    } catch {
      // Fall through to reading the database file.
    }
    return readSchemaFromDatabase(this.databasePath)
  }

  private schemaDiagnostic(schema: number | undefined): DiagnosticCheck {
    if (schema === undefined) return { id: 'schema', state: 'warn', detail: 'Schema version unavailable' }
    if (schema > SCHEMA_VERSION) return { id: 'schema', state: 'error', detail: `Database schema ${schema} is newer than this build (${SCHEMA_VERSION})` }
    if (schema < OLDEST_SCHEMA) return { id: 'schema', state: 'error', detail: tooOld(schema) }
    if (schema < SCHEMA_VERSION) return { id: 'schema', state: 'warn', detail: `Database schema ${schema} will be migrated to ${SCHEMA_VERSION}` }
    return { id: 'schema', state: 'ok', detail: `Database schema ${schema} is current` }
  }

  /** Collects database, WAL, state directory, disk, schema, and backup diagnostics. */
  diagnostics(): OpsDiagnostics {
    const at = this.clock()
    const databaseBytes = fileSize(this.databasePath)
    const walBytes = fileSize(`${this.databasePath}-wal`)
    const disk = this.diskStatus()
    const checks: DiagnosticCheck[] = []
    checks.push(this.stateDirCheck())
    checks.push(existsSync(this.databasePath)
      ? { id: 'database', state: 'ok', detail: `Database present (${databaseBytes} bytes)` }
      : { id: 'database', state: 'error', detail: `Database not found at ${this.databasePath}` })
    checks.push(walBytes > WAL_WARN_BYTES
      ? { id: 'wal', state: 'warn', detail: `WAL is ${walBytes} bytes (above ${WAL_WARN_BYTES}); run PRAGMA wal_checkpoint(TRUNCATE)` }
      : { id: 'wal', state: 'ok', detail: walBytes ? `WAL is ${walBytes} bytes` : 'No WAL backlog' })
    const diskMessage = diskDetail(disk, this.current.lowDiskPercent)
    checks.push(disk.lowDisk
      ? { id: 'disk', state: 'warn', detail: diskMessage }
      : { id: 'disk', state: disk.freeBytes === undefined ? 'warn' : 'ok', detail: diskMessage })
    checks.push(this.schemaDiagnostic(this.currentSchemaVersion()))
    return {
      at,
      stateDir: this.stateDir,
      databasePath: this.databasePath,
      databaseBytes,
      walBytes,
      disk,
      checks,
      backups: this.backups(),
    }
  }

  private readBackup(id: string): BackupRecord | undefined {
    const path = join(this.current.backupDir, id)
    try {
      if (!safeName(id)) return undefined
      const directoryStats = lstatSync(path)
      if (directoryStats.isSymbolicLink() || !directoryStats.isDirectory()) return undefined
      const manifestPath = join(path, 'manifest.json')
      const manifestStats = lstatSync(manifestPath)
      if (manifestStats.isSymbolicLink() || !manifestStats.isFile()) return undefined
      const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (!isObject(raw)) return undefined
      if (raw.version !== 1 && raw.version !== 2) return undefined
      if (typeof raw.createdAt !== 'string' || raw.createdAt.length === 0) return undefined
      if (raw.version === 2) {
        if (!Array.isArray(raw.projects)) return undefined
        if (raw.checksums === undefined || !isObject(raw.checksums)) return undefined
      }
      const manifest: BackupManifest = { version: raw.version, createdAt: raw.createdAt }
      if (raw.database !== undefined) {
        if (!safeName(raw.database)) return undefined
        manifest.database = raw.database
      }
      if (raw.version === 1 && manifest.database === undefined) return undefined
      if (raw.wal !== undefined) {
        if (!safeName(raw.wal)) return undefined
        manifest.wal = raw.wal
      }
      if (raw.stateFiles !== undefined) {
        if (!Array.isArray(raw.stateFiles) || raw.stateFiles.some(item => !safeName(item))) return undefined
        manifest.stateFiles = [...raw.stateFiles] as string[]
      }
      if (raw.projects !== undefined) {
        if (raw.version !== 2 || !Array.isArray(raw.projects)) return undefined
        const projects: BackupProjectEntry[] = []
        const seen = new Set<string>()
        for (const item of raw.projects) {
          if (!isObject(item)) return undefined
          if (!isValidProjectId(item.id)) return undefined
          if (!safeName(item.database)) return undefined
          if (item.files !== undefined && (!Array.isArray(item.files) || item.files.some(file => !safeName(file)))) return undefined
          if (seen.has(item.id)) return undefined
          seen.add(item.id)
          const entry: BackupProjectEntry = { id: item.id, database: item.database }
          if (Array.isArray(item.files) && item.files.length) entry.files = [...item.files] as string[]
          projects.push(entry)
        }
        manifest.projects = projects
      }
      if (raw.checksums !== undefined) {
        if (raw.version !== 2 || !isObject(raw.checksums)) return undefined
        const checksums: Record<string, string> = {}
        for (const [key, value] of Object.entries(raw.checksums)) {
          if (!safeRelativePath(key) || typeof value !== 'string' || !CHECKSUM_PATTERN.test(value)) return undefined
          checksums[key] = value
        }
        manifest.checksums = checksums
      }
      if (raw.label !== undefined) {
        if (typeof raw.label !== 'string') return undefined
        manifest.label = raw.label
      }
      if (raw.schemaVersion !== undefined) {
        if (typeof raw.schemaVersion !== 'number' || !Number.isFinite(raw.schemaVersion)) return undefined
        manifest.schemaVersion = raw.schemaVersion
      }
      if (raw.bytes !== undefined) {
        if (typeof raw.bytes !== 'number' || !Number.isFinite(raw.bytes)) return undefined
        manifest.bytes = raw.bytes
      }
      const bytes = typeof manifest.bytes === 'number' ? manifest.bytes : backupPayloadBytes(path, manifest)
      return {
        id,
        ...(manifest.label !== undefined ? { label: manifest.label } : {}),
        at: manifest.createdAt,
        path,
        bytes,
        ...(manifest.schemaVersion !== undefined ? { schemaVersion: manifest.schemaVersion } : {}),
        manifest,
      }
    } catch {
      return undefined
    }
  }

  /** Lists readable backups newest first, skipping directories with missing or corrupt manifests. */
  backups(): BackupRecord[] {
    const directory = this.current.backupDir
    if (!existsSync(directory)) return []
    const records: BackupRecord[] = []
    try {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const record = this.readBackup(entry.name)
        if (record) records.push(record)
      }
    } catch {
      return []
    }
    return records.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
  }

  private nextBackupId(at: string): string {
    const stamp = at.replace(/[-:.]/g, '')
    let sequence = 1
    while (existsSync(join(this.current.backupDir, `${stamp}-${String(sequence).padStart(3, '0')}`))) sequence++
    return `${stamp}-${String(sequence).padStart(3, '0')}`
  }

  private snapshotDatabase(target: string, backupDir: string, databaseFile: string): { ok: boolean; wal?: string } {
    if (this.store?.db) {
      try {
        this.store.db.exec(`VACUUM INTO '${escapeSql(target)}'`)
        if (existsSync(target) && fileSize(target) > 0) {
          chmodPrivateFile(target)
          return { ok: true }
        }
      } catch {
        // Fall back to a checkpointed file copy when VACUUM INTO is unavailable.
      }
    }
    if (!existsSync(this.databasePath)) return { ok: false }
    try {
      if (this.store?.db) {
        try { this.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* ignore */ }
      }
      copyFileSync(this.databasePath, target)
      chmodPrivateFile(target)
      const liveWal = `${this.databasePath}-wal`
      if (existsSync(liveWal) && fileSize(liveWal) > 0) {
        const walName = `${databaseFile}-wal`
        const destination = join(backupDir, walName)
        copyFileSync(liveWal, destination)
        chmodPrivateFile(destination)
        return { ok: true, wal: walName }
      }
      return { ok: true }
    } catch {
      return { ok: false }
    }
  }

  private snapshotProjectDatabase(databasePath: string, liveExec: ((sql: string) => unknown) | undefined, target: string,
    backupDir: string, databaseFile: string): { ok: boolean; extraFiles?: string[] } {
    const vacuumSql = `VACUUM INTO '${escapeSql(target)}'`
    const succeeded = (): boolean => {
      if (!existsSync(target) || fileSize(target) <= 0) return false
      chmodPrivateFile(target)
      return true
    }
    if (liveExec) {
      try {
        liveExec(vacuumSql)
        if (succeeded()) return { ok: true }
      } catch { /* Fall through to a fresh connection and checkpoint/copy. */ }
    }
    if (!existsSync(databasePath)) return { ok: false }
    try {
      if (existsSync(target)) rmSync(target, { force: true })
    } catch { /* Best effort cleanup before retrying. */ }
    {
      let db: DatabaseSync | undefined
      try {
        db = new DatabaseSync(databasePath)
        try {
          db.exec(vacuumSql)
          if (succeeded()) return { ok: true }
        } catch { /* Fall through to checkpoint/copy. */ }
      } catch {
        // Fall through to checkpoint/copy.
      } finally {
        try { db?.close() } catch { /* ignore */ }
      }
    }
    try {
      if (liveExec) {
        try { liveExec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* ignore */ }
      } else {
        let db: DatabaseSync | undefined
        try {
          db = new DatabaseSync(databasePath)
          try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* ignore */ }
        } finally {
          try { db?.close() } catch { /* ignore */ }
        }
      }
      copyFileSync(databasePath, target)
      chmodPrivateFile(target)
      const liveWal = `${databasePath}-wal`
      if (existsSync(liveWal) && fileSize(liveWal) > 0) {
        const walName = `${databaseFile}-wal`
        const destination = join(backupDir, walName)
        copyFileSync(liveWal, destination)
        chmodPrivateFile(destination)
        return { ok: true, extraFiles: [walName] }
      }
      return { ok: true }
    } catch {
      return { ok: false }
    }
  }

  /** Creates a consistent single-project backup directory with a version 1 manifest, optional non-sensitive state files, and retention pruning. */
  backup(label?: string): BackupRecord {
    const at = this.clock()
    const backupRoot = this.current.backupDir
    ensurePrivateDir(backupRoot)
    const id = this.nextBackupId(at)
    const path = join(backupRoot, id)
    ensurePrivateDir(path)
    const databaseFile = 'orchestrator.sqlite'
    const targetDatabase = join(path, databaseFile)
    const snapshot = this.snapshotDatabase(targetDatabase, path, databaseFile)
    if (!snapshot.ok) {
      try { rmSync(path, { recursive: true, force: true }) } catch { /* ignore */ }
      throw new Error(`Cannot back up database at ${this.databasePath}`)
    }
    const copiedState: string[] = []
    for (const name of this.stateFiles) {
      if (!name || isAbsolute(name) || name.includes('..')) continue
      const source = join(this.stateDir, name)
      try {
        if (!existsSync(source) || !statSync(source).isFile()) continue
        const destination = join(path, name)
        copyPrivateFile(source, destination)
        copiedState.push(name)
      } catch {
        // Optional state files that cannot be read do not block the database backup.
      }
    }
    const schemaVersion = this.currentSchemaVersion()
    const bytes = fileSize(targetDatabase)
      + (snapshot.wal ? fileSize(join(path, snapshot.wal)) : 0)
      + copiedState.reduce((total, name) => total + fileSize(join(path, name)), 0)
    const manifest: BackupManifest = {
      database: databaseFile,
      ...(snapshot.wal ? { wal: snapshot.wal } : {}),
      ...(copiedState.length ? { stateFiles: copiedState } : {}),
      createdAt: at,
      version: 1,
      ...(label ? { label } : {}),
      ...(schemaVersion !== undefined ? { schemaVersion } : {}),
      bytes,
    }
    writePrivateFile(join(path, 'manifest.json'), JSON.stringify(manifest, null, 2))
    this.pruneBackups()
    return {
      id,
      ...(label ? { label } : {}),
      at,
      path,
      bytes,
      ...(schemaVersion !== undefined ? { schemaVersion } : {}),
      manifest,
    }
  }

  /**
   * Creates a consistent host backup with a version 2 manifest under `<stateDir>/backups/<id>/`. Copies host state files
   * (such as `projects.json`, `host-config.json` and `entry-bindings.json`), each project's database and safe project
   * state files, and records SHA-256 checksums for every payload file.
   */
  backupHost(options: HostBackupOptions): BackupRecord {
    const projects = options.projects ?? []
    const seen = new Set<string>()
    for (const project of projects) {
      if (!isValidProjectId(project.id)) throw new Error(`Invalid project id: ${String(project.id)}`)
      if (seen.has(project.id)) throw new Error(`Duplicate project id: ${project.id}`)
      seen.add(project.id)
    }
    const at = this.clock()
    const backupRoot = this.current.backupDir
    ensurePrivateDir(backupRoot)
    const id = this.nextBackupId(at)
    const path = join(backupRoot, id)
    ensurePrivateDir(path)
    const checksums: Record<string, string> = {}
    let bytes = 0
    const recordChecksum = (relativePath: string, absolutePath: string): void => {
      checksums[relativePath] = hashFile(absolutePath)
      bytes += fileSize(absolutePath)
    }
    try {
      const copiedState: string[] = []
      for (const name of this.stateFiles) {
        if (!name || !safeName(name)) continue
        const source = join(this.stateDir, name)
        try {
          const destination = join(path, name)
          if (existsSync(source) && !lstatSync(source).isSymbolicLink() && lstatSync(source).isFile()) {
            copyPrivateFile(source, destination)
          } else if (HOST_STATE_DEFAULTS[name] !== undefined) {
            writePrivateFile(destination, HOST_STATE_DEFAULTS[name]!)
          } else continue
          copiedState.push(name)
          recordChecksum(name, destination)
        } catch {
          // Optional host state files that cannot be read do not block the database backup.
        }
      }
      const projectEntries: BackupProjectEntry[] = []
      for (const project of projects) {
        if (!existsSync(project.databasePath)) continue
        const projectBackupDir = join(path, 'projects', project.id)
        ensurePrivateDir(projectBackupDir)
        const databaseFile = 'orchestrator.sqlite'
        const targetDatabase = join(projectBackupDir, databaseFile)
        const snapshot = this.snapshotProjectDatabase(project.databasePath, project.live?.exec, targetDatabase, projectBackupDir, databaseFile)
        if (!snapshot.ok) throw new Error(`Cannot back up project database at ${project.databasePath}`)
        recordChecksum(`projects/${project.id}/${databaseFile}`, targetDatabase)
        const copiedFiles: string[] = []
        for (const name of PROJECT_STATE_FILES) {
          const source = join(project.stateDir, name)
          try {
            if (!existsSync(source) || lstatSync(source).isSymbolicLink() || !lstatSync(source).isFile()) continue
            const destination = join(projectBackupDir, name)
            copyPrivateFile(source, destination)
            copiedFiles.push(name)
            recordChecksum(`projects/${project.id}/${name}`, destination)
          } catch {
            // Optional project state files do not block the host backup.
          }
        }
        for (const extra of snapshot.extraFiles ?? []) {
          if (!copiedFiles.includes(extra)) copiedFiles.push(extra)
          recordChecksum(`projects/${project.id}/${extra}`, join(projectBackupDir, extra))
        }
        projectEntries.push({
          id: project.id,
          database: databaseFile,
          ...(copiedFiles.length ? { files: copiedFiles } : {}),
        })
      }
      const manifest: BackupManifest = {
        version: 2,
        createdAt: at,
        ...(copiedState.length ? { stateFiles: copiedState } : {}),
        projects: projectEntries,
        checksums,
        ...(options.label ? { label: options.label } : {}),
        bytes,
      }
      writePrivateFile(join(path, 'manifest.json'), JSON.stringify(manifest, null, 2))
      this.pruneBackups()
      return {
        id,
        ...(options.label ? { label: options.label } : {}),
        at,
        path,
        bytes,
        manifest,
      }
    } catch (error) {
      try { rmSync(path, { recursive: true, force: true }) } catch { /* ignore */ }
      throw error
    }
  }

  private pruneBackups(): void {
    const records = this.backups()
    const kept = new Set<string>()
    const max = this.current.maxBackups
    const nowMs = Date.parse(this.clock())
    for (let index = 0; index < records.length && index < max; index++) {
      const record = records[index]!
      if (this.current.retentionDays !== undefined && Number.isFinite(nowMs)) {
        const atMs = Date.parse(record.at)
        if (Number.isFinite(atMs) && nowMs - atMs > this.current.retentionDays * 86_400_000) continue
      }
      kept.add(record.id)
    }
    for (const record of records) {
      if (kept.has(record.id)) continue
      try { rmSync(record.path, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }

  private sqliteIntegrityCheck(path: string, id: string, okDetail: string): DiagnosticCheck {
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(path, { readOnly: true })
      const rows = db.prepare('PRAGMA integrity_check').all() as Record<string, unknown>[]
      const values = rows.map(row => String(Object.values(row)[0] ?? ''))
      if (values.length && values.every(value => value === 'ok')) return { id, state: 'ok', detail: okDetail }
      return { id, state: 'error', detail: `SQLite integrity check failed: ${values.join(', ') || 'no result'}` }
    } catch (error) {
      return { id, state: 'error', detail: `Cannot open SQLite database: ${errorMessage(error)}` }
    } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  private verifySingleProjectBackup(record: BackupRecord, checks: DiagnosticCheck[]): void {
    const manifest = record.manifest
    const database = manifest.database!
    const databaseFile = containedRegularFile(record.path, database)
    const databaseBytes = databaseFile.ok ? fileSize(databaseFile.path) : 0
    if (!databaseFile.ok) {
      checks.push({ id: 'database', state: 'error', detail: databaseFile.detail })
    } else if (databaseBytes <= 0) {
      checks.push({ id: 'database', state: 'error', detail: `Backup database missing or empty: ${database}` })
    } else {
      checks.push({ id: 'database', state: 'ok', detail: `Backup database present (${databaseBytes} bytes)` })
    }
    if (manifest.wal) {
      const walFile = containedRegularFile(record.path, manifest.wal)
      const walBytes = walFile.ok ? fileSize(walFile.path) : 0
      checks.push(walFile.ok && walBytes > 0
        ? { id: 'wal', state: 'ok', detail: `Backup WAL present (${walBytes} bytes)` }
        : { id: 'wal', state: 'error', detail: walFile.ok ? `Backup WAL missing or empty: ${manifest.wal}` : walFile.detail })
    }
    if (manifest.stateFiles?.length) {
      const missing: string[] = []
      for (const file of manifest.stateFiles) {
        const contained = containedRegularFile(record.path, file)
        if (!contained.ok) missing.push(contained.detail)
        else if (!existsSync(contained.path)) missing.push(file)
      }
      checks.push(missing.length
        ? { id: 'stateFiles', state: 'error', detail: `Backup state files missing or unsafe: ${missing.join(', ')}` }
        : { id: 'stateFiles', state: 'ok', detail: `Backup state files present: ${manifest.stateFiles.join(', ')}` })
    }
    if (databaseFile.ok && databaseBytes > 0) {
      checks.push(this.sqliteIntegrityCheck(databaseFile.path, 'integrity', 'SQLite integrity check passed'))
    }
  }

  private verifyHostBackup(record: BackupRecord, checks: DiagnosticCheck[]): void {
    const manifest = record.manifest
    if (!Array.isArray(manifest.projects) || manifest.checksums === undefined) {
      checks.push({ id: 'manifest', state: 'error', detail: 'Version 2 backup manifest requires projects and checksums' })
      return
    }
    const symlink = findSymlink(record.path)
    if (symlink) checks.push({ id: 'symlinks', state: 'error', detail: `Refusing symbolic link at ${symlink}` })
    if (manifest.database) {
      const databaseFile = containedRegularFile(record.path, manifest.database)
      const databaseBytes = databaseFile.ok ? fileSize(databaseFile.path) : 0
      if (!databaseFile.ok || databaseBytes <= 0) {
        checks.push({ id: 'database', state: 'error', detail: databaseFile.ok ? `Backup database missing or empty: ${manifest.database}` : databaseFile.detail })
      } else {
        checks.push({ id: 'database', state: 'ok', detail: `Backup database present (${databaseBytes} bytes)` })
        checks.push(this.sqliteIntegrityCheck(databaseFile.path, 'integrity', 'SQLite integrity check passed'))
      }
      if (manifest.wal) {
        const walFile = containedRegularFile(record.path, manifest.wal)
        const walBytes = walFile.ok ? fileSize(walFile.path) : 0
        checks.push(walFile.ok && walBytes > 0
          ? { id: 'wal', state: 'ok', detail: `Backup WAL present (${walBytes} bytes)` }
          : { id: 'wal', state: 'error', detail: walFile.ok ? `Backup WAL missing or empty: ${manifest.wal}` : walFile.detail })
      }
    }
    if (manifest.stateFiles?.length) {
      const errors: string[] = []
      for (const file of manifest.stateFiles) {
        const contained = containedRegularFile(record.path, file)
        if (!contained.ok) errors.push(contained.detail)
      }
      checks.push(errors.length
        ? { id: 'stateFiles', state: 'error', detail: `Backup state files missing or unsafe: ${errors.join(', ')}` }
        : { id: 'stateFiles', state: 'ok', detail: `Backup state files present: ${manifest.stateFiles.join(', ')}` })
    }
    for (const project of manifest.projects ?? []) {
      const errors: string[] = []
      const databaseRelative = `projects/${project.id}/${project.database}`
      const databaseFile = containedRegularFile(record.path, databaseRelative)
      const databaseBytes = databaseFile.ok ? fileSize(databaseFile.path) : 0
      if (!databaseFile.ok) errors.push(databaseFile.detail)
      else if (databaseBytes <= 0) errors.push(`Backup database missing or empty: ${databaseRelative}`)
      for (const file of project.files ?? []) {
        const contained = containedRegularFile(record.path, `projects/${project.id}/${file}`)
        if (!contained.ok) errors.push(contained.detail)
      }
      checks.push(errors.length
        ? { id: `projects:${project.id}`, state: 'error', detail: errors.join('; ') }
        : { id: `projects:${project.id}`, state: 'ok', detail: `Project ${project.id} backup present (${databaseBytes} bytes)` })
      if (databaseFile.ok && databaseBytes > 0) {
        checks.push(this.sqliteIntegrityCheck(databaseFile.path, `integrity:${project.id}`, `SQLite integrity check passed for project ${project.id}`))
      }
    }
    if (manifest.checksums) {
      const errors: string[] = []
      const expected = expectedManifestPayloads(manifest)
      for (const relativePath of expected) {
        if (!Object.hasOwn(manifest.checksums, relativePath)) errors.push(`Missing checksum for ${relativePath}`)
      }
      for (const [relativePath, expectedHash] of Object.entries(manifest.checksums)) {
        const contained = containedRegularFile(record.path, relativePath)
        if (!contained.ok) { errors.push(contained.detail); continue }
        try {
          if (hashFile(contained.path) !== expectedHash.toLowerCase()) errors.push(`Checksum mismatch for ${relativePath}`)
        } catch (error) {
          errors.push(`Cannot read ${relativePath}: ${errorMessage(error)}`)
        }
      }
      checks.push(errors.length
        ? { id: 'checksums', state: 'error', detail: errors.join('; ') }
        : { id: 'checksums', state: 'ok', detail: `Verified ${Object.keys(manifest.checksums).length} file checksums` })
    }
  }

  /** Verifies a backup's manifest, files, checksums, and SQLite integrity without modifying the source database. */
  verifyBackup(id: string): { ok: boolean; checks: DiagnosticCheck[] } {
    if (!id || id !== basename(id) || id === '.' || id === '..') {
      return { ok: false, checks: [{ id: 'manifest', state: 'error', detail: `Invalid backup id: ${id}` }] }
    }
    const record = this.readBackup(id)
    if (!record) {
      return { ok: false, checks: [{ id: 'manifest', state: 'error', detail: `Backup ${id} not found or manifest is invalid` }] }
    }
    const checks: DiagnosticCheck[] = [{
      id: 'manifest', state: 'ok', detail: `Manifest version ${record.manifest.version} created at ${record.manifest.createdAt}`,
    }]
    if (record.manifest.version === 1) this.verifySingleProjectBackup(record, checks)
    else this.verifyHostBackup(record, checks)
    return { ok: checks.every(check => check.state !== 'error'), checks }
  }

  private uniquePreRestorePath(stamp: string): string {
    const base = `${this.databasePath}.pre-restore-${stamp}`
    let candidate = base
    let sequence = 1
    while (existsSync(candidate)) candidate = `${base}-${sequence++}`
    return candidate
  }

  private restoreCopy(recordRoot: string, relativePath: string, destination: string): void {
    const contained = containedRegularFile(recordRoot, relativePath)
    if (!contained.ok) throw new Error(contained.detail)
    const unsafeParent = symlinkInPath(this.stateDir, dirname(destination))
    if (unsafeParent !== undefined) throw new Error(unsafeParent)
    try {
      if (lstatSync(destination).isSymbolicLink()) throw new Error(`Refusing symbolic link at ${destination}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    ensurePrivateDir(dirname(destination))
    copyFileSync(contained.path, destination)
    chmodPrivateFile(destination)
  }

  /**
   * Restores a verified backup into a separate directory (default `<stateDir>/restore/<id>`), never overwriting the live database.
   * Dry-run is the default; a real restore first preserves the current database as `.pre-restore-<timestamp>` when it exists.
   * Version 2 host backups restore host state files and each project's database and state files under `projects/<id>/`.
   */
  async restoreBackup(id: string, options: RestoreOptions = {}): Promise<RestoreResult> {
    const dryRun = options.dryRun ?? true
    const verification = this.verifyBackup(id)
    if (!verification.ok) return { restored: false, checks: verification.checks }
    const record = this.readBackup(id)!
    const restoreRoot = join(resolve(this.stateDir), 'restore')
    let targetDir: string
    if (options.restoreDir !== undefined) {
      if (!options.restoreDir.trim() || options.restoreDir.includes('\0')) {
        return { restored: false, checks: [...verification.checks, { id: 'restore', state: 'error', detail: 'Invalid restore directory' }] }
      }
      targetDir = isAbsolute(options.restoreDir) ? resolve(options.restoreDir) : resolve(restoreRoot, options.restoreDir)
      if (!insideDirectory(restoreRoot, targetDir)) {
        return { restored: false, checks: [...verification.checks, { id: 'restore', state: 'error',
          detail: `Restore directory must be inside ${restoreRoot}` }] }
      }
    } else {
      targetDir = join(restoreRoot, id)
    }
    const liveDatabase = resolve(this.databasePath)
    if (resolve(targetDir) === liveDatabase || resolve(targetDir) === resolve(this.stateDir)
      || insideDirectory(targetDir, liveDatabase)) {
      return { restored: false, checks: [...verification.checks, { id: 'restore', state: 'error',
        detail: 'Restore directory must not overlap the live state or database' }] }
    }
    const unsafeTarget = symlinkInPath(this.stateDir, targetDir)
    if (unsafeTarget !== undefined) {
      return { restored: false, checks: [...verification.checks, { id: 'restore', state: 'error', detail: unsafeTarget }] }
    }
    const checks = [...verification.checks]
    if (dryRun) {
      checks.push({ id: 'restore', state: 'ok', detail: `Dry run: backup ${id} would be restored to ${targetDir}` })
      return { restored: false, path: targetDir, checks }
    }
    if (existsSync(this.databasePath)) {
      const preRestorePath = this.uniquePreRestorePath(this.clock().replace(/[-:.]/g, ''))
      let saved = false
      if (this.store?.db) {
        try {
          this.store.db.exec(`VACUUM INTO '${escapeSql(preRestorePath)}'`)
          saved = existsSync(preRestorePath) && fileSize(preRestorePath) > 0
        } catch {
          saved = false
        }
      }
      if (!saved) {
        try {
          if (this.store?.db) {
            try { this.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* ignore */ }
          }
          copyFileSync(this.databasePath, preRestorePath)
          saved = true
        } catch (error) {
          checks.push({ id: 'preRestore', state: 'error', detail: `Cannot preserve current database: ${errorMessage(error)}` })
          return { restored: false, checks }
        }
      }
      checks.push({ id: 'preRestore', state: 'ok', detail: `Current database preserved at ${preRestorePath}` })
    } else {
      checks.push({ id: 'preRestore', state: 'ok', detail: 'No current database to preserve' })
    }
    try {
      ensurePrivateDir(targetDir)
      if (record.manifest.version === 1) {
        const manifest = record.manifest
        const database = manifest.database!
        this.restoreCopy(record.path, database, join(targetDir, database))
        if (manifest.wal) this.restoreCopy(record.path, manifest.wal, join(targetDir, manifest.wal))
        for (const file of manifest.stateFiles ?? []) {
          if (existsSync(join(record.path, file))) this.restoreCopy(record.path, file, join(targetDir, file))
        }
        const restoredDatabase = join(targetDir, database)
        const integrity = this.sqliteIntegrityCheck(restoredDatabase, 'restore', `Restored to ${targetDir}`)
        checks.push(integrity)
        const ok = checks.every(check => check.state !== 'error')
        return { restored: ok, ...(ok ? { path: targetDir } : {}), checks }
      }
      const manifest = record.manifest
      if (manifest.database) {
        this.restoreCopy(record.path, manifest.database, join(targetDir, manifest.database))
        if (manifest.wal) this.restoreCopy(record.path, manifest.wal, join(targetDir, manifest.wal))
      }
      for (const file of manifest.stateFiles ?? []) this.restoreCopy(record.path, file, join(targetDir, file))
      const integrityErrors: DiagnosticCheck[] = []
      for (const project of manifest.projects ?? []) {
        const projectTarget = join(targetDir, 'projects', project.id)
        ensurePrivateDir(projectTarget)
        const databaseRelative = `projects/${project.id}/${project.database}`
        const databaseTarget = join(projectTarget, project.database)
        this.restoreCopy(record.path, databaseRelative, databaseTarget)
        for (const file of project.files ?? []) {
          this.restoreCopy(record.path, `projects/${project.id}/${file}`, join(projectTarget, file))
        }
        const integrity = this.sqliteIntegrityCheck(databaseTarget, `integrity:${project.id}`, `SQLite integrity check passed for project ${project.id}`)
        integrityErrors.push(integrity)
        checks.push(integrity)
      }
      if (manifest.database) {
        const integrity = this.sqliteIntegrityCheck(join(targetDir, manifest.database), 'integrity', 'SQLite integrity check passed')
        integrityErrors.push(integrity)
        checks.push(integrity)
      }
      const ok = checks.every(check => check.state !== 'error') && integrityErrors.every(check => check.state !== 'error')
      checks.push({ id: 'restore', state: ok ? 'ok' : 'error', detail: ok ? `Restored to ${targetDir}` : `Restore failed for ${id}` })
      return { restored: ok, ...(ok ? { path: targetDir } : {}), checks }
    } catch (error) {
      checks.push({ id: 'restore', state: 'error', detail: `Restore failed: ${errorMessage(error)}` })
      return { restored: false, checks }
    }
  }

  private databaseReadabilityCheck(): DiagnosticCheck {
    if (this.store?.db) {
      try {
        this.store.db.exec('SELECT 1')
        return { id: 'database', state: 'ok', detail: `Database is readable (${fileSize(this.databasePath)} bytes)` }
      } catch (error) {
        return { id: 'database', state: 'error', detail: `Database is not readable: ${errorMessage(error)}` }
      }
    }
    if (existsSync(this.databasePath)) {
      let db: DatabaseSync | undefined
      try {
        db = new DatabaseSync(this.databasePath, { readOnly: true })
        db.prepare('SELECT 1').get()
        return { id: 'database', state: 'ok', detail: `Database is readable (${fileSize(this.databasePath)} bytes)` }
      } catch (error) {
        return { id: 'database', state: 'error', detail: `Database is not readable: ${errorMessage(error)}` }
      } finally {
        try { db?.close() } catch { /* ignore */ }
      }
    }
    return { id: 'database', state: 'error', detail: `Database not found at ${this.databasePath}` }
  }

  /** Checks database readability, schema compatibility against this build and `requiredSchema`, disk space, and state directory writability. */
  upgradeCheck(requiredSchema?: number): UpgradeCheckResult {
    const required = requiredSchema ?? SCHEMA_VERSION
    const schema = this.currentSchemaVersion()
    const checks: DiagnosticCheck[] = [this.databaseReadabilityCheck(), this.stateDirCheck()]
    let migrationStatus: UpgradeCheckResult['migrationStatus'] = 'unknown'
    if (schema === undefined) {
      checks.push({ id: 'schema', state: 'error', detail: 'Database schema version is unavailable' })
    } else if (schema > SCHEMA_VERSION) {
      migrationStatus = 'too_new'
      checks.push({ id: 'schema', state: 'error', detail: `Database schema ${schema} is newer than this build (${SCHEMA_VERSION})` })
    } else if (schema < OLDEST_SCHEMA) {
      migrationStatus = 'too_old'
      checks.push({ id: 'schema', state: 'error', detail: tooOld(schema) })
    } else if (schema < SCHEMA_VERSION) {
      migrationStatus = 'upgrade_required'
      if (schema < required) checks.push({ id: 'schema', state: 'error', detail: `Database schema ${schema} is older than required schema ${required}` })
      else checks.push({ id: 'schema', state: 'warn', detail: `Database schema ${schema} will be migrated to ${SCHEMA_VERSION}` })
    } else {
      migrationStatus = 'current'
      if (required > SCHEMA_VERSION) {
        checks.push({ id: 'schema', state: 'error', detail: `Required schema ${required} is newer than this build supports (${SCHEMA_VERSION})` })
      } else if (schema < required) {
        checks.push({ id: 'schema', state: 'error', detail: `Database schema ${schema} is older than required schema ${required}` })
      } else {
        checks.push({ id: 'schema', state: 'ok', detail: `Database schema ${schema} satisfies required schema ${required}` })
      }
    }
    const disk = this.diskStatus()
    checks.push(disk.lowDisk || disk.freeBytes === undefined
      ? { id: 'disk', state: 'warn', detail: diskDetail(disk, this.current.lowDiskPercent) }
      : { id: 'disk', state: 'ok', detail: diskDetail(disk, this.current.lowDiskPercent) })
    return {
      ok: checks.every(check => check.state !== 'error'),
      requiredSchema: required,
      ...(schema !== undefined ? { schemaVersion: schema } : {}),
      migrationStatus,
      checks,
    }
  }

  /** Reports the current database schema relative to this build's oldest and latest supported schemas. */
  migrationStatus(): { schemaVersion?: number; latest: number; oldest: number; state: UpgradeCheckResult['migrationStatus'] } {
    const schema = this.currentSchemaVersion()
    const state: UpgradeCheckResult['migrationStatus'] = schema === undefined ? 'unknown'
      : schema > SCHEMA_VERSION ? 'too_new'
        : schema < OLDEST_SCHEMA ? 'too_old'
          : schema < SCHEMA_VERSION ? 'upgrade_required'
            : 'current'
    return {
      ...(schema !== undefined ? { schemaVersion: schema } : {}),
      latest: SCHEMA_VERSION,
      oldest: OLDEST_SCHEMA,
      state,
    }
  }
}
