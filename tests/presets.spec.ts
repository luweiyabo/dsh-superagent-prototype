import { describe, expect, it } from 'vitest'
import { hideInternalPresets, INTERNAL_PRESETS } from '../src/app/presets.ts'

class FakePresetRegistry {
  readonly definitions = new Map<string, { id: string; name?: string }>()
  constructor() {
    this.definitions.set('standard', { id: 'standard', name: 'Standard' })
    this.definitions.set('dsh-superagent-router', { id: 'dsh-superagent-router', name: 'Main' })
    this.definitions.set('dsh-superagent-worker', { id: 'dsh-superagent-worker', name: 'Worker' })
  }
  async list() { return [...this.definitions.values()] }
  async remoteExportList() {
    return { presets: (await this.list()).map(row => ({ ...row, isDefault: row.id === 'standard' })) }
  }
  async resolve(id: string) { return this.definitions.get(id) }
}

describe('hideInternalPresets', () => {
  it('keeps internal presets available to resolve/mount by id while hiding them from list and remoteExportList', async () => {
    const registry = new FakePresetRegistry()
    const restore = hideInternalPresets(registry, { env: {} })
    expect((await registry.list()).map(row => row.id)).toEqual(['standard'])
    expect((await registry.remoteExportList()).presets.map(row => row.id)).toEqual(['standard'])
    expect(await registry.resolve('dsh-superagent-router')).toMatchObject({ id: 'dsh-superagent-router' })
    expect(await registry.resolve('dsh-superagent-worker')).toMatchObject({ id: 'dsh-superagent-worker' })
    restore()
    expect((await registry.list()).map(row => row.id)).toEqual(['standard', ...INTERNAL_PRESETS])
    expect((await registry.remoteExportList()).presets.map(row => row.id)).toEqual(['standard', ...INTERNAL_PRESETS])
  })

  it('supports an explicit show flag and custom hidden list, and restore is idempotent', async () => {
    const registry = new FakePresetRegistry()
    const restore = hideInternalPresets(registry, { show: true, env: {} })
    expect((await registry.list()).map(row => row.id)).toContain('dsh-superagent-router')
    restore()
    const custom = hideInternalPresets(registry, { hidden: ['standard'], env: {} })
    expect((await registry.list()).map(row => row.id)).toEqual([...INTERNAL_PRESETS])
    custom(); custom()
    expect((await registry.list()).map(row => row.id)).toContain('standard')
  })

  it('honors DSH_SUPERAGENT_SHOW_INTERNAL_PRESETS=1', async () => {
    const registry = new FakePresetRegistry()
    const restore = hideInternalPresets(registry, { env: { DSH_SUPERAGENT_SHOW_INTERNAL_PRESETS: '1' } })
    expect((await registry.list()).map(row => row.id)).toContain('dsh-superagent-router')
    restore()
  })
})
