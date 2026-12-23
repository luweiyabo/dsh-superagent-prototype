/** Feishu ingress routing: groups resolved bots into shared consumers and routes chats/DMs to projects without ambiguity. */
import type { ProjectStatus } from '../app/projects.ts'
import type { FeishuBot } from '../deployment.ts'
import type { FeishuConfig } from './feishu.ts'

/** Health entries declared by the Feishu Source kind and reported by its runtime loops. */
export const FEISHU_HEALTH = ['feishu', 'history'] as const
export interface FeishuBindingProject {
  projectId: string
  status: ProjectStatus
  botKey: string
  cli: string
  config: FeishuConfig
}
export interface FeishuRouteResult {
  consumers: { botKey: string; cli: string; projectIds: string[] }[]
  chatToProject: Map<string, string>
  conflicts: string[]
}

/** Canonical key for one resolved Feishu bot identity; two CLI wrappers resolving the same app/bot share it. */
export const feishuBotKey = (bot: Pick<FeishuBot, 'appId' | 'botId'>): string => `${bot.appId}:${bot.botId}`

/**
 * Resolves Feishu binding projects into shared bot consumers and per-chat/direct-message routes. Archived
 * projects are ignored, paused projects keep routing, and any cross-project ambiguity is reported in `conflicts`
 * and never routed.
 */
export class FeishuRouter {
  private statuses = new Map<string, ProjectStatus>()
  private explicit = new Map<string, Map<string, Set<string>>>()
  private wildcards = new Map<string, Set<string>>()
  private dms = new Map<string, Set<string>>()
  private defaults: Record<string, string> = {}
  private conflicts: string[] = []
  private conflictsByBot = new Map<string, string[]>()
  private chatToProject = new Map<string, string>()
  private botKeys = new Set<string>()

  /** Recomputes consumers, chat routes, DM defaults and conflicts from the current non-archived projects. */
  configure(projects: FeishuBindingProject[], defaults: Record<string, string> = {}): FeishuRouteResult {
    this.statuses = new Map()
    this.explicit = new Map()
    this.wildcards = new Map()
    this.dms = new Map()
    this.defaults = { ...defaults }
    this.conflicts = []
    this.conflictsByBot = new Map()
    this.chatToProject = new Map()
    this.botKeys = new Set()

    const consumers = new Map<string, { clis: Set<string>; projects: Set<string> }>()
    for (const project of projects) {
      if (project.status !== 'active' && project.status !== 'paused') continue
      if (!project.botKey) continue
      this.statuses.set(project.projectId, project.status)
      this.botKeys.add(project.botKey)
      const entry = consumers.get(project.botKey) ?? { clis: new Set<string>(), projects: new Set<string>() }
      entry.clis.add(project.cli)
      entry.projects.add(project.projectId)
      consumers.set(project.botKey, entry)
      for (const chat of project.config.chats ?? []) {
        const chats = this.explicit.get(project.botKey) ?? new Map<string, Set<string>>()
        const owners = chats.get(chat.chatId) ?? new Set<string>()
        owners.add(project.projectId)
        chats.set(chat.chatId, owners)
        this.explicit.set(project.botKey, chats)
      }
      if (project.config.otherChats === 'mentions') {
        const owners = this.wildcards.get(project.botKey) ?? new Set<string>()
        owners.add(project.projectId)
        this.wildcards.set(project.botKey, owners)
      }
      if (project.config.directMessages) {
        const owners = this.dms.get(project.botKey) ?? new Set<string>()
        owners.add(project.projectId)
        this.dms.set(project.botKey, owners)
      }
    }

    const configured: FeishuRouteResult['consumers'] = []
    for (const [botKey, entry] of consumers) {
      const cli = [...entry.clis].filter(Boolean).sort((a, b) => a.localeCompare(b))[0] ?? ''
      const projectIds = [...entry.projects].sort((a, b) => a.localeCompare(b))
      configured.push({ botKey, cli, projectIds })
    }
    this.buildConflictsAndMap()
    return { consumers: configured, chatToProject: new Map(this.chatToProject), conflicts: [...this.conflicts] }
  }

  /** Conflict descriptions for one bot key, so hosts can report conflicts only to projects on that bot. */
  conflictsFor(botKey: string): string[] {
    return [...(this.conflictsByBot.get(botKey) ?? [])]
  }

  /** Routes one live event to its unique project; returns undefined for unbound, archived or conflicting targets. */
  route(botKey: string, chatId: string, direct: boolean): string | undefined {
    if (!this.botKeys.has(botKey)) return undefined
    if (direct) return this.directBinding(botKey)
    return this.chatBinding(botKey, chatId)
  }

  /** Resolves a chat's binding using explicit-chat precedence over the catch-all wildcard, or undefined when ambiguous. */
  chatBinding(botKey: string, chatId: string): string | undefined {
    if (!this.botKeys.has(botKey)) return undefined
    const explicitOwners = this.aliveOwners(this.explicit.get(botKey)?.get(chatId))
    const wildcardOwners = this.aliveOwners(this.wildcards.get(botKey))
    if (explicitOwners.length > 1) return undefined
    if (explicitOwners.length === 1) {
      const owner = explicitOwners[0]!
      if (wildcardOwners.some(item => item !== owner)) return undefined
      return owner
    }
    return wildcardOwners.length === 1 ? wildcardOwners[0]! : undefined
  }

  private aliveOwners(owners: Set<string> | undefined): string[] {
    return [...owners ?? []].filter(projectId => {
      const status = this.statuses.get(projectId)
      return status === 'active' || status === 'paused'
    }).sort((a, b) => a.localeCompare(b))
  }

  private directBinding(botKey: string): string | undefined {
    const owners = new Set(this.aliveOwners(this.dms.get(botKey)))
    if (owners.size === 0) return undefined
    const fallback = this.defaults[botKey]
    if (fallback !== undefined) return owners.has(fallback) ? fallback : undefined
    if (owners.size === 1) return [...owners][0]
    return undefined
  }

  private addConflict(botKey: string, message: string): void {
    this.conflicts.push(message)
    const list = this.conflictsByBot.get(botKey) ?? []
    list.push(message)
    this.conflictsByBot.set(botKey, list)
  }

  private buildConflictsAndMap(): void {
    this.chatToProject = new Map()
    for (const botKey of this.botKeys) {
      const wildcardOwners = new Set(this.aliveOwners(this.wildcards.get(botKey)))
      if (wildcardOwners.size > 1) {
        this.addConflict(botKey, `Feishu wildcard conflict on bot ${botKey}: projects ${[...wildcardOwners].join(', ')}`)
      }
      for (const [chatId, rawOwners] of this.explicit.get(botKey) ?? []) {
        const owners = new Set(this.aliveOwners(rawOwners))
        if (owners.size > 1) {
          this.addConflict(botKey, `Feishu chat conflict on ${botKey}:${chatId}: projects ${[...owners].join(', ')}`)
        }
        if (owners.size === 1) {
          const [owner] = owners
          if ([...wildcardOwners].some(item => item !== owner)) {
            this.addConflict(botKey, `Feishu chat conflict on ${botKey}:${chatId}: explicit project ${owner} overlaps wildcard of project ${[...wildcardOwners].filter(item => item !== owner).join(', ')}`)
          } else {
            this.chatToProject.set(`${botKey}:${chatId}`, owner!)
          }
        }
      }
      if (wildcardOwners.size === 1) this.chatToProject.set(`${botKey}:*`, [...wildcardOwners][0]!)
      const dmOwners = new Set(this.aliveOwners(this.dms.get(botKey)))
      if (dmOwners.size > 0) {
        const fallback = this.defaults[botKey]
        if (fallback !== undefined && !dmOwners.has(fallback)) {
          this.addConflict(botKey, `Feishu direct-message conflict on bot ${botKey}: default project ${fallback} does not enable direct messages`)
        } else if (dmOwners.size > 1 && fallback === undefined) {
          this.addConflict(botKey, `Feishu direct-message conflict on bot ${botKey}: multiple projects (${[...dmOwners].join(', ')}) enable direct messages without a default project`)
        }
      }
    }
  }
}
