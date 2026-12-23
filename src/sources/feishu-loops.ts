/** Feishu background loops: live event stream consumer, chat/topic history backfill, chat name refresh, and subscribed thread polling. */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { threadKey, type Thread, type Trigger } from '../core/index.ts'
import { feishuChatLink } from './feishu-channel.ts'
import type { FeishuBot } from '../deployment.ts'
import { validItems, type Tally } from '../infra/commands.ts'
import { readFeishu, type FeishuRef } from './feishu-read.ts'
import { feishuRef, feishuTime, feishuTrigger, HistoricalMessageSchema, historyEvent, HistoryPageSchema, SOURCE, topicEvent }
  from './feishu-trigger.ts'
import { health, type Health, type SourceContext, type SourceHost } from './host.ts'
import { KV } from '../kv.ts'
import { cursorAt, POLL_HORIZON_MS, polled, pollThreads as pollEach } from './poll.ts'
import type { FeishuConfig } from './feishu.ts'
import { FeishuRouter, feishuBotKey, FEISHU_HEALTH, type FeishuBindingProject } from './feishu-router.ts'

export const runFeishu = (ctx: SourceContext, signal: AbortSignal): Promise<unknown> =>
  Promise.allSettled([watch, backfillLoop, chatNamesLoop].map(loop => loop(ctx, signal)))
const enabled = (ctx: SourceContext): FeishuConfig | undefined => ctx.config<FeishuConfig>(SOURCE)
const bot = (ctx: SourceContext): FeishuBot => {
  const resolved = ctx.deployment.feishu
  if (!resolved) throw new Error('The Feishu Source has no working bot CLI')
  return resolved
}
async function receive(ctx: SourceContext, trigger: Trigger): Promise<void> {
  await ctx.receive(trigger)
  const chatId = String(trigger.meta.chatId ?? '')
  if (!chatId) return
  const name = ctx.state.get(KV.sources.labels(SOURCE))?.[chatId] ?? chatId
  const chat = trigger.meta.direct === true ? { value: { zh: '私聊', en: 'Direct message' } } : { value: name }
  for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), { url: chatLink(ctx, chatId), facts: { chat } })
}
const chatLink = (ctx: SourceContext, chatId: string): string => feishuChatLink(ctx.deployment.feishu?.brand ?? 'feishu', chatId)
function available(ctx: SourceContext): boolean {
  if (ctx.configured() && ctx.deployment.feishu) return true
  const waiting = health('paused', ctx.configured() ? 'feishuCliUnset' : 'setupPending')
  ctx.report('feishu', ctx.problem ? { state: 'paused', detail: ctx.problem.detail } : waiting)
  return false
}

/** Runs the live event consumer only while the Source is enabled; disabling it stops the consumer within five seconds. */
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the bot; until then nothing runs.
  if (!available(ctx)) return
  let retry: number | undefined
  while (!signal.aborted) {
    if (!enabled(ctx)) {
      ctx.report('feishu', health('paused', 'sourceOff'))
      await delay(5000, undefined, { signal }).catch(() => {})
      continue
    }
    const running = new AbortController()
    const check = setInterval(() => { if (!enabled(ctx)) running.abort() }, 5000)
    const stop = () => running.abort()
    signal.addEventListener('abort', stop, { once: true })
    const began = Date.now()
    try { await consume(ctx, running.signal) }
    catch (error) { if (!running.signal.aborted) ctx.report('feishu', { state: 'error', detail: String(error) }) }
    finally { clearInterval(check); signal.removeEventListener('abort', stop) }
    if (running.signal.aborted) continue
    retry = consumerRetry(retry, Date.now() - began)
    await delay(retry, undefined, { signal }).catch(() => {})
  }
}
/** Wait before restarting the event consumer: 1s after a run that stayed up for a minute, otherwise exponential backoff up to 60s. */
export const consumerRetry = (previous: number | undefined, ranMs: number): number =>
  previous === undefined || ranMs >= 60_000 ? 1000 : Math.min(previous * 2, 60_000)
async function consumeEvents(options: { cli: string; signal: AbortSignal; report: (value: Health) => void;
  env?: Record<string, string | undefined>;
  onEvent: (input: unknown) => Promise<void | boolean> | void | boolean }): Promise<void> {
  const child = spawn(options.cli, ['event', 'consume', 'im.message.receive_v1', '--as', 'bot'],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...(options.env ?? {}), LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } })
  const stdout = createInterface({ input: child.stdout }); const stderr = createInterface({ input: child.stderr })
  let chain = Promise.resolve(); let diagnostic = ''; let ready = false; let failed = false
  const stop = (): void => { child.stdin.end(); child.kill('SIGTERM') }
  options.signal.addEventListener('abort', stop, { once: true })
  const timeout = setTimeout(() => { diagnostic = 'Feishu event consumer did not become ready within 45 seconds'; stop() }, 45_000)
  stderr.on('line', (line: string) => {
    diagnostic = line.slice(0, 4000)
    if (line.startsWith('[event] ready')) {
      ready = true; clearTimeout(timeout)
      // stdout and stderr arrive on independent pipes: an event line may already have failed before ready is read.
      if (!failed) options.report({ state: 'ready', detail: 'Listening for bot events', at: new Date().toISOString() })
    } else if (/WARN|drop|error/.test(line)) { failed = true; options.report({ state: 'error', detail: diagnostic }) }
  })
  stdout.on('line', (line: string) => {
    chain = chain.then(async () => {
      if (line.length > 1_048_576) throw new Error('Feishu event exceeds 1 MiB')
      const handled = await options.onEvent(JSON.parse(line))
      if (handled === false) failed = true
    }).catch(error => { failed = true; options.report({ state: 'error', detail: String(error) }) })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      const exited = (code: number | null) => new Error(`Feishu event consumer exited (${code}, ready=${ready}): ${diagnostic}`)
      child.once('close', (code) => options.signal.aborted ? resolve() : reject(exited(code)))
    })
  } finally { clearTimeout(timeout); options.signal.removeEventListener('abort', stop); stdout.close(); stderr.close(); await chain }
}
async function consume(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  return consumeEvents({ cli: bot(ctx).cli, signal, report: value => ctx.report('feishu', value), onEvent: async input => {
    const trigger = feishuTrigger(input, bot(ctx).botId, bot(ctx).appId)
    // Events already read when the Source is disabled are dropped; the consumer stops shortly after.
    if (!trigger || !enabled(ctx)) return
    const chats = ctx.state.get(KV.feishu.chats) ?? {}
    chats[String(trigger.meta.chatId)] = trigger.meta.direct === true
    ctx.state.set(KV.feishu.chats, chats)
    await receive(ctx, trigger)
  } })
}

const FEISHU_KIND = { kind: SOURCE, health: FEISHU_HEALTH } as const

interface FeishuProjectLoop { ctx: SourceContext; controller: AbortController; task: Promise<unknown> }
interface FeishuConsumerLoop {
  cli: string; botId: string; appId: string; controller: AbortController; task: Promise<unknown>; projectIds: string[]
}
interface FeishuProjectEntry {
  status: FeishuBindingProject['status']
  /** Loaded cell context; absent for a hibernated project whose routing metadata is still served from descriptors. */
  ctx?: SourceContext
  config?: FeishuConfig
  bot?: FeishuBot
}

async function runFeishuProject(ctx: SourceContext, signal: AbortSignal): Promise<unknown> {
  return Promise.allSettled([projectStatusLoop(ctx, signal), backfillLoop(ctx, signal), chatNamesLoop(ctx, signal)])
}
/** Keeps project-local Feishu health current without spawning a consumer; the shared consumer reports readiness for resolved bots. */
async function projectStatusLoop(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  while (!signal.aborted) {
    try {
      if (!enabled(ctx)) ctx.report('feishu', health('paused', 'sourceOff'))
      else available(ctx)
    } catch (error) {
      if (!signal.aborted) ctx.report('feishu', { state: 'error', detail: String(error) })
    }
    await delay(5000, undefined, { signal }).catch(() => {})
  }
}

async function runSharedConsumer(options: { cli: string; bot: FeishuBot; signal: AbortSignal;
  hostCommandEnv?: Record<string, string | undefined>;
  dispatch: (input: unknown) => Promise<boolean>; report: (value: Health) => void }): Promise<void> {
  let retry: number | undefined
  while (!options.signal.aborted) {
    const began = Date.now()
    try {
      await consumeEvents({ cli: options.cli, signal: options.signal, report: options.report,
        ...(options.hostCommandEnv ? { env: options.hostCommandEnv } : {}), onEvent: async input => {
          if (options.signal.aborted) return true
          return await options.dispatch(input)
        } })
    } catch (error) {
      if (!options.signal.aborted) options.report({ state: 'error', detail: String(error) })
    }
    if (options.signal.aborted) break
    retry = consumerRetry(retry, Date.now() - began)
    await delay(retry, undefined, { signal: options.signal }).catch(() => {})
  }
}

/**
 * Host-wide Feishu ingress: loads each non-archived project's cell context, runs per-project history/name polling
 * loops, and keeps one shared `lark-cli event consume` per resolved bot key, routing each live event through
 * `FeishuRouter` to the owning project. Archived projects stop their loops and consumer references immediately;
 * paused projects keep polling and routing so their pause gate records triggers without evaluating them.
 */
export class FeishuIngress {
  private readonly router = new FeishuRouter()
  private readonly projectLoops = new Map<string, FeishuProjectLoop>()
  private readonly consumers = new Map<string, FeishuConsumerLoop>()
  private readonly contexts = new Map<string, FeishuProjectEntry>()
  private readonly botProjects = new Map<string, string[]>()
  private readonly tasks = new Set<Promise<unknown>>()
  private timer?: ReturnType<typeof setTimeout>
  private refreshing?: Promise<void>
  private dirty = false
  private stopped = false

  constructor(private readonly host: SourceHost) {}

  /** Starts listening for host changes and returns a promise that resolves after shutdown has stopped all loops and consumers. */
  start(signal: AbortSignal): Promise<void> {
    return new Promise<void>(resolve => {
      let finished = false
      const dispose = this.host.onProjectsChanged?.(() => { this.schedule() }) ?? (() => {})
      const finish = (): void => {
        if (finished) return
        finished = true
        this.stopped = true
        if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
        dispose()
        for (const loop of this.projectLoops.values()) loop.controller.abort()
        this.projectLoops.clear()
        for (const consumer of this.consumers.values()) consumer.controller.abort()
        this.consumers.clear()
        const pending = [...this.tasks, ...(this.refreshing ? [this.refreshing] : [])]
        void Promise.allSettled(pending).then(() => resolve())
      }
      if (signal.aborted) { finish(); return }
      signal.addEventListener('abort', finish, { once: true })
      this.schedule(0)
    })
  }

  private schedule(delayMs = 0): void {
    if (this.stopped) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => { this.timer = undefined; void this.refresh() }, delayMs)
  }

  private track(task: Promise<unknown>): void {
    this.tasks.add(task)
    void task.finally(() => { this.tasks.delete(task) })
  }

  private refresh(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (this.refreshing) { this.dirty = true; return this.refreshing }
    const run = this.recompute().catch(error => {
      const detail = `Feishu ingress refresh failed: ${String(error)}`
      for (const entry of this.contexts.values()) {
        if (!entry.config || !entry.ctx) continue
        try { entry.ctx.report('feishu', { state: 'error', detail }) } catch { /* Best effort health update. */ }
      }
    }).finally(() => {
      this.refreshing = undefined
      if (this.dirty && !this.stopped) { this.dirty = false; void this.refresh() }
    })
    this.refreshing = run
    return run
  }

  private async recompute(): Promise<void> {
    const projects = (this.host.projects?.() ?? []).filter(project => project.status === 'active' || project.status === 'paused')
    const entries = new Map<string, FeishuProjectEntry>()
    if (typeof this.host.ingressProjects === 'function') {
      const descriptors = await this.host.ingressProjects()
      const byId = new Map(descriptors.map(project => [project.id, project]))
      for (const project of projects) {
        if (this.stopped) return
        const descriptor = byId.get(project.id)
        if (!descriptor) continue
        const config = descriptor.configs[FEISHU_KIND.kind] as FeishuConfig | undefined
        if (!config) continue
        if (descriptor.hibernated && !descriptor.loaded) {
          // Keep routing metadata and the shared bot consumer alive, but do not reload the hibernated cell here.
          entries.set(project.id, { status: project.status as FeishuBindingProject['status'], config,
            ...(descriptor.feishuBot ? { bot: descriptor.feishuBot } : {}) })
          continue
        }
        let ctx: SourceContext
        try { ctx = await this.host.contextFor!(project.id, FEISHU_KIND) } catch { continue }
        try { await ctx.ready } catch { continue }
        if (this.stopped) return
        let bot: FeishuBot | undefined = descriptor.feishuBot
        if (!bot) {
          try { if (ctx.configured()) bot = ctx.deployment.feishu } catch { bot = undefined }
        }
        entries.set(project.id, { status: project.status as FeishuBindingProject['status'], ctx, config,
          ...(bot ? { bot } : {}) })
      }
    } else {
      for (const project of projects) {
        if (this.stopped) return
        let ctx: SourceContext
        try { ctx = await this.host.contextFor!(project.id, FEISHU_KIND) } catch { continue }
        try { await ctx.ready } catch { continue }
        if (this.stopped) return
        let config: FeishuConfig | undefined
        try { config = enabled(ctx) } catch { config = undefined }
        let bot: FeishuBot | undefined
        try { if (config && ctx.configured()) bot = ctx.deployment.feishu } catch { bot = undefined }
        entries.set(project.id, { status: project.status as FeishuBindingProject['status'], ctx,
          ...(config ? { config } : {}), ...(bot ? { bot } : {}) })
      }
    }
    if (this.stopped) return
    this.contexts.clear()
    for (const [id, entry] of entries) this.contexts.set(id, entry)

    for (const [projectId, loop] of [...this.projectLoops]) {
      const entry = entries.get(projectId)
      if (!entry?.config || !entry.ctx || entry.ctx !== loop.ctx || loop.controller.signal.aborted) {
        loop.controller.abort()
        this.projectLoops.delete(projectId)
        if (entry?.ctx && !entry.config) {
          try { entry.ctx.report('feishu', health('paused', 'sourceOff')) } catch { /* Best effort health update. */ }
        }
      }
    }
    for (const [projectId, entry] of entries) {
      if (!entry.config || !entry.ctx || this.projectLoops.has(projectId)) continue
      const ctx = entry.ctx
      const controller = new AbortController()
      const task = runFeishuProject(ctx, controller.signal).catch(error => {
        try { ctx.report('feishu', { state: 'error', detail: String(error) }) } catch { /* Best effort health update. */ }
      })
      this.track(task)
      this.projectLoops.set(projectId, { ctx, controller, task })
    }

    const bindingProjects: FeishuBindingProject[] = []
    const botByKey = new Map<string, FeishuBot>()
    for (const [projectId, entry] of entries) {
      if (!entry.config || !entry.bot) continue
      const botKey = feishuBotKey(entry.bot)
      bindingProjects.push({ projectId, status: entry.status, botKey, cli: entry.bot.cli, config: entry.config })
      if (!botByKey.has(botKey)) botByKey.set(botKey, entry.bot)
    }
    const defaults: Record<string, string> = {}
    for (const botKey of botByKey.keys()) {
      const fallback = this.host.feishuDefault?.(botKey)
      if (fallback) defaults[botKey] = fallback
    }
    const result = this.router.configure(bindingProjects, defaults)
    this.botProjects.clear()
    for (const consumer of result.consumers) this.botProjects.set(consumer.botKey, consumer.projectIds)
    if (result.conflicts.length) {
      for (const entry of entries.values()) {
        if (!entry.config || !entry.bot || !entry.ctx) continue
        const conflicts = this.router.conflictsFor(feishuBotKey(entry.bot))
        if (!conflicts.length) continue
        try { entry.ctx.report('feishu', { state: 'error', detail: conflicts.join('; ') }) } catch { /* Best effort health update. */ }
      }
    }

    const desired = new Map(result.consumers.map(consumer => [consumer.botKey, consumer]))
    for (const [botKey, consumer] of [...this.consumers]) {
      const wanted = desired.get(botKey)
      const bot = botByKey.get(botKey)
      if (!wanted || !bot || wanted.cli !== consumer.cli || bot.botId !== consumer.botId || bot.appId !== consumer.appId) {
        consumer.controller.abort()
        this.consumers.delete(botKey)
        continue
      }
      consumer.projectIds = wanted.projectIds
    }
    for (const [botKey, spec] of desired) {
      const bot = botByKey.get(botKey)
      if (!bot || this.consumers.has(botKey)) continue
      if (this.stopped) return
      const controller = new AbortController()
      const task = runSharedConsumer({ cli: spec.cli, bot, signal: controller.signal,
        ...(this.host.commandEnvironment ? { hostCommandEnv: this.host.commandEnvironment() } : {}),
        dispatch: input => this.dispatch(botKey, bot, input),
        report: value => this.reportBot(botKey, value) }).catch(error => {
        this.reportBot(botKey, { state: 'error', detail: String(error) })
      })
      this.track(task)
      this.consumers.set(botKey, { cli: spec.cli, botId: bot.botId, appId: bot.appId, controller, task, projectIds: spec.projectIds })
    }
  }

  private reportBot(botKey: string, value: Health): void {
    for (const projectId of this.botProjects.get(botKey) ?? []) {
      const entry = this.contexts.get(projectId)
      if (!entry || !entry.config || !entry.ctx) continue
      try { entry.ctx.report('feishu', value) } catch { /* Best effort health update. */ }
    }
  }

  /** Reports a dropped event on the bot's projects without terminating the shared consumer; false suppresses a late ready overwrite. */
  private drop(botKey: string, chatId: string, direct: boolean, reason = 'unbound, conflicting or archived'): boolean {
    this.reportBot(botKey, { state: 'error', detail: `Dropped Feishu event for ${reason} chat ${botKey}:${chatId}${direct ? ' (direct)' : ''}` })
    return false
  }

  private async dispatch(botKey: string, bot: FeishuBot, input: unknown): Promise<boolean> {
    const trigger = feishuTrigger(input, bot.botId, bot.appId)
    if (!trigger) return true
    const chatId = String(trigger.meta.chatId ?? '')
    const direct = trigger.meta.direct === true
    const statuses = new Map((this.host.projects?.() ?? []).map(project => [project.id, project.status]))
    const target = this.router.route(botKey, chatId, direct)
    if (!target || (statuses.get(target) !== 'active' && statuses.get(target) !== 'paused')) {
      return this.drop(botKey, chatId, direct)
    }
    let ctx: SourceContext
    try { ctx = await this.host.contextFor!(target, FEISHU_KIND) } catch {
      return this.drop(botKey, chatId, direct, 'unavailable project')
    }
    const config = enabled(ctx)
    if (!config) return true
    let currentBot: FeishuBot | undefined
    try { if (ctx.configured()) currentBot = ctx.deployment.feishu } catch { currentBot = undefined }
    if (!currentBot || feishuBotKey(currentBot) !== botKey) {
      return this.drop(botKey, chatId, direct)
    }
    const listed = config.chats.some(chat => chat.chatId === chatId)
    if (direct ? !config.directMessages : (!listed && config.otherChats !== 'mentions')) {
      return this.drop(botKey, chatId, direct)
    }
    const chats = ctx.state.get(KV.feishu.chats) ?? {}
    chats[chatId] = direct
    ctx.state.set(KV.feishu.chats, chats)
    await receive(ctx, trigger)
    return true
  }
}

/** Refreshes the map of joined chats (`chat_id -> name`); throws on failure so the previously stored list remains intact. */
export async function refreshChatNames(ctx: SourceContext, signal?: AbortSignal): Promise<Record<string, string>> {
  const commands = ctx.commands.withSignal(signal)
  const result = z.looseObject({ chats: z.array(z.looseObject({ chat_id: z.string(), name: z.string().nullish() })).optional() })
    .parse(await commands.lark(['im', '+chat-list', '--page-all', '--page-size', '100']))
  const names = Object.fromEntries((result.chats ?? []).filter(chat => chat.name).map(chat => [chat.chat_id, chat.name!]))
  ctx.state.set(KV.sources.labels(SOURCE), names)
  return names
}
/** Rereads the chat list every minute independently of history backfill (whose rounds can take much longer), so newly joined chats appear within a minute. */
async function chatNamesLoop(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  if (!available(ctx)) return
  while (!signal.aborted) {
    if (enabled(ctx)) {
      try { await refreshChatNames(ctx, signal) }
      catch { /* Names are a display aid; the stored list stays until a later read succeeds. */ }
    }
    await delay(60_000, undefined, { signal }).catch(() => {})
  }
}
async function backfillLoop(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  if (!available(ctx)) { ctx.report('history', health('paused', 'feishuBotMissing')); return }
  while (!signal.aborted) {
    const config = enabled(ctx)
    if (!config) {
      ctx.report('history', health('paused', 'sourceOff'))
      await delay(60_000, undefined, { signal }).catch(() => {})
      continue
    }
    const seen = ctx.state.get(KV.feishu.chats) ?? {}
    const known = Object.entries(seen).filter(([, direct]) => direct && config.directMessages)
    const chats = { ...Object.fromEntries(config.chats.map(chat => [chat.chatId, false])), ...Object.fromEntries(known) }
    const errors: string[] = []
    const tally = { skipped: 0 }
    for (const [chatId, direct] of Object.entries(chats)) {
      if (signal.aborted) break
      const started = new Date().toISOString()
      const cursorKey = KV.feishu.history(chatId)
      const since = ctx.state.get(cursorKey)
      if (since === undefined) { ctx.state.set(cursorKey, started); continue }
      try {
        await backfillChat(ctx, chatId, direct, since, started, signal, tally)
        if (!signal.aborted) ctx.state.set(cursorKey, cursorAt(started))
      } catch (error) { if (!signal.aborted) errors.push(`${chatId}: ${String(error)}`) }
    }
    await pollThreads(ctx, signal, tally)
    const skipped = tally.skipped ? `; ${tally.skipped} unreadable messages skipped` : ''
    if (!signal.aborted) ctx.report('history', errors.length
      ? { state: 'error', detail: errors.join('\n') }
      : { state: 'ready', detail: `Configured groups and known direct chats recovered${skipped}`, at: new Date().toISOString() })
    await delay(60_000, undefined, { signal }).catch(() => {})
  }
}
/**
 * Backfills chat messages and active topic replies between `since` and `until` before the caller advances the chat cursor.
 * Topics are stored as `{ id: lastSeenAt }`, and unsubscribed topics older than the polling horizon are pruned.
 */
export async function backfillChat(ctx: SourceContext, chatId: string, direct: boolean, since: string, until: string,
  signal: AbortSignal, tally: Tally = { skipped: 0 }): Promise<void> {
  const commands = ctx.commands.withSignal(signal)
  const topicsKey = KV.feishu.topics(chatId)
  const topics = { ...ctx.state.get(topicsKey) }
  const scan = async (kind: 'chat' | 'thread', id: string): Promise<void> => {
    let page: string | undefined
    const pages = new Set<string>()
    do {
      if (signal.aborted) throw signal.reason
      const seconds = (time: string) => String(Math.floor(Date.parse(time) / 1000))
      const parameters = { container_id_type: kind, container_id: id, start_time: seconds(since), end_time: seconds(until),
        sort_type: 'ByCreateTimeAsc', page_size: 50, ...(page ? { page_token: page } : {}) }
      const request = ['api', 'GET', '/open-apis/im/v1/messages', '--params', JSON.stringify(parameters)]
      const result = HistoryPageSchema.parse(await commands.lark(request))
      for (const message of validItems(HistoricalMessageSchema, result.items, tally)) {
        const outside = message.chat_id !== chatId || (kind === 'thread' && message.thread_id !== id)
        if (outside) throw new Error('Feishu history returned a message outside the requested chat or thread')
        if (message.deleted) continue
        const at = feishuTime(message.create_time)
        if (message.thread_id && !(Date.parse(topics[message.thread_id] ?? '') >= Date.parse(at))) topics[message.thread_id] = at
        const trigger = feishuTrigger(historyEvent(message, chatId, direct), bot(ctx).botId, bot(ctx).appId)
        if (trigger) await receive(ctx, trigger)
      }
      const stuck = result.has_more && (!result.page_token || pages.has(result.page_token))
      if (stuck) throw new Error('Feishu history pagination did not advance')
      page = result.has_more ? result.page_token : undefined
      if (page) pages.add(page)
    } while (page)
  }
  await scan('chat', chatId)
  // A quiet topic is forgotten unless a subscribed Thread that is still polled follows it.
  const followed = new Set(ctx.threads.subscribed(SOURCE).filter(thread => polled(ctx, thread))
    .map(thread => String(thread.meta.threadId ?? ctx.triggers.latest(thread.key)?.meta.threadId ?? '')))
  for (const [id, seen] of Object.entries(topics)) {
    if (!followed.has(id) && Date.parse(until) - Date.parse(seen) >= POLL_HORIZON_MS) delete topics[id]
  }
  ctx.state.set(topicsKey, topics)
  for (const id of Object.keys(topics)) await scan('thread', id)
  ctx.state.set(topicsKey, topics)
}

/** Resolves the retained source message reference for polling a subscribed thread. */
export function threadRef(ctx: SourceContext, thread: Thread): FeishuRef | undefined {
  const meta = thread.meta as { sourceTriggerId?: string; chatId?: string; messageId?: string }
  if (meta.chatId && meta.messageId && meta.sourceTriggerId) {
    return { triggerId: meta.sourceTriggerId, chatId: meta.chatId, messageId: meta.messageId }
  }
  const trigger = ctx.triggers.latest(thread.key)
  return trigger ? feishuRef(trigger) : undefined
}
/** Polls subscribed Feishu threads within the polling horizon so replies missed by the live stream become triggers. */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, tally?: Tally): Promise<void> {
  await pollEach(ctx, SOURCE, () => !!signal?.aborted, thread => pollThread(ctx, thread, signal, tally))
}
async function pollThread(ctx: SourceContext, thread: Thread, signal?: AbortSignal, tally?: Tally): Promise<void> {
  const ref = threadRef(ctx, thread)
  if (!ref) throw new Error('Subscribed thread has no retained source message')
  const config = enabled(ctx)
  // The Source was turned off; the next round polls again.
  if (!config) return
  const commands = ctx.commands.withSignal(signal)
  const pageSize = config.readPageSize
  const checkpoint = KV.feishu.seen(thread.key)
  const known = new Set(ctx.state.get(checkpoint) ?? [])
  const initialized = ctx.state.get(KV.feishu.initialized(thread.key))
  if (!initialized) {
    // Mark root and parent messages as seen on first poll so historical context is not ingested as new triggers.
    for (const section of ['root', 'parent']) {
      const result = await readFeishu(commands, ref, `feishu/${ref.triggerId}/${section}`, pageSize)
      if ('message' in result && result.message) known.add(result.message.message_id)
    }
    ctx.state.set(checkpoint, [...known])
  }
  const direct = ctx.state.get(KV.feishu.chats)?.[ref.chatId] === true
  const since = Date.parse(thread.createdAt)
  const root = thread.ref.id.slice(thread.ref.id.indexOf(':') + 1)
  let resource: string | null = `feishu/${ref.triggerId}/thread`
  while (resource) {
    if (signal?.aborted) return
    const result = await readFeishu(commands, ref, resource, pageSize, 'desc')
    if (!('messages' in result)) throw new Error('Expected Feishu thread messages')
    if (tally && 'skipped' in result) tally.skipped += result.skipped ?? 0
    if ('thread_id' in result && result.thread_id && thread.meta.threadId !== result.thread_id) {
      ctx.threads.patch(thread.key, { threadId: result.thread_id })
    }
    const encounteredKnown = result.messages.some(message => known.has(message.message_id))
    const { botId, appId } = bot(ctx)
    for (const message of result.messages.filter(item => !known.has(item.message_id) && !item.deleted).reverse()) {
      if (signal?.aborted) return
      const trigger = feishuTrigger(topicEvent(message, ref.chatId, direct, root), botId, appId)
      // Ignore messages older than the thread subscription on initial poll.
      if (!trigger || (!initialized && Date.parse(trigger.at) < since)) continue
      await receive(ctx, trigger)
    }
    result.messages.forEach(message => known.add(message.message_id))
    ctx.state.set(checkpoint, [...known])
    if (initialized && encounteredKnown) break
    resource = result.next_resource
  }
  ctx.state.set(KV.feishu.initialized(thread.key), true)
}
