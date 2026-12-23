/** DSH project Session SourceKind: direct project chat requests and reply delivery into a DSH Session. */
import { z } from 'zod'
import { key, type OutboundMessage, type Trigger } from '../core/index.ts'
import { AllowedSchema } from '../policy.ts'
import type { ChannelLink, ChannelSendResult, SourceKind } from './kind.ts'

export const SOURCE = 'dsh'

/** Configuration for the DSH Source; delivery is supplied by the runtime's project Session manager. */
export const DshConfigSchema: z.ZodType<Record<string, never>> = z.object({}).strict()

/** Input for constructing a deterministic Trigger from a DSH project Session message. */
export interface DshTriggerInput {
  projectId: string
  sessionId: string
  messageId: string
  text: string
  operatorId: string
  at?: string
}

/** Builds a direct human DSH Trigger whose ID is deterministic for a project, Session, and message. */
export function dshTrigger(input: DshTriggerInput): Trigger {
  if (!input.projectId.trim()) throw new Error('DSH trigger requires a project ID')
  if (!input.sessionId.trim()) throw new Error('DSH trigger requires a session ID')
  if (!input.messageId.trim()) throw new Error('DSH trigger requires a message ID')
  if (!input.operatorId.trim()) throw new Error('DSH trigger requires an operator ID')
  return {
    id: key('dsh', input.projectId, input.sessionId, input.messageId),
    source: SOURCE,
    threads: [{ source: SOURCE, id: input.sessionId }],
    actor: { source: SOURCE, id: input.operatorId },
    human: true,
    addressed: 'direct',
    at: input.at ?? new Date().toISOString(),
    text: input.text,
    channel: { source: SOURCE, thread: `dsh:${input.sessionId}`, address: { sessionId: input.sessionId } },
    meta: { messageId: input.messageId },
  }
}

/** Creates the DSH SourceKind, delivering replies through the supplied project Session callback. */
export function createDshKind(options: {
  deliver: (sessionId: string, message: OutboundMessage) => Promise<ChannelSendResult>
}): SourceKind<Record<string, never>> {
  return {
    kind: SOURCE,
    title: { zh: 'DSH 会话', en: 'DSH Session' },
    description: {
      zh: '项目 DSH 会话入口：项目聊天会话中的直接请求以项目操作者身份形成工单，回复送回该会话。',
      en: 'A project DSH Session entry: direct requests from the project chat Session become tickets under the project operator identity, and replies return to that Session.',
    },
    schema: DshConfigSchema,
    fields: [],
    health: [SOURCE],
    scope: () => ({ listened: true, observed: false }),
    channel: {
      async send(_host, message) {
        const sessionId = message.channel.address.sessionId
        if (!sessionId) throw new Error('DSH channel message requires a sessionId address')
        return options.deliver(sessionId, message)
      },
      link: (): ChannelLink => ({ url: '', label: { zh: 'DSH 会话', en: 'DSH Session' } }),
    },
    policy: {
      schema: z.object({ allowed: z.array(AllowedSchema).default([]) }).strict(),
      fields: [{
        key: 'allowed',
        type: 'rows',
        label: { zh: '能通过 DSH 会话发起请求的操作者', en: 'Operators who may originate requests from DSH Sessions' },
        columns: [
          { key: 'id', type: 'text', label: { zh: '操作者', en: 'Operator' } },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true },
        ],
      }],
      explicit: {
        zh: '允许名单中的操作者在 DSH 会话中直接发送的请求是明确请求。',
        en: 'A request sent directly in a DSH Session by an operator on the allow list is explicit.',
      },
    },
  }
}
