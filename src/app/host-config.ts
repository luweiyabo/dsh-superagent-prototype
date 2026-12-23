/** Host-wide configuration persisted at `<stateDir>/host-config.json`. */
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** Host-wide settings shared by every project. */
export interface HostConfig {
  version: 1
  globalMaxWorkers?: number
  budgetPeriod?: 'day' | 'task' | 'workspace'
  softLimit?: boolean
}

const clone = <T>(value: T): T => structuredClone(value)

function validateGlobalMaxWorkers(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error('globalMaxWorkers must be a positive integer')
  }
  return value
}

function validateBudgetPeriod(value: unknown): 'day' | 'task' | 'workspace' {
  if (value !== 'day' && value !== 'task' && value !== 'workspace') {
    throw new Error('budgetPeriod must be day, task or workspace')
  }
  return value
}

function validateSoftLimit(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('softLimit must be a boolean')
  return value
}

/**
 * Stores host-wide worker and budget settings at `<stateDir>/host-config.json`, writing atomically with 0600 permissions.
 * The default configuration is `{ version: 1 }` and no file is written until the first update.
 */
export class HostConfigStore {
  private readonly stateDir: string
  private readonly configPath: string
  private readonly onChange?: () => void
  private config: HostConfig

  constructor(options: { stateDir: string; now?: () => string; onChange?: () => void }) {
    this.stateDir = resolve(options.stateDir)
    this.onChange = options.onChange
    this.configPath = join(this.stateDir, 'host-config.json')
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
    try { chmodSync(this.stateDir, 0o700) } catch { /* Best effort on filesystems without POSIX modes. */ }
    this.config = this.load()
  }

  /** Returns a copy of the current host configuration. */
  get(): HostConfig {
    return clone(this.config)
  }

  /** Validates and applies a partial update, persists it, and returns the new configuration. */
  update(patch: Partial<Omit<HostConfig, 'version'>>): HostConfig {
    const next: HostConfig = { version: 1 }
    if (this.config.globalMaxWorkers !== undefined) next.globalMaxWorkers = this.config.globalMaxWorkers
    if (this.config.budgetPeriod !== undefined) next.budgetPeriod = this.config.budgetPeriod
    if (this.config.softLimit !== undefined) next.softLimit = this.config.softLimit
    if ('globalMaxWorkers' in patch) {
      if (patch.globalMaxWorkers === undefined) delete next.globalMaxWorkers
      else next.globalMaxWorkers = validateGlobalMaxWorkers(patch.globalMaxWorkers)
    }
    if ('budgetPeriod' in patch) {
      if (patch.budgetPeriod === undefined) delete next.budgetPeriod
      else next.budgetPeriod = validateBudgetPeriod(patch.budgetPeriod)
    }
    if ('softLimit' in patch) {
      if (patch.softLimit === undefined) delete next.softLimit
      else next.softLimit = validateSoftLimit(patch.softLimit)
    }
    this.config = next
    this.persist()
    return clone(next)
  }

  private load(): HostConfig {
    if (!existsSync(this.configPath)) return { version: 1 }
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.configPath, 'utf8'))
    } catch (error) {
      throw new Error(`Invalid host config at ${this.configPath}`, { cause: error })
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid host config at ${this.configPath}`)
    }
    const raw = parsed as Record<string, unknown>
    if (raw.version !== 1) throw new Error(`Unsupported host config version: ${String(raw.version)}`)
    const config: HostConfig = { version: 1 }
    if (raw.globalMaxWorkers !== undefined) config.globalMaxWorkers = validateGlobalMaxWorkers(raw.globalMaxWorkers)
    if (raw.budgetPeriod !== undefined) config.budgetPeriod = validateBudgetPeriod(raw.budgetPeriod)
    if (raw.softLimit !== undefined) config.softLimit = validateSoftLimit(raw.softLimit)
    return config
  }

  private persist(): void {
    const content = `${JSON.stringify(this.config, null, 2)}\n`
    const temporary = `${this.configPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 })
      try { chmodSync(temporary, 0o600) } catch { /* Best effort. */ }
      renameSync(temporary, this.configPath)
      try { chmodSync(this.configPath, 0o600) } catch { /* Best effort. */ }
      this.onChange?.()
    } catch (error) {
      try { if (existsSync(temporary)) unlinkSync(temporary) } catch { /* Best effort cleanup. */ }
      throw error
    }
  }
}
