/** Project chat request tool: turns the current DSH project chat user message into an idempotent dsh Trigger. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { z } from 'zod'
import type { ReceiveResult, Trigger } from '../../core/index.ts'
import type { TriggerDisposition } from '../../core/index.ts'
import { dshTrigger } from '../../sources/dsh.ts'
import type { Store } from '../store.ts'
import { tool, type Tool } from './tool.ts'

/** Dependencies the `orchestrator_request` tool needs from the project cell. */
export interface ProjectRequestHost {
  readonly projectId: string
  readonly store: Pick<Store, 'triggers'>
  /** The project operator identity used as the Trigger actor; never taken from message text. */
  operatorId(): string
  /** Returns the user message claimed by the current turn, idempotently, or undefined when none is associated. */
  claimRequest(sessionId: string): Promise<{ messageId: string; text: string } | undefined>
  /** Ingests the Trigger into the project's Engine and schedules a pass. */
  submitTrigger(trigger: Trigger): ReceiveResult
  /** Formats the candidate/trigger card returned to the model. */
  card(trigger: Trigger, disposition?: TriggerDisposition): Record<string, unknown>
}

/**
 * Builds `orchestrator_request`: claims the current DSH turn's user message, creates its deterministic human direct
 * `dsh` Trigger under the project operator identity, and returns `{ trigger_id, card }`. Repeated calls for the
 * same message/turn return the same trigger and disposition.
 */
export function orchestratorRequestTool(host: ProjectRequestHost, agent: Agent): Tool {
  return tool({
    name: 'orchestrator_request',
    description: 'Create the project request Trigger for the user message of this turn, so orchestrator_route or evaluation can act on it; repeated calls return the same trigger and card.',
    schema: z.object({}).strict(),
    execute: async () => {
      const claim = await host.claimRequest(agent.id)
      if (!claim) throw new Error('No DSH user message is associated with this turn; ask the person to send the request in the project chat first')
      const trigger = dshTrigger({ projectId: host.projectId, sessionId: agent.id, messageId: claim.messageId,
        text: claim.text, operatorId: host.operatorId() })
      host.submitTrigger(trigger)
      const stored = host.store.triggers.get(trigger.id) ?? trigger
      const disposition = host.store.triggers.disposition(stored.id)
      const card = host.card(stored, disposition)
      return { trigger_id: stored.id, card }
    },
  })
}
