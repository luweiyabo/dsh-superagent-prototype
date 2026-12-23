/** Main plugin entry: mounts the shared HostRuntime and provides its restart callback for host-level changes. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { HostRuntime } from './app/host.ts'
import { registerHostHttp } from './app/host-http.ts'
import { hideInternalPresets, type PresetRegistryLike } from './app/presets.ts'
import { Config, machineOf, type DeploymentConfig } from './deployment.ts'

export const name = 'dsh-superagent'
export const inject = ['agents', 'sessionController', 'sessionPersistence', 'workspaceRegistry', 'permissionPresets', 'tools', 'systemPrompt', 'skills', 'webServer', 'llm', 'subprocess', 'modelController']
export { Config }
export async function apply(ctx: Context, config: DeploymentConfig): Promise<void> {
  const machine = machineOf(config)
  // The management panel provides its own settings UI, so disable DSH's auto-generated settings page.
  ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  // Hide the two internal presets from user-facing preset lists while keeping programmatic creation and restore working.
  ctx.inject(['agentPresets'], child => {
    const childGet = (child as { get?: (name: string) => unknown }).get
    const registry = typeof childGet === 'function' ? childGet.call(child, 'agentPresets') as PresetRegistryLike | undefined : undefined
    if (registry && typeof registry.list === 'function') child.effect(() => hideInternalPresets(registry))
  })
  // Volatile limits update in place without a restart; account changes restart dsh-superagent. DSH's settings service stops
  // serving this entry while dsh-superagent restarts and rereads it only on a configuration write, so trigger `describe()`
  // after restart to keep open configuration forms editable without a page reload.
  // TODO: drop the read once DSH's settings service rereads an entry whose plugin becomes active again.
  const restart = (): void => {
    ctx.fiber.restart().then(() => { ctx.get('settings')?.describe() }).catch((error: unknown) => { ctx.logger.error('dsh-superagent restart failed: %s', String(error)) })
  }
  const host = new HostRuntime(ctx, machine, restart)
  ctx.effect(() => {
    const disposeHttp = registerHostHttp(ctx, host)
    return async () => { disposeHttp(); await host.stop() }
  })
  await host.ready
  ctx.logger.info(host.configured() ? 'dsh-superagent ready; the Superagent sidebar entry opens the management panel' : `dsh-superagent is waiting for setup: ${host.setupProblem?.detail ?? ''}`)
}
export type { Deployment, DeploymentConfig } from './deployment.ts'
export * from './core/index.ts'
