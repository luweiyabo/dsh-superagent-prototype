import { describe, expect, it } from 'vitest'
import { WorkerScheduler, type SlotLease } from '../src/app/worker-scheduler.ts'

describe('WorkerScheduler', () => {
  it('enforces limits, queues waiters, rejects aborted acquires and wakes on refresh', async () => {
    const limits: { global: number; a?: number; b?: number } = { global: 2, a: 1, b: 1 }
    const s = new WorkerScheduler({
      globalMaxWorkers: () => limits.global,
      projectLimit: id => limits[id as 'a' | 'b'],
      projectWeight: () => 1,
    })
    const a1 = s.tryAcquire('a')!
    const b1 = s.tryAcquire('b')!
    expect(s.active()).toBe(2)
    expect(s.active('a')).toBe(1)
    expect(s.active('b')).toBe(1)
    expect(s.active('missing')).toBe(0)
    expect(s.tryAcquire('a')).toBeUndefined()
    const pending = s.acquire('a')
    expect(s.queued('a')).toBe(1)
    expect(s.queued()).toBe(1)
    a1.release()
    await expect(pending).resolves.toMatchObject({ release: expect.any(Function) })
    expect(s.active('a')).toBe(1)
    const ac = new AbortController()
    ac.abort()
    await expect(s.acquire('a', ac.signal)).rejects.toThrow('aborted')
    expect(s.queued('a')).toBe(0)
    const queued = s.acquire('a')
    expect(s.queued('a')).toBe(1)
    limits.global = 3
    limits.a = 2
    s.refresh()
    await expect(queued).resolves.toBeTruthy()
    expect(s.active('a')).toBe(2)
    expect(s.active()).toBe(3)
    b1.release()
  })

  it('caps each project at min(global limit, project limit) and treats an unset project limit as global', async () => {
    const limits: { global: number; a?: number } = { global: 3, a: 2 }
    const s = new WorkerScheduler({ globalMaxWorkers: () => limits.global, projectLimit: id => (id === 'a' ? limits.a : undefined) })
    const immediate = await s.acquire('a')
    expect(s.active('a')).toBe(1)
    const a2 = s.tryAcquire('a')!
    expect(a2).toBeDefined()
    expect(s.tryAcquire('a')).toBeUndefined()
    const b1 = s.tryAcquire('b')!
    expect(b1).toBeDefined()
    expect(s.active()).toBe(3)
    expect(s.tryAcquire('b')).toBeUndefined()
    immediate.release()
    a2.release()
    b1.release()
    expect(s.active()).toBe(0)

    limits.global = 2
    limits.a = 5
    const firstA = s.tryAcquire('a')!
    const secondA = s.tryAcquire('a')!
    expect(s.tryAcquire('a')).toBeUndefined()
    expect(s.tryAcquire('b')).toBeUndefined()
    firstA.release()
    secondA.release()
    expect(s.active()).toBe(0)
  })

  it('treats releasing a lease twice as one release', async () => {
    const s = new WorkerScheduler({ globalMaxWorkers: () => 1, projectLimit: () => 1 })
    const first = s.tryAcquire('a')!
    const waiting = s.acquire('a')
    first.release()
    first.release()
    const second = await waiting
    expect(s.active('a')).toBe(1)
    expect(s.active()).toBe(1)
    expect(s.queued('a')).toBe(0)
    expect(s.tryAcquire('a')).toBeUndefined()
    second.release()
    second.release()
    expect(s.active('a')).toBe(0)
    expect(s.active()).toBe(0)
  })

  it('does not starve project B when project A floods the queue', async () => {
    const limits = { global: 1, a: 5, b: 5 }
    const s = new WorkerScheduler({
      globalMaxWorkers: () => limits.global,
      projectLimit: id => limits[id as 'a' | 'b'],
      projectWeight: () => 1,
    })
    const holder = s.tryAcquire('a')!
    const aWaiters = Array.from({ length: 5 }, () => s.acquire('a'))
    const bWaiter = s.acquire('b')
    expect(s.queued('a')).toBe(5)
    expect(s.queued('b')).toBe(1)
    expect(s.queued()).toBe(6)

    holder.release()
    const firstA = await aWaiters[0]!
    expect(s.active('a')).toBe(1)
    expect(s.queued('a')).toBe(4)
    expect(s.queued('b')).toBe(1)

    firstA.release()
    const firstB = await bWaiter
    expect(s.active('b')).toBe(1)
    expect(s.queued('a')).toBe(4)
    expect(s.queued('b')).toBe(0)

    firstB.release()
    const secondA = await aWaiters[1]!
    expect(s.active('a')).toBe(1)
    expect(s.active('b')).toBe(0)
    secondA.release()
  })

  it('shares slots by project weight across round-robin rounds', async () => {
    const s = new WorkerScheduler({
      globalMaxWorkers: () => 1,
      projectLimit: () => 10,
      projectWeight: id => (id === 'a' ? 2 : 1),
    })
    const holder = s.tryAcquire('holder')!
    const inflight = new Map<number, Promise<{ id: number; project: string; lease: SlotLease }>>()
    let nextId = 0
    const queue = (project: string): void => {
      const id = nextId++
      inflight.set(id, s.acquire(project).then(lease => ({ id, project, lease })))
    }
    for (let i = 0; i < 6; i++) queue('a')
    for (let i = 0; i < 6; i++) queue('b')

    const served: string[] = []
    holder.release()
    for (let i = 0; i < 6; i++) {
      const next = await Promise.race([...inflight.values()])
      inflight.delete(next.id)
      served.push(next.project)
      next.lease.release()
    }
    expect(served.filter(project => project === 'a')).toHaveLength(4)
    expect(served.filter(project => project === 'b')).toHaveLength(2)
    expect(served.slice(0, 2)).toContain('b')
  })

  it('refresh wakes a waiter when the global limit rises', async () => {
    const limits = { global: 1 }
    const s = new WorkerScheduler({
      globalMaxWorkers: () => limits.global,
      projectLimit: () => 5,
    })
    const held = s.tryAcquire('b')!
    let settled = false
    const waiting = s.acquire('a').then(lease => {
      settled = true
      return lease
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(s.queued('a')).toBe(1)
    limits.global = 2
    await Promise.resolve()
    expect(settled).toBe(false)
    s.refresh()
    const lease = await waiting
    expect(settled).toBe(true)
    expect(s.active()).toBe(2)
    expect(s.active('a')).toBe(1)
    held.release()
    lease.release()
  })

  it('refresh wakes a waiter when its project limit rises', async () => {
    const limits = { global: 2, a: 1 }
    const s = new WorkerScheduler({
      globalMaxWorkers: () => limits.global,
      projectLimit: id => limits[id as 'a'],
    })
    const held = s.tryAcquire('a')!
    const waiting = s.acquire('a')
    expect(s.queued('a')).toBe(1)
    limits.a = 2
    s.refresh()
    const lease = await waiting
    expect(s.active('a')).toBe(2)
    expect(s.active()).toBe(2)
    held.release()
    lease.release()
  })

  it('refresh keeps waiters queued and respects lowered limits without revoking active leases', async () => {
    const limits = { global: 2, a: 2, b: 2 }
    const s = new WorkerScheduler({
      globalMaxWorkers: () => limits.global,
      projectLimit: id => limits[id as 'a' | 'b'],
    })
    const aLease = s.tryAcquire('a')!
    const bLease = s.tryAcquire('b')!
    let settled = false
    const waiting = s.acquire('a').then(lease => {
      settled = true
      return lease
    })
    limits.global = 1
    limits.a = 1
    limits.b = 1
    s.refresh()
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(s.queued('a')).toBe(1)
    expect(s.active()).toBe(2)

    bLease.release()
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(s.queued('a')).toBe(1)
    expect(s.active()).toBe(1)

    aLease.release()
    const lease = await waiting
    expect(settled).toBe(true)
    expect(s.active('a')).toBe(1)
    expect(s.active()).toBe(1)
    lease.release()
    expect(s.active()).toBe(0)
  })

  it('keeps waiters queued while a project limit is zero until it rises', async () => {
    const limits = { global: 2, a: 0 }
    const s = new WorkerScheduler({
      globalMaxWorkers: () => limits.global,
      projectLimit: id => limits[id as 'a'],
    })
    let settled = false
    const waiting = s.acquire('a').then(lease => {
      settled = true
      return lease
    })
    expect(s.queued('a')).toBe(1)
    limits.global = 3
    s.refresh()
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(s.active('a')).toBe(0)
    expect(s.queued('a')).toBe(1)
    limits.a = 1
    s.refresh()
    const lease = await waiting
    expect(settled).toBe(true)
    expect(s.active('a')).toBe(1)
    lease.release()
  })

  it('removes an aborted queued waiter, rejects it, and leaves other waiters queued', async () => {
    const limits = { global: 1, a: 5, b: 5 }
    const s = new WorkerScheduler({
      globalMaxWorkers: () => limits.global,
      projectLimit: id => limits[id as 'a' | 'b'],
    })
    const holder = s.tryAcquire('a')!
    const controller = new AbortController()
    const aborted = s.acquire('a', controller.signal)
    const kept = s.acquire('b')
    expect(s.queued('a')).toBe(1)
    expect(s.queued('b')).toBe(1)
    expect(s.queued()).toBe(2)
    controller.abort()
    await expect(aborted).rejects.toThrow('aborted')
    expect(s.queued('a')).toBe(0)
    expect(s.queued('b')).toBe(1)
    holder.release()
    const lease = await kept
    expect(s.active('b')).toBe(1)
    expect(s.active('a')).toBe(0)
    lease.release()
  })

  it('ignores an abort after a waiter has acquired a lease', async () => {
    const s = new WorkerScheduler({ globalMaxWorkers: () => 1, projectLimit: () => 1 })
    const controller = new AbortController()
    const lease = await s.acquire('a', controller.signal)
    controller.abort()
    await Promise.resolve()
    expect(s.active('a')).toBe(1)
    lease.release()
    expect(s.active('a')).toBe(0)
  })
})
