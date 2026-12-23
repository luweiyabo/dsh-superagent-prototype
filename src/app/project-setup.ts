/**
 * Per-project setup capabilities and the one-time host environment installer.
 * Project setup resolves optional GitHub and Feishu capabilities through explicit absolute CLI paths and the supplied
 * probe without mutating `process.env`; host setup writes the shared dispatcher and applies/restores global variables once.
 */
import { dirname } from 'node:path'
import { resolveFeishuCapability, resolveGithubCapability, type FeishuBot, type Machine, type Probe } from '../deployment.ts'
import { agentVariables, applyEnvironment, withoutDirectory, workerBin } from '../infra/environment.ts'
import type { Settings, SettingsBlock } from '../policy.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { writeHostDispatcher, type HostDispatcherPaths } from './project-env.ts'
import type { ProjectRecord } from './projects.ts'

/** Capabilities resolved independently for one project; failed checks also appear in `problems`. */
export interface ProjectCapabilities {
  github?: { cli: string; login: string; noreply: string; repository?: string }
  feishu?: FeishuBot
  problems: SetupProblem[]
}

/** Result of resolving one project's setup: `configured` is false only for a blocking GitHub problem. */
export interface ProjectSetupResult {
  configured: boolean
  capabilities: ProjectCapabilities
  problem?: SetupProblem
  feishuProblem?: SetupProblem
}

/** Options for resolving one project's capabilities and validating cell account changes. */
export interface ProjectSetupOptions {
  hostStateDir: string
  project: ProjectRecord
  probe: Probe
  /** Authoritative repository from the host registry; overrides `project.repository` and ignores Source config `repository`. */
  repository?: string
  /** Called after a successful account check so the cell reloads instead of restarting the plugin. */
  reloadCell?: () => void
}

/**
 * Resolves one project's optional GitHub and Feishu capabilities without touching global process state, and validates
 * changed Source account blocks before notifying the cell to reload.
 */
export class ProjectSetup {
  private readonly hostStateDir: string
  private readonly repository?: string
  private readonly probe: Probe
  private readonly reloadCell?: () => void

  constructor(options: ProjectSetupOptions) {
    if (!options || typeof options.hostStateDir !== 'string' || !options.hostStateDir.trim()) throw new Error('hostStateDir is required')
    this.hostStateDir = options.hostStateDir
    this.repository = options.repository ?? options.project.repository
    this.probe = options.probe
    this.reloadCell = options.reloadCell
  }

  /** Resolve GitHub and Feishu independently, recording capability failures as setup problems without throwing. */
  async run(settings: Settings): Promise<ProjectSetupResult> {
    const github = await this.resolveGithub(settings)
    const feishu = await this.resolveFeishu(settings)
    const problems: SetupProblem[] = []
    if (github.problem) problems.push(github.problem)
    if (feishu.problem) problems.push(feishu.problem)
    const capabilities: ProjectCapabilities = { problems }
    if (github.capability) capabilities.github = github.capability
    if (feishu.capability) capabilities.feishu = feishu.capability
    return {
      configured: github.problem === undefined,
      capabilities,
      ...(github.problem ? { problem: github.problem } : {}),
      ...(feishu.problem ? { feishuProblem: feishu.problem } : {}),
    }
  }

  /** Validate only the changed Source capability and invoke `reloadCell` when provided instead of restarting the plugin. */
  async checkAccounts(block: SettingsBlock, settings: Settings): Promise<void> {
    if (block === 'source:github') await this.validateGithub(settings)
    else if (block === 'source:feishu') await this.validateFeishu(settings)
    else return
    this.reloadCell?.()
  }

  /** Resolve the optional Feishu bot capability for settings that may not have run through setup yet. */
  async resolveFeishuBot(settings: Settings): Promise<FeishuBot | undefined> {
    return (await this.resolveFeishu(settings)).capability
  }

  /** PATH searched for the project's own CLIs, with the host worker shim directory removed. */
  private probePath(): string {
    return withoutDirectory(process.env.PATH ?? '', workerBin(this.hostStateDir))
  }

  private githubCli(settings: Settings): { entry: Settings['sources'][string] | undefined; cli: string } {
    const entry = settings.sources.github
    const value = entry?.config.cli
    return { entry, cli: typeof value === 'string' ? value.trim() : '' }
  }

  private async resolveGithub(settings: Settings): Promise<{ capability?: ProjectCapabilities['github']; problem?: SetupProblem }> {
    const { entry, cli } = this.githubCli(settings)
    if (!entry || entry.enabled === false) return {}
    try {
      const resolved = await resolveGithubCapability({
        repository: this.repository, cli, probe: this.probe, path: this.probePath(), exclude: workerBin(this.hostStateDir),
      })
      return { capability: { cli: resolved.cli, login: resolved.login, noreply: resolved.noreply, repository: resolved.repository } }
    } catch (error) {
      return { problem: problemOf(error) }
    }
  }

  private async resolveFeishu(settings: Settings): Promise<{ capability?: FeishuBot; problem?: SetupProblem }> {
    const entry = settings.sources.feishu
    if (!entry || entry.enabled === false) return {}
    const value = entry.config.cli
    const cli = typeof value === 'string' ? value.trim() : ''
    if (!cli) return {}
    try {
      const capability = await resolveFeishuCapability({
        cli, probe: this.probe, path: this.probePath(), exclude: workerBin(this.hostStateDir),
      })
      return capability ? { capability } : {}
    } catch (error) {
      return { problem: problemOf(error) }
    }
  }

  private async validateGithub(settings: Settings): Promise<void> {
    const { entry, cli } = this.githubCli(settings)
    if (!entry || entry.enabled === false) return
    try {
      await resolveGithubCapability({
        repository: this.repository, cli, probe: this.probe, path: this.probePath(), exclude: workerBin(this.hostStateDir),
      })
    } catch (error) {
      if (error instanceof SetupError && error.place !== 'github') return
      throw error
    }
  }

  private async validateFeishu(settings: Settings): Promise<void> {
    const entry = settings.sources.feishu
    if (!entry || entry.enabled === false) return
    const value = entry.config.cli
    const cli = typeof value === 'string' ? value.trim() : ''
    if (!cli) return
    try {
      await resolveFeishuCapability({ cli, probe: this.probe, path: this.probePath(), exclude: workerBin(this.hostStateDir) })
    } catch (error) {
      if (error instanceof SetupError && error.place !== 'feishu') return
      throw error
    }
  }
}

function problemOf(error: unknown): SetupProblem {
  if (error instanceof SetupError) return error.problem
  return new SetupError('environmentFailed', { output: error instanceof Error ? error.message : String(error) }).problem
}

/**
 * Write the host-wide dispatcher and gitconfig once, then apply the host agent environment (host worker-bin prepended
 * to PATH, global git config and safety variables) and return a callback that restores the previous environment exactly.
 */
export async function installHostEnvironment(options: { hostStateDir: string; machine: Machine }):
Promise<{ restore: () => void; paths: HostDispatcherPaths }> {
  const paths = await writeHostDispatcher({ hostStateDir: options.hostStateDir })
  // Anchor the environment at the canonical host state directory beside the dispatcher's gitconfig.
  const hostStateDir = dirname(paths.gitConfigPath)
  let probePath = withoutDirectory(process.env.PATH ?? '', paths.workerBinDir)
  if (options.machine?.stateDir) probePath = withoutDirectory(probePath, workerBin(options.machine.stateDir))
  const restore = applyEnvironment(agentVariables(hostStateDir), hostStateDir, probePath)
  return { restore, paths }
}
