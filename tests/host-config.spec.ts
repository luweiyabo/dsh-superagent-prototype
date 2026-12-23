import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { HostConfigStore } from '../src/app/host-config.ts'

const roots: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-host-config-'))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const NOW = '2026-03-01T00:00:00.000Z'

describe('HostConfigStore', () => {
  it('defaults to version 1, updates settings, persists a 0600 file, and reopens', () => {
    const root = tempDir()
    const state = join(root, 'host')
    const store = new HostConfigStore({ stateDir: state, now: () => NOW })
    expect(store.get()).toEqual({ version: 1 })

    const updated = store.update({ globalMaxWorkers: 2, budgetPeriod: 'day', softLimit: true })
    expect(updated).toEqual({ version: 1, globalMaxWorkers: 2, budgetPeriod: 'day', softLimit: true })
    const file = join(resolve(state), 'host-config.json')
    expect(existsSync(file)).toBe(true)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(updated)

    const reopened = new HostConfigStore({ stateDir: state, now: () => NOW })
    expect(reopened.get()).toEqual(updated)

    expect(store.update({ budgetPeriod: 'workspace', softLimit: false })).toEqual({
      version: 1,
      globalMaxWorkers: 2,
      budgetPeriod: 'workspace',
      softLimit: false,
    })
    expect(store.update({ globalMaxWorkers: undefined, budgetPeriod: undefined, softLimit: undefined })).toEqual({ version: 1 })
  })

  it('rejects invalid settings without changing persisted state', () => {
    const root = tempDir()
    const store = new HostConfigStore({ stateDir: join(root, 'host'), now: () => NOW })
    for (const invalid of [0, -1, 1.5, Number.NaN]) {
      expect(() => store.update({ globalMaxWorkers: invalid })).toThrow('globalMaxWorkers')
    }
    expect(() => store.update({ budgetPeriod: 'week' as never })).toThrow('budgetPeriod')
    expect(() => store.update({ softLimit: 'yes' as never })).toThrow('softLimit')
    expect(store.get()).toEqual({ version: 1 })
  })

  it('rejects an invalid persisted config', () => {
    const root = tempDir()
    const state = join(root, 'host')
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, 'host-config.json'), JSON.stringify({ version: 2 }))
    expect(() => new HostConfigStore({ stateDir: state })).toThrow('version')
    writeFileSync(join(state, 'host-config.json'), JSON.stringify({ version: 1, globalMaxWorkers: 0 }))
    expect(() => new HostConfigStore({ stateDir: state })).toThrow('globalMaxWorkers')
  })
})
