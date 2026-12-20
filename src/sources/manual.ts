/** Generic manual / non-code domain SourceKind example: direct human requests without GitHub or pull requests. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { KVLike } from '../app/notifications.ts'
import { key, type OutboundMessage, type Trigger } from '../core/index.ts'
import type { Localized, SourceKind } from './kind.ts'

export const MANUAL_SOURCE = 'manual'
export const MANUAL_OUTBOUND_PREFIX = 'manual:outbound:'

/** Configuration for a manual entry: optional title, domain label, and free-form labels. */
export const ManualConfigSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  domain: z.string().trim().min(1).max(80).default('general'),
  labels: z.array(z.string().trim().min(1).max(80)).default([]),
}).strict()
export type ManualConfig = z.infer<typeof ManualConfigSchema>

/** Input accepted by `manualTrigger`. */
export interface ManualTriggerInput {
  workspace?: string
  thread?: string
  text: string
  actorId: string
  at?: string
  url?: string
  meta?: Record<string, unknown>
}

/** Example descriptor for a non-code Workspace domain template using the manual Source. */
export const MANUAL_DOMAIN_TEMPLATE = {
  id: MANUAL_SOURCE,
  sourceKind: MANUAL_SOURCE,
  name: { zh: '手动任务入口', en: 'Manual task entry' },
  description: {
    zh: '不依赖 GitHub/PR 的通用非代码领域模板：任务、笔记、工单或运营请求可直接提交并形成工单。',
    en: 'A generic non-code domain template that does not depend on GitHub or pull requests: tasks, notes, tickets, or operations requests can be submitted directly and become tickets.',
  },
  defaultDomain: 'general',
} as const

const title: Localized = { zh: '手动入口', en: 'Manual entry' }
const description: Localized = {
  zh: '手动任务、笔记或工单入口：操作者提交的请求经策略允许后形成工单，回复保存在手动渠道记录中。',
  en: 'A manual task, note, or ticket entry: requests submitted by an allowed operator become tickets, and replies are kept in the manual channel record.',
}

/** Builds a deterministic human Trigger for the manual Source. */
export function manualTrigger(input: ManualTriggerInput): Trigger {
  const workspace = input.workspace?.trim()
  const threadId = input.thread?.trim() || workspace || 'inbox'
  const at = input.at ?? new Date().toISOString()
  const id = key(MANUAL_SOURCE, threadId, input.actorId, input.at ?? `${at}:${randomUUID()}`, input.text)
  return {
    id,
    source: MANUAL_SOURCE,
    threads: [{ source: MANUAL_SOURCE, id: threadId }],
    actor: { source: MANUAL_SOURCE, id: input.actorId },
    human: true,
    addressed: 'direct',
    at,
    text: input.text,
    channel: {
      source: MANUAL_SOURCE,
      thread: `${MANUAL_SOURCE}:${threadId}`,
      address: { thread: threadId, ...workspace ? { workspace } : {} },
    },
    ...input.url ? { url: input.url } : {},
    meta: { ...input.meta, ...workspace ? { workspace } : {} },
  }
}

/** Creates a manual SourceKind whose channel stores outbound messages in `kv` when provided. */
export function createManualKind(options: { kv?: KVLike } = {}): SourceKind<ManualConfig> {
  return {
    kind: MANUAL_SOURCE,
    title,
    description,
    schema: ManualConfigSchema,
    fields: [
      { key: 'title', type: 'text', label: { zh: '入口标题', en: 'Entry title' },
        hint: { zh: '可选：在设置和面板中显示的名称。', en: 'Optional: the name shown in settings and the panel.' } },
      { key: 'domain', type: 'text', label: { zh: '领域', en: 'Domain' },
        hint: { zh: '例如 general、ecommerce、study 或 knowledge；仅用于说明与分类。', en: 'For example general, ecommerce, study, or knowledge; used for labeling and classification.' } },
    ],
    health: ['manual'],
    scope: () => ({ listened: true, observed: false }),
    channel: {
      async send(_host, message) {
        if (options.kv) {
          const storageKey = `${MANUAL_OUTBOUND_PREFIX}${message.id}`
          if (options.kv.get<OutboundMessage>(storageKey) === undefined) options.kv.set(storageKey, message)
        }
        return 'sent'
      },
      link: () => ({ url: '', label: { zh: 'Manual', en: 'Manual' } }),
    },
    find: query => {
      const threads = [...new Set(query.match(/manual:[A-Za-z0-9_.:-]+/g) ?? [])]
      const trimmed = query.trim()
      if (!threads.length && /^[A-Za-z0-9_.:-]+$/.test(trimmed)) threads.push(`manual:${trimmed}`)
      return { threads, terms: [] }
    },
    policy: {
      schema: z.object({
        allowed: z.array(z.object({
          id: z.string().trim().min(1).max(200),
          name: z.string().trim().max(100).optional(),
        }).strict()).refine(entries => new Set(entries.map(entry => entry.id)).size === entries.length, 'Duplicate allowed IDs').default([]),
      }).strict(),
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '能在手动入口提交请求的用户', en: 'Users who may submit requests in the manual entry' },
        columns: [{ key: 'id', type: 'text', label: { zh: '用户 ID', en: 'User ID' } },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] }],
      explicit: {
        zh: '允许列表中的操作者在手动入口提交的请求是明确请求。',
        en: 'A request submitted in the manual entry by an operator on the allowed list is explicit.',
      },
    },
  }
}

/** Default manual SourceKind without persistence for outbound messages. */
export const manualKind: SourceKind<ManualConfig> = createManualKind()
