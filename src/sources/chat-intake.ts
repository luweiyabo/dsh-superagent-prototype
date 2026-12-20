/** Chat Intake source kind: configuration, policy, local outbox channel, and Trigger construction for confirmed chat proposals. */
import { z } from 'zod'
import { key, type OutboundMessage, type ThreadRef } from '../core/index.ts'
import type { IntakeTrigger } from '../app/intake.ts'
import { AllowedSchema } from '../policy.ts'
import type { ChannelLink, SourceKind } from './kind.ts'

export const SOURCE = 'chat-intake'

/** Configuration for the Chat Intake source; operatorId is the fixed audited identity. */
export const ChatIntakeConfigSchema = z.object({
  operatorId: z.string().trim().min(1).max(200).default('local-operator'),
}).strict()
export type ChatIntakeConfig = z.infer<typeof ChatIntakeConfigSchema>

/** Minimal KV shape used by the Chat Intake channel to persist outbound messages. */
export interface ChatIntakeOutboxStore {
  get<V>(key: string): V | undefined
  set<V>(key: string, value: V): void
  keys?(prefix: string): string[]
}

export const chatIntakeThreadKey = (sessionId: string): string => `${SOURCE}:${sessionId}`

/** Input for constructing a deterministic Trigger from a confirmed Chat Intake proposal. */
export interface ChatIntakeTriggerInput {
  sessionId: string
  proposalToken: string
  title: string
  summary: string
  operatorId: string
  at?: string
  scope?: string
}

/** Builds a human, directly addressed Chat Intake Trigger whose ID is deterministic for a session and proposal token. */
export function chatIntakeTrigger(input: ChatIntakeTriggerInput): IntakeTrigger {
  if (!input.sessionId) throw new Error('Chat Intake trigger requires a session ID')
  if (!input.proposalToken) throw new Error('Chat Intake trigger requires a proposal token')
  if (!input.operatorId) throw new Error('Chat Intake trigger requires an operator ID')
  const thread: ThreadRef = { source: SOURCE, id: input.sessionId }
  const meta: Record<string, unknown> = {
    sessionId: input.sessionId,
    proposalToken: input.proposalToken,
    operatorId: input.operatorId,
    title: input.title,
    summary: input.summary,
    kind: 'chat-intake',
  }
  if (input.scope !== undefined) meta.scope = input.scope
  return {
    id: key('chat-intake', input.sessionId, input.proposalToken),
    source: SOURCE,
    thread,
    threads: [thread],
    actor: { source: SOURCE, id: input.operatorId },
    human: true,
    addressed: 'direct',
    at: input.at ?? new Date().toISOString(),
    text: [input.title, input.summary].filter(part => part.trim().length > 0).join('\n\n'),
    channel: { source: SOURCE, thread: chatIntakeThreadKey(input.sessionId), address: { sessionId: input.sessionId } },
    meta,
  }
}

/**
 * Creates the Chat Intake SourceKind. When `store` is supplied, outbound messages are persisted under
 * `intake-outbox:<id>`; otherwise each created kind keeps its own isolated in-memory outbox.
 */
export function createChatIntakeKind(store?: ChatIntakeOutboxStore): SourceKind<ChatIntakeConfig> {
  const memory = store ? undefined : new Map<string, unknown>()
  const outbox: ChatIntakeOutboxStore = store ?? {
    get<V>(name: string): V | undefined { return memory!.get(name) as V | undefined },
    set<V>(name: string, value: V): void { memory!.set(name, value) },
    keys(prefix: string): string[] { return [...memory!.keys()].filter(name => name.startsWith(prefix)) },
  }
  return {
    kind: SOURCE,
    title: { zh: '对话入口', en: 'Chat Intake' },
    description: {
      zh: '操作者通过对话澄清需求，确认提案后创建 Trigger 的入口。',
      en: 'An entry where an operator clarifies a request in conversation and creates a Trigger after confirming a proposal.',
    },
    schema: ChatIntakeConfigSchema,
    fields: [{
      key: 'operatorId',
      type: 'text',
      label: { zh: '操作者', en: 'Operator' },
      hint: {
        zh: '使用 Chat Intake 的固定操作者身份；会话消息、提案确认与创建的 Trigger 都以该身份记录并接受 Policy 允许名单校验。',
        en: 'The fixed operator identity for Chat Intake; session messages, proposal confirmations, and created Triggers are recorded under it and checked against the Policy allow list.',
      },
    }],
    health: [SOURCE],
    scope: () => ({ listened: true, observed: false }),
    channel: {
      allowed: () => true,
      async send(_host, message) {
        const name = `intake-outbox:${message.id}`
        if (outbox.get<OutboundMessage>(name) === undefined) outbox.set(name, message)
        return 'sent'
      },
      link: (): ChannelLink => ({ url: '', label: { zh: 'Chat Intake', en: 'Chat Intake' } }),
    },
    policy: {
      schema: z.object({ allowed: z.array(AllowedSchema).default([]) }).strict(),
      fields: [{
        key: 'allowed',
        type: 'rows',
        label: { zh: '能发起 Chat Intake 的操作者', en: 'Operators who may originate Chat Intake requests' },
        columns: [
          { key: 'id', type: 'text', label: { zh: '操作者', en: 'Operator' } },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true },
        ],
      }],
      explicit: {
        zh: '允许名单中的操作者在对话中明确确认提案后创建请求。',
        en: 'An operator on the allow list explicitly confirms a proposal in conversation, creating an explicit request.',
      },
    },
  }
}

/** Default Chat Intake SourceKind with an isolated in-memory outbox. */
export const chatIntakeKind: SourceKind<ChatIntakeConfig> = createChatIntakeKind()
