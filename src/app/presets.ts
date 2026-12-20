/** Hides dsh-superagent's internal agent presets from user-facing preset lists while keeping programmatic creation working. */
import { ROUTER_PRESET, WORKER_PRESET } from './sessions.ts'

/** The presets reserved for dsh-superagent's main Session and Executor Sessions. */
export const INTERNAL_PRESETS: readonly string[] = [ROUTER_PRESET, WORKER_PRESET]

/** Minimal view of the DSH agent preset registry that this module decorates. */
export interface PresetRegistryLike {
  list(): Promise<{ id: string }[]>
}

export interface HideInternalPresetsOptions {
  /** Presets to hide; defaults to the two internal presets of this bundle. */
  hidden?: readonly string[]
  /** Explicitly show internal presets (`--show-internal-presets` equivalents); defaults to `DSH_SUPERAGENT_SHOW_INTERNAL_PRESETS=1`. */
  show?: boolean
  /** Environment map used for the show flag; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>
}

/**
 * Wrap `registry.list()` so user-facing listings omit internal presets while `resolve`/`mount` by id still find them.
 * Returns a disposer that restores the original registry method.
 */
export function hideInternalPresets(registry: PresetRegistryLike, options: HideInternalPresetsOptions = {}): () => void {
  const env = options.env ?? process.env
  if (options.show ?? env.DSH_SUPERAGENT_SHOW_INTERNAL_PRESETS === '1') return () => {}
  const hidden = new Set(options.hidden ?? INTERNAL_PRESETS)
  const own = Object.hasOwn(registry, 'list')
  const previous = registry.list
  const descriptor = Object.getOwnPropertyDescriptor(registry, 'list')
  const filtered = async function (this: PresetRegistryLike): Promise<{ id: string }[]> {
    const rows = await previous.call(this)
    return rows.filter(row => !hidden.has(row.id))
  }
  registry.list = filtered
  let restored = false
  return () => {
    if (restored) return
    restored = true
    if (own) registry.list = previous
    else if (descriptor) Object.defineProperty(registry, 'list', descriptor)
    else delete (registry as { list?: unknown }).list
  }
}
