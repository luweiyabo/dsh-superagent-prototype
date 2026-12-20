/** Multi-workspace registry, lifecycle, path isolation, and portable export/import metadata. */
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export type WorkspaceStatus = 'active' | 'paused' | 'archived'

/** Durable metadata for one isolated workspace. */
export interface WorkspaceRecord {
  id: string
  name: string
  status: WorkspaceStatus
  stateDir: string
  createdAt: string
  updatedAt: string
  archivedAt?: string
  domain?: string
  maxWorkers?: number
  metadata?: Record<string, unknown>
}

/** Portable workspace export document; version 1 carries the record and optional file manifest. */
export interface WorkspaceExport {
  version: 1
  workspace: WorkspaceRecord
  files?: Record<string, string>
}

/** Options for WorkspaceManager. */
export interface WorkspaceManagerOptions {
  stateDir: string
  now?: () => string
}

/** Fields accepted when creating a workspace. */
export interface WorkspaceCreateInput {
  name: string
  id?: string
  domain?: string
  maxWorkers?: number
  metadata?: Record<string, unknown>
}

/** Mutable metadata fields accepted when updating a workspace. */
export interface WorkspacePatch {
  name?: string
  domain?: string
  maxWorkers?: number
  metadata?: Record<string, unknown>
}

/** Options for importWorkspace. */
export interface WorkspaceImportOptions {
  overwrite?: boolean
}

interface WorkspaceRegistry {
  version: 1
  activeId: string
  workspaces: WorkspaceRecord[]
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/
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

function validateMaxWorkers(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error('maxWorkers must be a positive integer')
  }
  return value
}

function validateWorkspaceId(id: string): void {
  if (!ID_PATTERN.test(id)) throw new Error(`Invalid workspace id: ${id}`)
}

/**
 * Manages the workspace registry at `<stateDir>/workspaces.json`, creating isolated workspace directories under
 * `<stateDir>/workspaces/<id>` and enforcing lifecycle transitions without deleting user files.
 */
export class WorkspaceManager {
  readonly stateDir: string
  private readonly registryPath: string
  private readonly now: () => string
  private activeId: string
  private workspaces: WorkspaceRecord[]

  constructor(options: WorkspaceManagerOptions) {
    this.stateDir = resolve(options.stateDir)
    this.now = options.now ?? (() => new Date().toISOString())
    this.registryPath = join(this.stateDir, 'workspaces.json')
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
    try { chmodSync(this.stateDir, 0o700) } catch { /* Best effort on filesystems without POSIX modes. */ }
    this.workspaces = []
    this.activeId = 'default'
    const loaded = this.load()
    if (loaded) {
      this.workspaces = loaded.workspaces
      this.activeId = loaded.activeId
    }
    const changed = this.ensureDefault() || loaded?.changed === true
    if (!loaded || changed) this.persist()
  }

  /** All registered workspaces in registry order, default first. */
  list(): WorkspaceRecord[] {
    return this.workspaces.map(item => clone(item))
  }

  /** Returns a workspace record by id. */
  get(id: string): WorkspaceRecord | undefined {
    const record = this.find(id)
    return record ? clone(record) : undefined
  }

  /** Returns the active workspace, falling back to default if the active workspace is missing, paused, or archived. */
  active(): WorkspaceRecord {
    const current = this.find(this.activeId)
    if (current && current.status === 'active') return clone(current)
    const fallback = this.find('default')
    if (!fallback) throw new Error('Default workspace is missing')
    return clone(fallback)
  }

  /** Creates a new active-status workspace directory and record without switching the active workspace. */
  create(input: WorkspaceCreateInput): WorkspaceRecord {
    const name = input.name.trim()
    if (!name) throw new Error('Workspace name must not be empty')
    let id: string
    if (input.id !== undefined) {
      validateWorkspaceId(input.id)
      id = input.id
      if (this.find(id)) throw new Error(`Workspace already exists: ${id}`)
    } else {
      const base = slugify(name) || 'workspace'
      id = base
      let suffix = 2
      while (this.find(id)) {
        id = `${base}-${suffix}`
        suffix += 1
      }
    }
    const maxWorkers = input.maxWorkers === undefined ? undefined : validateMaxWorkers(input.maxWorkers)
    const stateDir = this.workspacePath(id)
    this.ensureWorkspaceDir(stateDir)
    const at = this.now()
    const record: WorkspaceRecord = {
      id,
      name,
      status: 'active',
      stateDir,
      createdAt: at,
      updatedAt: at,
    }
    if (input.domain !== undefined) record.domain = input.domain
    if (maxWorkers !== undefined) record.maxWorkers = maxWorkers
    if (input.metadata !== undefined) record.metadata = clone(input.metadata)
    this.workspaces.push(record)
    this.persist()
    return clone(record)
  }

  /** Makes a non-archived workspace the active workspace. */
  switch(id: string): WorkspaceRecord {
    const record = this.require(id)
    if (record.status === 'archived') throw new Error(`Cannot switch to archived workspace: ${id}`)
    if (this.activeId !== id) {
      this.activeId = id
      this.persist()
    }
    return clone(record)
  }

  /** Updates mutable workspace metadata and persists the registry. */
  update(id: string, patch: WorkspacePatch): WorkspaceRecord {
    const record = this.require(id)
    if (patch.name !== undefined) {
      const name = patch.name.trim()
      if (!name) throw new Error('Workspace name must not be empty')
      record.name = name
    }
    if ('domain' in patch) {
      if (patch.domain === undefined) delete record.domain
      else record.domain = patch.domain
    }
    if ('maxWorkers' in patch) {
      if (patch.maxWorkers === undefined) delete record.maxWorkers
      else record.maxWorkers = validateMaxWorkers(patch.maxWorkers)
    }
    if ('metadata' in patch) {
      if (patch.metadata === undefined) delete record.metadata
      else record.metadata = clone(patch.metadata)
    }
    record.updatedAt = this.now()
    this.persist()
    return clone(record)
  }

  /** Pauses a non-archived workspace. */
  pause(id: string): WorkspaceRecord {
    const record = this.require(id)
    if (record.status === 'archived') throw new Error('Archived workspace must be restored before pausing')
    if (record.status === 'paused') return clone(record)
    record.status = 'paused'
    record.updatedAt = this.now()
    this.persist()
    return clone(record)
  }

  /** Resumes a paused workspace; archived workspaces must be restored first. */
  resume(id: string): WorkspaceRecord {
    const record = this.require(id)
    if (record.status === 'archived') throw new Error('Archived workspace must be restored before resuming')
    if (record.status === 'active') return clone(record)
    record.status = 'active'
    record.updatedAt = this.now()
    this.persist()
    return clone(record)
  }

  /** Archives a non-default workspace and records archivedAt; archiving the active workspace falls back to default. */
  archive(id: string): WorkspaceRecord {
    if (id === 'default') throw new Error('The default workspace cannot be archived')
    const record = this.require(id)
    if (record.status === 'archived') return clone(record)
    const at = this.now()
    record.status = 'archived'
    record.archivedAt = at
    record.updatedAt = at
    if (this.activeId === id) this.activeId = 'default'
    this.persist()
    return clone(record)
  }

  /** Restores an archived workspace to paused (default) or active status. */
  restore(id: string, status: 'paused' | 'active' = 'paused'): WorkspaceRecord {
    if (status !== 'paused' && status !== 'active') throw new Error('Restore status must be paused or active')
    const record = this.require(id)
    if (record.status !== 'archived') throw new Error(`Workspace is not archived: ${id}`)
    record.status = status
    delete record.archivedAt
    record.updatedAt = this.now()
    this.persist()
    return clone(record)
  }

  /** Removes a non-default, non-active, paused or archived workspace from the registry while keeping its files on disk. */
  remove(id: string): WorkspaceRecord {
    if (id === 'default') throw new Error('The default workspace cannot be removed')
    const record = this.require(id)
    if (this.activeId === id) throw new Error('The active workspace cannot be removed')
    if (record.status !== 'archived' && record.status !== 'paused') {
      throw new Error('Only paused or archived workspaces can be removed')
    }
    this.workspaces = this.workspaces.filter(item => item.id !== id)
    this.persist()
    return clone(record)
  }

  /** Exports a versioned copy of the workspace record. */
  exportWorkspace(id: string): WorkspaceExport {
    const record = this.require(id)
    return { version: 1, workspace: clone(record) }
  }

  /** Imports a versioned workspace export, rejecting id conflicts unless overwrite is requested. */
  importWorkspace(data: WorkspaceExport, options: WorkspaceImportOptions = {}): WorkspaceRecord {
    if (!data || typeof data !== 'object') throw new Error('Invalid workspace export')
    if (data.version !== 1) throw new Error(`Unsupported workspace export version: ${String((data as { version?: unknown }).version)}`)
    const source = data.workspace
    if (!source || typeof source !== 'object') throw new Error('Workspace export is missing its workspace record')
    if (typeof source.id !== 'string') throw new Error('Workspace export has no id')
    validateWorkspaceId(source.id)
    if (typeof source.name !== 'string' || !source.name.trim()) throw new Error('Workspace export has no name')
    if (source.status !== 'active' && source.status !== 'paused' && source.status !== 'archived') {
      throw new Error(`Invalid workspace status: ${String(source.status)}`)
    }
    if (source.id === 'default' && this.find('default')) throw new Error('Workspace already exists: default')
    const existing = this.find(source.id)
    if (existing && !options.overwrite) throw new Error(`Workspace already exists: ${source.id}`)
    if (existing && source.id === 'default') throw new Error('The default workspace cannot be overwritten')
    const maxWorkers = source.maxWorkers === undefined ? undefined : validateMaxWorkers(source.maxWorkers)
    const stateDir = this.workspacePath(source.id)
    this.ensureWorkspaceDir(stateDir)
    const at = this.now()
    const createdAt = validTimestamp(source.createdAt) ? source.createdAt : at
    const updatedAt = validTimestamp(source.updatedAt) ? source.updatedAt : at
    const record: WorkspaceRecord = {
      id: source.id,
      name: source.name.trim(),
      status: source.status,
      stateDir,
      createdAt,
      updatedAt,
    }
    if (source.status === 'archived') record.archivedAt = validTimestamp(source.archivedAt) ? source.archivedAt : at
    if (source.domain !== undefined) record.domain = source.domain
    if (maxWorkers !== undefined) record.maxWorkers = maxWorkers
    if (source.metadata !== undefined) record.metadata = clone(source.metadata)
    if (existing) {
      this.workspaces = this.workspaces.map(item => item.id === record.id ? record : item)
      if (this.activeId === record.id && record.status === 'archived') this.activeId = 'default'
    } else {
      this.workspaces.push(record)
    }
    this.persist()
    return clone(record)
  }

  /** Resolved filesystem directory of a workspace. */
  pathOf(id: string): string {
    return this.require(id).stateDir
  }

  private workspacePath(id: string): string {
    return join(this.stateDir, 'workspaces', id)
  }

  private ensureWorkspaceDir(path: string): void {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    try { chmodSync(path, 0o700) } catch { /* Best effort on filesystems without POSIX modes. */ }
  }

  private find(id: string): WorkspaceRecord | undefined {
    return this.workspaces.find(item => item.id === id)
  }

  private require(id: string): WorkspaceRecord {
    const record = this.find(id)
    if (!record) throw new Error(`Unknown workspace: ${id}`)
    return record
  }

  private load(): { activeId: string; workspaces: WorkspaceRecord[]; changed: boolean } | undefined {
    if (!existsSync(this.registryPath)) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.registryPath, 'utf8'))
    } catch (error) {
      throw new Error(`Invalid workspace registry at ${this.registryPath}`, { cause: error })
    }
    if (!parsed || typeof parsed !== 'object') throw new Error(`Invalid workspace registry at ${this.registryPath}`)
    const registry = parsed as Partial<WorkspaceRegistry>
    if (registry.version !== 1) throw new Error(`Unsupported workspace registry version: ${String(registry.version)}`)
    if (!Array.isArray(registry.workspaces)) throw new Error('Workspace registry is missing its workspaces list')
    const workspaces: WorkspaceRecord[] = []
    const seen = new Set<string>()
    let changed = false
    for (const item of registry.workspaces) {
      if (!item || typeof item !== 'object') throw new Error('Invalid workspace record in registry')
      const record = item as Partial<WorkspaceRecord>
      if (typeof record.id !== 'string') throw new Error('Workspace record has no id')
      validateWorkspaceId(record.id)
      if (seen.has(record.id)) throw new Error(`Duplicate workspace id in registry: ${record.id}`)
      seen.add(record.id)
      if (typeof record.name !== 'string' || !record.name.trim()) throw new Error(`Workspace ${record.id} has no name`)
      if (record.status !== 'active' && record.status !== 'paused' && record.status !== 'archived') {
        throw new Error(`Workspace ${record.id} has an invalid status`)
      }
      if (typeof record.stateDir !== 'string' || !record.stateDir) throw new Error(`Workspace ${record.id} has no stateDir`)
      const createdAt = validTimestamp(record.createdAt) ? record.createdAt : this.now()
      const updatedAt = validTimestamp(record.updatedAt) ? record.updatedAt : createdAt
      const stateDir = record.id === 'default' ? this.stateDir : this.workspacePath(record.id)
      if (record.stateDir !== stateDir) changed = true
      const normalized: WorkspaceRecord = {
        id: record.id,
        name: record.name,
        status: record.status,
        stateDir,
        createdAt,
        updatedAt,
      }
      if (validTimestamp(record.archivedAt)) normalized.archivedAt = record.archivedAt
      if (typeof record.domain === 'string') normalized.domain = record.domain
      if (record.maxWorkers !== undefined) normalized.maxWorkers = validateMaxWorkers(record.maxWorkers)
      if (record.metadata !== undefined && record.metadata !== null && typeof record.metadata === 'object') {
        normalized.metadata = clone(record.metadata)
      }
      workspaces.push(normalized)
    }
    const activeId = typeof registry.activeId === 'string' && workspaces.some(item => item.id === registry.activeId && item.status === 'active')
      ? registry.activeId : 'default'
    if (activeId !== registry.activeId) changed = true
    return { activeId, workspaces, changed }
  }

  private ensureDefault(): boolean {
    let changed = false
    const existing = this.find('default')
    if (!existing) {
      const at = this.now()
      this.workspaces.unshift({
        id: 'default',
        name: 'Default',
        status: 'active',
        stateDir: this.stateDir,
        createdAt: at,
        updatedAt: at,
      })
      changed = true
    } else if (existing.stateDir !== this.stateDir) {
      existing.stateDir = this.stateDir
      changed = true
    }
    this.ensureWorkspaceDir(this.stateDir)
    if (this.find(this.activeId)?.status !== 'active' && this.activeId !== 'default') {
      this.activeId = 'default'
      changed = true
    }
    return changed
  }

  private persist(): void {
    const registry: WorkspaceRegistry = { version: 1, activeId: this.activeId, workspaces: this.workspaces }
    const content = `${JSON.stringify(registry, null, 2)}\n`
    const temporary = `${this.registryPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 })
      try { chmodSync(temporary, 0o600) } catch { /* Best effort. */ }
      renameSync(temporary, this.registryPath)
      try { chmodSync(this.registryPath, 0o600) } catch { /* Best effort. */ }
    } catch (error) {
      try { if (existsSync(temporary)) unlinkSync(temporary) } catch { /* Best effort cleanup. */ }
      throw error
    }
  }
}
