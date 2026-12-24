/** One-time repair of DSH session logs corrupted by legacy outbox assistant appends outside a turn/step. */
import type { Context } from '@deepseek-ai/cordis'
import { decodeSeqRanges, encodeSeqRanges, type SessionSeq } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

/** Visible project chat Sessions; only these were delivered outbox assistant replies by the old append path. */
const PROJECT_CHAT_PRESET = 'dsh-superagent-project'
const ZSTD_FRAME_CHUNK_BYTES = 1024 * 1024

type StoredRecord = Record<string, unknown>

interface SessionSnapshotLike {
  readonly header?: { readonly id?: unknown; readonly agentPreset?: unknown; readonly isSeeded?: unknown }
  readonly location?: { readonly kind?: unknown; readonly path?: unknown }
}

interface PersistenceLike {
  list?: () => Promise<readonly SessionSnapshotLike[]>
  open?: (id: never, access: 'read') => Promise<{ close?: () => Promise<void> } | undefined>
}

export interface LegacyOutboxRepair {
  readonly events: StoredRecord[]
  readonly repaired: number
}

const isObject = (value: unknown): value is StoredRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function unsupported(reason: string): never {
  throw new Error(reason)
}

function legacyAssistantReply(event: StoredRecord): boolean {
  if (event.type !== 'assistant/message' || event.surfaceOp !== 'append' || !isObject(event.data)) return false
  const message = event.data.message
  if (!isObject(message) || message.role !== 'assistant') return false
  if (typeof message.id !== 'string' || !message.id.startsWith('dsh-superagent:')) return false
  const source = message.source
  return isObject(source) && source.kind === 'model'
    && source.provider === 'dsh-superagent' && source.model === 'superagent'
}

const TURN_SCOPED = new Set([
  'turn/end', 'step/start', 'step/end', 'assistant/message', 'assistant/attempt', 'system/message',
  'developer/message', 'tool/call', 'tool/result', 'llm/retry', 'llm/retry-started',
])

function normalizeEvents(events: readonly StoredRecord[]): StoredRecord[] {
  return events.map((raw, index) => {
    if (typeof raw.type !== 'string' || typeof raw.seq !== 'number' || !Number.isSafeInteger(raw.seq)
      || raw.seq !== index || typeof raw.time !== 'number' || !isObject(raw.data)) {
      unsupported(`invalid stored event at index ${index}`)
    }
    const event = structuredClone(raw)
    if (Array.isArray(event.sourceEventSeqs)) {
      event.sourceEventSeqs = [...decodeSeqRanges(event.sourceEventSeqs, event.seq as number)]
    }
    return event
  })
}

/** Find legacy out-of-turn outbox replies while confirming the rest of the turn/step structure is intact. */
function findLegacyEvents(events: readonly StoredRecord[]): Set<number> {
  let openTurn: number | null = null
  let openStep: number | null = null
  const legacy = new Set<number>()
  for (const [index, event] of events.entries()) {
    const type = event.type as string
    const data = event.data as StoredRecord
    switch (type) {
      case 'turn/start':
        if (openTurn !== null || typeof data.turn !== 'number') unsupported(`unexpected turn/start at ${index}`)
        openTurn = data.turn
        openStep = null
        break
      case 'turn/end':
        if (openTurn === null || openStep !== null || data.turn !== openTurn) unsupported(`unexpected turn/end at ${index}`)
        openTurn = null
        openStep = null
        break
      case 'step/start':
        if (openTurn === null || openStep !== null || data.turn !== openTurn || typeof data.step !== 'number') {
          unsupported(`unexpected step/start at ${index}`)
        }
        openStep = data.step
        break
      case 'step/end':
        if (openTurn === null || openStep === null || data.turn !== openTurn || data.step !== openStep) {
          unsupported(`unexpected step/end at ${index}`)
        }
        openStep = null
        break
      case 'assistant/message': {
        const matches = openTurn !== null && openStep !== null && data.turn === openTurn && data.step === openStep
        if (matches) break
        if (legacyAssistantReply(event)) {
          if (openTurn !== null) unsupported(`legacy outbox reply inside an open turn at ${index}`)
          legacy.add(index)
          break
        }
        unsupported(`unexpected assistant/message at ${index}`)
        break
      }
      case 'assistant/attempt':
      case 'system/message':
      case 'developer/message':
      case 'tool/call':
        if (openTurn === null || openStep === null || data.turn !== openTurn || data.step !== openStep) {
          unsupported(`unexpected ${type} at ${index}`)
        }
        break
      case 'tool/result':
        if (event.surfaceOp === 'append'
          && (openTurn === null || openStep === null || data.turn !== openTurn || data.step !== openStep)) {
          unsupported(`unexpected appended tool/result at ${index}`)
        }
        break
      default:
        break
    }
  }
  return legacy
}

interface PlannedEntry { readonly event: StoredRecord; readonly oldSeq?: number }

function mapReference(value: unknown, oldToNew: ReadonlyMap<number, number>, field: string): number {
  if (typeof value !== 'number' || !oldToNew.has(value)) unsupported(`${field} does not name an earlier stored event`)
  return oldToNew.get(value)!
}

function remapReferences(event: StoredRecord, oldToNew: ReadonlyMap<number, number>): void {
  if (Array.isArray(event.sourceEventSeqs)) {
    event.sourceEventSeqs = event.sourceEventSeqs.map(value => mapReference(value, oldToNew, 'sourceEventSeqs'))
  }
  if (isObject(event.surfaceOp) && event.surfaceOp.op === 'replace') {
    event.surfaceOp = {
      ...event.surfaceOp,
      startSeq: mapReference(event.surfaceOp.startSeq, oldToNew, 'surfaceOp.startSeq'),
      endSeq: mapReference(event.surfaceOp.endSeq, oldToNew, 'surfaceOp.endSeq'),
    }
  }
  if (!isObject(event.data)) return
  const data = event.data
  const mapArray = (value: unknown, field: string): unknown => {
    if (!Array.isArray(value)) unsupported(`${field} must be an array`)
    return value.map(entry => mapReference(entry, oldToNew, field))
  }
  switch (event.type) {
    case 'developer/message':
      if (data.headerSeq !== undefined) data.headerSeq = mapReference(data.headerSeq, oldToNew, 'headerSeq')
      break
    case 'command/done':
      if (data.sourceEventSeq !== undefined) data.sourceEventSeq = mapReference(data.sourceEventSeq, oldToNew, 'sourceEventSeq')
      break
    case 'compaction/summary':
    case 'compaction/prune':
      if (isObject(data.shadowedRange)) {
        data.shadowedRange = {
          ...data.shadowedRange,
          start: mapReference(data.shadowedRange.start, oldToNew, 'shadowedRange.start'),
          end: mapReference(data.shadowedRange.end, oldToNew, 'shadowedRange.end'),
        }
      }
      if (data.shadowedSeqs !== undefined) data.shadowedSeqs = mapArray(data.shadowedSeqs, 'shadowedSeqs')
      break
    case 'session/title':
    case 'session/title-llm-request':
      if (data.messageSeqs !== undefined) data.messageSeqs = mapArray(data.messageSeqs, 'messageSeqs')
      break
    case 'image/offload':
      if (Array.isArray(data.targets)) {
        data.targets = data.targets.map(target => isObject(target) && typeof target.seq === 'number'
          ? { ...target, seq: mapReference(target.seq, oldToNew, 'targets.seq') }
          : target)
      }
      break
    case 'plugin:timeline/request':
      if (typeof data.contextSeq === 'number' && oldToNew.has(data.contextSeq)) data.contextSeq = oldToNew.get(data.contextSeq)!
      break
    case 'plugin:timeline/report': {
      const report = data.report
      if (isObject(report) && typeof report.contextSeq === 'number' && oldToNew.has(report.contextSeq)) {
        data.report = { ...report, contextSeq: oldToNew.get(report.contextSeq)! }
      }
      break
    }
    case 'plugin:timeline/failure':
      if (typeof data.contextSeq === 'number' && oldToNew.has(data.contextSeq)) data.contextSeq = oldToNew.get(data.contextSeq)!
      break
    case 'session-log-deepseek/delivery-accepted':
      if (typeof data.throughSeq === 'number' && oldToNew.has(data.throughSeq)) data.throughSeq = oldToNew.get(data.throughSeq)!
      break
    default:
      break
  }
}

function assertValidRepairedLog(events: readonly StoredRecord[]): void {
  let openTurn: number | null = null
  let openStep: number | null = null
  let expectedTurn = 1
  let expectedStep = 1
  for (const [index, event] of events.entries()) {
    if (event.seq !== index) unsupported(`repaired seq mismatch at ${index}`)
    const type = event.type as string
    const data = event.data as StoredRecord
    switch (type) {
      case 'turn/start':
        if (openTurn !== null || data.turn !== expectedTurn) unsupported(`repaired turn/start ${index}`)
        openTurn = data.turn as number
        openStep = null
        expectedTurn += 1
        expectedStep = 1
        break
      case 'turn/end':
        if (openTurn === null || openStep !== null || data.turn !== openTurn) unsupported(`repaired turn/end ${index}`)
        openTurn = null
        openStep = null
        break
      case 'step/start':
        if (openTurn === null || openStep !== null || data.turn !== openTurn || data.step !== expectedStep) {
          unsupported(`repaired step/start ${index}`)
        }
        openStep = data.step as number
        expectedStep += 1
        break
      case 'step/end':
        if (openTurn === null || openStep === null || data.turn !== openTurn || data.step !== openStep) {
          unsupported(`repaired step/end ${index}`)
        }
        openStep = null
        break
      case 'assistant/message':
        if (openTurn === null || openStep === null || data.turn !== openTurn || data.step !== openStep) {
          unsupported(`repaired assistant/message ${index}`)
        }
        break
      default:
        break
    }
  }
}

/**
 * Rewrites legacy out-of-turn `dsh-superagent:*` assistant replies as their own completed synthetic turns, preserving
 * every event and remapping turn numbers and event-sequence references. Returns undefined when the log is healthy.
 */
export function repairLegacyOutboxEvents(rawEvents: readonly StoredRecord[]): LegacyOutboxRepair | undefined {
  const events = normalizeEvents(rawEvents)
  const legacy = findLegacyEvents(events)
  if (legacy.size === 0) return undefined
  const planned: { legacy: boolean; event: StoredRecord; oldSeq: number }[] = []
  for (const [index, event] of events.entries()) {
    planned.push({ legacy: legacy.has(index), event, oldSeq: event.seq as number })
  }
  const turnMap = new Map<number, number>()
  let nextTurn = 0
  const output: PlannedEntry[] = []
  for (const item of planned) {
    if (item.legacy) {
      nextTurn += 1
      const turn = nextTurn
      const time = item.event.time as number
      const data = structuredClone(item.event.data as StoredRecord)
      const reply: StoredRecord = {
        type: 'assistant/message', seq: 0, time, surfaceOp: 'append',
        data: { ...data, turn, step: 1 },
      }
      output.push(
        { event: { type: 'turn/start', seq: 0, time, data: { turn } } },
        { event: { type: 'step/start', seq: 0, time, data: { turn, step: 1 } } },
        { event: reply, oldSeq: item.oldSeq },
        { event: { type: 'step/end', seq: 0, time, data: { turn, step: 1 } } },
        { event: { type: 'turn/end', seq: 0, time, data: { turn, reason: { kind: 'blocked' } } } },
      )
      continue
    }
    let event = item.event
    const data = event.data as StoredRecord
    if (event.type === 'turn/start') {
      if (typeof data.turn !== 'number' || turnMap.has(data.turn)) unsupported('duplicate or invalid turn/start')
      nextTurn += 1
      turnMap.set(data.turn, nextTurn)
      event = { ...event, data: { ...data, turn: nextTurn } }
    } else if (typeof data.turn === 'number' && turnMap.has(data.turn)) {
      event = { ...event, data: { ...data, turn: turnMap.get(data.turn)! } }
    } else if (typeof data.turn === 'number' && TURN_SCOPED.has(event.type as string)) {
      unsupported(`event ${event.seq} names an unknown turn`)
    }
    output.push({ event, oldSeq: item.oldSeq })
  }
  const oldToNew = new Map<number, number>()
  for (const [index, entry] of output.entries()) {
    entry.event.seq = index
    if (entry.oldSeq !== undefined) oldToNew.set(entry.oldSeq, index)
  }
  for (const entry of output) remapReferences(entry.event, oldToNew)
  assertValidRepairedLog(output.map(entry => entry.event))
  return { events: output.map(entry => entry.event), repaired: legacy.size }
}

function decodeStoredLog(path: string, bytes: Buffer): { header: StoredRecord; events: StoredRecord[] } | undefined {
  let text: string
  try {
    text = (path.endsWith('.zstd') ? zstdDecompressSync(bytes) : bytes).toString('utf8')
  } catch {
    return undefined
  }
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text
  if (trimmed.length === 0) return undefined
  const lines = trimmed.split('\n')
  const records: unknown[] = []
  for (const line of lines) {
    if (line.length === 0) return undefined
    try { records.push(JSON.parse(line)) } catch { return undefined }
  }
  const header = records[0]
  if (!isObject(header) || header.type !== 'session' || header.version !== 4) return undefined
  const events = records.slice(1)
  if (!events.every(isObject)) return undefined
  return { header, events }
}

function encodeStoredLog(header: StoredRecord, events: readonly StoredRecord[], compressed: boolean): Buffer {
  const headerLine = `${JSON.stringify(header)}\n`
  const eventLines = events.map(event => {
    const copy: StoredRecord = { ...event }
    if (Array.isArray(copy.sourceEventSeqs)) {
      copy.sourceEventSeqs = encodeSeqRanges(copy.sourceEventSeqs as SessionSeq[])
    }
    return `${JSON.stringify(copy)}\n`
  })
  if (!compressed) return Buffer.from(headerLine + eventLines.join(''), 'utf8')
  const options = { chunkSize: 4 * 1024 * 1024, params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }
  const frames: Buffer[] = [zstdCompressSync(Buffer.from(headerLine), options)]
  let chunk = ''
  let chunkBytes = 0
  for (const line of eventLines) {
    const lineBytes = Buffer.byteLength(line)
    if (chunkBytes > 0 && chunkBytes + lineBytes > ZSTD_FRAME_CHUNK_BYTES) {
      frames.push(zstdCompressSync(Buffer.from(chunk), options))
      chunk = ''
      chunkBytes = 0
    }
    chunk += line
    chunkBytes += lineBytes
  }
  if (chunkBytes > 0) frames.push(zstdCompressSync(Buffer.from(chunk), options))
  return Buffer.concat(frames)
}

async function writeSyncedExclusive(path: string, bytes: Buffer): Promise<void> {
  const handle = await open(path, 'wx', 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function syncDirectory(path: string): Promise<void> {
  try {
    const handle = await open(path, 'r')
    try { await handle.sync() } finally { await handle.close() }
  } catch {
    /* Directory fsync is unavailable on some platforms; the rename remains atomic. */
  }
}

async function replaceFile(path: string, bytes: Buffer): Promise<void> {
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  try {
    await writeSyncedExclusive(temp, bytes)
    await rename(temp, path)
    await syncDirectory(dirname(path))
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Scans stored project chat Sessions and repairs logs corrupted by the old out-of-turn outbox append. The original
 * artifact is backed up under `backupRoot`; a repaired file is verified by reopening it through persistence and
 * restored if verification fails.
 */
export async function repairLegacyDshSessions(ctx: Context, backupRoot: string): Promise<number> {
  const persistence = ctx.sessionPersistence as unknown as PersistenceLike | undefined
  if (typeof persistence?.list !== 'function' || typeof persistence.open !== 'function') return 0
  let snapshots: readonly SessionSnapshotLike[]
  try {
    snapshots = await persistence.list()
  } catch (error) {
    ctx.logger.warn('dsh-superagent could not list DSH sessions for legacy outbox repair: %s', String(error))
    return 0
  }
  let repaired = 0
  for (const snapshot of snapshots) {
    const header = snapshot?.header
    if (!isObject(header) || header.agentPreset !== PROJECT_CHAT_PRESET || header.isSeeded === true) continue
    const sessionId = header.id
    const location = snapshot.location
    if (typeof sessionId !== 'string' || !isObject(location) || typeof location.path !== 'string') continue
    const path = location.path
    try {
      const original = await readFile(path)
      const decoded = decodeStoredLog(path, original)
      if (!decoded || decoded.header.id !== sessionId) continue
      const result = repairLegacyOutboxEvents(decoded.events)
      if (!result) continue
      const encoded = encodeStoredLog(decoded.header, result.events, path.endsWith('.zstd'))
      await mkdir(backupRoot, { recursive: true, mode: 0o700 })
      const suffix = path.endsWith('.zstd') ? '.jsonl.zstd' : '.jsonl'
      const backupPath = join(backupRoot, `session-${sessionId.replace(/[^A-Za-z0-9._-]/g, '_')}-${Date.now()}-${randomUUID().slice(0, 8)}${suffix}.bak`)
      await writeSyncedExclusive(backupPath, original)
      await replaceFile(path, encoded)
      try {
        const handle = await persistence.open(sessionId as never, 'read')
        await handle?.close?.()
      } catch (error) {
        await replaceFile(path, original)
        await rm(backupPath, { force: true }).catch(() => {})
        throw error
      }
      repaired += 1
      ctx.logger.info('dsh-superagent repaired %d legacy outbox repl%s in DSH session %s (backup: %s)',
        result.repaired, result.repaired === 1 ? 'y' : 'ies', sessionId, backupPath)
    } catch (error) {
      ctx.logger.warn('dsh-superagent could not repair legacy DSH session %s: %s', sessionId, String(error))
    }
  }
  return repaired
}
