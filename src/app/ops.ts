/** Deployment operations: diagnostics, consistent SQLite backups, verification, isolated restore, and upgrade checks. */
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { OLDEST_SCHEMA, SCHEMA_VERSION, tooOld } from './migration.ts'
import type { KVLike } from './metrics.ts'

/** Backup manifest written inside each backup directory. */
export interface BackupManifest {
  database: string
  wal?: string
  stateFiles?: string[]
  createdAt: string
  version: 1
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
const WAL_WARN_BYTES = 64 * 1024 * 1024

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

function insideDirectory(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function escapeSql(value: string): string {
  return value.replace(/'/g, "''")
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
 * Restores never overwrite the live database: they preserve a `.pre-restore-<timestamp>` copy and restore into a separate directory for a clean deployment.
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
      const raw: unknown = JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8'))
      if (!isObject(raw)) return undefined
      const manifest = raw as Partial<BackupManifest>
      if (manifest.version !== 1 || !safeName(manifest.database) || typeof manifest.createdAt !== 'string') return undefined
      if (manifest.wal !== undefined && !safeName(manifest.wal)) return undefined
      if (manifest.stateFiles !== undefined
        && (!Array.isArray(manifest.stateFiles) || manifest.stateFiles.some(item => !safeName(item)))) return undefined
      const bytes = typeof manifest.bytes === 'number' && Number.isFinite(manifest.bytes) ? manifest.bytes : backupPayloadBytes(path, manifest)
      const stateFiles = Array.isArray(manifest.stateFiles) && manifest.stateFiles.length ? manifest.stateFiles : undefined
      return {
        id,
        ...(typeof manifest.label === 'string' ? { label: manifest.label } : {}),
        at: manifest.createdAt,
        path,
        bytes,
        ...(typeof manifest.schemaVersion === 'number' ? { schemaVersion: manifest.schemaVersion } : {}),
        manifest: {
          database: manifest.database,
          ...(typeof manifest.wal === 'string' ? { wal: manifest.wal } : {}),
          ...(stateFiles && stateFiles.length ? { stateFiles } : {}),
          createdAt: manifest.createdAt,
          version: 1,
          ...(typeof manifest.label === 'string' ? { label: manifest.label } : {}),
          ...(typeof manifest.schemaVersion === 'number' ? { schemaVersion: manifest.schemaVersion } : {}),
          ...(typeof manifest.bytes === 'number' ? { bytes: manifest.bytes } : {}),
        },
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
        if (existsSync(target) && fileSize(target) > 0) return { ok: true }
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
      const liveWal = `${this.databasePath}-wal`
      if (existsSync(liveWal) && fileSize(liveWal) > 0) {
        const walName = `${databaseFile}-wal`
        copyFileSync(liveWal, join(backupDir, walName))
        return { ok: true, wal: walName }
      }
      return { ok: true }
    } catch {
      return { ok: false }
    }
  }

  /** Creates a consistent backup directory with a manifest, optional non-sensitive state files, and retention pruning. */
  backup(label?: string): BackupRecord {
    const at = this.clock()
    const backupRoot = this.current.backupDir
    mkdirSync(backupRoot, { recursive: true })
    const id = this.nextBackupId(at)
    const path = join(backupRoot, id)
    mkdirSync(path, { recursive: true })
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
        mkdirSync(dirname(destination), { recursive: true })
        copyFileSync(source, destination)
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
    writeFileSync(join(path, 'manifest.json'), JSON.stringify(manifest, null, 2))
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

  /** Verifies a backup's manifest, files, and SQLite integrity without modifying the source database. */
  verifyBackup(id: string): { ok: boolean; checks: DiagnosticCheck[] } {
    if (!id || id !== basename(id) || id === '.' || id === '..') {
      return { ok: false, checks: [{ id: 'manifest', state: 'error', detail: `Invalid backup id: ${id}` }] }
    }
    const record = this.readBackup(id)
    if (!record) {
      return { ok: false, checks: [{ id: 'manifest', state: 'error', detail: `Backup ${id} not found or manifest is invalid` }] }
    }
    const checks: DiagnosticCheck[] = [{ id: 'manifest', state: 'ok', detail: `Manifest version 1 created at ${record.manifest.createdAt}` }]
    const databasePath = join(record.path, record.manifest.database)
    const databaseBytes = fileSize(databasePath)
    if (!existsSync(databasePath) || databaseBytes <= 0) {
      checks.push({ id: 'database', state: 'error', detail: `Backup database missing or empty: ${record.manifest.database}` })
    } else {
      checks.push({ id: 'database', state: 'ok', detail: `Backup database present (${databaseBytes} bytes)` })
    }
    if (record.manifest.wal) {
      const walBytes = fileSize(join(record.path, record.manifest.wal))
      checks.push(walBytes > 0
        ? { id: 'wal', state: 'ok', detail: `Backup WAL present (${walBytes} bytes)` }
        : { id: 'wal', state: 'error', detail: `Backup WAL missing or empty: ${record.manifest.wal}` })
    }
    if (record.manifest.stateFiles?.length) {
      const missing = record.manifest.stateFiles.filter(file => !existsSync(join(record.path, file)))
      checks.push(missing.length
        ? { id: 'stateFiles', state: 'error', detail: `Backup state files missing: ${missing.join(', ')}` }
        : { id: 'stateFiles', state: 'ok', detail: `Backup state files present: ${record.manifest.stateFiles.join(', ')}` })
    }
    if (existsSync(databasePath)) checks.push(this.sqliteIntegrityCheck(databasePath, 'integrity', 'SQLite integrity check passed'))
    return { ok: checks.every(check => check.state !== 'error'), checks }
  }

  private uniquePreRestorePath(stamp: string): string {
    const base = `${this.databasePath}.pre-restore-${stamp}`
    let candidate = base
    let sequence = 1
    while (existsSync(candidate)) candidate = `${base}-${sequence++}`
    return candidate
  }

  /**
   * Restores a verified backup into a separate directory (default `<stateDir>/restore/<id>`), never overwriting the live database.
   * Dry-run is the default; a real restore first preserves the current database as `.pre-restore-<timestamp>` when it exists.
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
      mkdirSync(targetDir, { recursive: true })
      copyFileSync(join(record.path, record.manifest.database), join(targetDir, record.manifest.database))
      if (record.manifest.wal) {
        const sourceWal = join(record.path, record.manifest.wal)
        if (existsSync(sourceWal)) copyFileSync(sourceWal, join(targetDir, record.manifest.wal))
      }
      for (const file of record.manifest.stateFiles ?? []) {
        const source = join(record.path, file)
        if (!existsSync(source)) continue
        const destination = join(targetDir, file)
        mkdirSync(dirname(destination), { recursive: true })
        copyFileSync(source, destination)
      }
      const restoredDatabase = join(targetDir, record.manifest.database)
      const integrity = this.sqliteIntegrityCheck(restoredDatabase, 'restore', `Restored to ${targetDir}`)
      checks.push(integrity)
      const ok = checks.every(check => check.state !== 'error')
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
