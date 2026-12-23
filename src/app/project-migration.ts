/** Legacy single-project and Workspace state migration into the multi-project host layout. */
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { lock } from 'proper-lockfile'
import { OperatorIdSchema, SettingsSchema, type Settings } from '../policy.ts'
import { HostConfigStore } from './host-config.ts'
import { DEFAULT_OPERATOR_ID, projectOperatorId, withDshOperator } from './operator.ts'
import { ProjectEnvironmentStore, type ProjectEnvironmentInput } from './project-env.ts'
import { ProjectRegistry, type ProjectRecord, type ProjectStatus } from './projects.ts'
import { SecurityService } from './security.ts'
import { Store } from './store.ts'

/** Outcome of migrating legacy single-project and Workspace state into the host project layout. */
export interface ProjectMigrationReport {
  migrated: boolean
  projects: string[]
  warnings: string[]
  backupDir?: string
}

interface LegacyQuota {
  globalMaxWorkers?: number
  workspaceQuotas: Record<string, { maxWorkers?: number; weight?: number }>
}

interface LegacyWorkspace {
  id: string
  name: string
  status: ProjectStatus
  createdAt: string
  updatedAt: string
  archivedAt?: string
  metadata?: Record<string, unknown>
  rootPath?: string
  isDefault: boolean
  workspaceDir: string
  hasDir: boolean
  dbPath: string
  hasDb: boolean
  legacyEntries: string[]
}

interface BackupFile { path: string; sha256: string; bytes: number }

interface MigrationBackupManifest {
  version: 1
  kind: 'legacy-migration'
  createdAt: string
  sourceStateDir: string
  databaseMethod: 'vacuum-into'
  files: BackupFile[]
  checksums: Record<string, string>
}

interface JournalProject {
  id: string
  workspaceId: string
  record: ProjectRecord
  oldStateDir: string
  oldDbPath: string
  oldDbExists: boolean
  defaultRootDb: boolean
  legacyWorkspaceDir: string | null
  legacyEntries: string[]
  backupDbPath?: string
  executionRoot: string
  environment: ProjectEnvironmentInput
  moved: boolean
}

interface MigrationJournal {
  version: 1
  startedAt: string
  stateDir: string
  backupDir: string
  stagingDir: string
  projects: JournalProject[]
  warnings: string[]
  globalMaxWorkers?: number
  registryWritten?: boolean
}

interface StagedPlan {
  workspace: LegacyWorkspace
  repositoryCandidate?: string
  executorMaxWorkers: number
  quota?: LegacyQuota
  executionRoot: string
  backupDbPath?: string
}

const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const JOURNAL_FILENAME = '.migration-journal.json'
const STAGING_DIRNAME = '.migration-staging'
const LOCK_FILENAME = '.migration.lock'

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const isPositiveInteger = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1
const validTimestamp = (value: unknown): value is string => typeof value === 'string' && value.length > 0

function pathExists(path: string): boolean {
  try { lstatSync(path); return true } catch { return false }
}

/** Canonicalizes the existing ancestor of a path and appends missing tail components. */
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

function assertNotSymlink(path: string): void {
  let stats
  try { stats = lstatSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (stats.isSymbolicLink()) throw new Error(`Refusing symbolic link at ${path}`)
}

function requireDirectory(path: string, label: string): void {
  assertNotSymlink(path)
  const stats = lstatSync(path)
  if (!stats.isDirectory()) throw new Error(`${label} is not a directory: ${path}`)
}

function assertSafeEntryName(name: string): void {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || basename(name) !== name) {
    throw new Error(`Unsafe path entry: ${name}`)
  }
}

function assertSafeRelativePath(path: string): void {
  if (!path || path.includes('\\') || path.startsWith('/') || isAbsolute(path)) throw new Error(`Unsafe relative path: ${path}`)
  for (const segment of path.split('/')) {
    if (!segment || segment === '.' || segment === '..') throw new Error(`Unsafe relative path: ${path}`)
  }
}

function assertInside(root: string, candidate: string, label: string): string {
  const resolvedRoot = resolve(root)
  const resolvedCandidate = resolve(candidate)
  if (resolvedCandidate !== resolvedRoot && !isWithin(resolvedRoot, resolvedCandidate)) {
    throw new Error(`${label} is outside ${resolvedRoot}: ${resolvedCandidate}`)
  }
  return resolvedCandidate
}

function assertTreeNoSymlinks(path: string): void {
  const stats = lstatSync(path)
  if (stats.isSymbolicLink()) throw new Error(`Refusing symbolic link at ${path}`)
  if (stats.isDirectory()) {
    for (const name of readdirSync(path)) {
      assertSafeEntryName(name)
      assertTreeNoSymlinks(join(path, name))
    }
  } else if (!stats.isFile()) {
    throw new Error(`Unsupported filesystem entry at ${path}`)
  }
}

function isSqliteArtifactName(name: string): boolean {
  return name === 'orchestrator.sqlite' || name === 'orchestrator.sqlite-wal' || name === 'orchestrator.sqlite-shm'
}

function validateSqliteSidecars(dbPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${dbPath}${suffix}`
    if (!pathExists(sidecar)) continue
    assertNotSymlink(sidecar)
    if (!lstatSync(sidecar).isFile()) throw new Error(`Legacy SQLite sidecar is not a file: ${sidecar}`)
  }
}

function parseLegacyQuota(value: unknown, warnings: string[], context: string): LegacyQuota | undefined {
  if (value === undefined) return undefined
  if (!isObject(value)) {
    warnings.push(`${context}: ignored invalid metrics:quota`)
    return undefined
  }
  const quota: LegacyQuota = { workspaceQuotas: {} }
  if (value.globalMaxWorkers !== undefined) {
    if (isPositiveInteger(value.globalMaxWorkers)) quota.globalMaxWorkers = value.globalMaxWorkers
    else warnings.push(`${context}: ignored invalid globalMaxWorkers in metrics:quota`)
  }
  if (value.workspaceQuotas !== undefined) {
    if (!isObject(value.workspaceQuotas)) {
      warnings.push(`${context}: ignored invalid workspaceQuotas in metrics:quota`)
    } else {
      for (const [workspaceId, raw] of Object.entries(value.workspaceQuotas)) {
        if (!isObject(raw)) {
          warnings.push(`${context}: ignored invalid quota for workspace ${workspaceId}`)
          continue
        }
        const entry: { maxWorkers?: number; weight?: number } = {}
        if (raw.maxWorkers !== undefined) {
          if (isPositiveInteger(raw.maxWorkers)) entry.maxWorkers = raw.maxWorkers
          else warnings.push(`${context}: ignored invalid maxWorkers quota for workspace ${workspaceId}`)
        }
        if (raw.weight !== undefined) {
          if (isPositiveInteger(raw.weight)) entry.weight = raw.weight
          else warnings.push(`${context}: ignored invalid weight quota for workspace ${workspaceId}`)
        }
        quota.workspaceQuotas[workspaceId] = entry
      }
    }
  }
  return quota
}

function discoverLegacyWorkspaces(stateDir: string, now: () => string, warnings: string[]): LegacyWorkspace[] {
  const registryPath = join(stateDir, 'workspaces.json')
  let rawList: unknown[]
  if (pathExists(registryPath)) {
    assertNotSymlink(registryPath)
    if (!lstatSync(registryPath).isFile()) throw new Error(`Invalid workspace registry at ${registryPath}`)
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(registryPath, 'utf8'))
    } catch (error) {
      throw new Error(`Invalid workspace registry at ${registryPath}`, { cause: error })
    }
    if (!isObject(parsed)) throw new Error(`Invalid workspace registry at ${registryPath}`)
    if (parsed.version !== 1) throw new Error(`Unsupported workspace registry version: ${String(parsed.version)}`)
    if (!Array.isArray(parsed.workspaces)) throw new Error('Workspace registry is missing its workspaces list')
    rawList = parsed.workspaces
  } else {
    const at = now()
    rawList = [{ id: 'default', name: 'Default', status: 'active', stateDir, createdAt: at, updatedAt: at }]
  }

  const seen = new Set<string>()
  const normalized: Array<Omit<LegacyWorkspace, 'isDefault' | 'workspaceDir' | 'hasDir' | 'dbPath' | 'hasDb' | 'legacyEntries'>> = []
  for (const item of rawList) {
    if (!isObject(item)) throw new Error('Invalid workspace record in registry')
    if (typeof item.id !== 'string') throw new Error('Workspace record has no id')
    if (!PROJECT_ID_PATTERN.test(item.id)) throw new Error(`Invalid workspace id: ${item.id}`)
    const id = item.id
    if (seen.has(id)) throw new Error(`Duplicate workspace id in registry: ${id}`)
    seen.add(id)
    if (typeof item.name !== 'string' || !item.name.trim()) throw new Error(`Workspace ${id} has no name`)
    if (item.status !== 'active' && item.status !== 'paused' && item.status !== 'archived') {
      throw new Error(`Workspace ${id} has an invalid status`)
    }
    const expectedStateDir = id === 'default' ? stateDir : join(stateDir, 'workspaces', id)
    if (item.stateDir !== undefined) {
      if (typeof item.stateDir !== 'string' || !item.stateDir.trim()) throw new Error(`Workspace ${id} has no stateDir`)
      if (resolve(item.stateDir) !== expectedStateDir) {
        warnings.push(`Workspace ${id} stateDir ${item.stateDir} normalized to ${expectedStateDir}`)
      }
    }
    const createdAt = validTimestamp(item.createdAt) ? item.createdAt : now()
    const updatedAt = validTimestamp(item.updatedAt) ? item.updatedAt : createdAt
    let metadata: Record<string, unknown> | undefined
    if (item.metadata !== undefined && item.metadata !== null) {
      if (isObject(item.metadata)) metadata = structuredClone(item.metadata)
      else warnings.push(`Workspace ${id} metadata ignored because it is not an object`)
    }
    if (typeof item.domain === 'string' && item.domain.length > 0) metadata = { ...(metadata ?? {}), domain: item.domain }
    let rootPath: string | undefined
    if (item.rootPath !== undefined) {
      if (typeof item.rootPath === 'string' && item.rootPath.trim()) rootPath = canonicalLoose(item.rootPath.trim())
      else warnings.push(`Workspace ${id} rootPath ignored because it is invalid`)
    } else if (isObject(item.metadata) && typeof item.metadata.rootPath === 'string' && item.metadata.rootPath.trim()) {
      rootPath = canonicalLoose(item.metadata.rootPath.trim())
    }
    normalized.push({
      id,
      name: item.name.trim(),
      status: item.status as ProjectStatus,
      createdAt,
      updatedAt,
      ...(validTimestamp(item.archivedAt) ? { archivedAt: item.archivedAt } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      ...(rootPath !== undefined ? { rootPath } : {}),
    })
  }
  if (!normalized.some(record => record.id === 'default')) {
    const at = now()
    normalized.unshift({ id: 'default', name: 'Default', status: 'active', createdAt: at, updatedAt: at })
  }
  const ordered = [
    ...normalized.filter(record => record.id === 'default'),
    ...normalized.filter(record => record.id !== 'default'),
  ]

  if (pathExists(join(stateDir, 'workspaces'))) requireDirectory(join(stateDir, 'workspaces'), 'Legacy workspaces directory')

  return ordered.map(record => {
    if (record.id === 'default') {
      const workspaceDir = stateDir
      const dbPath = join(stateDir, 'orchestrator.sqlite')
      for (const suffix of ['', '-wal', '-shm']) {
        const path = `${dbPath}${suffix}`
        if (!pathExists(path)) continue
        assertNotSymlink(path)
        if (!lstatSync(path).isFile()) throw new Error(`Legacy database path is not a file: ${path}`)
      }
      return { ...record, isDefault: true, workspaceDir, hasDir: true, dbPath, hasDb: pathExists(dbPath), legacyEntries: [] }
    }
    const workspaceDir = join(stateDir, 'workspaces', record.id)
    if (!pathExists(workspaceDir)) {
      warnings.push(`Legacy workspace ${record.id} directory is missing: ${workspaceDir}`)
      return {
        ...record, isDefault: false, workspaceDir, hasDir: false,
        dbPath: join(workspaceDir, 'orchestrator.sqlite'), hasDb: false, legacyEntries: [],
      }
    }
    requireDirectory(workspaceDir, `Legacy workspace directory ${record.id}`)
    const legacyEntries = readdirSync(workspaceDir).filter(name => name !== 'work').sort()
    for (const name of legacyEntries) {
      assertSafeEntryName(name)
      assertTreeNoSymlinks(join(workspaceDir, name))
    }
    const dbPath = join(workspaceDir, 'orchestrator.sqlite')
    if (pathExists(dbPath) && !lstatSync(dbPath).isFile()) throw new Error(`Legacy database path is not a file: ${dbPath}`)
    validateSqliteSidecars(dbPath)
    return {
      ...record, isDefault: false, workspaceDir, hasDir: true, dbPath, hasDb: pathExists(dbPath), legacyEntries,
    }
  })
}

function vacuumInto(source: string, target: string): void {
  assertNotSymlink(source)
  const db = new DatabaseSync(source)
  try {
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`)
  } finally {
    try { db.close() } catch { /* best effort */ }
  }
}

function walkBackupFiles(root: string, base = root): string[] {
  const files: string[] = []
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name)
    assertNotSymlink(path)
    const stats = lstatSync(path)
    if (stats.isDirectory()) files.push(...walkBackupFiles(path, base))
    else if (stats.isFile()) files.push(relative(base, path).split(sep).join('/'))
    else throw new Error(`Unsupported filesystem entry in backup: ${path}`)
  }
  return files
}

function validateBackupManifest(backupDir: string): MigrationBackupManifest {
  requireDirectory(backupDir, 'Legacy migration backup directory')
  const manifestPath = join(backupDir, 'manifest.json')
  assertNotSymlink(manifestPath)
  if (!pathExists(manifestPath) || !lstatSync(manifestPath).isFile()) {
    throw new Error(`Migration backup manifest is missing: ${manifestPath}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`Invalid migration backup manifest at ${manifestPath}`, { cause: error })
  }
  if (!isObject(parsed) || parsed.version !== 1 || parsed.kind !== 'legacy-migration' || typeof parsed.createdAt !== 'string'
    || !Array.isArray(parsed.files) || !isObject(parsed.checksums)) {
    throw new Error(`Invalid migration backup manifest at ${manifestPath}`)
  }
  const files: BackupFile[] = []
  const expected = new Map<string, string>()
  for (const raw of parsed.files) {
    if (!isObject(raw) || typeof raw.path !== 'string' || typeof raw.sha256 !== 'string' || typeof raw.bytes !== 'number') {
      throw new Error(`Invalid file entry in migration backup manifest at ${manifestPath}`)
    }
    assertSafeRelativePath(raw.path)
    if (raw.path === 'manifest.json' || expected.has(raw.path)) throw new Error(`Invalid file entry in migration backup manifest at ${manifestPath}`)
    expected.set(raw.path, raw.sha256)
    files.push({ path: raw.path, sha256: raw.sha256, bytes: raw.bytes })
  }
  const checksums = parsed.checksums as Record<string, unknown>
  if (Object.keys(checksums).length !== expected.size) throw new Error('Migration backup checksums do not match the manifest files')
  for (const [path, sha] of expected) {
    if (checksums[path] !== sha) throw new Error(`Migration backup checksum manifest mismatch for ${path}`)
  }
  const actual = walkBackupFiles(backupDir).filter(path => path !== 'manifest.json').sort()
  const listed = files.map(file => file.path).sort()
  if (actual.length !== listed.length || actual.some((path, index) => path !== listed[index])) {
    throw new Error('Migration backup manifest does not match the files in the backup directory')
  }
  for (const file of files) {
    const full = resolve(backupDir, ...file.path.split('/'))
    if (!isWithin(backupDir, full)) throw new Error(`Migration backup file escapes the backup directory: ${file.path}`)
    assertNotSymlink(full)
    if (!lstatSync(full).isFile()) throw new Error(`Migration backup entry is not a file: ${file.path}`)
    const content = readFileSync(full)
    if (content.length !== file.bytes) throw new Error(`Migration backup checksum mismatch for ${file.path}`)
    const digest = createHash('sha256').update(content).digest('hex')
    if (digest !== file.sha256) throw new Error(`Migration backup checksum mismatch for ${file.path}`)
  }
  return {
    version: 1,
    kind: 'legacy-migration',
    createdAt: parsed.createdAt,
    sourceStateDir: typeof parsed.sourceStateDir === 'string' ? parsed.sourceStateDir : '',
    databaseMethod: 'vacuum-into',
    files,
    checksums: Object.fromEntries(expected),
  }
}

function createLegacyBackup(options: {
  stateDir: string
  now: () => string
  workspaces: LegacyWorkspace[]
}): { backupDir: string; dbPaths: Map<string, string> } {
  const { stateDir, now, workspaces } = options
  const backupsRoot = join(stateDir, 'backups')
  if (pathExists(backupsRoot)) requireDirectory(backupsRoot, 'Backups directory')
  else {
    mkdirSync(backupsRoot, { recursive: true, mode: 0o700 })
    try { chmodSync(backupsRoot, 0o700) } catch { /* Best effort. */ }
  }
  const at = now()
  const stamp = at.replace(/[^A-Za-z0-9._-]/g, '-')
  let name = `legacy-${stamp}`
  let sequence = 2
  while (pathExists(join(backupsRoot, name))) name = `legacy-${stamp}-${sequence++}`
  const backupDir = join(backupsRoot, name)
  const dbPaths = new Map<string, string>()
  const written: string[] = []
  let created = false
  try {
    mkdirSync(backupDir, { mode: 0o700 })
    try { chmodSync(backupDir, 0o700) } catch { /* Best effort. */ }
    created = true
    const destinationOf = (rel: string): string => {
      assertSafeRelativePath(rel)
      const dest = resolve(backupDir, ...rel.split('/'))
      if (!isWithin(backupDir, dest)) throw new Error(`Backup path escapes the backup directory: ${rel}`)
      return dest
    }
    const addFile = (rel: string, write: (dest: string) => void): void => {
      const dest = destinationOf(rel)
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
      try { chmodSync(dirname(dest), 0o700) } catch { /* Best effort. */ }
      if (pathExists(dest)) throw new Error(`Backup target already exists: ${rel}`)
      write(dest)
      try { chmodSync(dest, 0o600) } catch { /* Best effort. */ }
      written.push(rel)
    }
    const addCopy = (source: string, rel: string): void => {
      assertNotSymlink(source)
      if (!lstatSync(source).isFile()) throw new Error(`Not a regular file: ${source}`)
      addFile(rel, dest => copyFileSync(source, dest))
    }
    const addTree = (sourceDir: string, relDir: string): void => {
      assertNotSymlink(sourceDir)
      if (!lstatSync(sourceDir).isDirectory()) throw new Error(`Not a directory: ${sourceDir}`)
      for (const childName of readdirSync(sourceDir).sort()) {
        assertSafeEntryName(childName)
        const source = join(sourceDir, childName)
        const rel = `${relDir}/${childName}`
        assertNotSymlink(source)
        const stats = lstatSync(source)
        if (stats.isDirectory()) addTree(source, rel)
        else if (stats.isFile()) addCopy(source, rel)
        else throw new Error(`Unsupported filesystem entry at ${source}`)
      }
    }
    const addVacuum = (source: string, rel: string): void => {
      assertNotSymlink(source)
      if (!lstatSync(source).isFile()) throw new Error(`Not a regular file: ${source}`)
      addFile(rel, dest => vacuumInto(source, dest))
    }

    for (const rel of ['workspaces.json', 'ops-config.json', 'worker-gitconfig']) {
      const source = join(stateDir, rel)
      if (pathExists(source)) addCopy(source, rel)
    }
    const legacyWorkerBin = join(stateDir, 'worker-bin')
    if (pathExists(legacyWorkerBin)) addTree(legacyWorkerBin, 'worker-bin')

    for (const workspace of workspaces) {
      if (workspace.id === 'default') {
        if (workspace.hasDb) {
          validateSqliteSidecars(workspace.dbPath)
          addVacuum(workspace.dbPath, 'orchestrator.sqlite')
          dbPaths.set(workspace.id, 'orchestrator.sqlite')
        }
        continue
      }
      if (!workspace.hasDir) continue
      if (workspace.hasDb) {
        validateSqliteSidecars(workspace.dbPath)
        const rel = `workspaces/${workspace.id}/orchestrator.sqlite`
        addVacuum(workspace.dbPath, rel)
        dbPaths.set(workspace.id, rel)
      }
      for (const entry of workspace.legacyEntries) {
        if (isSqliteArtifactName(entry)) continue
        const source = join(workspace.workspaceDir, entry)
        const rel = `workspaces/${workspace.id}/${entry}`
        assertNotSymlink(source)
        const stats = lstatSync(source)
        if (stats.isDirectory()) addTree(source, rel)
        else if (stats.isFile()) addCopy(source, rel)
        else throw new Error(`Unsupported filesystem entry at ${source}`)
      }
    }

    const files = written.map(path => {
      const content = readFileSync(destinationOf(path))
      return {
        path,
        sha256: createHash('sha256').update(content).digest('hex'),
        bytes: content.length,
      }
    }).sort((a, b) => a.path.localeCompare(b.path))
    const manifest: MigrationBackupManifest = {
      version: 1,
      kind: 'legacy-migration',
      createdAt: at,
      sourceStateDir: stateDir,
      databaseMethod: 'vacuum-into',
      files,
      checksums: Object.fromEntries(files.map(file => [file.path, file.sha256])),
    }
    const manifestPath = join(backupDir, 'manifest.json')
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(manifestPath, 0o600) } catch { /* Best effort. */ }
    validateBackupManifest(backupDir)
    return { backupDir, dbPaths }
  } catch (error) {
    if (created) {
      try {
        assertNotSymlink(backupDir)
        rmSync(backupDir, { recursive: true, force: true })
      } catch { /* Best effort cleanup. */ }
    }
    throw error
  }
}

function copyEntryPreservingMode(source: string, target: string): void {
  assertNotSymlink(source)
  const stats = lstatSync(source)
  if (stats.isSymbolicLink()) throw new Error(`Refusing symbolic link at ${source}`)
  if (stats.isFile()) {
    copyFileSync(source, target)
    try { chmodSync(target, stats.mode & 0o777) } catch { /* Best effort. */ }
  } else if (stats.isDirectory()) {
    const mode = (stats.mode & 0o777) || 0o700
    mkdirSync(target, { mode })
    try { chmodSync(target, mode) } catch { /* Best effort. */ }
    for (const name of readdirSync(source).sort()) {
      assertSafeEntryName(name)
      copyEntryPreservingMode(join(source, name), join(target, name))
    }
  } else {
    throw new Error(`Unsupported filesystem entry at ${source}`)
  }
}

function stageWorkspace(options: {
  stateDir: string
  stagingDir: string
  backupDir: string
  dbPaths: Map<string, string>
  workspace: LegacyWorkspace
  now: () => string
  warnings: string[]
}): StagedPlan {
  const { stateDir, stagingDir, backupDir, dbPaths, workspace, now, warnings } = options
  const projectStaging = assertInside(stagingDir, join(stagingDir, workspace.id), 'Project staging directory')
  mkdirSync(projectStaging, { mode: 0o700 })
  try { chmodSync(projectStaging, 0o700) } catch { /* Best effort. */ }

  if (!workspace.isDefault && workspace.hasDir) {
    for (const entry of workspace.legacyEntries) {
      if (isSqliteArtifactName(entry)) continue
      copyEntryPreservingMode(join(workspace.workspaceDir, entry), join(projectStaging, entry))
    }
  }

  const stagedDb = join(projectStaging, 'orchestrator.sqlite')
  const backupDbPath = dbPaths.get(workspace.id)
  if (workspace.hasDb) {
    if (backupDbPath === undefined) throw new Error(`Backup is missing the database for workspace ${workspace.id}`)
    assertSafeRelativePath(backupDbPath)
    const source = resolve(backupDir, ...backupDbPath.split('/'))
    if (!isWithin(backupDir, source)) throw new Error(`Backup database path escapes the backup directory: ${backupDbPath}`)
    assertNotSymlink(source)
    if (!lstatSync(source).isFile()) throw new Error(`Backup database is missing: ${source}`)
    copyFileSync(source, stagedDb)
    try { chmodSync(stagedDb, 0o600) } catch { /* Best effort. */ }
  }

  let store: Store | undefined
  try {
    store = new Store(stagedDb)
    const before = store.settings()
    const rawOperator = before.sources['chat-intake']?.config?.['operatorId']
    let operatorId = DEFAULT_OPERATOR_ID
    let operatorSource: 'chat-intake' | 'default' = 'default'
    if (rawOperator !== undefined) {
      const parsed = OperatorIdSchema.safeParse(rawOperator)
      if (parsed.success) {
        operatorId = parsed.data
        operatorSource = 'chat-intake'
      } else {
        warnings.push(`Project ${workspace.id}: ignored invalid chat-intake operatorId`)
      }
    }
    const workPath = join(workspace.workspaceDir, 'work')
    const configuredDirectory = before.executor.directory.trim()
    const executionRoot = configuredDirectory || workPath
    let updated: Settings = { ...before, operatorId }
    updated = withDshOperator(updated, operatorId)
    if (!configuredDirectory) updated = { ...updated, executor: { ...updated.executor, directory: workPath } }
    store.saveSettings(SettingsSchema.parse(updated))
    const saved = store.settings()
    new SecurityService({ kv: store, now }).audit({
      action: 'project.migrate',
      subject: workspace.id,
      outcome: 'ok',
      detail: {
        projectId: workspace.id,
        workspaceId: workspace.id,
        operatorId: projectOperatorId(saved),
        previousOperatorId: before.operatorId,
        operatorSource,
        executionRoot,
        executorDirectory: saved.executor.directory,
      },
    })
    const quota = parseLegacyQuota(store.get<unknown>('metrics:quota'), warnings, workspace.id)
    const rawRepository = saved.sources.github?.config?.['repository']
    if (rawRepository !== undefined && typeof rawRepository !== 'string') {
      warnings.push(`Project ${workspace.id}: ignored invalid github repository configuration`)
    }
    const repositoryCandidate = typeof rawRepository === 'string' && rawRepository.trim() ? rawRepository.trim() : undefined
    return {
      workspace,
      ...(repositoryCandidate !== undefined ? { repositoryCandidate } : {}),
      executorMaxWorkers: saved.executor.maxWorkers,
      ...(quota !== undefined ? { quota } : {}),
      executionRoot,
      ...(backupDbPath !== undefined ? { backupDbPath } : {}),
    }
  } finally {
    try { store?.close() } catch { /* Best effort. */ }
  }
}

function writeFileAtomic(path: string, content: string): void {
  assertNotSymlink(path)
  const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(temporary, 0o600) } catch { /* Best effort. */ }
    renameSync(temporary, path)
    try { chmodSync(path, 0o600) } catch { /* Best effort. */ }
  } catch (error) {
    try { if (pathExists(temporary)) unlinkSync(temporary) } catch { /* Best effort cleanup. */ }
    throw error
  }
}

function writeJournal(path: string, journal: MigrationJournal): void {
  writeFileAtomic(path, `${JSON.stringify(journal, null, 2)}\n`)
}

function writeRegistry(path: string, projects: ProjectRecord[]): void {
  writeFileAtomic(path, `${JSON.stringify({ version: 1, projects }, null, 2)}\n`)
}

function readRegistryIds(stateDir: string, now: () => string): string[] {
  return new ProjectRegistry({ stateDir, now }).list().map(project => project.id)
}

function validateJournalProject(raw: unknown, stateDir: string, backupDir: string): JournalProject {
  if (!isObject(raw) || typeof raw.id !== 'string' || !PROJECT_ID_PATTERN.test(raw.id)) {
    throw new Error('Invalid project entry in migration journal')
  }
  const id = raw.id
  if (typeof raw.workspaceId !== 'string' || !PROJECT_ID_PATTERN.test(raw.workspaceId)) {
    throw new Error('Invalid workspace id in migration journal')
  }
  if (!isObject(raw.record) || raw.record.id !== id || typeof raw.record.name !== 'string' || !raw.record.name.trim()) {
    throw new Error('Invalid project record in migration journal')
  }
  const status = raw.record.status
  if (status !== 'active' && status !== 'paused' && status !== 'archived') throw new Error('Invalid project status in migration journal')
  if (!validTimestamp(raw.record.createdAt) || !validTimestamp(raw.record.updatedAt)) {
    throw new Error('Invalid project timestamps in migration journal')
  }
  const record: ProjectRecord = {
    id,
    name: raw.record.name.trim(),
    status,
    createdAt: raw.record.createdAt,
    updatedAt: raw.record.updatedAt,
  }
  if (raw.record.rootPath !== undefined) {
    if (typeof raw.record.rootPath !== 'string') throw new Error('Invalid project rootPath in migration journal')
    record.rootPath = raw.record.rootPath
  }
  if (raw.record.repository !== undefined) {
    if (typeof raw.record.repository !== 'string') throw new Error('Invalid project repository in migration journal')
    record.repository = raw.record.repository
  }
  if (raw.record.maxWorkers !== undefined) {
    if (!isPositiveInteger(raw.record.maxWorkers)) throw new Error('Invalid project maxWorkers in migration journal')
    record.maxWorkers = raw.record.maxWorkers
  }
  if (raw.record.weight !== undefined) {
    if (!isPositiveInteger(raw.record.weight)) throw new Error('Invalid project weight in migration journal')
    record.weight = raw.record.weight
  }
  if (raw.record.archivedAt !== undefined) {
    if (typeof raw.record.archivedAt !== 'string') throw new Error('Invalid project archivedAt in migration journal')
    record.archivedAt = raw.record.archivedAt
  }
  if (raw.record.metadata !== undefined) {
    if (!isObject(raw.record.metadata)) throw new Error('Invalid project metadata in migration journal')
    record.metadata = structuredClone(raw.record.metadata)
  }
  const expectedStateDir = raw.workspaceId === 'default' ? stateDir : join(stateDir, 'workspaces', raw.workspaceId)
  const expectedDbPath = join(expectedStateDir, 'orchestrator.sqlite')
  if (typeof raw.oldStateDir !== 'string' || resolve(raw.oldStateDir) !== expectedStateDir) {
    throw new Error('Invalid legacy state directory in migration journal')
  }
  if (typeof raw.oldDbPath !== 'string' || resolve(raw.oldDbPath) !== expectedDbPath) {
    throw new Error('Invalid legacy database path in migration journal')
  }
  if (typeof raw.oldDbExists !== 'boolean' || typeof raw.defaultRootDb !== 'boolean' || typeof raw.moved !== 'boolean') {
    throw new Error('Invalid migration progress in migration journal')
  }
  if (raw.legacyWorkspaceDir !== null
    && (typeof raw.legacyWorkspaceDir !== 'string' || resolve(raw.legacyWorkspaceDir) !== expectedStateDir)) {
    throw new Error('Invalid legacy workspace directory in migration journal')
  }
  if (!Array.isArray(raw.legacyEntries)) throw new Error('Invalid legacy entries in migration journal')
  const legacyEntries = raw.legacyEntries.map(entry => {
    if (typeof entry !== 'string') throw new Error('Invalid legacy entry in migration journal')
    assertSafeEntryName(entry)
    return entry
  })
  let backupDbPath: string | undefined
  if (raw.backupDbPath !== undefined) {
    if (typeof raw.backupDbPath !== 'string') throw new Error('Invalid backup database path in migration journal')
    assertSafeRelativePath(raw.backupDbPath)
    const backup = resolve(backupDir, ...raw.backupDbPath.split('/'))
    if (!isWithin(backupDir, backup)) throw new Error('Backup database path escapes the backup directory in migration journal')
    backupDbPath = raw.backupDbPath
  }
  if (typeof raw.executionRoot !== 'string' || !isAbsolute(raw.executionRoot)) {
    throw new Error('Invalid executionRoot in migration journal')
  }
  if (!isObject(raw.environment)) throw new Error('Invalid environment entry in migration journal')
  const envRaw = raw.environment
  const expectedGitConfig = join(stateDir, 'projects', id, 'gitconfig')
  const expectedWorkerBin = join(stateDir, 'worker-bin')
  if (envRaw.projectId !== id || typeof envRaw.executionRoot !== 'string' || envRaw.executionRoot !== raw.executionRoot
    || envRaw.gitConfigPath !== expectedGitConfig || envRaw.workerBinDir !== expectedWorkerBin) {
    throw new Error('Invalid project environment in migration journal')
  }
  const environment: ProjectEnvironmentInput = {
    projectId: id,
    executionRoot: envRaw.executionRoot,
    gitConfigPath: envRaw.gitConfigPath,
    workerBinDir: envRaw.workerBinDir,
  }
  if (envRaw.rootPath !== undefined) {
    if (typeof envRaw.rootPath !== 'string') throw new Error('Invalid environment rootPath in migration journal')
    environment.rootPath = envRaw.rootPath
  }
  return {
    id,
    workspaceId: raw.workspaceId,
    record,
    oldStateDir: expectedStateDir,
    oldDbPath: expectedDbPath,
    oldDbExists: raw.oldDbExists,
    defaultRootDb: raw.defaultRootDb,
    legacyWorkspaceDir: raw.legacyWorkspaceDir === null ? null : expectedStateDir,
    legacyEntries,
    ...(backupDbPath !== undefined ? { backupDbPath } : {}),
    executionRoot: raw.executionRoot,
    environment,
    moved: raw.moved,
  }
}

function readJournal(path: string, stateDir: string): MigrationJournal {
  assertNotSymlink(path)
  if (!pathExists(path)) throw new Error(`Migration journal is missing: ${path}`)
  if (!lstatSync(path).isFile()) throw new Error(`Migration journal is not a file: ${path}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`Invalid migration journal at ${path}`, { cause: error })
  }
  if (!isObject(parsed) || parsed.version !== 1) throw new Error(`Invalid migration journal at ${path}`)
  if (typeof parsed.stateDir !== 'string' || resolve(parsed.stateDir) !== stateDir) {
    throw new Error('Migration journal belongs to a different state directory')
  }
  if (typeof parsed.backupDir !== 'string' || typeof parsed.stagingDir !== 'string'
    || !Array.isArray(parsed.projects) || !Array.isArray(parsed.warnings)) {
    throw new Error(`Invalid migration journal at ${path}`)
  }
  const backupsRoot = join(stateDir, 'backups')
  const backupDir = resolve(parsed.backupDir)
  if (!isWithin(backupsRoot, backupDir)) {
    throw new Error('Migration journal backup directory is outside the state directory')
  }
  const stagingDir = resolve(parsed.stagingDir)
  if (stagingDir !== join(stateDir, STAGING_DIRNAME)) {
    throw new Error('Migration journal staging directory is outside the state directory')
  }
  const projects: JournalProject[] = []
  const seen = new Set<string>()
  for (const raw of parsed.projects) {
    const project = validateJournalProject(raw, stateDir, backupDir)
    if (seen.has(project.id)) throw new Error(`Duplicate project in migration journal: ${project.id}`)
    seen.add(project.id)
    projects.push(project)
  }
  const warnings = parsed.warnings.filter((item): item is string => typeof item === 'string')
  const globalMaxWorkers = isPositiveInteger(parsed.globalMaxWorkers) ? parsed.globalMaxWorkers : undefined
  return {
    version: 1,
    startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
    stateDir,
    backupDir,
    stagingDir,
    projects,
    warnings,
    ...(globalMaxWorkers !== undefined ? { globalMaxWorkers } : {}),
    ...(parsed.registryWritten === true ? { registryWritten: true } : {}),
  }
}

function cleanupLegacyState(stateDir: string, journal: MigrationJournal): void {
  for (const project of journal.projects) {
    if (project.defaultRootDb) {
      for (const suffix of ['', '-wal', '-shm']) {
        const path = `${project.oldDbPath}${suffix}`
        if (!pathExists(path)) continue
        assertNotSymlink(path)
        rmSync(path, { force: true })
      }
      continue
    }
    const workspaceDir = join(stateDir, 'workspaces', project.workspaceId)
    if (!pathExists(workspaceDir)) continue
    requireDirectory(workspaceDir, `Legacy workspace directory ${project.workspaceId}`)
    for (const entry of project.legacyEntries) {
      assertSafeEntryName(entry)
      const path = join(workspaceDir, entry)
      if (!pathExists(path)) continue
      assertNotSymlink(path)
      rmSync(path, { recursive: true, force: true })
    }
    if (existsSync(workspaceDir) && readdirSync(workspaceDir).length === 0) {
      try { rmdirSync(workspaceDir) } catch { /* Best effort; leave a non-empty directory in place. */ }
    }
  }
}

/** Rejects non-archived migrated projects whose root, execution root or managed checkout paths overlap one another. */
function validateJournalEnvironments(stateDir: string, projects: JournalProject[]): void {
  const active = projects.filter(project => project.record.status !== 'archived').map(project => ({
    id: project.id,
    paths: [
      project.environment.rootPath !== undefined ? canonicalLoose(project.environment.rootPath) : undefined,
      canonicalLoose(project.environment.executionRoot),
      canonicalLoose(project.environment.managedCheckout ?? join(stateDir, 'projects', project.id, 'repo')),
    ].filter((path): path is string => path !== undefined),
  }))
  for (let left = 0; left < active.length; left++) {
    for (let right = left + 1; right < active.length; right++) {
      const a = active[left]!, b = active[right]!
      for (const aPath of a.paths) {
        for (const bPath of b.paths) {
          if (isSameOrWithin(aPath, bPath) || isSameOrWithin(bPath, aPath)) {
            throw new Error(`Project ${a.id} path ${aPath} overlaps project ${b.id} path ${bPath}`)
          }
        }
      }
    }
  }
}

async function completeMigration(options: {
  stateDir: string
  now: () => string
  journal: MigrationJournal
  journalPath: string
  registryPath: string
}): Promise<ProjectMigrationReport> {
  const { stateDir, now, journal, journalPath, registryPath } = options
  assertNotSymlink(join(stateDir, 'backups'))
  validateBackupManifest(journal.backupDir)

  const projectsDir = join(stateDir, 'projects')
  if (pathExists(projectsDir)) requireDirectory(projectsDir, 'Projects directory')
  else {
    mkdirSync(projectsDir, { recursive: true, mode: 0o700 })
    try { chmodSync(projectsDir, 0o700) } catch { /* Best effort. */ }
  }

  for (const project of journal.projects) {
    const targetPath = assertInside(projectsDir, join(projectsDir, project.id), 'Project directory')
    const stagedPath = assertInside(journal.stagingDir, join(journal.stagingDir, project.id), 'Staged project directory')
    assertNotSymlink(targetPath)
    if (pathExists(targetPath)) {
      requireDirectory(targetPath, `Project directory ${project.id}`)
      if (!project.moved) {
        if (!pathExists(stagedPath) && existsSync(join(targetPath, 'orchestrator.sqlite'))) {
          project.moved = true
          writeJournal(journalPath, journal)
        } else {
          throw new Error(`Project directory already exists: ${targetPath}`)
        }
      }
      continue
    }
    if (project.moved && !pathExists(stagedPath)) {
      throw new Error(`Project directory is missing for migrated project ${project.id}: ${targetPath}`)
    }
    requireDirectory(stagedPath, `Staged project directory ${project.id}`)
    renameSync(stagedPath, targetPath)
    project.moved = true
    writeJournal(journalPath, journal)
  }

  if (pathExists(journal.stagingDir)) {
    requireDirectory(journal.stagingDir, 'Migration staging directory')
    rmSync(journal.stagingDir, { recursive: true, force: true })
  }

  assertNotSymlink(join(stateDir, 'worker-bin'))
  assertNotSymlink(join(stateDir, 'worker-gitconfig'))
  assertNotSymlink(join(stateDir, 'dispatch-index.json'))
  for (const project of journal.projects) {
    const projectDir = join(projectsDir, project.id)
    assertNotSymlink(projectDir)
    assertNotSymlink(join(projectDir, 'env.json'))
    assertNotSymlink(join(projectDir, 'gitconfig'))
  }
  const environments = new ProjectEnvironmentStore({ hostStateDir: stateDir })
  try {
    validateJournalEnvironments(stateDir, journal.projects)
    for (const project of journal.projects) {
      if (project.record.status === 'archived') {
        // Archived projects release dispatcher/gitconfig ownership so active projects can reuse their paths.
        await environments.remove(project.id)
        continue
      }
      await environments.write(project.environment)
    }
  } catch (error) {
    // A deterministic environment failure before registry commit leaves no recoverable journal behind: roll back the
    // environment entries and moved project directories so the legacy source state can be retried cleanly.
    if (!journal.registryWritten) {
      for (const project of journal.projects) {
        try { await environments.remove(project.id) } catch { /* Best effort rollback of partial env state. */ }
        try {
          const targetPath = assertInside(projectsDir, join(projectsDir, project.id), 'Project directory')
          if (pathExists(targetPath)) rmSync(targetPath, { recursive: true, force: true })
        } catch { /* Best effort rollback of moved project state. */ }
      }
      try { if (pathExists(journalPath)) { assertNotSymlink(journalPath); unlinkSync(journalPath) } } catch { /* Best effort. */ }
    }
    throw error
  }

  if (journal.globalMaxWorkers !== undefined) {
    assertNotSymlink(join(stateDir, 'host-config.json'))
    new HostConfigStore({ stateDir, now }).update({ globalMaxWorkers: journal.globalMaxWorkers })
  }

  assertNotSymlink(registryPath)
  if (!pathExists(registryPath)) {
    writeRegistry(registryPath, journal.projects.map(project => project.record))
  } else {
    const existing = readRegistryIds(stateDir, now)
    const expected = journal.projects.map(project => project.id)
    if (expected.some(id => !existing.includes(id))) throw new Error(`Unexpected existing project registry at ${registryPath}`)
  }
  if (!journal.registryWritten) {
    journal.registryWritten = true
    writeJournal(journalPath, journal)
  }

  cleanupLegacyState(stateDir, journal)
  assertNotSymlink(journalPath)
  if (pathExists(journalPath)) unlinkSync(journalPath)

  return {
    migrated: true,
    projects: journal.projects.map(project => project.id),
    warnings: [...journal.warnings],
    backupDir: journal.backupDir,
  }
}

async function migrateFresh(options: {
  stateDir: string
  now: () => string
  journalPath: string
  registryPath: string
}): Promise<ProjectMigrationReport> {
  const { stateDir, now, journalPath, registryPath } = options
  const warnings: string[] = []
  const workspaces = discoverLegacyWorkspaces(stateDir, now, warnings)

  const stagingDir = join(stateDir, STAGING_DIRNAME)
  if (pathExists(stagingDir)) {
    requireDirectory(stagingDir, 'Migration staging directory')
    rmSync(stagingDir, { recursive: true, force: true })
  }
  const backup = createLegacyBackup({ stateDir, now, workspaces })

  let journalWritten = false
  try {
    mkdirSync(stagingDir, { mode: 0o700 })
    try { chmodSync(stagingDir, 0o700) } catch { /* Best effort. */ }
    const staged: StagedPlan[] = []
    for (const workspace of workspaces) {
      staged.push(stageWorkspace({
        stateDir,
        stagingDir,
        backupDir: backup.backupDir,
        dbPaths: backup.dbPaths,
        workspace,
        now,
        warnings,
      }))
    }

    const quotas = staged.flatMap(plan => plan.quota !== undefined ? [plan.quota] : [])
    const globalValues = [...new Set(quotas.flatMap(quota => quota.globalMaxWorkers !== undefined ? [quota.globalMaxWorkers] : []))]
      .sort((a, b) => a - b)
    let globalMaxWorkers: number | undefined
    if (globalValues.length > 0) {
      globalMaxWorkers = globalValues[0]!
      if (globalValues.length > 1) {
        warnings.push(`Legacy globalMaxWorkers conflict across workspaces (${globalValues.join(', ')}); using minimum ${globalMaxWorkers}`)
      }
    }

    const rootBindings: Array<{ id: string; rootPath: string; archived: boolean }> = []
    const repoBindings: Array<{ id: string; repository: string }> = []
    const projects: JournalProject[] = []
    for (const plan of staged) {
      const { workspace } = plan
      let rootPath = workspace.rootPath
      if (rootPath !== undefined && workspace.status !== 'archived') {
        const candidate = rootPath
        const clash = rootBindings.find(binding => !binding.archived
          && (binding.rootPath === candidate || isSameOrWithin(binding.rootPath, candidate) || isSameOrWithin(candidate, binding.rootPath)))
        if (clash) {
          warnings.push(`Project ${workspace.id} rootPath conflicts with project ${clash.id}; rootPath binding omitted`)
          rootPath = undefined
        }
      }
      if (rootPath !== undefined) rootBindings.push({ id: workspace.id, rootPath, archived: workspace.status === 'archived' })

      let repository = plan.repositoryCandidate
      if (repository !== undefined && !REPOSITORY_PATTERN.test(repository)) {
        warnings.push(`Project ${workspace.id} repository ${repository} is invalid and was omitted`)
        repository = undefined
      }
      if (repository !== undefined && workspace.status !== 'archived') {
        const key = repository.toLowerCase()
        if (repoBindings.some(binding => binding.repository.toLowerCase() === key)) {
          warnings.push(`Project ${workspace.id} repository ${repository} is already bound to another project; binding omitted`)
          repository = undefined
        }
      }
      if (repository !== undefined && workspace.status !== 'archived') {
        repoBindings.push({ id: workspace.id, repository })
      }

      const workspaceLimits = quotas.flatMap(quota => {
        const limit = quota.workspaceQuotas[workspace.id]?.maxWorkers
        return limit !== undefined ? [limit] : []
      })
      const maxWorkers = workspaceLimits.length > 0
        ? Math.min(plan.executorMaxWorkers, ...workspaceLimits)
        : plan.executorMaxWorkers
      const weight = quotas.map(quota => quota.workspaceQuotas[workspace.id]?.weight)
        .find((value): value is number => value !== undefined)
      const record: ProjectRecord = {
        id: workspace.id,
        name: workspace.name,
        status: workspace.status,
        createdAt: workspace.createdAt,
        updatedAt: workspace.updatedAt,
        ...(rootPath !== undefined ? { rootPath } : {}),
        ...(repository !== undefined ? { repository } : {}),
        maxWorkers,
        ...(weight !== undefined ? { weight } : {}),
        ...(workspace.archivedAt !== undefined ? { archivedAt: workspace.archivedAt } : {}),
        ...(workspace.metadata !== undefined ? { metadata: structuredClone(workspace.metadata) } : {}),
      }
      const environment: ProjectEnvironmentInput = {
        projectId: workspace.id,
        ...(rootPath !== undefined ? { rootPath } : {}),
        executionRoot: plan.executionRoot,
        gitConfigPath: join(stateDir, 'projects', workspace.id, 'gitconfig'),
        workerBinDir: join(stateDir, 'worker-bin'),
      }
      projects.push({
        id: workspace.id,
        workspaceId: workspace.id,
        record,
        oldStateDir: workspace.workspaceDir,
        oldDbPath: workspace.dbPath,
        oldDbExists: workspace.hasDb,
        defaultRootDb: workspace.isDefault,
        legacyWorkspaceDir: workspace.isDefault ? null : workspace.workspaceDir,
        legacyEntries: workspace.legacyEntries,
        ...(plan.backupDbPath !== undefined ? { backupDbPath: plan.backupDbPath } : {}),
        executionRoot: plan.executionRoot,
        environment,
        moved: false,
      })
    }

    const journal: MigrationJournal = {
      version: 1,
      startedAt: now(),
      stateDir,
      backupDir: backup.backupDir,
      stagingDir,
      projects,
      warnings,
      ...(globalMaxWorkers !== undefined ? { globalMaxWorkers } : {}),
      registryWritten: false,
    }
    validateJournalEnvironments(stateDir, journal.projects)
    writeJournal(journalPath, journal)
    journalWritten = true
    return await completeMigration({ stateDir, now, journal, journalPath, registryPath })
  } catch (error) {
    if (!journalWritten) {
      try {
        if (pathExists(stagingDir)) {
          assertNotSymlink(stagingDir)
          rmSync(stagingDir, { recursive: true, force: true })
        }
      } catch { /* Best effort cleanup. */ }
    }
    throw error
  }
}

async function migrateLocked(stateDir: string, now: () => string): Promise<ProjectMigrationReport> {
  const journalPath = join(stateDir, JOURNAL_FILENAME)
  const registryPath = join(stateDir, 'projects.json')
  assertNotSymlink(journalPath)
  assertNotSymlink(registryPath)
  if (pathExists(journalPath)) {
    const journal = readJournal(journalPath, stateDir)
    return completeMigration({ stateDir, now, journal, journalPath, registryPath })
  }
  if (pathExists(registryPath)) {
    if (!lstatSync(registryPath).isFile()) throw new Error(`Invalid project registry at ${registryPath}`)
    return { migrated: false, projects: readRegistryIds(stateDir, now), warnings: [] }
  }
  if (!pathExists(join(stateDir, 'workspaces.json')) && !pathExists(join(stateDir, 'orchestrator.sqlite'))
    && !pathExists(join(stateDir, 'workspaces'))) {
    return { migrated: false, projects: [], warnings: [] }
  }
  return migrateFresh({ stateDir, now, journalPath, registryPath })
}

/**
 * Migrates legacy single-project and Workspace state under `stateDir` into project directories and the host
 * registry. Acquires a host lock, writes and validates a checksummed backup, stages migrated SQLite databases
 * and settings, and commits through a journal that makes crashes recoverable and repeat calls idempotent.
 */
export async function migrateLegacyProjects(options: { stateDir: string; now?: () => string }): Promise<ProjectMigrationReport> {
  if (!options || typeof options.stateDir !== 'string' || !options.stateDir.trim()) throw new Error('stateDir is required')
  const stateDir = resolve(options.stateDir)
  const now = options.now ?? (() => new Date().toISOString())
  if (!pathExists(stateDir)) return { migrated: false, projects: [], warnings: [] }
  if (!statSync(stateDir).isDirectory()) throw new Error(`State path is not a directory: ${stateDir}`)
  const lockfilePath = join(stateDir, LOCK_FILENAME)
  assertNotSymlink(lockfilePath)
  const release = await lock(join(stateDir, 'projects.json'), {
    realpath: false,
    lockfilePath,
    stale: 30_000,
    retries: { retries: 100, factor: 1.2, minTimeout: 10, maxTimeout: 250 },
  })
  try {
    return await migrateLocked(stateDir, now)
  } finally {
    await release()
  }
}
