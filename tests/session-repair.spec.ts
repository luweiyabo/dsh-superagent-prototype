/** Repair of DSH session logs corrupted by legacy outbox replies appended outside a turn/step. */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { repairLegacyDshSessions, repairLegacyOutboxEvents } from '../src/app/session-repair.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const message = (id: string, provider: string, text: string) => ({
  id, role: 'assistant',
  content: [{ type: 'text', text }],
  source: { kind: 'model', provider, model: provider === 'dsh-superagent' ? 'superagent' : 'model' },
})
const assistant = (seq: number, time: number, id: string, provider: string, text: string, turn = 1, step = 1) => ({
  type: 'assistant/message', seq, time, surfaceOp: 'append',
  data: { turn, step, message: message(id, provider, text), stream: [] },
})
const legacy = (seq: number, time: number, id: string, text: string) =>
  assistant(seq, time, id, 'dsh-superagent', text, 1, 2)

/** A log shaped like the old outbox appends: two replies after turn 1 ended, then a second user turn. */
function corruptEvents(): Record<string, unknown>[] {
  return [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 1 } },
    { type: 'user/message', seq: 2, time: 3, surfaceOp: 'append', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } },
    { type: 'step/end', seq: 3, time: 4, data: { turn: 1, step: 1 } },
    { type: 'step/start', seq: 4, time: 5, data: { turn: 1, step: 2 } },
    assistant(5, 6, 'model-1', 'other', 'submitted', 1, 2),
    { type: 'step/end', seq: 6, time: 7, data: { turn: 1, step: 2 } },
    { type: 'turn/end', seq: 7, time: 8, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'plugin:timeline/request', seq: 8, time: 9, ignorable: true, data: { version: 1, sessionId: 's', id: 'r', contextSeq: 2, prefixLength: 0, request: {} } },
    legacy(9, 10, 'dsh-superagent:ack', 'working on it'),
    legacy(10, 11, 'dsh-superagent:done', 'finished'),
    { type: 'session/title', seq: 11, time: 12, data: { title: 'chat', messageSeqs: [2], source: { kind: 'model' } } },
    { type: 'turn/start', seq: 12, time: 13, data: { turn: 2 } },
    { type: 'step/start', seq: 13, time: 14, data: { turn: 2, step: 1 } },
    { type: 'user/message', seq: 14, time: 15, surfaceOp: 'append', data: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'again' }], source: { kind: 'user' } } },
    assistant(15, 16, 'model-2', 'other', 'ok', 2, 1),
    { type: 'step/end', seq: 16, time: 17, data: { turn: 2, step: 1 } },
    { type: 'turn/end', seq: 17, time: 18, data: { turn: 2, reason: { kind: 'completed' } } },
  ] as Record<string, unknown>[]
}

function assertValidTurnSteps(events: readonly Record<string, unknown>[]): void {
  let turn: number | null = null
  let step: number | null = null
  let expectedTurn = 1
  let expectedStep = 1
  events.forEach((event, index) => {
    expect(event.seq).toBe(index)
    const data = event.data as Record<string, unknown>
    if (event.type === 'turn/start') {
      expect(turn).toBeNull()
      expect(data.turn).toBe(expectedTurn++)
      turn = data.turn as number
      step = null
      expectedStep = 1
    } else if (event.type === 'turn/end') {
      expect(turn).toBe(data.turn)
      expect(reasonKind(event)).not.toBeUndefined()
      turn = null
      step = null
    } else if (event.type === 'step/start') {
      expect(turn).toBe(data.turn)
      expect(step).toBeNull()
      expect(data.step).toBe(expectedStep++)
      step = data.step as number
    } else if (event.type === 'step/end') {
      expect(turn).toBe(data.turn)
      expect(step).toBe(data.step)
      step = null
    } else if (event.type === 'assistant/message') {
      expect(turn).not.toBeNull()
      expect(step).not.toBeNull()
      expect(data.turn).toBe(turn)
      expect(data.step).toBe(step)
    }
  })
  expect(turn).toBeNull()
}
const reasonKind = (event: Record<string, unknown>) => (event.data as { reason?: { kind?: string } }).reason?.kind

describe('legacy DSH outbox log repair', () => {
  it('moves out-of-turn outbox replies into their own valid turns and remaps turns and seq references', () => {
    const repaired = repairLegacyOutboxEvents(corruptEvents())
    expect(repaired?.repaired).toBe(2)
    expect(repaired).toBeDefined()
    const events = repaired!.events
    assertValidTurnSteps(events)
    expect(events.length).toBe(18 - 2 + 10)
    const replies = events.filter(event => event.type === 'assistant/message' && String((event.data as { message: { id: string } }).message.id).startsWith('dsh-superagent:'))
    expect(replies).toHaveLength(2)
    expect(replies.map(event => (event.data as { message: { content: { text: string }[] } }).message.content[0]!.text)).toEqual(['working on it', 'finished'])
    expect(replies.map(event => `${(event.data as { turn: number }).turn}:${(event.data as { step: number }).step}`)).toEqual(['2:1', '3:1'])
    const turnStarts = events.filter(event => event.type === 'turn/start').map(event => (event.data as { turn: number }).turn)
    expect(turnStarts).toEqual([1, 2, 3, 4])
    const secondUserTurn = [...events].reverse().find(event => event.type === 'turn/start')!
    expect((secondUserTurn.data as { turn: number }).turn).toBe(4)
    const timeline = events.find(event => event.type === 'plugin:timeline/request')!
    const user1 = events.find(event => event.type === 'user/message' && (event.data as { id: string }).id === 'u1')!
    expect((timeline.data as { contextSeq: number }).contextSeq).toBe(Number(user1.seq))
    const title = events.find(event => event.type === 'session/title')!
    expect((title.data as { messageSeqs: number[] }).messageSeqs).toEqual([Number(user1.seq)])
  })

  it('leaves already-valid synthetic-turn replies untouched and repairs only the legacy event', () => {
    const events = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 1 } },
      { type: 'step/end', seq: 2, time: 3, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'turn/start', seq: 4, time: 5, data: { turn: 2 } },
      { type: 'step/start', seq: 5, time: 6, data: { turn: 2, step: 1 } },
      assistant(6, 7, 'dsh-superagent:new', 'dsh-superagent', 'valid reply', 2, 1),
      { type: 'step/end', seq: 7, time: 8, data: { turn: 2, step: 1 } },
      { type: 'turn/end', seq: 8, time: 9, data: { turn: 2, reason: { kind: 'blocked' } } },
      legacy(9, 10, 'dsh-superagent:old', 'old reply'),
    ] as Record<string, unknown>[]
    const repaired = repairLegacyOutboxEvents(events)
    expect(repaired?.repaired).toBe(1)
    assertValidTurnSteps(repaired!.events)
    expect(repaired!.events.filter(event => event.type === 'assistant/message')).toHaveLength(2)
    expect(repaired!.events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'blocked' } } })
  })

  it('returns undefined for a healthy log', () => {
    const events = corruptEvents()
      .filter(event => !String((event as { data?: { message?: { id?: string } } }).data?.message?.id ?? '').startsWith('dsh-superagent:'))
      .map((event, seq) => ({ ...event, seq }))
    expect(repairLegacyOutboxEvents(events)).toBeUndefined()
  })

  it('rewrites a compressed corrupt session file, backs up the original, and is idempotent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'repair-session-'))
    dirs.push(root)
    const sessionDir = join(root, 'sessions', 'project', 'superagent-chat')
    mkdirSync(sessionDir, { recursive: true })
    const path = join(sessionDir, 'session.v4.jsonl.zstd')
    const header = { type: 'session', version: 4, id: 'superagent-chat', createdAt: 1, isSeeded: false, delegationDepth: 0, agentPreset: 'dsh-superagent-project' }
    const events = corruptEvents()
    const frame = (text: string) => zstdCompressSync(Buffer.from(text), { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } })
    writeFileSync(path, Buffer.concat([frame(`${JSON.stringify(header)}\n`), frame(events.map(event => `${JSON.stringify(event)}\n`).join(''))]))
    const before = readFileSync(path)
    const ctx = new Context()
    const open = vi.fn(async () => ({ close: vi.fn(async () => {}) }))
    ctx.reflect.provide('sessionPersistence', {
      list: vi.fn(async () => [{ header: { id: 'superagent-chat', agentPreset: 'dsh-superagent-project' }, location: { kind: 'jsonl', path } }]),
      open,
    })
    const backupRoot = join(root, 'backups')
    expect(await repairLegacyDshSessions(ctx, backupRoot)).toBe(1)
    expect(open).toHaveBeenCalledWith('superagent-chat', 'read')
    const repairedBytes = readFileSync(path)
    expect(repairedBytes.equals(before)).toBe(false)
    const lines = zstdDecompressSync(repairedBytes).toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
    assertValidTurnSteps(lines.slice(1))
    expect(lines[1]!.seq).toBe(0)
    expect(readdirSync(backupRoot).some(name => name.startsWith('session-superagent-chat-'))).toBe(true)
    const backups = readdirSync(backupRoot)
    expect(backups.some(name => readFileSync(join(backupRoot, name)).equals(before))).toBe(true)
    open.mockClear()
    expect(await repairLegacyDshSessions(ctx, backupRoot)).toBe(0)
    expect(open).not.toHaveBeenCalled()
  })

  it('restores the original file when verification of the repaired log fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'repair-restore-'))
    dirs.push(root)
    const sessionDir = join(root, 'sessions')
    mkdirSync(sessionDir, { recursive: true })
    const path = join(sessionDir, 'session.v4.jsonl.zstd')
    const header = { type: 'session', version: 4, id: 'broken-chat', createdAt: 1, isSeeded: false, delegationDepth: 0, agentPreset: 'dsh-superagent-project' }
    const frame = (text: string) => zstdCompressSync(Buffer.from(text), { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } })
    writeFileSync(path, Buffer.concat([frame(`${JSON.stringify(header)}\n`), frame(corruptEvents().map(event => `${JSON.stringify(event)}\n`).join(''))]))
    const before = readFileSync(path)
    const ctx = new Context()
    ctx.reflect.provide('sessionPersistence', {
      list: vi.fn(async () => [{ header: { id: 'broken-chat', agentPreset: 'dsh-superagent-project' }, location: { kind: 'jsonl', path } }]),
      open: vi.fn(async () => { throw new Error('still corrupt') }),
    })
    const backupRoot = join(root, 'backups')
    expect(await repairLegacyDshSessions(ctx, backupRoot)).toBe(0)
    expect(readFileSync(path).equals(before)).toBe(true)
  })
})
