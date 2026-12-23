/** Reliable outbound message delivery backed by persistent receipts and retried reply effects. */
import type { OutboundMessage, Outbox as OutboxPort, ReplyStatus } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { checkedImText } from '../infra/text.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { FAILURES_BEFORE_ERROR, Later, type Effects } from './effects.ts'
import type { MetricsService } from './metrics.ts'
import type { NotificationService } from './notifications.ts'
import type { Store } from './store.ts'

export interface OutboxHost {
  readonly store: Pick<Store, 'atomic' | 'receipts'>
  readonly effects: Pick<Effects, 'enqueue' | 'cancel' | 'handle' | 'idle'>
  readonly sources: Pick<SourceRegistry, 'instance' | 'channelAllowed' | 'send'>
  readonly commands: Commands
  /** Optional notification policy; when absent every message is delivered as before. */
  readonly notification?: Pick<NotificationService, 'admit'>
  /** Active workspace id used for workspace-level notification preferences. */
  readonly workspace?: () => string
  /** Optional metrics sink for notification/delivery counters. */
  readonly metrics?: Pick<MetricsService, 'recordNotification'>
  /** Optional redactor applied to outbound text before it is stored or sent. */
  readonly redact?: (text: string) => string
  paused(): boolean
}

/**
 * Persists outbound channel messages as receipts and delivers them sequentially through `Effects` and `SourceRegistry`.
 * Implements the core `Outbox` port for `Engine` and source contexts, ensuring per-conversation ordering for each ticket until an earlier message fails repeatedly.
 * Messages wait while processing is paused or their source is unavailable or holds them, and settle as dropped when the target conversation is ignored or gone.
 */
export class Outbox implements OutboxPort {
  constructor(private readonly host: OutboxHost) {
    host.effects.handle('reply', (_payload, id) => this.deliver(id), { limit: () => host.paused() ? 0 : 1, retry: [5000, 300_000] })
  }
  /** Record a message receipt and enqueue its delivery effect atomically; duplicate message IDs are ignored. */
  send(input: OutboundMessage): void {
    const redacted = this.host.redact ? this.host.redact(input.text) : input.text
    const message = redacted === input.text ? input
      : Object.defineProperty({ ...input, text: redacted }, 'purpose', { value: input.purpose, enumerable: false, configurable: true }) as OutboundMessage
    // Validate IM reply length here; acknowledgements are already validated when decided.
    if (message.kind === 'reply' && message.channel.source === 'feishu') checkedImText(message.text)
    const { store, effects } = this.host
    if (this.host.notification) {
      const workspace = this.host.workspace?.()
      const decision = this.host.notification.admit({ source: message.channel.source,
        ...(workspace ? { workspace } : {}), ticketId: message.ticketId,
        messageId: message.id, kind: message.kind, ...(message.purpose ? { purpose: message.purpose } : {}) })
      this.host.metrics?.recordNotification({ ...(message.ticketId ? { ticketId: message.ticketId } : {}),
        source: message.channel.source, channel: message.channel.thread, kind: message.kind, deduped: decision.reason === 'duplicate' })
      if (!decision.send) {
        if (decision.reason !== 'duplicate') {
          store.atomic(() => {
            if (store.receipts.add(message)) store.receipts.settle(message, 'notificationPolicy')
          })
        }
        return
      }
    }
    store.atomic(() => { if (store.receipts.add(message)) effects.enqueue('reply', message.id, {}) })
  }
  status(id: string): ReplyStatus | undefined { return this.host.store.receipts.get(id)?.status }
  withdraw(id: string): void {
    const { store, effects } = this.host
    store.atomic(() => { if (store.receipts.withdraw(id)) effects.cancel('reply', id) })
  }
  sent(): Promise<void> { return this.host.effects.idle('reply') }
  /**
   * Re-queues pending receipts for `source` (or all pending receipts when omitted) immediately, for example after a
   * held DSH Session is restored. Replaying is idempotent by message ID and returns how many receipts were retried.
   * Waiting for delivery is bounded so a slow unrelated reply cannot block the caller indefinitely.
   */
  async replayPending(source?: string, timeoutMs = 1000): Promise<number> {
    const { store, effects } = this.host
    const waiting = store.receipts.waiting().filter(receipt => source === undefined || receipt.channel.source === source)
    if (!waiting.length) return 0
    store.atomic(() => { for (const receipt of waiting) effects.enqueue('reply', receipt.id, {}) })
    const idle = effects.idle('reply')
    if (timeoutMs <= 0) { void idle.catch(() => { /* Delivery reports its own failures through health/receipts. */ }); return waiting.length }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([idle, new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      })])
    } finally { if (timer) clearTimeout(timer) }
    return waiting.length
  }
  private async deliver(id: string): Promise<void> {
    const { store, sources, commands } = this.host
    const receipt = store.receipts.get(id)
    if (receipt?.status !== 'pending') return
    if (!sources.instance(receipt.channel.source)?.enabled) throw new Later('The Source is off or not installed')
    // Hold later messages for the same ticket and conversation behind an earlier pending message until it exceeds the failure threshold.
    if (store.receipts.behind(id, FAILURES_BEFORE_ERROR)) throw new Later('An earlier message of this ticket to this conversation waits')
    if (!sources.channelAllowed(receipt.channel)) { store.receipts.settle(receipt, 'channelIgnored'); return }
    // A permanently unreachable target (such as a recalled message or deleted Issue) settles as `channelGone` so its receipt prevents retries.
    const result = await sources.send(receipt, commands)
    if (result === 'waiting') throw new Later('The Source is not installed')
    if (result === 'held') {
      store.receipts.markHeld(receipt.id)
      throw new Later('The message is held until its conversation is available')
    }
    store.receipts.settle(receipt, result === 'gone' ? 'channelGone' : 'sent')
  }
}
