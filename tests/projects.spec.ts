import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ProjectRegistry, type ProjectRecord } from '../src/app/projects.ts'

const roots: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-projects-'))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const NOW = '2026-03-01T00:00:00.000Z'

describe('ProjectRegistry creation and bindings', () => {
  it('creates projects, enforces unique rootPath and repository bindings, and archives/restores', () => {
    const root = tempDir()
    const whale = join(root, 'proj', 'whale-pet')
    mkdirSync(whale, { recursive: true })
    mkdirSync(join(root, 'other'))
    const host = join(root, 'host')
    const reg = new ProjectRegistry({ stateDir: host, now: () => NOW })
    expect(existsSync(join(resolve(host), 'projects.json'))).toBe(false)
    expect(reg.list()).toEqual([])

    const p = reg.create({ name: 'Whale Pet', rootPath: whale, repository: 'acme/whale' })
    expect(p).toMatchObject({
      id: 'whale-pet',
      status: 'active',
      rootPath: realpathSync(whale),
      repository: 'acme/whale',
      createdAt: NOW,
      updatedAt: NOW,
    })
    expect(reg.stateDirOf(p.id)).toBe(join(resolve(root, 'host'), 'projects', 'whale-pet'))
    expect(statSync(reg.stateDirOf(p.id)).mode & 0o777).toBe(0o700)
    expect(reg.findByRepository('ACME/Whale')?.id).toBe('whale-pet')
    expect(reg.findByRepository('acme/other')).toBeUndefined()
    expect(() => reg.create({ name: 'Dup', rootPath: whale })).toThrow('rootPath')
    expect(() => reg.create({ name: 'Nested', rootPath: join(whale, 'sub') })).toThrow('overlap')
    expect(() => reg.create({ name: 'Dup repo', rootPath: join(root, 'other'), repository: 'ACME/Whale' })).toThrow('repository')
    expect(reg.action(p.id, 'archive')).toMatchObject({ status: 'archived', archivedAt: NOW })
    expect(reg.findByRepository('acme/whale')).toBeUndefined()
    expect(reg.create({ name: 'Other', rootPath: join(root, 'other'), repository: 'acme/whale' }).repository).toBe('acme/whale')
    expect(() => reg.action(p.id, 'restore')).toThrow('conflict')
    const file = join(resolve(root, 'host'), 'projects.json')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ version: 1, projects: expect.any(Array) })
    expect(reg.matchRoot(join(whale, 'src', 'x.ts'))?.id).toBe('whale-pet')
  })

  it('validates ids, names, numeric limits, repositories and updates', () => {
    const root = tempDir()
    const alphaDir = join(root, 'alpha')
    const betaDir = join(root, 'beta')
    mkdirSync(alphaDir)
    mkdirSync(betaDir)
    const reg = new ProjectRegistry({ stateDir: join(root, 'host'), now: () => NOW })

    for (const id of ['', 'Upper', '-leading', 'under_score', 'slash/id', 'space id']) {
      expect(() => reg.create({ name: 'Bad', id, rootPath: alphaDir })).toThrow('Invalid project id')
    }
    expect(() => reg.create({ name: '   ', rootPath: alphaDir })).toThrow('name')
    expect(() => reg.create({ name: 'Missing root' } as never)).toThrow('rootPath')
    expect(() => reg.create({ name: 'No dir', rootPath: join(root, 'missing') })).toThrow('rootPath')
    expect(() => reg.create({ name: 'Bad workers', rootPath: alphaDir, maxWorkers: 0 })).toThrow('maxWorkers')
    expect(() => reg.create({ name: 'Fractional workers', rootPath: alphaDir, maxWorkers: 1.5 })).toThrow('maxWorkers')
    expect(() => reg.create({ name: 'Bad weight', rootPath: alphaDir, weight: 0 })).toThrow('weight')
    expect(() => reg.create({ name: 'Bad repo', rootPath: alphaDir, repository: 'not-a-repo' })).toThrow('repository')
    expect(() => reg.create({ name: 'Too many slashes', rootPath: alphaDir, repository: 'a/b/c' })).toThrow('repository')

    const alpha = reg.create({ name: 'Alpha', id: 'custom-id', rootPath: alphaDir, maxWorkers: 2, weight: 3, metadata: { k: 'v' } })
    expect(alpha).toMatchObject({ id: 'custom-id', maxWorkers: 2, weight: 3, metadata: { k: 'v' } })
    expect(() => reg.create({ name: 'Duplicate id', id: 'custom-id', rootPath: betaDir })).toThrow('already exists')
    const beta = reg.create({ name: 'Beta', rootPath: betaDir })
    expect(beta.id).toBe('beta')

    const updated = reg.update('custom-id', { name: 'Alpha Two', maxWorkers: 5, weight: 4, metadata: { k: 'v2' } })
    expect(updated).toMatchObject({ name: 'Alpha Two', maxWorkers: 5, weight: 4, metadata: { k: 'v2' } })
    const cleared = reg.update('custom-id', { maxWorkers: undefined, weight: undefined, metadata: undefined })
    expect(cleared).not.toHaveProperty('maxWorkers')
    expect(cleared).not.toHaveProperty('weight')
    expect(cleared).not.toHaveProperty('metadata')
    expect(() => reg.update('custom-id', { name: ' ' })).toThrow('name')
    expect(() => reg.update('custom-id', { maxWorkers: 0 })).toThrow('maxWorkers')
    expect(() => reg.update('custom-id', { weight: 1.5 })).toThrow('weight')
    expect(() => reg.update('custom-id', { repository: 'bad' })).toThrow('repository')
    expect(() => reg.update('custom-id', { rootPath: betaDir })).toThrow('rootPath')
    expect(() => reg.update('custom-id', { rootPath: join(betaDir, 'nested') })).toThrow('overlap')
    expect(() => reg.update('custom-id', { rootPath: join(root, 'missing') })).toThrow('rootPath')
    expect(() => reg.update('missing', { name: 'Nope' })).toThrow('Unknown project')

    reg.update('beta', { repository: 'acme/beta' })
    expect(() => reg.update('custom-id', { repository: 'ACME/BETA' })).toThrow('repository')
    expect(reg.update('beta', { repository: 'ACME/Beta' }).repository).toBe('ACME/Beta')
    expect(reg.findByRepository('acme/beta')?.id).toBe('beta')
    expect(reg.update('beta', { repository: undefined })).not.toHaveProperty('repository')
    expect(reg.update('custom-id', { rootPath: alphaDir })).toMatchObject({ rootPath: realpathSync(alphaDir) })

    // Paused projects keep their bindings; archiving releases repository and rootPath.
    reg.update('beta', { repository: 'acme/beta' })
    reg.action('beta', 'pause')
    const gammaDir = join(root, 'gamma')
    mkdirSync(gammaDir)
    expect(() => reg.create({ name: 'Paused repo conflict', rootPath: gammaDir, repository: 'acme/beta' })).toThrow('repository')
    reg.action('beta', 'archive')
    expect(reg.create({ name: 'Archived repo released', rootPath: gammaDir, repository: 'acme/beta' }).repository).toBe('acme/beta')
  })

  it('adopts legacy records, allows an undefined rootPath, and persists across reopens', () => {
    const root = tempDir()
    const state = join(root, 'host')
    const legacyDir = join(root, 'legacy')
    mkdirSync(legacyDir)
    const reg = new ProjectRegistry({ stateDir: state, now: () => NOW })
    expect(existsSync(join(resolve(state), 'projects.json'))).toBe(false)

    const legacy: ProjectRecord = {
      id: 'legacy',
      name: 'Legacy',
      status: 'active',
      createdAt: NOW,
      updatedAt: NOW,
      maxWorkers: 2,
      weight: 3,
      metadata: { k: 'v' },
    }
    expect(reg.adopt(legacy)).toEqual(legacy)
    expect(reg.stateDirOf('legacy')).toBe(join(resolve(state), 'projects', 'legacy'))
    expect(statSync(reg.stateDirOf('legacy')).mode & 0o777).toBe(0o700)

    const bound: ProjectRecord = {
      id: 'bound',
      name: 'Bound',
      rootPath: legacyDir,
      status: 'paused',
      createdAt: NOW,
      updatedAt: NOW,
    }
    expect(reg.adopt(bound).rootPath).toBe(realpathSync(legacyDir))
    expect(() => reg.adopt({ ...bound, id: 'bound' })).toThrow('already exists')
    expect(() => reg.adopt({ ...bound, id: 'Bad_Id' })).toThrow('Invalid project id')

    const registryPath = join(resolve(state), 'projects.json')
    expect(statSync(registryPath).mode & 0o777).toBe(0o600)
    const reopened = new ProjectRegistry({ stateDir: state, now: () => NOW })
    expect(reopened.list()).toEqual(reg.list())
    expect(reopened.get('legacy')).toEqual(legacy)
    expect(reopened.get('bound')?.rootPath).toBe(realpathSync(legacyDir))
    expect(reopened.stateDirOf('bound')).toBe(join(resolve(state), 'projects', 'bound'))
  })

  it('rejects an invalid persisted registry', () => {
    const root = tempDir()
    const state = join(root, 'host')
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, 'projects.json'), JSON.stringify({ version: 2, projects: [] }))
    expect(() => new ProjectRegistry({ stateDir: state })).toThrow('version')
    writeFileSync(join(state, 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'Bad_Id' }] }))
    expect(() => new ProjectRegistry({ stateDir: state })).toThrow('Invalid project id')
  })
})

describe('ProjectRegistry lifecycle and path matching', () => {
  it('pauses, resumes, archives, restores, and removes only paused or archived projects while keeping files', () => {
    const root = tempDir()
    const alphaDir = join(root, 'alpha')
    const betaDir = join(root, 'beta')
    mkdirSync(alphaDir)
    mkdirSync(betaDir)
    const reg = new ProjectRegistry({ stateDir: join(root, 'host'), now: () => NOW })
    const alpha = reg.create({ name: 'Alpha', rootPath: alphaDir })
    const beta = reg.create({ name: 'Beta', rootPath: betaDir })

    expect(reg.action(alpha.id, 'pause')).toMatchObject({ status: 'paused' })
    expect(reg.action(alpha.id, 'pause').status).toBe('paused')
    expect(reg.action(alpha.id, 'resume')).toMatchObject({ status: 'active' })
    expect(reg.action(alpha.id, 'resume').status).toBe('active')
    expect(reg.action(alpha.id, 'archive')).toMatchObject({ status: 'archived', archivedAt: NOW })
    expect(reg.action(alpha.id, 'archive').status).toBe('archived')
    expect(() => reg.action(alpha.id, 'pause')).toThrow('restored')
    expect(() => reg.action(alpha.id, 'resume')).toThrow('restored')
    // Archived projects no longer hold bindings but still resolve their old root.
    expect(reg.matchRoot(join(alphaDir, 'src', 'x.ts'))?.id).toBe(alpha.id)

    const restored = reg.action(alpha.id, 'restore')
    expect(restored).toMatchObject({ id: alpha.id, status: 'paused' })
    expect(restored.archivedAt).toBeUndefined()
    expect(() => reg.action(alpha.id, 'restore')).toThrow('not archived')
    expect(reg.matchRoot(join(alphaDir, 'src', 'x.ts'))?.id).toBe(alpha.id)

    expect(() => reg.remove(beta.id)).toThrow('Only paused or archived')
    expect(() => reg.remove('missing')).toThrow('Unknown project')
    expect(reg.remove(alpha.id)).toMatchObject({ id: alpha.id })
    expect(reg.get(alpha.id)).toBeUndefined()
    expect(existsSync(reg.stateDirOf(beta.id))).toBe(true)

    reg.action(beta.id, 'archive')
    expect(reg.remove(beta.id).id).toBe(beta.id)
    expect(reg.get(beta.id)).toBeUndefined()
    expect(existsSync(reg.stateDirOf(beta.id))).toBe(true)
  })

  it('checks restore conflicts for rootPath and repository', () => {
    const root = tempDir()
    const dir = join(root, 'shared')
    mkdirSync(dir)
    const reg = new ProjectRegistry({ stateDir: join(root, 'host'), now: () => NOW })
    const first = reg.create({ name: 'First', rootPath: dir })
    reg.action(first.id, 'archive')
    const second = reg.create({ name: 'Second', rootPath: dir })
    expect(() => reg.action(first.id, 'restore')).toThrow('conflict')
    expect(second.id).toBe('second')
  })

  it('matches roots by path components and the longest prefix, canonicalizing missing tails', () => {
    const root = tempDir()
    const a = join(root, 'a')
    const ab = join(root, 'ab')
    mkdirSync(a)
    mkdirSync(ab)
    const reg = new ProjectRegistry({ stateDir: join(root, 'host'), now: () => NOW })
    const project = reg.create({ name: 'A', rootPath: a })
    expect(reg.matchRoot(a)?.id).toBe(project.id)
    expect(reg.matchRoot(join(a, 'missing', 'file.ts'))?.id).toBe(project.id)
    expect(reg.matchRoot(join(ab, 'file.ts'))).toBeUndefined()
    expect(reg.matchRoot(root)).toBeUndefined()
  })
})
