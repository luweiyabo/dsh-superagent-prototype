import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { WorkspaceManager, type WorkspaceExport } from '../src/app/workspaces.ts'

const roots: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-workspaces-'))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const NOW = '2026-03-01T00:00:00.000Z'

describe('WorkspaceManager defaults', () => {
  it('initializes the default workspace and a 0600 registry file', () => {
    const root = tempDir()
    const manager = new WorkspaceManager({ stateDir: root, now: () => NOW })
    const expected = {
      id: 'default',
      name: 'Default',
      status: 'active',
      stateDir: resolve(root),
      createdAt: NOW,
      updatedAt: NOW,
    }
    expect(manager.active()).toEqual(expected)
    expect(manager.get('default')).toEqual(expected)
    expect(manager.list()).toEqual([expected])
    expect(manager.pathOf('default')).toBe(resolve(root))
    const registry = join(root, 'workspaces.json')
    expect(existsSync(registry)).toBe(true)
    expect(statSync(registry).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(registry, 'utf8'))).toMatchObject({ version: 1, activeId: 'default' })
  })
})

describe('WorkspaceManager create and paths', () => {
  it('creates slugged unique ids, explicit ids, isolated 0700 directories, and rejects invalid or duplicate ids', () => {
    const root = tempDir()
    const manager = new WorkspaceManager({ stateDir: root, now: () => NOW })
    const first = manager.create({ name: 'My Project', domain: 'code', maxWorkers: 2, metadata: { repo: 'acme/widgets' } })
    expect(first).toEqual({
      id: 'my-project',
      name: 'My Project',
      status: 'active',
      stateDir: join(resolve(root), 'workspaces', 'my-project'),
      createdAt: NOW,
      updatedAt: NOW,
      domain: 'code',
      maxWorkers: 2,
      metadata: { repo: 'acme/widgets' },
    })
    expect(existsSync(first.stateDir)).toBe(true)
    expect(statSync(first.stateDir).mode & 0o777).toBe(0o700)
    expect(manager.pathOf(first.id)).toBe(first.stateDir)
    // Creating does not switch the active workspace.
    expect(manager.active().id).toBe('default')
    expect(manager.create({ name: 'My Project' }).id).toBe('my-project-2')
    expect(manager.create({ name: 'Default' }).id).toBe('default-2')
    expect(manager.create({ name: 'Custom', id: 'custom-id' }).id).toBe('custom-id')
    expect(() => manager.create({ name: 'Duplicate', id: 'custom-id' })).toThrow('already exists')
    for (const id of ['', 'Upper', '-leading', 'under_score', 'slash/id', 'space id']) {
      expect(() => manager.create({ name: 'Bad', id })).toThrow('Invalid workspace id')
    }
    expect(() => manager.create({ name: '   ' })).toThrow('must not be empty')
    expect(() => manager.create({ name: 'Bad workers', maxWorkers: 0 })).toThrow('maxWorkers')
    expect(manager.list()).toHaveLength(5)
  })

  it('reopens the registry and restores all workspaces and metadata', () => {
    const root = tempDir()
    const manager = new WorkspaceManager({ stateDir: root, now: () => NOW })
    const created = manager.create({ name: 'Alpha', domain: 'ops', metadata: { nested: { ok: true } } })
    manager.switch(created.id)
    const reopened = new WorkspaceManager({ stateDir: root, now: () => NOW })
    expect(reopened.list()).toEqual(manager.list())
    expect(reopened.active()).toEqual(created)
    expect(reopened.pathOf(created.id)).toBe(created.stateDir)
  })
})

describe('WorkspaceManager lifecycle', () => {
  it('switches, pauses, resumes, archives, restores, updates, and removes only allowed workspaces while retaining files', () => {
    const root = tempDir()
    const manager = new WorkspaceManager({ stateDir: root, now: () => NOW })
    const alpha = manager.create({ name: 'Alpha' })
    const beta = manager.create({ name: 'Beta' })
    const gamma = manager.create({ name: 'Gamma' })

    expect(manager.switch(alpha.id).id).toBe(alpha.id)
    expect(manager.active().id).toBe(alpha.id)
    expect(() => manager.switch('missing')).toThrow('Unknown workspace')
    expect(() => manager.archive('default')).toThrow('default workspace cannot be archived')

    const archived = manager.archive(alpha.id)
    expect(archived).toMatchObject({ id: alpha.id, status: 'archived', archivedAt: NOW })
    expect(manager.active().id).toBe('default')
    expect(() => manager.switch(alpha.id)).toThrow('archived')
    expect(() => manager.pause(alpha.id)).toThrow('restored')
    expect(() => manager.resume(alpha.id)).toThrow('restored')

    const restored = manager.restore(alpha.id)
    expect(restored.status).toBe('paused')
    expect(restored.archivedAt).toBeUndefined()
    expect(() => manager.restore(alpha.id)).toThrow('not archived')
    expect(manager.resume(alpha.id).status).toBe('active')
    expect(manager.pause(alpha.id).status).toBe('paused')

    const updated = manager.update(alpha.id, { name: 'Alpha Two', domain: 'ops', maxWorkers: 5, metadata: { k: 'v' } })
    expect(updated).toMatchObject({ name: 'Alpha Two', domain: 'ops', maxWorkers: 5, metadata: { k: 'v' } })
    const cleared = manager.update(alpha.id, { domain: undefined, maxWorkers: undefined, metadata: undefined })
    expect(cleared).not.toHaveProperty('domain')
    expect(cleared).not.toHaveProperty('maxWorkers')
    expect(cleared).not.toHaveProperty('metadata')
    expect(() => manager.update(alpha.id, { name: ' ' })).toThrow('must not be empty')
    expect(() => manager.update(alpha.id, { maxWorkers: 0 })).toThrow('maxWorkers')

    manager.switch(beta.id)
    expect(() => manager.remove(beta.id)).toThrow('active workspace cannot be removed')
    expect(() => manager.remove('default')).toThrow('default workspace cannot be removed')
    expect(() => manager.remove(gamma.id)).toThrow('Only paused or archived')
    const removed = manager.remove(alpha.id)
    expect(removed.id).toBe(alpha.id)
    expect(manager.get(alpha.id)).toBeUndefined()
    expect(existsSync(alpha.stateDir)).toBe(true)

    const archivedBeta = manager.archive(beta.id)
    expect(archivedBeta.status).toBe('archived')
    expect(manager.active().id).toBe('default')
    expect(manager.remove(beta.id).id).toBe(beta.id)
    expect(manager.get(beta.id)).toBeUndefined()
    expect(existsSync(beta.stateDir)).toBe(true)
    expect(() => manager.remove('missing')).toThrow('Unknown workspace')
  })
})

describe('WorkspaceManager active fallback and normalization', () => {
  it('falls back to default while the active workspace is paused and normalizes persisted workspace paths', () => {
    const root = tempDir()
    const registryPath = join(root, 'workspaces.json')
    writeFileSync(registryPath, JSON.stringify({
      version: 1,
      activeId: 'alpha',
      workspaces: [
        { id: 'default', name: 'Default', status: 'active', stateDir: '/tmp/escape', createdAt: NOW, updatedAt: NOW },
        { id: 'alpha', name: 'Alpha', status: 'paused', stateDir: '/tmp/escape-alpha', createdAt: NOW, updatedAt: NOW },
      ],
    }))
    const reopened = new WorkspaceManager({ stateDir: root, now: () => NOW })
    expect(reopened.active().id).toBe('default')
    expect(reopened.get('default')?.stateDir).toBe(resolve(root))
    expect(reopened.get('alpha')?.stateDir).toBe(join(resolve(root), 'workspaces', 'alpha'))
    const persisted = JSON.parse(readFileSync(registryPath, 'utf8')) as { activeId: string; workspaces: { id: string; stateDir: string }[] }
    expect(persisted.activeId).toBe('default')
    expect(persisted.workspaces.find(item => item.id === 'alpha')?.stateDir).toBe(join(resolve(root), 'workspaces', 'alpha'))

    const manager = new WorkspaceManager({ stateDir: tempDir(), now: () => NOW })
    const alpha = manager.create({ name: 'Alpha' })
    manager.switch(alpha.id)
    expect(manager.active().id).toBe(alpha.id)
    manager.pause(alpha.id)
    expect(manager.active().id).toBe('default')
  })
})

describe('WorkspaceManager persistence and export/import', () => {
  it('atomically persists registry changes without temp files and restores active state after reopen', () => {
    const root = tempDir()
    let tick = 0
    const now = () => new Date(Date.UTC(2026, 0, 1) + tick++ * 1000).toISOString()
    const manager = new WorkspaceManager({ stateDir: root, now })
    const alpha = manager.create({ name: 'Alpha' })
    manager.update(alpha.id, { domain: 'code' })
    manager.switch(alpha.id)
    const beta = manager.create({ name: 'Beta' })
    manager.pause(beta.id)
    expect(readdirSync(root).filter(name => name.endsWith('.tmp'))).toEqual([])
    const registryPath = join(root, 'workspaces.json')
    expect(statSync(registryPath).mode & 0o777).toBe(0o600)
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { version: number; activeId: string; workspaces: { id: string }[] }
    expect(registry.version).toBe(1)
    expect(registry.activeId).toBe(alpha.id)
    expect(registry.workspaces.map(item => item.id)).toEqual(['default', alpha.id, beta.id])

    const reopened = new WorkspaceManager({ stateDir: root, now: () => 'unused' })
    expect(reopened.list()).toEqual(manager.list())
    expect(reopened.active()).toEqual(manager.get(alpha.id))
    expect(reopened.get(beta.id)?.status).toBe('paused')
  })

  it('exports copies and imports into another state directory with version, id, and conflict validation', () => {
    const sourceRoot = tempDir()
    const source = new WorkspaceManager({ stateDir: sourceRoot, now: () => NOW })
    const created = source.create({ name: 'Portable', domain: 'docs', maxWorkers: 3, metadata: { theme: 'light' } })
    const exported = source.exportWorkspace(created.id)
    expect(exported).toEqual({ version: 1, workspace: created })
    exported.workspace.name = 'Mutated'
    expect(source.get(created.id)?.name).toBe('Portable')
    expect(source.exportWorkspace('default').workspace.id).toBe('default')

    const targetRoot = tempDir()
    const target = new WorkspaceManager({ stateDir: targetRoot, now: () => NOW })
    const imported = target.importWorkspace(source.exportWorkspace(created.id))
    expect(imported).toMatchObject({
      id: created.id,
      name: 'Portable',
      status: 'active',
      domain: 'docs',
      maxWorkers: 3,
      metadata: { theme: 'light' },
      stateDir: join(resolve(targetRoot), 'workspaces', created.id),
    })
    expect(imported.createdAt).toBe(created.createdAt)
    expect(existsSync(imported.stateDir)).toBe(true)
    expect(statSync(imported.stateDir).mode & 0o777).toBe(0o700)
    expect(target.active().id).toBe('default')
    expect(() => target.importWorkspace(source.exportWorkspace(created.id))).toThrow('already exists')

    const modified: WorkspaceExport = { version: 1, workspace: { ...source.exportWorkspace(created.id).workspace, name: 'Overwritten' } }
    expect(target.importWorkspace(modified, { overwrite: true }).name).toBe('Overwritten')
    expect(target.list()).toHaveLength(2)
    expect(() => target.importWorkspace({ ...modified, version: 2 as never })).toThrow('Unsupported workspace export version')
    expect(() => target.importWorkspace(source.exportWorkspace('default'))).toThrow('already exists')
    expect(() => target.importWorkspace({ version: 1, workspace: { ...modified.workspace, id: 'Bad ID' } })).toThrow('Invalid workspace id')
  })
})
