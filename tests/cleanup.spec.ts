/** Tests for worker directory, worktree, branch, and DSH Workspace cleanup safety and reporting. */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Assignment, Ticket } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import {
  CleanupService, WORKTREE_METADATA_FILE, archiveWorkerDshSession, bootstrapGuard, calculateDiskUsage,
  cleanupWorkerDshWorkspaces, diskHealth, inspectDirectorySafety, orphanReport, parseTicketWorktreeName, readWorktreeMetadata,
} from '../src/app/cleanup.ts'
import { gitEnv } from './fixtures/git.ts'

const NOW = new Date('2026-02-01T00:00:00.000Z')
const OLD = '2026-01-01T00:00:00.000Z'
let roots: string[] = []
let stores: Store[] = []

function tempRoot(prefix = 'cleanup-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

function openStore(stateDir: string): Store {
  const store = new Store(join(stateDir, 'orchestrator.sqlite'))
  stores.push(store)
  return store
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function initRepo(directory: string): void {
  mkdirSync(directory, { recursive: true })
  git(directory, 'init', '-b', 'main')
  git(directory, 'config', 'user.email', 'test@example.com')
  git(directory, 'config', 'user.name', 'Test')
  writeFileSync(join(directory, 'README.md'), 'hello\n')
  git(directory, 'add', 'README.md')
  git(directory, 'commit', '-m', 'init')
}

function assignment(id: string, state: Assignment['state'] = 'ended', report?: Assignment['report']): Assignment {
  return { id, state, createdAt: OLD, ...(report ? { report } : {}) }
}

function makeTicket(id: string, directory: string, options: {
  name?: string; endedAt?: string; open?: boolean; assignments?: Assignment[]
} = {}): Ticket {
  return {
    id,
    title: `Ticket ${id}`,
    decisionId: `decision-${id}`,
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { source: 'test', id: 'alice' }, scope: 'test' },
    channels: [],
    ...(options.open ? {} : { ended: { at: options.endedAt ?? OLD, by: 'executor', outcome: 'completed' } }),
    assignments: options.assignments ?? [assignment(`assignment-${id}`)],
    inputs: [],
    undelivered: [],
    createdAt: OLD,
    updatedAt: OLD,
    origin: { triggerId: `trigger-${id}`, triggerIds: [`trigger-${id}`] },
    execution: { name: options.name ?? basename(directory), directory, assignment: '' },
  }
}

function setup() {
  const root = tempRoot()
  const stateDir = join(root, 'state')
  const workRoot = join(stateDir, 'work')
  mkdirSync(workRoot, { recursive: true })
  const store = openStore(stateDir)
  const service = new CleanupService({ store, stateDir, now: () => NOW.toISOString() })
  return { root, stateDir, workRoot, store, service }
}

afterEach(() => {
  for (const store of stores) { try { store.close() } catch { /* already closed */ } }
  stores = []
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots = []
  vi.restoreAllMocks()
})

describe('configuration and planning', () => {
  it('persists cleanup configuration under the cleanup:config KV prefix', () => {
    const { store, stateDir } = setup()
    const service = new CleanupService({ store, stateDir })
    expect(service.config()).toMatchObject({ retentionDays: 14, scanOnStart: true, lowDiskPercent: 10, allowFailed: false, allowDirty: false })
    expect(service.configure({ retentionDays: 7, lowDiskPercent: 15 })).toMatchObject({ retentionDays: 7, lowDiskPercent: 15 })
    expect(store.keys('cleanup:config')).toContain('cleanup:config')
    expect(new CleanupService({ store, stateDir }).config()).toMatchObject({ retentionDays: 7, lowDiskPercent: 15 })
    expect(() => service.configure({ retentionDays: -1 })).toThrow(RangeError)
    expect(() => service.configure({ allowDirty: true })).toThrow('allowDirty is not allowed')
    expect(() => service.configure({ executionRoot: '/tmp' })).toThrow('executionRoot is managed')
    // Legacy persisted unsafe fields are ignored rather than re-enabling unsafe deletion.
    store.set('cleanup:config', { allowDirty: true, executionRoot: '/', retentionDays: 3 })
    expect(service.config()).toMatchObject({ retentionDays: 3, allowDirty: false })
    expect(service.config()).not.toHaveProperty('executionRoot')
  })

  it('plans only ended tickets past retention, excluding open, running, and failed or blocked tickets by default', async () => {
    const { workRoot, store, service } = setup()
    const oldDir = join(workRoot, 'old-ticket')
    const openDir = join(workRoot, 'open-ticket')
    const runningDir = join(workRoot, 'running-ticket')
    const failedDir = join(workRoot, 'failed-ticket')
    const blockedDir = join(workRoot, 'blocked-ticket')
    const recentDir = join(workRoot, 'recent-ticket')
    for (const directory of [oldDir, openDir, runningDir, failedDir, blockedDir, recentDir]) mkdirSync(directory, { recursive: true })
    store.tickets.save(makeTicket('old', oldDir, { name: 'old-ticket' }))
    store.tickets.save(makeTicket('open', openDir, { name: 'open-ticket', open: true }))
    store.tickets.save(makeTicket('running', runningDir, { name: 'running-ticket', assignments: [assignment('running-a', 'running')] }))
    store.tickets.save(makeTicket('failed', failedDir, { name: 'failed-ticket', assignments: [assignment('failed-a', 'ended', { state: 'failed', summary: 'failed', at: OLD })] }))
    store.tickets.save(makeTicket('blocked', blockedDir, { name: 'blocked-ticket', assignments: [assignment('blocked-a', 'ended', { state: 'blocked', summary: 'blocked', at: OLD })] }))
    store.tickets.save(makeTicket('recent', recentDir, { name: 'recent-ticket', endedAt: '2026-01-30T00:00:00.000Z' }))

    const plan = await service.plan({ now: NOW, includeOrphans: false })
    expect(plan.dryRun).toBe(true)
    expect(plan.candidates.map(candidate => candidate.ticketId)).toEqual(['old'])
    expect(plan.candidates[0]).toMatchObject({ directory: oldDir, name: 'old-ticket', reason: 'ended', safety: { safe: true } })
    expect(existsSync(oldDir)).toBe(true)

    const withFailed = await service.plan({ now: NOW, includeOrphans: false, ticketIds: ['failed', 'blocked'] })
    expect(withFailed.candidates).toEqual([])
    expect(withFailed.skipped.map(item => item.ticketId)).toEqual(expect.arrayContaining(['failed', 'blocked']))

    service.configure({ allowFailed: true })
    const allowFailed = await service.plan({ now: NOW, includeOrphans: false })
    expect(allowFailed.candidates.map(candidate => candidate.ticketId).sort()).toEqual(['blocked', 'failed', 'old'])
  })
})

describe('safe cleanup execution', () => {
  it('dry-runs by default and removes a safe ended ticket directory only when dryRun is false', async () => {
    const { workRoot, store, service } = setup()
    const directory = join(workRoot, 'done-ticket')
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'result.txt'), 'done')
    writeFileSync(join(directory, WORKTREE_METADATA_FILE), JSON.stringify({ worktree: directory }))
    store.tickets.save(makeTicket('done', directory, { name: 'done-ticket' }))

    const plan = await service.plan({ now: NOW, includeOrphans: false })
    expect(plan.candidates).toHaveLength(1)
    expect(plan.candidates[0]!.safety.safe).toBe(true)

    const dryRun = await service.run({ now: NOW, ticketIds: ['done'] })
    expect(dryRun.dryRun).toBe(true)
    expect(dryRun.deleted).toEqual([])
    expect(dryRun.results[0]).toMatchObject({ deleted: false, dryRun: true })
    expect(existsSync(directory)).toBe(true)

    const executed = await service.run({ now: NOW, ticketIds: ['done'], dryRun: false })
    expect(executed.dryRun).toBe(false)
    expect(executed.deleted).toEqual([directory])
    expect(executed.results[0]).toMatchObject({ deleted: true, worktreeRemoved: false, branchDeleted: false })
    expect(existsSync(directory)).toBe(false)
  })

  it('refuses dirty and untracked worktrees, then safely removes a clean worktree and its ticket branch while keeping the main repository', async () => {
    const { root, workRoot, store, service } = setup()
    const mainRepo = join(root, 'main-repo')
    initRepo(mainRepo)
    const name = 'fix-one-abcdef123456'
    const directory = join(workRoot, name)
    const branch = `agent/${name}`
    git(mainRepo, 'worktree', 'add', '-b', branch, directory, 'main')
    store.tickets.save(makeTicket('ticket-one', directory, { name }))

    expect(await readWorktreeMetadata(directory)).toMatchObject({ repoRoot: mainRepo, worktree: directory, branch })

    writeFileSync(join(directory, 'scratch.txt'), 'untracked')
    const untrackedPlan = await service.plan({ now: NOW, includeOrphans: false })
    expect(untrackedPlan.candidates[0]!.safety).toMatchObject({ safe: false, dirty: false, untracked: true })
    expect(untrackedPlan.candidates[0]!.safety.reasons).toContain('Working tree has untracked files')
    const untrackedRun = await service.run({ now: NOW, ticketIds: ['ticket-one'], dryRun: false })
    expect(untrackedRun.deleted).toEqual([])
    expect(existsSync(directory)).toBe(true)

    rmSync(join(directory, 'scratch.txt'))
    writeFileSync(join(directory, 'README.md'), 'changed\n')
    const dirtyPlan = await service.plan({ now: NOW, includeOrphans: false })
    expect(dirtyPlan.candidates[0]!.safety).toMatchObject({ safe: false, dirty: true, untracked: false })
    expect(dirtyPlan.candidates[0]!.safety.reasons).toContain('Working tree has uncommitted changes')
    const dirtyRun = await service.run({ now: NOW, ticketIds: ['ticket-one'], dryRun: false })
    expect(dirtyRun.deleted).toEqual([])
    expect(dirtyRun.results[0]!.reasons).toContain('Working tree has uncommitted changes')
    expect(existsSync(directory)).toBe(true)

    git(directory, 'checkout', '--', 'README.md')
    const cleanRun = await service.run({ now: NOW, ticketIds: ['ticket-one'], dryRun: false })
    expect(cleanRun.deleted).toEqual([directory])
    expect(cleanRun.results[0]).toMatchObject({ deleted: true, worktreeRemoved: true, branchDeleted: true })
    expect(existsSync(directory)).toBe(false)
    expect(existsSync(mainRepo)).toBe(true)
    expect(existsSync(join(mainRepo, 'README.md'))).toBe(true)
    expect(git(mainRepo, 'branch', '--list', branch)).toBe('')
  })

  it('keeps unmerged agent branches and non-ticket branches', async () => {
    const { root, workRoot, store, service } = setup()
    const mainRepo = join(root, 'main-repo')
    initRepo(mainRepo)
    const unmergedName = 'fix-unmerged-111111111111'
    const unmergedDir = join(workRoot, unmergedName)
    const unmergedBranch = `agent/${unmergedName}`
    git(mainRepo, 'worktree', 'add', '-b', unmergedBranch, unmergedDir, 'main')
    writeFileSync(join(unmergedDir, 'new-file.txt'), 'unmerged work\n')
    git(unmergedDir, 'add', 'new-file.txt')
    git(unmergedDir, 'commit', '-m', 'unmerged commit')
    store.tickets.save(makeTicket('ticket-unmerged', unmergedDir, { name: unmergedName }))

    const unmergedRun = await service.run({ now: NOW, ticketIds: ['ticket-unmerged'], dryRun: false })
    expect(unmergedRun.results[0]).toMatchObject({ deleted: true, worktreeRemoved: true, branchDeleted: false })
    expect(unmergedRun.results[0]!.reasons.some(reason => reason.includes('was not deleted'))).toBe(true)
    expect(existsSync(unmergedDir)).toBe(false)
    expect(git(mainRepo, 'branch', '--list', unmergedBranch)).toContain(unmergedBranch)

    const keepName = 'fix-keep-222222222222'
    const keepDir = join(workRoot, keepName)
    const keepBranch = 'feature/keep'
    git(mainRepo, 'worktree', 'add', '-b', keepBranch, keepDir, 'main')
    store.tickets.save(makeTicket('ticket-keep', keepDir, { name: keepName }))
    const keepRun = await service.run({ now: NOW, ticketIds: ['ticket-keep'], dryRun: false })
    expect(keepRun.results[0]).toMatchObject({ deleted: true, branchDeleted: false })
    expect(git(mainRepo, 'branch', '--list', keepBranch)).toContain(keepBranch)
    expect(existsSync(mainRepo)).toBe(true)
  })

  it('refuses a ticket directory that points at the main repository root outside the execution root', async () => {
    const { root, store, service } = setup()
    const mainRepo = join(root, 'main-repo')
    initRepo(mainRepo)
    store.tickets.save(makeTicket('ticket-main', mainRepo, { name: 'main-repo' }))
    const run = await service.run({ now: NOW, ticketIds: ['ticket-main'], dryRun: false })
    expect(run.deleted).toEqual([])
    expect(run.results[0]!.reasons.some(reason => reason.includes('outside the execution root'))).toBe(true)
    expect(existsSync(mainRepo)).toBe(true)
  })

  it('refuses the main repository root and directories containing it even inside the execution root', async () => {
    const { workRoot, store, service } = setup()
    const mainRepo = join(workRoot, 'main-repo')
    initRepo(mainRepo)
    store.tickets.save(makeTicket('ticket-main', mainRepo, { name: 'main-repo' }))
    const rootRun = await service.run({ now: NOW, ticketIds: ['ticket-main'], dryRun: false })
    expect(rootRun.deleted).toEqual([])
    expect(rootRun.results[0]!.reasons.some(reason => reason.includes('main repository'))).toBe(true)
    expect(existsSync(mainRepo)).toBe(true)

    const parent = join(workRoot, 'parent-dir')
    const nestedRepo = join(parent, 'main-repo')
    mkdirSync(parent, { recursive: true })
    initRepo(nestedRepo)
    writeFileSync(join(parent, WORKTREE_METADATA_FILE), JSON.stringify({ repoRoot: nestedRepo, worktree: parent }))
    store.tickets.save(makeTicket('ticket-parent', parent, { name: 'parent-dir' }))
    const parentRun = await service.run({ now: NOW, ticketIds: ['ticket-parent'], dryRun: false })
    expect(parentRun.deleted).toEqual([])
    expect(parentRun.results[0]!.reasons.some(reason => reason.includes('main repository'))).toBe(true)
    expect(existsSync(parent)).toBe(true)
  })

  it('refuses symlinked ticket directories whose real path escapes the execution root', async () => {
    const { root, workRoot, store, service } = setup()
    const outside = join(root, 'outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'keep.txt'), 'keep')
    const link = join(workRoot, 'linked')
    symlinkSync(outside, link)
    store.tickets.save(makeTicket('ticket-link', link, { name: 'linked' }))
    const run = await service.run({ now: NOW, ticketIds: ['ticket-link'], dryRun: false })
    expect(run.deleted).toEqual([])
    expect(run.results[0]!.reasons.some(reason => reason.includes('outside the execution root'))).toBe(true)
    expect(existsSync(outside)).toBe(true)
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true)
  })
})

describe('metadata, safety, orphans, and disk health', () => {
  it('reads sidecar metadata, parses non-git safety, and parses ticket worktree names', async () => {
    const { root } = setup()
    const directory = join(root, 'managed')
    mkdirSync(directory, { recursive: true })
    expect(await inspectDirectorySafety(directory)).toMatchObject({ safe: true, dirty: false, untracked: false })
    writeFileSync(join(directory, 'user.txt'), 'unknown')
    expect(await inspectDirectorySafety(directory)).toMatchObject({ safe: false, untracked: true })
    expect((await inspectDirectorySafety(directory)).reasons).toContain('Directory is not a git worktree and contains unknown files')

    const metadata = { repoRoot: join(root, 'repo'), worktree: directory, branch: 'agent/custom' }
    writeFileSync(join(directory, WORKTREE_METADATA_FILE), JSON.stringify(metadata))
    expect(await readWorktreeMetadata(directory)).toEqual(metadata)
    expect(await inspectDirectorySafety(directory)).toMatchObject({ safe: true, dirty: false, untracked: false })
    expect(await inspectDirectorySafety(directory, { allowDirty: true })).toMatchObject({ safe: true })

    expect(parseTicketWorktreeName(makeTicket('id', directory, { name: 'fix-name' }))).toBe('fix-name')
    expect(parseTicketWorktreeName(directory)).toBe('managed')
    expect(parseTicketWorktreeName('fix-bare')).toBe('fix-bare')
    expect(parseTicketWorktreeName(undefined)).toBeUndefined()
  })

  it('reports orphan directories, excludes ticket directories and recent directories, and removes old orphans only when executing', async () => {
    const { stateDir, workRoot, store, service } = setup()
    const oldOrphan = join(workRoot, 'old-orphan')
    const recentOrphan = join(workRoot, 'recent-orphan')
    const openTicketDir = join(workRoot, 'open-ticket')
    for (const directory of [oldOrphan, recentOrphan, openTicketDir]) mkdirSync(directory, { recursive: true })
    const oldTime = new Date('2025-12-01T00:00:00.000Z')
    utimesSync(oldOrphan, oldTime, oldTime)
    utimesSync(openTicketDir, oldTime, oldTime)
    store.tickets.save(makeTicket('open', openTicketDir, { name: 'open-ticket', open: true }))

    const reported = await orphanReport(stateDir, { now: NOW, tickets: store.tickets.list() })
    expect(reported.map(candidate => candidate.name)).toEqual(['old-orphan'])
    expect(reported[0]).toMatchObject({ directory: oldOrphan, ticketId: '', reason: 'orphaned' })
    const serviceReport = await service.orphanReport(stateDir, { now: NOW })
    expect(serviceReport.map(candidate => candidate.name)).toEqual(['old-orphan'])

    const plan = await service.plan({ now: NOW, includeOrphans: true })
    expect(plan.orphans.map(candidate => candidate.name)).toEqual(['old-orphan'])
    const dryRun = await service.run({ now: NOW })
    expect(dryRun.dryRun).toBe(true)
    expect(existsSync(oldOrphan)).toBe(true)
    const executed = await service.run({ now: NOW, dryRun: false })
    expect(executed.deleted).toContain(oldOrphan)
    expect(existsSync(oldOrphan)).toBe(false)
    expect(existsSync(recentOrphan)).toBe(true)
    expect(existsSync(openTicketDir)).toBe(true)
  })

  it('calculates disk usage and emits low-disk and quota warnings', async () => {
    const { stateDir, workRoot } = setup()
    writeFileSync(join(workRoot, 'a.txt'), '12345')
    writeFileSync(join(workRoot, 'b.txt'), '123')
    expect(await calculateDiskUsage(workRoot)).toEqual({ bytes: 8, files: 2 })
    const healthy = diskHealth(stateDir, { lowDiskPercent: 0 })
    expect(healthy.totalBytes).toBeGreaterThan(0)
    expect(healthy.freeBytes).toBeGreaterThanOrEqual(0)
    expect(healthy.usageRatio).toBeGreaterThanOrEqual(0)
    expect(healthy.usageRatio).toBeLessThanOrEqual(1)
    expect(healthy.workBytes).toBe(8)
    expect(healthy.workFiles).toBe(2)
    expect(healthy.warnings).toEqual([])
    const warned = diskHealth(stateDir, { lowDiskPercent: 100, diskQuotaBytes: 1 })
    expect(warned.warnings.some(warning => warning.includes('Free disk space'))).toBe(true)
    expect(warned.warnings.some(warning => warning.includes('quota'))).toBe(true)
  })
})

describe('worker DSH workspace helpers', () => {
  it('archives idle sessions and reports active, missing, or failing archive calls conservatively', async () => {
    const archiveSession = vi.fn(async () => {})
    expect(await archiveWorkerDshSession(undefined, 'worker-1')).toBe('skipped')
    expect(await archiveWorkerDshSession({}, 'worker-1')).toBe('skipped')
    expect(await archiveWorkerDshSession({ workspaceRegistry: { archiveSession } }, 'worker-1')).toBe('archived')
    expect(archiveSession).toHaveBeenCalledWith('worker-1')

    archiveSession.mockClear()
    const running = { workspaceRegistry: { archiveSession }, agents: { get: () => ({ status: 'running' }) } }
    expect(await archiveWorkerDshSession(running, 'worker-1')).toBe('skipped')
    expect(archiveSession).not.toHaveBeenCalled()

    const active = { workspaceRegistry: { archiveSession: vi.fn(async () => { throw Object.assign(new Error('active'), { name: 'WorkspaceActiveSessionError' }) }) } }
    expect(await archiveWorkerDshSession(active, 'worker-1')).toBe('skipped')
    const broken = { workspaceRegistry: { archiveSession: vi.fn(async () => { throw new Error('storage unavailable') }) } }
    expect(await archiveWorkerDshSession(broken, 'worker-1')).toBe('error')
  })

  it('cleans only workspace registrations under the execution root through the API and keeps dry-run and missing APIs safe', async () => {
    const root = tempRoot('worker-ws-')
    const executionRoot = join(root, 'exec')
    const insideDir = join(executionRoot, 'ticket-a')
    const outsideDir = join(root, 'other')
    mkdirSync(insideDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(insideDir, 'worker.log'), 'session log')
    const workspaces = [
      { id: 'ws-inside', path: insideDir, sessionIds: ['worker-a'] },
      { id: 'ws-outside', path: outsideDir, sessionIds: ['worker-b'] },
    ]
    const archiveSession = vi.fn(async () => {})
    const deleteWorkspace = vi.fn(async () => true)
    const ctx = { workspaceRegistry: { list: vi.fn(() => workspaces), delete: deleteWorkspace, archiveSession } }

    expect(await cleanupWorkerDshWorkspaces(ctx, executionRoot, { dryRun: true })).toEqual(['ws-inside'])
    expect(deleteWorkspace).not.toHaveBeenCalled()
    expect(archiveSession).not.toHaveBeenCalled()
    expect(await bootstrapGuard(ctx, executionRoot, { dryRun: true })).toEqual(['ws-inside'])
    expect(deleteWorkspace).not.toHaveBeenCalled()

    expect(await bootstrapGuard(ctx, executionRoot)).toEqual(['ws-inside'])
    expect(deleteWorkspace).toHaveBeenCalledWith('ws-inside')
    expect(deleteWorkspace).not.toHaveBeenCalledWith('ws-outside')
    expect(archiveSession).toHaveBeenCalledWith('worker-a')
    expect(archiveSession).not.toHaveBeenCalledWith('worker-b')
    expect(existsSync(insideDir)).toBe(true)
    expect(existsSync(join(insideDir, 'worker.log'))).toBe(true)

    expect(await cleanupWorkerDshWorkspaces(undefined, executionRoot)).toEqual([])
    expect(await cleanupWorkerDshWorkspaces({}, executionRoot)).toEqual([])
    expect(await bootstrapGuard({ workspaceRegistry: {} }, executionRoot)).toEqual([])
    expect(await bootstrapGuard({ workspaceRegistry: { list: () => workspaces } }, executionRoot)).toEqual([])
  })
})
