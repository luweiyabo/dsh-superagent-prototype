/** Shared worker-slot scheduler across projects with weighted round-robin queueing. */

/** A granted worker slot. `release()` is idempotent and returns capacity to the scheduler. */
export interface SlotLease {
  release(): void
}

/** Capacity and fairness sources for a `WorkerScheduler`. */
export interface WorkerSchedulerOptions {
  globalMaxWorkers: () => number
  projectLimit: (projectId: string) => number | undefined
  projectWeight?: (projectId: string) => number | undefined
}

interface Waiter {
  projectId: string
  resolve: (lease: SlotLease) => void
  signal?: AbortSignal
  onAbort?: () => void
  done: boolean
}

function abortError(): Error {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

function normalizeLimit(value: number | undefined): number {
  if (value === undefined) return Number.POSITIVE_INFINITY
  if (!Number.isFinite(value)) return value > 0 ? Number.POSITIVE_INFINITY : 0
  return Math.max(0, Math.floor(value))
}

function normalizeWeight(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 1
  return Math.max(1, Math.floor(value))
}

/**
 * Coordinates shared worker slots across projects.
 *
 * Every grant is bounded by `min(globalMaxWorkers(), projectLimit(projectId) ?? Infinity)`.
 * When capacity frees up or limits change through `refresh()`, queued waiters are served in
 * weighted round-robin order so a busy project cannot starve another. Aborting a wait removes
 * it from the queue. Active leases are never revoked when limits decrease.
 */
export class WorkerScheduler {
  private readonly options: WorkerSchedulerOptions
  private readonly activeCounts = new Map<string, number>()
  private readonly queues = new Map<string, Waiter[]>()
  private readonly rotation: string[] = []
  private readonly tokens = new Map<string, number>()
  private cursor = 0

  constructor(options: WorkerSchedulerOptions) {
    this.options = options
  }

  /** Grants a slot immediately when capacity allows, or returns `undefined`. */
  tryAcquire(projectId: string): SlotLease | undefined {
    if (!this.hasCapacity(projectId)) return undefined
    return this.grant(projectId)
  }

  /** Waits for a slot in weighted round-robin order; aborting `signal` removes the waiter. */
  acquire(projectId: string, signal?: AbortSignal): Promise<SlotLease> {
    if (signal?.aborted) return Promise.reject(abortError())
    const lease = this.tryAcquire(projectId)
    if (lease) return Promise.resolve(lease)
    return new Promise<SlotLease>((resolve, reject) => {
      const waiter: Waiter = { projectId, resolve, signal, done: false }
      if (signal) {
        waiter.onAbort = () => {
          if (waiter.done) return
          waiter.done = true
          this.removeWaiter(waiter)
          reject(abortError())
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.enqueue(waiter)
    })
  }

  /** Active slot count for one project, or for every project when `projectId` is omitted. */
  active(projectId?: string): number {
    if (projectId !== undefined) return this.activeCounts.get(projectId) ?? 0
    let total = 0
    for (const count of this.activeCounts.values()) total += count
    return total
  }

  /** Queued waiter count for one project, or for every project when `projectId` is omitted. */
  queued(projectId?: string): number {
    if (projectId !== undefined) return this.queues.get(projectId)?.length ?? 0
    let total = 0
    for (const queue of this.queues.values()) total += queue.length
    return total
  }

  /** Re-evaluates current limits and grants any newly available slots to queued waiters. */
  refresh(): void {
    this.pump()
  }

  private enqueue(waiter: Waiter): void {
    const { projectId } = waiter
    let queue = this.queues.get(projectId)
    if (!queue) {
      queue = []
      this.queues.set(projectId, queue)
    }
    queue.push(waiter)
    if (!this.rotation.includes(projectId)) {
      this.rotation.push(projectId)
      this.tokens.set(projectId, this.weight(projectId))
    }
  }

  private removeWaiter(waiter: Waiter): void {
    const queue = this.queues.get(waiter.projectId)
    if (!queue) return
    const index = queue.indexOf(waiter)
    if (index < 0) return
    queue.splice(index, 1)
    if (queue.length === 0) this.removeProject(waiter.projectId)
  }

  private removeProject(projectId: string): void {
    this.queues.delete(projectId)
    this.tokens.delete(projectId)
    const index = this.rotation.indexOf(projectId)
    if (index < 0) return
    this.rotation.splice(index, 1)
    if (this.rotation.length === 0) {
      this.cursor = 0
      return
    }
    if (index < this.cursor) this.cursor -= 1
    if (this.cursor >= this.rotation.length) this.cursor = 0
  }

  private grant(projectId: string): SlotLease {
    this.activeCounts.set(projectId, (this.activeCounts.get(projectId) ?? 0) + 1)
    let released = false
    return {
      release: () => {
        if (released) return
        released = true
        const remaining = (this.activeCounts.get(projectId) ?? 0) - 1
        if (remaining <= 0) this.activeCounts.delete(projectId)
        else this.activeCounts.set(projectId, remaining)
        this.pump()
      },
    }
  }

  private pump(): void {
    while (this.active() < this.globalLimit()) {
      const projectId = this.nextEligible()
      if (projectId === undefined) return
      const queue = this.queues.get(projectId)
      const waiter = queue?.shift()
      if (!queue || !waiter) {
        this.removeProject(projectId)
        continue
      }
      const index = this.rotation.indexOf(projectId)
      const remainingTokens = Math.max(0, (this.tokens.get(projectId) ?? this.weight(projectId)) - 1)
      this.tokens.set(projectId, remainingTokens)
      const lease = this.grant(projectId)
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort)
      waiter.done = true
      waiter.resolve(lease)
      if (queue.length === 0) {
        this.removeProject(projectId)
      } else {
        this.cursor = (index + 1) % this.rotation.length
      }
    }
  }

  private nextEligible(): string | undefined {
    if (this.rotation.length === 0) return undefined
    if (this.cursor >= this.rotation.length) this.cursor = 0
    for (let attempt = 0; attempt < 2; attempt++) {
      let anyEligible = false
      for (let offset = 0; offset < this.rotation.length; offset++) {
        const index = (this.cursor + offset) % this.rotation.length
        const projectId = this.rotation[index]!
        const queue = this.queues.get(projectId)
        if (!queue || queue.length === 0) continue
        if (!this.hasProjectCapacity(projectId)) continue
        anyEligible = true
        if ((this.tokens.get(projectId) ?? 0) > 0) {
          this.cursor = index
          return projectId
        }
      }
      if (!anyEligible) return undefined
      for (const projectId of this.rotation) {
        if (this.queues.has(projectId)) this.tokens.set(projectId, this.weight(projectId))
      }
    }
    return undefined
  }

  private hasCapacity(projectId: string): boolean {
    return this.active() < this.globalLimit() && this.hasProjectCapacity(projectId)
  }

  private hasProjectCapacity(projectId: string): boolean {
    return this.active(projectId) < this.projectLimit(projectId)
  }

  private globalLimit(): number {
    return normalizeLimit(this.options.globalMaxWorkers())
  }

  private projectLimit(projectId: string): number {
    return normalizeLimit(this.options.projectLimit(projectId))
  }

  private weight(projectId: string): number {
    return normalizeWeight(this.options.projectWeight?.(projectId))
  }
}
