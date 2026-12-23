/** Project operator identity and DSH Source policy allowlist synchronization. */
import { OperatorIdSchema, type Settings } from '../policy.ts'

/** Default project operator identity before an operator is configured. */
export const DEFAULT_OPERATOR_ID = 'local-operator'

/** Returns the project's explicit operator identity used for DSH-originated Triggers. */
export function projectOperatorId(settings: Settings): string {
  return settings.operatorId
}

/**
 * Returns settings whose `policy.sources.dsh.allowed` contains `operatorId` once, replacing an entry for that
 * operator while preserving other allowed entries, other Sources, admission rules, and other policy parts.
 */
export function withDshOperator(settings: Settings, operatorId: string): Settings {
  const id = OperatorIdSchema.parse(operatorId)
  const existing = settings.policy.sources.dsh ?? { allowed: [], admission: {} }
  const seen = new Set<string>([id])
  const others = existing.allowed.filter(entry => {
    if (seen.has(entry.id)) return false
    seen.add(entry.id)
    return true
  })
  const allowed = [{ id }, ...others]
  return {
    ...settings,
    policy: {
      ...settings.policy,
      sources: {
        ...settings.policy.sources,
        dsh: { ...existing, allowed },
      },
    },
  }
}
