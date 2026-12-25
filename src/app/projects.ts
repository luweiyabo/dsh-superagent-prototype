/** Project registry, root and repository bindings, lifecycle, and project state directories. */
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export type ProjectStatus = 'active' | 'paused' | 'archived'

/** Durable metadata for one project, stored in the host project registry. */
export interface ProjectRecord {
  id: string
  name: string
  rootPath?: string
  repository?: string
  status: ProjectStatus
  maxWorkers?: number
  weight?: number
  createdAt: string
  updatedAt: string
  archivedAt?: string
  metadata?: Record<string, unknown>
}

/** Fields accepted when creating a project. */
export interface ProjectCreateInput {
  name: string
  rootPath: string
  id?: string
  repository?: string
  maxWorkers?: number
  weight?: number
  metadata?: Record<string, unknown>
}

/** Mutable fields accepted when updating a project. */
export interface ProjectPatch {
  name?: string
  rootPath?: string
  repository?: string
  maxWorkers?: number
  weight?: number
  metadata?: Record<string, unknown>
}

/** HTTP body accepted when updating a project; null clears an optional field. */
export interface ProjectPatchRequest {
  name?: string
  rootPath?: string | null
  repository?: string | null
  maxWorkers?: number | null
  weight?: number | null
  metadata?: Record<string, unknown> | null
}

interface ProjectRegistryFile {
  version: 1
  projects: ProjectRecord[]
}

/** Strict project id pattern shared by the registry, bindings, cells and HTTP routes. */
export const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/
/** Whether a value is a syntactically valid project id. */
export function isValidProjectId(value: unknown): value is string {
  return typeof value === 'string' && PROJECT_ID_PATTERN.test(value)
}
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const clone = <T>(value: T): T => structuredClone(value)

function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-')
    .slice(0, 48)
    .replace(/-+$/g, '')
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function validateProjectId(id: string): void {
  if (!isValidProjectId(id)) throw new Error(`Invalid project id: ${id}`)
}

function validateName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Project name must not be empty')
  return value.trim()
}

function validatePositiveInteger(value: unknown, field: 'maxWorkers' | 'weight'): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error(`${field} must be a positive integer`)
  }
  return value
}

function validateRepository(value: unknown): string {
  if (typeof value !== 'string') throw new Error('repository must be owner/name')
  const trimmed = value.trim()
  if (!REPOSITORY_PATTERN.test(trimmed)) throw new Error('repository must be owner/name')
  return trimmed
}

function repositoryKey(value: string): string {
  return value.trim().toLowerCase()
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

function canonicalDirectory(path: string): string {
  const absolute = resolve(path)
  let stats
  try {
    stats = statSync(absolute)
  } catch {
    throw new Error(`rootPath does not exist: ${path}`)
  }
  if (!stats.isDirectory()) throw new Error(`rootPath is not a directory: ${path}`)
  return realpathSync(absolute)
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function isSameOrWithin(root: string, candidate: string): boolean {
  return root === candidate || isWithin(root, candidate)
}

/**
 * Manages the host project registry at `<stateDir>/projects.json`, canonical root and repository bindings,
 * project lifecycle actions, and isolated project state directories under `<stateDir>/projects/<id>`.
 */
export class ProjectRegistry {
  readonly stateDir: string
  private readonly registryPath: string
  private readonly now: () => string
  private readonly onChange?: () => void
  private projects: ProjectRecord[]

  constructor(options: { stateDir: string; now?: () => string; onChange?: () => void }) {
    this.stateDir = resolve(options.stateDir)
    this.now = options.now ?? (() => new Date().toISOString())
    this.onChange = options.onChange
    this.registryPath = join(this.stateDir, 'projects.json')
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
    try { chmodSync(this.stateDir, 0o700) } catch { /* Best effort on filesystems without POSIX modes. */ }
    this.projects = this.load()
  }

  /** All registered projects in registry order. */
  list(): ProjectRecord[] {
    return this.projects.map(item => clone(item))
  }

  /** Returns a project record by id. */
  get(id: string): ProjectRecord | undefined {
    const record = this.find(id)
    return record ? clone(record) : undefined
  }

  /** Creates a new active project bound to an existing, canonicalized root directory. */
  create(input: ProjectCreateInput): ProjectRecord {
    const name = validateName(input.name)
    let id: string
    if (input.id !== undefined) {
      validateProjectId(input.id)
      id = input.id
      if (this.find(id)) throw new Error(`Project already exists: ${id}`)
    } else {
      const base = slugify(name) || 'project'
      id = base
      let suffix = 2
      while (this.find(id)) {
        id = `${base}-${suffix}`
        suffix += 1
      }
    }
    if (typeof input.rootPath !== 'string' || !input.rootPath.trim()) throw new Error('rootPath is required')
    const maxWorkers = input.maxWorkers === undefined ? undefined : validatePositiveInteger(input.maxWorkers, 'maxWorkers')
    const weight = input.weight === undefined ? undefined : validatePositiveInteger(input.weight, 'weight')
    const repository = input.repository === undefined ? undefined : validateRepository(input.repository)

    // Validate overlap before directory existence so a nested path reports the overlap.
    this.assertRootAvailable(canonicalLoose(input.rootPath), id)
    const rootPath = canonicalDirectory(input.rootPath)
    if (repository !== undefined) this.assertRepositoryAvailable(repository, id)

    this.ensureProjectDir(id)
    const at = this.now()
    const record: ProjectRecord = {
      id,
      name,
      rootPath,
      status: 'active',
      createdAt: at,
      updatedAt: at,
    }
    if (repository !== undefined) record.repository = repository
    if (maxWorkers !== undefined) record.maxWorkers = maxWorkers
    if (weight !== undefined) record.weight = weight
    if (input.metadata !== undefined) record.metadata = clone(input.metadata)
    this.projects.push(record)
    this.persist()
    return clone(record)
  }

  /** Adds a pre-existing record, as legacy migration does; `rootPath` may be absent. */
  adopt(record: ProjectRecord): ProjectRecord {
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('Invalid project record')
    const normalized = this.normalizeRecord(record as unknown as Record<string, unknown>)
    if (this.find(normalized.id)) throw new Error(`Project already exists: ${normalized.id}`)
    if (normalized.status !== 'archived') {
      if (normalized.rootPath !== undefined) this.assertRootAvailable(normalized.rootPath, normalized.id)
      if (normalized.repository !== undefined) this.assertRepositoryAvailable(normalized.repository, normalized.id)
    }
    this.ensureProjectDir(normalized.id)
    this.projects.push(normalized)
    this.persist()
    return clone(normalized)
  }

  /** Updates mutable project metadata, canonicalizing rootPath and enforcing bindings for non-archived projects. */
  update(id: string, patch: ProjectPatch): ProjectRecord {
    const index = this.projects.findIndex(item => item.id === id)
    if (index < 0) throw new Error(`Unknown project: ${id}`)
    const record = this.projects[index]!
    const next = clone(record)
    if (patch.name !== undefined) next.name = validateName(patch.name)
    if ('rootPath' in patch) {
      if (patch.rootPath === undefined) {
        delete next.rootPath
      } else {
        if (typeof patch.rootPath !== 'string' || !patch.rootPath.trim()) throw new Error('rootPath is required')
        const candidate = canonicalLoose(patch.rootPath)
        if (next.status !== 'archived') this.assertRootAvailable(candidate, id)
        next.rootPath = canonicalDirectory(patch.rootPath)
      }
    }
    if ('repository' in patch) {
      if (patch.repository === undefined) {
        delete next.repository
      } else {
        const repository = validateRepository(patch.repository)
        if (next.status !== 'archived') this.assertRepositoryAvailable(repository, id)
        next.repository = repository
      }
    }
    if ('maxWorkers' in patch) {
      if (patch.maxWorkers === undefined) delete next.maxWorkers
      else next.maxWorkers = validatePositiveInteger(patch.maxWorkers, 'maxWorkers')
    }
    if ('weight' in patch) {
      if (patch.weight === undefined) delete next.weight
      else next.weight = validatePositiveInteger(patch.weight, 'weight')
    }
    if ('metadata' in patch) {
      if (patch.metadata === undefined) delete next.metadata
      else next.metadata = clone(patch.metadata)
    }
    next.updatedAt = this.now()
    this.projects[index] = next
    this.persist()
    return clone(next)
  }

  /** Applies a lifecycle transition: pause, resume, archive or restore (restoring archived projects to paused). */
  action(id: string, action: 'pause' | 'resume' | 'archive' | 'restore'): ProjectRecord {
    const record = this.require(id)
    if (action === 'pause') {
      if (record.status === 'archived') throw new Error('Archived project must be restored before pausing')
      if (record.status === 'paused') return clone(record)
      record.status = 'paused'
      record.updatedAt = this.now()
      this.persist()
      return clone(record)
    }
    if (action === 'resume') {
      if (record.status === 'archived') throw new Error('Archived project must be restored before resuming')
      if (record.status === 'active') return clone(record)
      record.status = 'active'
      record.updatedAt = this.now()
      this.persist()
      return clone(record)
    }
    if (action === 'archive') {
      if (record.status === 'archived') return clone(record)
      const at = this.now()
      record.status = 'archived'
      record.archivedAt = at
      record.updatedAt = at
      this.persist()
      return clone(record)
    }
    if (action === 'restore') {
      if (record.status !== 'archived') throw new Error(`Project is not archived: ${id}`)
      this.assertRestoreConflicts(record)
      record.status = 'paused'
      delete record.archivedAt
      record.updatedAt = this.now()
      this.persist()
      return clone(record)
    }
    throw new Error(`Unknown project action: ${String(action)}`)
  }

  /** Removes a paused or archived project from the registry, keeping its files on disk. */
  remove(id: string): ProjectRecord {
    const record = this.require(id)
    if (record.status !== 'paused' && record.status !== 'archived') {
      throw new Error('Only paused or archived projects can be removed')
    }
    this.projects = this.projects.filter(item => item.id !== id)
    this.persist()
    return clone(record)
  }

  /** Resolved filesystem directory for a project's state. */
  stateDirOf(id: string): string {
    validateProjectId(id)
    return join(this.stateDir, 'projects', id)
  }

  /**
   * Finds the project whose canonical rootPath is the longest path-component prefix of cwd.
   * Matching non-archived projects take precedence, with archived projects as a fallback.
   */
  matchRoot(cwd: string): ProjectRecord | undefined {
    if (typeof cwd !== 'string' || !cwd) return undefined
    const candidate = canonicalLoose(cwd)
    let active: ProjectRecord | undefined
    let activeLength = -1
    let archived: ProjectRecord | undefined
    let archivedLength = -1
    for (const project of this.projects) {
      if (project.rootPath === undefined || !isSameOrWithin(project.rootPath, candidate)) continue
      if (project.status === 'archived') {
        if (project.rootPath.length > archivedLength) {
          archived = project
          archivedLength = project.rootPath.length
        }
      } else if (project.rootPath.length > activeLength) {
        active = project
        activeLength = project.rootPath.length
      }
    }
    const best = active ?? archived
    return best ? clone(best) : undefined
  }

  /** Finds the non-archived project bound to a repository, comparing case-insensitively. */
  findByRepository(repository: string): ProjectRecord | undefined {
    if (typeof repository !== 'string') return undefined
    const key = repositoryKey(repository)
    if (!key) return undefined
    const found = this.projects.find(project => project.status !== 'archived'
      && project.repository !== undefined
      && repositoryKey(project.repository) === key)
    return found ? clone(found) : undefined
  }

  private find(id: string): ProjectRecord | undefined {
    return this.projects.find(item => item.id === id)
  }

  private require(id: string): ProjectRecord {
    const record = this.find(id)
    if (!record) throw new Error(`Unknown project: ${id}`)
    return record
  }

  private ensureProjectDir(id: string): void {
    const dir = this.stateDirOf(id)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try { chmodSync(dir, 0o700) } catch { /* Best effort. */ }
  }

  private assertRootAvailable(rootPath: string, excludeId: string): void {
    for (const other of this.projects) {
      if (other.id === excludeId || other.status === 'archived' || other.rootPath === undefined) continue
      const otherRoot = canonicalLoose(other.rootPath)
      if (otherRoot === rootPath) throw new Error(`rootPath is already bound to project ${other.id}`)
      if (isSameOrWithin(otherRoot, rootPath) || isSameOrWithin(rootPath, otherRoot)) {
        throw new Error(`rootPath overlaps project ${other.id}: ${other.rootPath}`)
      }
    }
  }

  private assertRepositoryAvailable(repository: string, excludeId: string): void {
    const key = repositoryKey(repository)
    for (const other of this.projects) {
      if (other.id === excludeId || other.status === 'archived' || other.repository === undefined) continue
      if (repositoryKey(other.repository) === key) {
        throw new Error(`repository is already bound to project ${other.id}`)
      }
    }
  }

  private assertRestoreConflicts(record: ProjectRecord): void {
    for (const other of this.projects) {
      if (other.id === record.id || other.status === 'archived') continue
      if (record.rootPath !== undefined && other.rootPath !== undefined) {
        const otherRoot = canonicalLoose(other.rootPath)
        if (otherRoot === record.rootPath || isSameOrWithin(otherRoot, record.rootPath) || isSameOrWithin(record.rootPath, otherRoot)) {
          throw new Error(`Cannot restore project ${record.id}: rootPath conflict with project ${other.id}`)
        }
      }
      if (record.repository !== undefined && other.repository !== undefined
        && repositoryKey(record.repository) === repositoryKey(other.repository)) {
        throw new Error(`Cannot restore project ${record.id}: repository conflict with project ${other.id}`)
      }
    }
  }

  private normalizeRecord(raw: Record<string, unknown>): ProjectRecord {
    if (typeof raw.id !== 'string') throw new Error('Project record has no id')
    validateProjectId(raw.id)
    if (typeof raw.name !== 'string' || !raw.name.trim()) throw new Error(`Project ${raw.id} has no name`)
    const status = raw.status
    if (status !== 'active' && status !== 'paused' && status !== 'archived') {
      throw new Error(`Project ${raw.id} has an invalid status`)
    }
    const createdAt = validTimestamp(raw.createdAt) ? raw.createdAt : this.now()
    const updatedAt = validTimestamp(raw.updatedAt) ? raw.updatedAt : createdAt
    const record: ProjectRecord = {
      id: raw.id,
      name: raw.name.trim(),
      status,
      createdAt,
      updatedAt,
    }
    if (raw.rootPath !== undefined && raw.rootPath !== null) {
      if (typeof raw.rootPath !== 'string' || !raw.rootPath.trim()) throw new Error(`Project ${raw.id} has an invalid rootPath`)
      record.rootPath = canonicalLoose(raw.rootPath)
    }
    if (raw.repository !== undefined && raw.repository !== null) {
      record.repository = validateRepository(raw.repository)
    }
    if (validTimestamp(raw.archivedAt)) record.archivedAt = raw.archivedAt
    if (raw.maxWorkers !== undefined && raw.maxWorkers !== null) {
      record.maxWorkers = validatePositiveInteger(raw.maxWorkers, 'maxWorkers')
    }
    if (raw.weight !== undefined && raw.weight !== null) {
      record.weight = validatePositiveInteger(raw.weight, 'weight')
    }
    if (raw.metadata !== undefined && raw.metadata !== null) {
      if (typeof raw.metadata !== 'object' || Array.isArray(raw.metadata)) {
        throw new Error(`Project ${raw.id} has invalid metadata`)
      }
      record.metadata = clone(raw.metadata as Record<string, unknown>)
    }
    return record
  }

  private load(): ProjectRecord[] {
    if (!existsSync(this.registryPath)) return []
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.registryPath, 'utf8'))
    } catch (error) {
      throw new Error(`Invalid project registry at ${this.registryPath}`, { cause: error })
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid project registry at ${this.registryPath}`)
    }
    const registry = parsed as Partial<ProjectRegistryFile>
    if (registry.version !== 1) throw new Error(`Unsupported project registry version: ${String(registry.version)}`)
    if (!Array.isArray(registry.projects)) throw new Error('Project registry is missing its projects list')
    const projects: ProjectRecord[] = []
    const seen = new Set<string>()
    for (const item of registry.projects) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid project record in registry')
      const record = this.normalizeRecord(item as unknown as Record<string, unknown>)
      if (seen.has(record.id)) throw new Error(`Duplicate project id in registry: ${record.id}`)
      seen.add(record.id)
      projects.push(record)
    }
    return projects
  }

  private persist(): void {
    const registry: ProjectRegistryFile = { version: 1, projects: this.projects }
    const content = `${JSON.stringify(registry, null, 2)}\n`
    const temporary = `${this.registryPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 })
      try { chmodSync(temporary, 0o600) } catch { /* Best effort. */ }
      renameSync(temporary, this.registryPath)
      try { chmodSync(this.registryPath, 0o600) } catch { /* Best effort. */ }
      this.onChange?.()
    } catch (error) {
      try { if (existsSync(temporary)) unlinkSync(temporary) } catch { /* Best effort cleanup. */ }
      throw error
    }
  }
}
