/** Host-level atomic entry bindings: GitHub repositories, Feishu chats/wildcards/direct messages, and DSH sessions. */
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isValidProjectId } from './projects.ts'

export type BindingKind = 'github-repo' | 'feishu-chat' | 'feishu-dm' | 'feishu-wildcard' | 'dsh-session'
export interface EntryBinding { kind: BindingKind; key: string; projectId: string }
export interface EntryBindingInput { kind: BindingKind; key: string }
export interface EntryBindingStoreOptions { stateDir: string; now?: () => string; onChange?: () => void }

interface EntryBindingFile {
  version: 1
  bindings: EntryBinding[]
  feishuDefaults: Record<string, string>
  updatedAt?: string
}

const BINDING_KINDS: readonly BindingKind[] = ['github-repo', 'feishu-chat', 'feishu-dm', 'feishu-wildcard', 'dsh-session']
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const BOT_KEY_PATTERN = /^[A-Za-z0-9_.:-]+$/
const CHAT_ID_PATTERN = /^oc_[A-Za-z0-9]+$/
const DSH_SESSION_PATTERN = /^[^\s]+$/

const isKind = (value: unknown): value is BindingKind => typeof value === 'string' && (BINDING_KINDS as readonly string[]).includes(value)
const sortBindings = (bindings: EntryBinding[]): EntryBinding[] =>
  [...bindings].sort((a, b) => a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key) || a.projectId.localeCompare(b.projectId))

function normalizeProjectId(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid project id')
  const trimmed = value.trim()
  if (!isValidProjectId(trimmed)) throw new Error(`Invalid project id: ${String(value)}`)
  return trimmed
}

function normalizeBotKey(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid Feishu bot key binding')
  const trimmed = value.trim()
  if (!BOT_KEY_PATTERN.test(trimmed)) throw new Error(`Invalid Feishu bot key binding: ${String(value)}`)
  return trimmed
}

function normalizeBindingKey(kind: BindingKind, value: unknown): string {
  if (!isKind(kind)) throw new Error(`Invalid binding kind: ${String(kind)}`)
  if (typeof value !== 'string') throw new Error(`Invalid ${kind} binding key`)
  const trimmed = value.trim()
  if (!trimmed) throw new Error(`Invalid ${kind} binding key`)
  switch (kind) {
    case 'github-repo':
      if (!REPOSITORY_PATTERN.test(trimmed)) throw new Error(`Invalid github-repo binding key: ${value}`)
      return trimmed.toLowerCase()
    case 'feishu-chat': {
      const at = trimmed.lastIndexOf(':')
      if (at <= 0 || at === trimmed.length - 1) throw new Error(`Invalid feishu-chat binding key: ${value}`)
      const botKey = trimmed.slice(0, at), chatId = trimmed.slice(at + 1)
      if (!BOT_KEY_PATTERN.test(botKey) || !CHAT_ID_PATTERN.test(chatId)) {
        throw new Error(`Invalid feishu-chat binding key: ${value}`)
      }
      return `${botKey}:${chatId}`
    }
    case 'feishu-wildcard':
    case 'feishu-dm':
      if (!BOT_KEY_PATTERN.test(trimmed)) throw new Error(`Invalid ${kind} binding key: ${value}`)
      return trimmed
    case 'dsh-session':
      if (trimmed.length > 512 || !DSH_SESSION_PATTERN.test(trimmed)) throw new Error(`Invalid dsh-session binding key: ${value}`)
      return trimmed
  }
}

interface ParsedChat { botKey: string; chatId: string }
function parseChatKey(key: string): ParsedChat {
  const at = key.lastIndexOf(':')
  return { botKey: key.slice(0, at), chatId: key.slice(at + 1) }
}

/** Thrown when an entry binding claim or Feishu default conflicts with another project's binding or a DM default rule. */
export class BindingConflictError extends Error {}

/**
 * Persists the host's authoritative entry bindings in `<stateDir>/entry-bindings.json` (mode 0600, atomic
 * temporary-file rename). Claims validate all keys and cross-project uniqueness before replacing one project's
 * bindings, so conflicts never partially mutate memory or disk.
 */
export class EntryBindingStore {
  private readonly stateDir: string
  private readonly filePath: string
  private readonly now: () => string
  private readonly onChange?: () => void
  private bindings: EntryBinding[]
  private defaults: Record<string, string>

  constructor(options: EntryBindingStoreOptions) {
    if (!options || typeof options.stateDir !== 'string' || !options.stateDir.trim()) throw new Error('stateDir is required')
    this.stateDir = resolve(options.stateDir)
    this.filePath = join(this.stateDir, 'entry-bindings.json')
    this.now = options.now ?? (() => new Date().toISOString())
    this.onChange = options.onChange
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
    try { chmodSync(this.stateDir, 0o700) } catch { /* Best effort on filesystems without POSIX modes. */ }
    const loaded = this.load()
    this.bindings = loaded.bindings
    this.defaults = loaded.feishuDefaults
  }

  /** All stored bindings in deterministic order. */
  list(): EntryBinding[] {
    return sortBindings(this.bindings).map(binding => ({ ...binding }))
  }

  /** Resolves the project owning a binding, normalizing repository keys case-insensitively. */
  find(kind: BindingKind, key: string): string | undefined {
    let normalized: string
    try { normalized = normalizeBindingKey(kind, key) } catch { return undefined }
    return this.bindings.find(binding => binding.kind === kind && binding.key === normalized)?.projectId
  }

  /** Validates all keys and conflicts against the current bindings without mutating them. */
  validate(projectId: string, bindings: readonly EntryBindingInput[]): void {
    this.proposed(projectId, bindings)
  }

  /** Atomically validates all keys and replaces this project's bindings, throwing on any conflict without mutation. */
  claim(projectId: string, bindings: readonly EntryBindingInput[]): void {
    const id = normalizeProjectId(projectId)
    const next = this.proposed(id, bindings)
    this.commit(next, this.defaults)
  }

  /** Removes every binding of a project and any Feishu defaults pointing to it (archive/delete; paused keeps them). */
  releaseProject(projectId: string): void {
    const id = normalizeProjectId(projectId)
    const bindings = this.bindings.filter(binding => binding.projectId !== id)
    const defaults = Object.fromEntries(Object.entries(this.defaults).filter(([, owner]) => owner !== id))
    if (bindings.length === this.bindings.length && Object.keys(defaults).length === Object.keys(this.defaults).length) return
    this.commit(bindings, defaults)
  }

  /** Sets or clears the default project receiving direct messages for one resolved Feishu bot. */
  setFeishuDefault(botKey: string, projectId: string | undefined): void {
    const bot = normalizeBotKey(botKey)
    const defaults = { ...this.defaults }
    if (projectId === undefined) {
      const owners = this.directMessageProjects(bot)
      if (owners.size > 1) throw new BindingConflictError(`Entry binding conflict: cannot clear the default project for bot ${bot} while multiple projects enable direct messages`)
      delete defaults[bot]
    } else {
      const id = normalizeProjectId(projectId)
      const owners = this.directMessageProjects(bot)
      if (owners.size > 0 && !owners.has(id)) {
        throw new BindingConflictError(`Entry binding conflict: default project ${id} for bot ${bot} does not enable direct messages`)
      }
      defaults[bot] = id
    }
    if (defaults[bot] === this.defaults[bot]) return
    this.commit(this.bindings, defaults)
  }

  /** Returns the stored default direct-message project for a Feishu bot key. */
  feishuDefault(botKey: string): string | undefined {
    if (typeof botKey !== 'string') return undefined
    const bot = botKey.trim()
    return bot ? this.defaults[bot] : undefined
  }

  /** Returns every stored default direct-message project keyed by resolved Feishu bot key. */
  feishuDefaults(): Record<string, string> {
    return { ...this.defaults }
  }

  private directMessageProjects(botKey: string): Set<string> {
    return new Set(this.bindings.filter(binding => binding.kind === 'feishu-dm' && binding.key === botKey).map(binding => binding.projectId))
  }

  private proposed(projectId: string, bindings: readonly EntryBindingInput[]): EntryBinding[] {
    const id = normalizeProjectId(projectId)
    if (!Array.isArray(bindings)) throw new Error('bindings must be an array')
    const seen = new Map<string, EntryBinding>()
    for (const input of bindings) {
      if (!input || typeof input !== 'object') throw new Error('Invalid entry binding')
      if (!isKind(input.kind)) throw new Error(`Invalid binding kind: ${String(input.kind)}`)
      const key = normalizeBindingKey(input.kind, input.key)
      seen.set(`${input.kind}\0${key}`, { kind: input.kind, key, projectId: id })
    }
    const next = [...this.bindings.filter(binding => binding.projectId !== id), ...seen.values()]
    this.assertCompatible(next, this.defaults)
    return next
  }

  private assertCompatible(bindings: readonly EntryBinding[], defaults: Record<string, string>): void {
    const generic = new Map<string, string>()
    const explicit = new Map<string, Map<string, Set<string>>>()
    const wildcards = new Map<string, Set<string>>()
    const dms = new Map<string, Set<string>>()
    const addOwner = (map: Map<string, Set<string>>, key: string, projectId: string) => {
      const owners = map.get(key) ?? new Set<string>()
      owners.add(projectId)
      map.set(key, owners)
    }
    for (const binding of bindings) {
      if (binding.kind === 'github-repo' || binding.kind === 'dsh-session') {
        const mapKey = `${binding.kind}\0${binding.key}`
        const owner = generic.get(mapKey)
        if (owner !== undefined && owner !== binding.projectId) {
          throw new BindingConflictError(`Entry binding conflict: ${binding.kind} ${binding.key} is already bound to project ${owner}`)
        }
        generic.set(mapKey, binding.projectId)
        continue
      }
      if (binding.kind === 'feishu-chat') {
        const { botKey, chatId } = parseChatKey(binding.key)
        const chats = explicit.get(botKey) ?? new Map<string, Set<string>>()
        const owners = chats.get(chatId) ?? new Set<string>()
        owners.add(binding.projectId)
        chats.set(chatId, owners)
        explicit.set(botKey, chats)
      } else if (binding.kind === 'feishu-wildcard') {
        addOwner(wildcards, binding.key, binding.projectId)
      } else if (binding.kind === 'feishu-dm') {
        addOwner(dms, binding.key, binding.projectId)
      }
    }
    const botKeys = new Set([...explicit.keys(), ...wildcards.keys(), ...dms.keys()])
    for (const botKey of botKeys) {
      const wildcardOwners = wildcards.get(botKey) ?? new Set<string>()
      if (wildcardOwners.size > 1) {
        throw new BindingConflictError(`Entry binding conflict: Feishu wildcard for bot ${botKey} is bound to multiple projects (${[...wildcardOwners].sort().join(', ')})`)
      }
      for (const [chatId, owners] of explicit.get(botKey) ?? []) {
        if (owners.size > 1) {
          throw new BindingConflictError(`Entry binding conflict: Feishu chat ${botKey}:${chatId} is bound to multiple projects (${[...owners].sort().join(', ')})`)
        }
        const [explicitOwner] = owners
        for (const wildcardOwner of wildcardOwners) {
          if (wildcardOwner !== explicitOwner) {
            throw new BindingConflictError(`Entry binding conflict: Feishu chat ${botKey}:${chatId} of project ${explicitOwner} overlaps the wildcard of project ${wildcardOwner}`)
          }
        }
      }
      const dmOwners = dms.get(botKey) ?? new Set<string>()
      if (dmOwners.size > 0) {
        const fallback = defaults[botKey]
        if (fallback !== undefined && !dmOwners.has(fallback)) {
          throw new BindingConflictError(`Entry binding conflict: default project ${fallback} for bot ${botKey} does not enable direct messages`)
        }
        if (dmOwners.size > 1 && fallback === undefined) {
          throw new BindingConflictError(`Entry binding conflict: multiple projects enable direct messages for bot ${botKey} without a default project`)
        }
      }
    }
  }

  private commit(bindings: EntryBinding[], defaults: Record<string, string>): void {
    this.persist(bindings, defaults)
    this.bindings = bindings
    this.defaults = defaults
    this.onChange?.()
  }

  private load(): Pick<EntryBindingFile, 'bindings' | 'feishuDefaults'> {
    if (!existsSync(this.filePath)) return { bindings: [], feishuDefaults: {} }
    let parsed: unknown
    try { parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) }
    catch (error) { throw new Error(`Invalid entry bindings at ${this.filePath}`, { cause: error }) }
    const invalid = (reason: string): never => { throw new Error(`Invalid entry bindings at ${this.filePath}: ${reason}`) }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return invalid('expected an object')
    const file = parsed as Partial<EntryBindingFile>
    if (file.version !== 1) return invalid(`unsupported version: ${String(file.version)}`)
    if (!Array.isArray(file.bindings)) return invalid('missing bindings list')
    const bindings: EntryBinding[] = []
    const seen = new Set<string>()
    try {
      for (const item of file.bindings) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return invalid('invalid binding record')
        const record = item as Partial<EntryBinding>
        if (!isKind(record.kind)) return invalid(`invalid binding kind: ${String(record.kind)}`)
        const key = normalizeBindingKey(record.kind, record.key)
        const projectId = normalizeProjectId(record.projectId)
        const id = `${record.kind}\0${key}\0${projectId}`
        if (seen.has(id)) continue
        seen.add(id)
        bindings.push({ kind: record.kind, key, projectId })
      }
      const rawDefaults = file.feishuDefaults ?? {}
      if (!rawDefaults || typeof rawDefaults !== 'object' || Array.isArray(rawDefaults)) return invalid('invalid Feishu defaults')
      const feishuDefaults: Record<string, string> = {}
      for (const [rawBot, rawProject] of Object.entries(rawDefaults)) {
        const bot = normalizeBotKey(rawBot)
        feishuDefaults[bot] = normalizeProjectId(rawProject)
      }
      this.assertCompatible(bindings, feishuDefaults)
      return { bindings, feishuDefaults }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Invalid entry bindings')) throw error
      return invalid(error instanceof Error ? error.message : String(error))
    }
  }

  private persist(bindings: EntryBinding[], defaults: Record<string, string>): void {
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
    try { chmodSync(this.stateDir, 0o700) } catch { /* Best effort. */ }
    const content: EntryBindingFile = { version: 1, updatedAt: this.now(), bindings, feishuDefaults: defaults }
    const temporary = `${this.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      writeFileSync(temporary, `${JSON.stringify(content, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      try { chmodSync(temporary, 0o600) } catch { /* Best effort. */ }
      renameSync(temporary, this.filePath)
      try { chmodSync(this.filePath, 0o600) } catch { /* Best effort. */ }
    } catch (error) {
      try { if (existsSync(temporary)) unlinkSync(temporary) } catch { /* Best effort cleanup. */ }
      throw error
    }
  }
}
