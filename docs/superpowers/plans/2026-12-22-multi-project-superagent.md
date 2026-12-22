# Multi-Project Superagent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn dsh-superagent from one active Workspace with restart-switch into a single-DSH-profile host running multiple isolated project Cells in parallel, with one shared authoritative state per project across DSH chat, GitHub, Feishu, and future entries.

**Architecture:** Shared host control plane (project registry, host config, worker scheduler, DSH/session bridge, source ingress, HTTP/panel) owns project Cells. Each Cell keeps its own SQLite, Engine, Policy/Prompts, logical main Session/checkpoint, and worker execution context; all entries submit idempotent project-scoped commands to the Cell. DSH project chat is a visible frontend; the primary brain can hibernate or fall back to a headless Router Session and hand back from checkpoint.

**Tech Stack:** TypeScript, Node 24, Cordis/DSH `0.3.0-rc.4`, `node:sqlite`, zod, vitest, React panel client.

**Spec:** `docs/superpowers/specs/2026-12-22-multi-project-superagent-design.md`

## Global Constraints

- Deployment remains a dedicated Superagent DSH profile/process; do not promise coexistence with non-Superagent sessions in one profile.
- Do not add npm dependencies; use existing zod, node:sqlite, proper-lockfile, React, vitest.
- Keep existing 15 BACKLOG capabilities working per project; `pnpm check` must pass at every task boundary.
- Project state lives at `<hostStateDir>/projects/<projectId>/`; never inside user repositories. Host root remains `<hostStateDir>`.
- Host registry is authoritative for project identity, rootPath, repository binding, status, maxWorkers, weight; host config owns globalMaxWorkers; project DB owns project domain settings. GitHub Source repository is read-only from registry.
- All DSH-managed Session IDs entering the global catalog must be project-namespaced; legacy single-project IDs (`orchestrator-*`, `worker-<ticketId>`) remain compatible for the legacy/default project.
- No per-project mutation of global `process.env`; host shims/gitconfig are installed once and dispatch by canonical cwd; unknown/ambiguous cwd fails closed.
- New project/API files are 0600/0700 where secrets or state are written; HTTP remains loopback + same-origin + `x-orchestrator-request: 1`.
- Do not edit DSH storage files directly; use DSH APIs. Legacy migration backs up before moving anything.
- WeChat remains a future SourceKind; do not implement a WeChat client in this plan.

## Review Focus

- Two projects with the same GitHub issue number or same ticket ID must not collide in DSH Session catalog/decorations (tested in Task 7).
- Feishu same bot/chat or direct-message binding across two projects must reject ambiguity and never leak an event to the wrong project (tested in Task 8).
- A worker that `cd`s outside its project/execution root and calls `gh`, `lark-cli`, or `git` must fail closed rather than use another project's CLI or operator credentials (tested in Task 3).
- Legacy migration rerun/partial state or existing absolute `work/` ticket directories must not lose data or break in-flight ticket paths (tested in Task 4).
- Archiving/deleting the visible primary DSH Session while triggers are pending must hand over to the headless fallback and later restore/handover from checkpoint without duplicate decisions (tested in Task 10).

---

### Task 1: Project registry and host config

**Files:**
- Create: `src/app/projects.ts`
- Create: `src/app/host-config.ts`
- Test: `tests/projects.spec.ts`
- Test: `tests/host-config.spec.ts`

**Interfaces:**
- Consumes: none (pure host state; no Runtime import).
- Produces:
```ts
export type ProjectStatus = 'active' | 'paused' | 'archived'
export interface ProjectRecord {
  id: string; name: string; rootPath?: string; repository?: string; status: ProjectStatus
  maxWorkers?: number; weight?: number; createdAt: string; updatedAt: string
  archivedAt?: string; metadata?: Record<string, unknown>
}
export interface ProjectCreateInput {
  name: string; rootPath: string; id?: string; repository?: string
  maxWorkers?: number; weight?: number; metadata?: Record<string, unknown>
}
export interface ProjectPatch {
  name?: string; rootPath?: string; repository?: string
  maxWorkers?: number; weight?: number; metadata?: Record<string, unknown>
}
export class ProjectRegistry {
  constructor(options: { stateDir: string; now?: () => string })
  list(): ProjectRecord[]
  get(id: string): ProjectRecord | undefined
  create(input: ProjectCreateInput): ProjectRecord
  adopt(record: ProjectRecord): ProjectRecord
  update(id: string, patch: ProjectPatch): ProjectRecord
  action(id: string, action: 'pause' | 'resume' | 'archive' | 'restore'): ProjectRecord
  remove(id: string): ProjectRecord
  stateDirOf(id: string): string
  matchRoot(cwd: string): ProjectRecord | undefined
  findByRepository(repository: string): ProjectRecord | undefined
}
export interface HostConfig {
  version: 1; globalMaxWorkers?: number
  budgetPeriod?: 'day' | 'task' | 'workspace'; softLimit?: boolean
}
export class HostConfigStore {
  constructor(options: { stateDir: string; now?: () => string })
  get(): HostConfig
  update(patch: Partial<Omit<HostConfig, 'version'>>): HostConfig
}
```
- `ProjectRegistry` persists `<stateDir>/projects.json` `{ version: 1, projects: ProjectRecord[] }` atomically with 0600; project dirs `<stateDir>/projects/<id>` are 0700. `rootPath` canonicalized with `realpathSync` when present. Non-archived projects must have unique `rootPath` and unique `repository`; archive releases bindings; restore checks conflicts and returns `paused`; remove only allows paused/archived and keeps files. `matchRoot` uses longest canonical prefix among non-archived projects with `rootPath`.
- `HostConfigStore` persists `<stateDir>/host-config.json` atomically with 0600; validates positive integer `globalMaxWorkers`.

- [ ] **Step 1: Write failing registry tests**

```ts
// tests/projects.spec.ts
const root = mkdtempSync(join(tmpdir(), 'dsh-projects-'))
const whale = join(root, 'proj', 'whale-pet'); mkdirSync(whale, { recursive: true })
const reg = new ProjectRegistry({ stateDir: join(root, 'host'), now: () => NOW })
const p = reg.create({ name: 'Whale Pet', rootPath: whale, repository: 'acme/whale' })
expect(p).toMatchObject({ id: 'whale-pet', status: 'active', rootPath: realpathSync(whale), repository: 'acme/whale' })
expect(reg.stateDirOf(p.id)).toBe(join(resolve(root, 'host'), 'projects', 'whale-pet'))
expect(() => reg.create({ name: 'Dup', rootPath: whale })).toThrow('rootPath')
expect(() => reg.create({ name: 'Dup repo', rootPath: join(root, 'other'), repository: 'acme/whale' })).toThrow('repository')
expect(reg.action(p.id, 'archive')).toMatchObject({ status: 'archived' })
expect(reg.create({ name: 'Other', rootPath: join(root, 'other'), repository: 'acme/whale' }).repository).toBe('acme/whale')
expect(() => reg.action(p.id, 'restore')).toThrow('conflict')
expect(statSync(join(resolve(root, 'host'), 'projects.json')).mode & 0o777).toBe(0o600)
expect(reg.matchRoot(join(whale, 'src', 'x.ts'))?.id).toBe('whale-pet')
```

Also test `adopt`/reopen persistence, invalid IDs, `maxWorkers`/`weight`, and remove-only-paused/archived. In `tests/host-config.spec.ts` assert default `{ version: 1 }`, `update({ globalMaxWorkers: 2 })`, rejection of `0`, and 0600 file.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm exec vitest run tests/projects.spec.ts tests/host-config.spec.ts`
Expected: FAIL because `src/app/projects.ts` / `src/app/host-config.ts` do not exist.

- [ ] **Step 3: Implement `ProjectRegistry` and `HostConfigStore`**

Follow the interfaces above. Use existing atomic temp-file + rename pattern from `src/app/workspaces.ts`; validate IDs `/^[a-z0-9][a-z0-9-]*$/`, names non-empty, `maxWorkers`/`weight` positive integers, repository `owner/name`. `create` requires an existing directory for `rootPath`; `adopt` is only for migration and validates the same invariants without requiring `rootPath`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm exec vitest run tests/projects.spec.ts tests/host-config.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/projects.ts src/app/host-config.ts tests/projects.spec.ts tests/host-config.spec.ts
git commit -m "feat: add project registry and host config"
```

---

### Task 2: Shared worker scheduler

**Files:**
- Create: `src/app/worker-scheduler.ts`
- Test: `tests/worker-scheduler.spec.ts`

**Interfaces:**
- Consumes: none.
- Produces:
```ts
export interface SlotLease { release(): void }
export interface WorkerSchedulerOptions {
  globalMaxWorkers: () => number
  projectLimit: (projectId: string) => number | undefined
  projectWeight?: (projectId: string) => number | undefined
}
export class WorkerScheduler {
  constructor(options: WorkerSchedulerOptions)
  tryAcquire(projectId: string): SlotLease | undefined
  acquire(projectId: string, signal?: AbortSignal): Promise<SlotLease>
  active(projectId?: string): number
  queued(projectId?: string): number
}
```

- [ ] **Step 1: Write failing scheduler tests**

```ts
// tests/worker-scheduler.spec.ts
const limits = { global: 2, a: 1, b: 1 }
const s = new WorkerScheduler({ globalMaxWorkers: () => limits.global,
  projectLimit: id => limits[id as 'a' | 'b'], projectWeight: () => 1 })
const a1 = s.tryAcquire('a')!
const b1 = s.tryAcquire('b')!
expect(s.active()).toBe(2)
expect(s.tryAcquire('a')).toBeUndefined()
const pending = s.acquire('a')
expect(s.queued('a')).toBe(1)
a1.release()
await expect(pending).resolves.toMatchObject({ release: expect.any(Function) })
const ac = new AbortController(); ac.abort()
await expect(s.acquire('a', ac.signal)).rejects.toThrow('aborted')
```

Add tests: releasing twice is idempotent; raising `globalMaxWorkers` lets a queued waiter proceed; flooding project A's queue does not starve B when both have queued waiters.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/worker-scheduler.spec.ts`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement `WorkerScheduler`**

Maintain active counts per project, a waiter queue, and round-robin/weighted project order. Capacity is `min(globalMaxWorkers(), projectLimit(project) ?? Infinity)`. `tryAcquire` takes a free slot synchronously; `acquire` queues and pumps when a lease is released or limits change; abort removes the waiter and rejects with `AbortError`. Each returned lease releases at most once.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/worker-scheduler.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/worker-scheduler.ts tests/worker-scheduler.spec.ts
git commit -m "feat: add shared worker scheduler"
```

---

### Task 3: Project execution environment and host dispatcher

**Files:**
- Create: `src/app/project-env.ts`
- Modify: `src/infra/environment.ts` (reuse `workerBin`/`workerGitConfig` helpers; do not add per-project global env application)
- Test: `tests/project-env.spec.ts`

**Interfaces:**
- Consumes: `ProjectRecord` shape from Task 1.
- Produces:
```ts
export interface ProjectEnvironment {
  projectId: string; rootPath?: string; executionRoot: string
  githubCli?: string; githubLogin?: string; feishuCli?: string
  blockedCommands: string[]; gitConfigPath: string; workerBinDir: string
}
export interface HostDispatcherPaths { workerBinDir: string; gitConfigPath: string }
export class ProjectEnvironmentStore {
  constructor(options: { hostStateDir: string })
  write(environment: ProjectEnvironment): Promise<void>
  remove(projectId: string): Promise<void>
  resolveByCwd(cwd: string): ProjectEnvironment | undefined
  list(): ProjectEnvironment[]
}
export async function writeHostDispatcher(options: { hostStateDir: string; blockedCommands?: readonly string[] }): Promise<HostDispatcherPaths>
```
- `ProjectEnvironmentStore.write` writes `<hostStateDir>/projects/<id>/env.json` (0600), a per-project gitconfig fragment, and updates a dispatch index used by host shims; `resolveByCwd` uses canonical path longest-prefix match (rootPath or executionRoot) and returns undefined on unknown/ambiguous cwd. `writeHostDispatcher` writes `<hostStateDir>/worker-bin/gh`, `lark-cli`, `dispatch.mjs`, blocked-command shims and `<hostStateDir>/worker-gitconfig` with `includeIf "gitdir:<root>/"` entries for each project; the shims route by cwd and exit non-zero when no project matches.

- [ ] **Step 1: Write failing dispatcher tests**

```ts
// tests/project-env.spec.ts
const host = mkdtempSync(join(tmpdir(), 'dsh-env-'))
const projA = join(host, 'proj-a'), projB = join(host, 'proj-b')
mkdirSync(projA); mkdirSync(projB)
const cliA = join(host, 'gh-a'); writeFileSync(cliA, '#!/bin/sh\necho A "$@"\n', { mode: 0o755 })
const cliB = join(host, 'gh-b'); writeFileSync(cliB, '#!/bin/sh\necho B "$@"\n', { mode: 0o755 })
const store = new ProjectEnvironmentStore({ hostStateDir: host })
await store.write({ projectId: 'a', rootPath: projA, executionRoot: join(host, 'projects/a/work'),
  githubCli: cliA, githubLogin: 'a-bot', blockedCommands: ['rm'], gitConfigPath: join(host, 'projects/a/gitconfig'),
  workerBinDir: join(host, 'projects/a/worker-bin') })
await store.write({ projectId: 'b', rootPath: projB, executionRoot: join(host, 'projects/b/work'),
  githubCli: cliB, githubLogin: 'b-bot', blockedCommands: [], gitConfigPath: join(host, 'projects/b/gitconfig'),
  workerBinDir: join(host, 'projects/b/worker-bin') })
const paths = await writeHostDispatcher({ hostStateDir: host, blockedCommands: ['rm'] })
expect(execFileSync(join(paths.workerBinDir, 'gh'), ['api', 'user'], { cwd: projA, encoding: 'utf8' })).toContain('A api user')
expect(execFileSync(join(paths.workerBinDir, 'gh'), ['api', 'user'], { cwd: projB, encoding: 'utf8' })).toContain('B api user')
expect(() => execFileSync(join(paths.workerBinDir, 'gh'), ['api', 'user'], { cwd: tmpdir(), encoding: 'utf8' })).toThrow()
expect(() => execFileSync(join(paths.workerBinDir, 'rm'), ['x'], { cwd: projA, encoding: 'utf8', stdio: 'pipe' })).toThrow()
```

Also assert `writeHostDispatcher` fails on blocked command execution and generated gitconfig contains `includeIf "gitdir:<canonical root>/"` with per-project helper; run `git -C <projA> init` and `git -C <projA> config --file <paths.gitConfigPath> --includes --get credential.https://github.com.helper` contains `cliA`.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/project-env.spec.ts`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement environment store and dispatcher**

Use Node `fs` writes with atomic rename and executable modes. The generated `dispatch.mjs` resolves `process.cwd()` against `<hostStateDir>/dispatch-index.json`, reads the project's `env.json`, and `execFileSync`s the matching CLI with args (no shell interpolation). Unknown or overlapping cwd exits 1 with a clear stderr message. Host gitconfig includes base `[user] useConfigOnly = true` and per-project `includeIf` sections; per-project fragments contain the credential helper, URL rewrite, and LFS filters. Keep `src/infra/environment.ts` exports for legacy tests; do not call `applyEnvironment` per project.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/project-env.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/project-env.ts src/infra/environment.ts tests/project-env.spec.ts
git commit -m "feat: add per-project environment dispatcher"
```

---

### Task 4: Legacy state migration

**Files:**
- Create: `src/app/project-migration.ts`
- Test: `tests/project-migration.spec.ts`

**Interfaces:**
- Consumes: `ProjectRegistry`, `HostConfigStore` from Task 1; `Store` from `src/app/store.ts`; `KV` constants.
- Produces:
```ts
export interface ProjectMigrationReport {
  migrated: boolean; projects: string[]; warnings: string[]; backupDir?: string
}
export async function migrateLegacyProjects(options: { stateDir: string; now?: () => string }): Promise<ProjectMigrationReport>
```

- [ ] **Step 1: Write failing migration test**

```ts
// tests/project-migration.spec.ts
const state = mkdtempSync(join(tmpdir(), 'dsh-migrate-'))
mkdirSync(join(state, 'work', 'ticket-1'), { recursive: true })
const store = new Store(join(state, 'orchestrator.sqlite'))
store.saveSettings(SettingsSchema.parse({ ...store.settings(),
  sources: { github: { enabled: true, config: { repository: 'acme/widgets', cli: '/bin/false' } },
    'chat-intake': { enabled: true, config: { operatorId: 'alice' } } },
  executor: { ...store.settings().executor, maxWorkers: 4 } }))
store.set('metrics:quota', { globalMaxWorkers: 2, workspaceQuotas: { default: { maxWorkers: 3 } } })
store.close()
writeFileSync(join(state, 'workspaces.json'), JSON.stringify({ version: 1, activeId: 'default', workspaces: [
  { id: 'default', name: 'Default', status: 'active', stateDir: state, createdAt: NOW, updatedAt: NOW },
  { id: 'alpha', name: 'Alpha', status: 'paused', stateDir: join(state, 'workspaces', 'alpha'), createdAt: NOW, updatedAt: NOW } ] }))
mkdirSync(join(state, 'workspaces', 'alpha'), { recursive: true })
const report = await migrateLegacyProjects({ stateDir: state, now: () => NOW })
expect(report).toMatchObject({ migrated: true, projects: expect.arrayContaining(['default', 'alpha']) })
expect(report.backupDir).toBeTruthy()
const reg = new ProjectRegistry({ stateDir: state })
expect(reg.get('default')).toMatchObject({ repository: 'acme/widgets', maxWorkers: 3 })
expect(new HostConfigStore({ stateDir: state }).get().globalMaxWorkers).toBe(2)
expect(existsSync(join(state, 'projects', 'default', 'orchestrator.sqlite'))).toBe(true)
expect(existsSync(join(state, 'orchestrator.sqlite'))).toBe(false)
const migrated = new Store(join(state, 'projects', 'default', 'orchestrator.sqlite'))
expect(migrated.settings().policy.sources.dsh?.allowed).toEqual([{ id: 'alice' }])
expect(migrated.settings().executor.directory).toBe(join(state, 'work'))
migrated.close()
expect((await migrateLegacyProjects({ stateDir: state, now: () => NOW })).migrated).toBe(false)
```

Also test fresh empty state returns `{ migrated: false, projects: [] }` without creating registry.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/project-migration.spec.ts`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement migration**

Before moving, copy legacy `orchestrator.sqlite`, `workspaces.json`, `worker-bin/`, `worker-gitconfig` to `<stateDir>/backups/legacy-<timestamp>/` and report it. Open legacy Store, read settings and `metrics:quota`; derive operatorId from `sources['chat-intake'].config.operatorId` or `local-operator`; write `policy.sources.dsh.allowed` including operatorId; if `executor.directory` is empty set it to `<stateDir>/work` so ticket absolute paths remain valid. Build ProjectRegistry records: default project `id: 'default'`, `rootPath: undefined`, repository/maxWorkers from old settings; extra workspaces from `workspaces.json` with `rootPath: undefined`, preserving status/maxWorkers; write `host-config.json` globalMaxWorkers. Move DB/WAL/SHM and worker files to `<stateDir>/projects/<id>/`; move extra workspace dirs from `workspaces/<id>` to `projects/<id>`; keep `work/` at its existing path. Write project env files via `ProjectEnvironmentStore` when env data is available. Make migration idempotent by checking `projects.json`.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/project-migration.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/project-migration.ts tests/project-migration.spec.ts
git commit -m "feat: migrate legacy single-project state to projects"
```

---

### Task 5: DSH SourceKind and operator identity

**Files:**
- Create: `src/app/operator.ts`
- Create: `src/sources/dsh.ts`
- Test: `tests/dsh-source.spec.ts`

**Interfaces:**
- Consumes: `Settings` from `src/policy.ts`, `Trigger`/`OutboundMessage` from `src/core/index.ts`, `SourceKind` from `src/sources/kind.ts`.
- Produces:
```ts
// src/app/operator.ts
export const DEFAULT_OPERATOR_ID = 'local-operator'
export function projectOperatorId(settings: Settings): string
export function withDshOperator(settings: Settings, operatorId: string): Settings
// src/sources/dsh.ts
export const SOURCE = 'dsh'
export const DshConfigSchema: z.ZodType<Record<string, never>>
export interface DshTriggerInput { projectId: string; sessionId: string; messageId: string; text: string; operatorId: string; at?: string }
export function dshTrigger(input: DshTriggerInput): Trigger
export function createDshKind(options: { deliver: (sessionId: string, message: OutboundMessage) => Promise<'sent' | 'gone'> }): SourceKind<Record<string, never>>
```
- `projectOperatorId` reads `settings.sources['chat-intake'].config.operatorId` or `DEFAULT_OPERATOR_ID`. `withDshOperator` returns settings with `policy.sources.dsh.allowed` containing the operator (preserving other sources). `dshTrigger` uses deterministic ID `key('dsh', projectId, sessionId, messageId)`, `source: 'dsh'`, `human: true`, `addressed: 'direct'`, `actor: { source: 'dsh', id: operatorId }`, `thread` `{ source:'dsh', id: sessionId }`, `channel: { source:'dsh', thread: \`dsh:${sessionId}\`, address: { sessionId } }`, `meta: { messageId }`. The kind has policy schema `{ allowed: AllowedSchema[] }`, fields, explicit text, scope `{ listened:true, observed:false }`, channel `send` calls `deliver(message.channel.address.sessionId, message)`.

- [ ] **Step 1: Write failing tests**

```ts
// tests/dsh-source.spec.ts
const settings = SettingsSchema.parse({ sources: { 'chat-intake': { enabled: true, config: { operatorId: 'alice' } } } })
expect(projectOperatorId(settings)).toBe('alice')
expect(projectOperatorId(SettingsSchema.parse({}))).toBe('local-operator')
expect(withDshOperator(settings, 'alice').policy.sources.dsh?.allowed).toEqual([{ id: 'alice' }])
const t = dshTrigger({ projectId: 'p1', sessionId: 's1', messageId: 'm1', text: 'fix bug', operatorId: 'alice', at: NOW })
expect(t).toMatchObject({ source: 'dsh', human: true, addressed: 'direct', actor: { source: 'dsh', id: 'alice' },
  thread: { source: 'dsh', id: 's1' }, channel: { source: 'dsh', thread: 'dsh:s1', address: { sessionId: 's1' } } })
expect(t.id).toBe(dshTrigger({ projectId: 'p1', sessionId: 's1', messageId: 'm1', text: 'changed', operatorId: 'alice', at: NOW }).id)
const deliver = vi.fn(async () => 'sent' as const)
const kind = createDshKind({ deliver })
expect(kind.policy?.schema.parse({ allowed: [{ id: 'alice' }] })).toMatchObject({ allowed: [{ id: 'alice' }] })
expect(await kind.channel!.send({} as never, { id: 'o1', channel: t.channel!, text: 'done', kind: 'reply' })).toBe('sent')
expect(deliver).toHaveBeenCalledWith('s1', expect.objectContaining({ id: 'o1' }))
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/dsh-source.spec.ts`
Expected: FAIL (modules missing).

- [ ] **Step 3: Implement operator helpers and DSH SourceKind**

Follow the interfaces; use `key`, `AllowedSchema`, and existing `SourceKind` patterns (`src/sources/chat-intake.ts`). Do not add config fields; the Cell supplies the operator identity.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/dsh-source.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/operator.ts src/sources/dsh.ts tests/dsh-source.spec.ts
git commit -m "feat: add DSH source kind and operator identity"
```

---

### Task 6: Extract ProjectCell and add HostRuntime

**Files:**
- Modify: `src/app/runtime.ts` (cell options; remove hard-coded Service registration from the cell path)
- Create: `src/app/host.ts`
- Modify: `src/index.ts`
- Test: `tests/multi-project-runtime.spec.ts`
- Modify: `tests/index.spec.ts` (mock HostRuntime instead of Runtime)

**Interfaces:**
- Consumes: `ProjectRegistry`, `HostConfigStore`, `WorkerScheduler`, `migrateLegacyProjects`, `ProjectEnvironmentStore`.
- Produces:
```ts
// src/app/runtime.ts
export interface ProjectCellOptions {
  project: ProjectRecord; hostStateDir: string; registerHttp?: boolean
  host?: { hostStateDir: string; scheduler?: WorkerScheduler; ensureProjectEnvironment?: (p: ProjectRecord) => Promise<void> }
}
export class Runtime implements SourceHost {
  readonly project: ProjectRecord
  constructor(ctx: Context, inputMachine: Machine, restart: () => void, options?: ProjectCellOptions)
  // existing public members stay: store, engine, executor, sessions, sources, setup, prompts, settings, outbox, assessor, passes, ...
  // existing methods stay: ready, stop, receive, idle, pump, sendReplies, contextSnapshotInput, checkpointContext, rolloverMasterSession, ...
}
// src/app/host.ts
export class HostRuntime extends Service implements SourceHost {
  readonly registry: ProjectRegistry
  readonly hostConfig: HostConfigStore
  readonly scheduler: WorkerScheduler
  readonly cells: Map<string, Runtime>
  readonly ready: Promise<void>
  constructor(ctx: Context, machine: Machine, restart: () => void)
  configured(): boolean
  cell(projectId: string): Runtime | undefined
  ensureCell(projectId: string): Promise<Runtime>
  unloadCell(projectId: string): Promise<void>
  projectAction(projectId: string, action: 'pause' | 'resume' | 'archive' | 'restore'): Promise<ProjectRecord>
  stop(): Promise<void>
  // temporary legacy SourceHost facade for source plugins; Task 8 replaces it with shared kind/context routing
  readonly sources: SourceRegistry
  context(kind: { kind: string; health: readonly string[] }): SourceContext
}
```
- Legacy constructor `new Runtime(ctx, machine, restart)` keeps existing behavior: project `{ id: 'default', name: 'Default', status: 'active' }`, stateDir = `machine.stateDir`, HTTP registered, all existing tests/fixture unchanged. HostRuntime-created cells use project stateDir `<hostStateDir>/projects/<id>` (legacy project `default` may use host root if migrated stateDir? migration moves DB to projects/default; use `stateDirOf`), `registerHttp: false`; HostRuntime registers host HTTP in Task 9 (temporarily delegate legacy route to a loaded cell so existing app still works).
- `HostRuntime` constructor creates registry/config/scheduler; `ready` runs migration, writes host dispatcher, and loads the legacy/default project if present; `ensureCell` lazily creates a `Runtime` for an active project and stores it; `unloadCell` stops and removes it; `projectAction` pauses/resumes/archives/restores registry and cell state (archive stops/unloads; pause sets cell project pause gate; resume clears; restore -> paused then ensure on resume). Cell errors are caught per cell in HostRuntime health/log, not thrown from other cells.
- `src/index.ts` constructs `HostRuntime`; `ctx.effect` stops it; log configured state.

- [ ] **Step 1: Write failing multi-cell test**

```ts
// tests/multi-project-runtime.spec.ts
const h = await startHostRuntime() // new fixture in tests/fixtures/host.ts using HostRuntime with two temp project dirs
const a = h.registry.create({ name: 'Alpha', rootPath: h.dir('alpha') })
const b = h.registry.create({ name: 'Beta', rootPath: h.dir('beta') })
const ca = await h.host.ensureCell(a.id)
const cb = await h.host.ensureCell(b.id)
expect(ca.masterId).not.toBe(cb.masterId)
expect(ca.store).not.toBe(cb.store)
ca.receive({ id: 'ta', source: 'manual', threads: [{ source: 'manual', id: 'ta' }], actor: { source: 'manual', id: 'alice' },
  human: true, addressed: 'direct', at: NOW, text: 'alpha request', meta: {} })
cb.receive({ id: 'tb', source: 'manual', threads: [{ source: 'manual', id: 'tb' }], actor: { source: 'manual', id: 'alice' },
  human: true, addressed: 'direct', at: NOW, text: 'beta request', meta: {} })
await ca.idle(); await cb.idle()
expect(ca.store.triggers.get('ta')).toBeTruthy()
expect(cb.store.triggers.get('tb')).toBeTruthy()
expect(ca.store.triggers.get('tb')).toBeUndefined()
expect(cb.store.triggers.get('ta')).toBeUndefined()
await h.host.projectAction(a.id, 'archive')
expect(h.host.cell(a.id)).toBeUndefined()
expect(await h.host.ensureCell(b.id)).toBe(cb)
```

Also assert legacy `new Runtime(ctx, testMachine({ stateDir: dir }), vi.fn())` still starts and serves existing fixture tests.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm exec vitest run tests/multi-project-runtime.spec.ts`
Expected: FAIL because `HostRuntime` does not exist.

- [ ] **Step 3: Refactor Runtime into a per-project cell and implement HostRuntime**

In `runtime.ts`, replace hard-coded `machine.stateDir` resolution with `options.project` + `options.hostStateDir` when options are present; use project stateDir, project id, and per-project master ID derivation (keep `orchestrator-<key(stateDir)>` for legacy). Do not register the Cordis `orchestrator` Service from the cell when options are present; legacy no-options path keeps existing HTTP registration and behavior. Add `setProjectStatus(status)` / pause gate so paused status blocks passes/effects/outbound while `receive` still stores triggers (reuse `paused()` check). In `host.ts`, implement HostRuntime service `'orchestrator'` with registry/config/scheduler/cell map, `ensureCell` constructing `Runtime` with options, `unloadCell` awaiting `cell.stop()`, project lifecycle actions, health/audit best-effort. Keep a legacy SourceHost facade that delegates to the default/first cell until Task 8. Update `src/index.ts` and `tests/index.spec.ts` mock.

- [ ] **Step 4: Run focused and existing tests**

Run: `pnpm exec vitest run tests/multi-project-runtime.spec.ts tests/index.spec.ts tests/runtime.spec.ts tests/fixtures`
Expected: PASS (all legacy runtime tests still pass).

- [ ] **Step 5: Commit**

```bash
git add src/app/runtime.ts src/app/host.ts src/index.ts tests/multi-project-runtime.spec.ts tests/fixtures/host.ts tests/index.spec.ts
git commit -m "feat: extract project cells and add host runtime"
```

---

### Task 7: Shared scheduler integration, session ID namespacing, lifecycle

**Files:**
- Modify: `src/executor/dsh.ts` (shared slot lease; namespaced worker session IDs)
- Modify: `src/app/runtime.ts` (scheduler injection; pass projectId to worker helpers)
- Modify: `src/app/sessions.ts`, `src/app/session-view.ts`, `src/app/cleanup.ts` (project-aware session parsing)
- Modify: `src/app/host.ts` (lazy/hibernate/error boundary)
- Test: `tests/multi-project-runtime.spec.ts`
- Test: `tests/session-ids.spec.ts`

**Interfaces:**
- Consumes: `WorkerScheduler` from Task 2, `HostRuntime`/`Runtime` from Task 6.
- Produces:
```ts
// src/executor/dsh.ts
export function workerSessionId(ticketId: string, projectId = 'default'): string
export function ticketOfSession(sessionId: string, projectId = 'default'): string | undefined
// ExecutorHost additions
interface ExecutorHost {
  scheduler?: WorkerScheduler
  projectId?: string
  // existing fields unchanged
}
```
- `workerSessionId('t1') === 'worker-t1'`; `workerSessionId('t1', 'alpha') === 'worker-alpha-t1'`; `ticketOfSession` parses both and returns undefined when the session belongs to another project. `DshExecutor.launchQueued` acquires a scheduler lease when `host.scheduler` exists (`tryAcquire(projectId)`; if undefined throw `Later`) and releases it in `finally`; project `maxWorkers` comes from registry via scheduler `projectLimit`, global cap from `HostConfigStore.globalMaxWorkers` (default 3). `HostRuntime.ensureCell` passes scheduler/projectId; pause status uses project status + `settings.paused`; `unloadCell` stops timers/agents/DB and reload recreates from SQLite; a cell error marks that cell health error without stopping others.

- [ ] **Step 1: Write failing ID and parallel-limit tests**

```ts
// tests/session-ids.spec.ts
expect(workerSessionId('t1')).toBe('worker-t1')
expect(workerSessionId('t1', 'alpha')).toBe('worker-alpha-t1')
expect(ticketOfSession('worker-t1')).toBe('t1')
expect(ticketOfSession('worker-alpha-t1', 'alpha')).toBe('t1')
expect(ticketOfSession('worker-alpha-t1', 'beta')).toBeUndefined()
```

In `tests/multi-project-runtime.spec.ts`: set host `globalMaxWorkers: 1`; accept one manual trigger in project A and one in project B; assert only one worker runs initially, the other waits; releasing/finishing A allows B; assert worker session IDs contain project namespace and B's worker session is not decorated by A's cell. Seed the same ticket ID into both cells' stores and assert each cell decorates only its own namespaced worker Session. Also test `unloadCell` then `ensureCell` preserves trigger/ticket state.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm exec vitest run tests/session-ids.spec.ts tests/multi-project-runtime.spec.ts`
Expected: FAIL (namespaced IDs / scheduler integration absent).

- [ ] **Step 3: Implement namespacing, scheduler lease, and lifecycle**

Update all worker session ID call sites to pass project id (default `'default'` preserves legacy tests). Update `ticketOfSession` parsing and `Sessions` decoration/usage filters to check project ownership so two cells never decorate the same DSH session. Wire `WorkerScheduler` in HostRuntime: `globalMaxWorkers` reads host config (default 3), `projectLimit` reads registry `maxWorkers`; pass scheduler to cells. In `DshExecutor`, acquire/release slot lease around launch and return `Later` when no slot. Implement pause/archive/unload/reload semantics from the spec; ensure archived project releases repository/chat binding in registry/ingress (ingress in Task 8).

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm exec vitest run tests/session-ids.spec.ts tests/multi-project-runtime.spec.ts tests/worker-scheduler.spec.ts tests/runtime-concurrency.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/executor/dsh.ts src/app/runtime.ts src/app/sessions.ts src/app/session-view.ts src/app/cleanup.ts src/app/host.ts tests/multi-project-runtime.spec.ts tests/session-ids.spec.ts
git commit -m "feat: isolate project sessions and share worker slots"
```

---

### Task 8: Shared source ingress and entry bindings

**Files:**
- Modify: `src/sources/host.ts` (add per-project context and project listing hooks while keeping legacy `context`)
- Create: `src/sources/feishu-router.ts` (pure binding/route logic + consumer grouping)
- Modify: `src/sources/feishu.ts`, `src/sources/feishu-loops.ts` (shared consumer per bot; per-project backfill/poll; route by chat)
- Modify: `src/sources/github.ts` (per-project loops via host context; repository binding uniqueness)
- Modify: `src/app/host.ts` (register kinds into cells, `sourceContextFor`, project change notifications, paused/archived routing)
- Test: `tests/feishu-router.spec.ts`
- Test: `tests/source-routing.spec.ts`

**Interfaces:**
- Consumes: `HostRuntime`, `ProjectRegistry`, source kinds.
- Produces:
```ts
// src/sources/feishu-router.ts
export interface FeishuBindingProject { projectId: string; status: ProjectStatus; cli: string; config: FeishuConfig }
export interface FeishuRouteResult { consumers: { cli: string; projectIds: string[] }[]; chatToProject: Map<string, string>; conflicts: string[] }
export class FeishuRouter {
  configure(projects: FeishuBindingProject[]): FeishuRouteResult
  route(cli: string, chatId: string, direct: boolean): string | undefined
  chatBinding(cli: string, chatId: string): string | undefined
}
// src/sources/host.ts additions
export interface SourceHost {
  // existing members unchanged for legacy cell tests
  projects?(): { id: string; status: string }[]
  contextFor?(projectId: string, kind: { kind: string; health: readonly string[] }): SourceContext
  onProjectsChanged?(listener: () => void): () => void
  registerKind?(kind: SourceKind<never>): () => void
}
```
- `FeishuRouter.configure` ignores archived projects, keeps paused bindings, rejects duplicate `(cli, chatId)` across non-archived projects, rejects direct-message ambiguity when >1 non-archived project enables `directMessages` for the same `cli` (unless one project is explicitly configured as default—no new config field in this plan, so reject and report conflict), groups one consumer per distinct `cli`. `route` returns projectId only when bound/unique.
- HostRuntime registers each SourceKind into every loaded and future cell; `sourceContextFor(projectId, kind)` returns that cell's `SourceContext`; plugins loop over active/paused project ids and use a shared Feishu consumer per `cli`. Paused project: event is recorded into cell (`receive` stores Trigger) but cell processing is gated; archived project is excluded from bindings/loops and its events are dropped/logged. GitHub repo binding uses registry uniqueness (Task 1) and poll loops per non-archived project; paused keeps polling/recording, archived stops.

- [ ] **Step 1: Write failing router tests**

```ts
// tests/feishu-router.spec.ts
const cfg = { cli: '/bin/lark', chats: [{ chatId: 'oc_a', listen: 'all' as const }], directMessages: true, otherChats: 'none' as const, readPageSize: 20, linkTimeoutMs: 5000 }
const router = new FeishuRouter()
const result = router.configure([
  { projectId: 'a', status: 'active', cli: '/bin/lark', config: cfg },
  { projectId: 'b', status: 'paused', cli: '/bin/lark', config: { ...cfg, chats: [{ chatId: 'oc_b', listen: 'all' }], directMessages: false } },
])
expect(result.consumers).toEqual([{ cli: '/bin/lark', projectIds: ['a', 'b'] }])
expect(router.route('/bin/lark', 'oc_a', false)).toBe('a')
expect(router.route('/bin/lark', 'oc_b', false)).toBe('b')
expect(router.route('/bin/lark', 'oc_unknown', false)).toBeUndefined()
expect(router.configure([
  { projectId: 'a', status: 'active', cli: '/bin/lark', config: cfg },
  { projectId: 'b', status: 'active', cli: '/bin/lark', config: cfg },
]).conflicts.length).toBeGreaterThan(0)
```

Also test archived project releases chat binding; paused retains; direct-message ambiguity produces conflict and route returns undefined.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm exec vitest run tests/feishu-router.spec.ts`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement routing and host source contexts**

Implement `FeishuRouter`; extend `SourceHost` with optional per-project hooks; update HostRuntime to register kinds into cells, create contexts, emit project-change events, and route source loops. Update Feishu plugin apply to use `ctx.orchestrator.registerKind`/`contextFor`/`onProjectsChanged`; share one `lark-cli event consume` per cli (refcounted across projects) and route messages through `FeishuRouter`; per-project backfill/chat-name/thread-poll loops use each project's context and stop on archive. Update GitHub plugin loops similarly; keep legacy `runtime.sources.register` tests working. Add `tests/source-routing.spec.ts` asserting two projects with GitHub repos `acme/a` and `acme/b` route triggers to correct cells; duplicate repo binding rejected; paused project records trigger but does not evaluate; archived project stops receiving.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm exec vitest run tests/feishu-router.spec.ts tests/source-routing.spec.ts tests/sources.spec.ts tests/runtime.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/sources/host.ts src/sources/feishu-router.ts src/sources/feishu.ts src/sources/feishu-loops.ts src/sources/github.ts src/app/host.ts tests/feishu-router.spec.ts tests/source-routing.spec.ts
git commit -m "feat: route shared source ingress per project"
```

---

### Task 9: Host and project HTTP API plus panel project switcher

**Files:**
- Modify: `src/app/http.ts` (export `routes(runtime)`; add host route registration)
- Create: `src/app/host-http.ts` (host/project route dispatch, legacy alias)
- Modify: `src/app/api.ts` (types for project routes)
- Modify: `src/client/api.ts`, `src/client/operations.tsx`, `src/client/index.tsx`, `src/client/locales.ts` (minimal project selector/Operations projects section)
- Test: `tests/host-api.spec.ts`
- Test: `tests/panel-projects.spec.tsx`

**Interfaces:**
- Consumes: `HostRuntime`, existing `HttpHost`/`routes`.
- Produces:
```ts
// src/app/host-http.ts
export function registerHostHttp(ctx: Context, host: HostRuntime): () => void
// host routes under /orchestrator/api:
// GET state, GET/POST projects, GET/PATCH/DELETE projects/:id,
// POST projects/:id/action { action: 'pause'|'resume'|'archive'|'restore'|'open-main-session' },
// GET/PUT metrics/quota (host global), GET ops (host), GET/POST projects/:id/... (project routes)
// legacy unprefixed routes delegate to the legacy/default project cell (404 if none)
```
- Project-scoped routes mirror existing `routes(runtime)` under `projects/:id/`; project `PUT metrics/quota` rejects `globalMaxWorkers` and updates only project fields. Host `GET state` includes host health + project summaries; `GET ops` host ops; host metrics aggregate later Task 11. Panel adds a project selector in Operations/header listing projects with create/pause/archive/restore and a button calling `POST projects/:id/action { action:'open-main-session' }`; existing panel routes continue through the legacy alias until switched.

- [ ] **Step 1: Write failing API test**

```ts
// tests/host-api.spec.ts
const h = await startHostRuntime()
const created = await h.api('POST', 'projects', { name: 'Alpha', rootPath: h.dir('alpha') })
expect(created.status).toBe(200)
const id = (created.body as { id: string }).id
expect((await h.api('GET', 'projects')).body).toMatchObject({ items: [expect.objectContaining({ id, status: 'active' })] })
expect((await h.api('GET', `projects/${id}/state`)).status).toBe(200)
expect((await h.api('POST', `projects/${id}/action`, { action: 'pause' })).body).toMatchObject({ project: { status: 'paused' } })
expect((await h.api('POST', `projects/${id}/action`, { action: 'resume' })).body).toMatchObject({ project: { status: 'active' } })
expect((await h.api('POST', `projects/${id}/action`, { action: 'archive' })).body).toMatchObject({ project: { status: 'archived' } })
expect((await h.api('POST', `projects/${id}/action`, { action: 'restore' })).body).toMatchObject({ project: { status: 'paused' } })
expect((await h.api('DELETE', `projects/${id}`)).body).toMatchObject({ removed: { id } })
expect((await h.api('PUT', `projects/${id}/metrics/quota`, { globalMaxWorkers: 1 })).status).toBe(400)
expect((await h.api('PUT', 'metrics/quota', { globalMaxWorkers: 2 })).body).toMatchObject({ globalMaxWorkers: 2 })
```

Also assert legacy `GET state` works when a legacy/default project exists and returns 404/400 when no default project is loaded.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/host-api.spec.ts`
Expected: FAIL (host HTTP missing).

- [ ] **Step 3: Implement host HTTP and minimal panel**

Export `routes(runtime)` from `http.ts`; add `registerHostHttp` that parses `/projects` and `/projects/:id/...`, resolves cell via `ensureCell`, and invokes existing project routes; enforce same-origin via existing `sameOrigin`. Update API types and client `call` to support host/project paths; add project selector/create/action UI and locale keys. Keep existing `registerHttp` for legacy cells. Add `tests/panel-projects.spec.tsx` rendering the panel with a mocked API and asserting project list/create/open-main-session calls.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm exec vitest run tests/host-api.spec.ts tests/panel-projects.spec.tsx tests/operations-api.spec.ts tests/http.spec.ts tests/client.spec.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/http.ts src/app/host-http.ts src/app/api.ts src/client/api.ts src/client/operations.tsx src/client/index.tsx src/client/locales.ts tests/host-api.spec.ts tests/panel-projects.spec.tsx
git commit -m "feat: expose multi-project management API and panel"
```

---

### Task 10: DSH project chat entry, primary brain, fallback, and reply channel

**Files:**
- Create: `src/app/dsh-sessions.ts` (`ProjectSessionManager`)
- Create: `src/app/tools/project.ts` (`orchestrator_request` tool) and modify `src/app/tools/main.ts` / `src/app/sessions.ts` to register it
- Modify: `src/app/runtime.ts`, `src/app/host.ts` (primary session ensure/open, message capture, lease/fallback)
- Modify: `cordis.patch.yml` (add visible `dsh-superagent-project` preset; keep internal presets hidden)
- Modify: `src/app/presets.ts` (ensure visible project preset not in hidden list)
- Modify: `tests/fixtures/host.ts` (add `startHostRuntime`, `userMessage`, `archiveSession`, `receiveInCell` helpers)
- Test: `tests/dsh-entry.spec.ts`
- Test: `tests/bundle-patch.spec.ts` (preset assertions)

**Interfaces:**
- Consumes: `HostRuntime`, `Runtime`, `dsh` SourceKind, `Sessions`, `ContextGovernor`.
- Produces:
```ts
// src/app/dsh-sessions.ts
export const PROJECT_PRESET = 'dsh-superagent-project'
export interface ProjectSessionBinding { projectId: string; sessionId: string; role: 'primary' | 'entry' }
export class ProjectSessionManager {
  constructor(options: { context: Context; host: HostRuntime })
  bindSession(sessionId: string, cwd: string): ProjectSessionBinding | undefined
  ensurePrimary(projectId: string): Promise<{ sessionId: string; created: boolean }>
  ensureFallback(projectId: string): Promise<string>
  recordUserMessage(sessionId: string, messageId: string, text: string): Promise<void>
  claimUserMessage(sessionId: string): Promise<{ messageId: string; text: string } | undefined>
  deliverToSession(sessionId: string, message: OutboundMessage): Promise<'sent' | 'gone'>
  isAvailable(sessionId: string): Promise<boolean>
}
// HostRuntime additions
ensurePrimarySession(projectId: string): Promise<{ sessionId: string; created: boolean }>
```
- Primary session: deterministic logical ID derived from project id/stateDir; visible session created with `PROJECT_PRESET` and `cwd = project.rootPath`; extra sessions with `PROJECT_PRESET` in the same root bind as `entry`. User messages in bound sessions are recorded by `ProjectSessionManager` from `user/message` events (or `agent/inbox/claimed` if needed for id); `orchestrator_request` tool claims the latest unclaimed message for the calling session, creates a `dsh` Trigger via `dshTrigger` (operator = `projectOperatorId(cell.settings)`), returns `{ trigger_id, card }`; repeated calls for same message return the same trigger/disposition. `dsh` SourceKind channel calls `deliverToSession`, which uses `Sessions.prompt` idempotently; unavailable session returns `'gone'`. Lease stored in project KV (`dsh:primary`, `dsh:fallback`, `dsh:lease`); if primary unavailable (archived/deleted/not resolvable), `ensureFallback` creates hidden `ROUTER_PRESET` session in project stateDir and hands candidate delivery/processing to it; reopening primary (`ensurePrimarySession`) restores existing session if available or creates new physical epoch seeded from latest checkpoint and takes lease back, stopping fallback.
- `ProjectSessionManager` binds sessions by canonical cwd via registry; project preset session outside a registered project is not bound/decorated.

- [ ] **Step 1: Write failing DSH entry tests**

```ts
// tests/dsh-entry.spec.ts
const h = await startHostRuntime()
const project = h.registry.create({ name: 'Alpha', rootPath: h.dir('alpha') })
const cell = await h.host.ensureCell(project.id)
const primary = await h.host.ensurePrimarySession(project.id)
expect(primary.sessionId).toContain(project.id)
expect(h.sessionHeaders.get(primary.sessionId)).toMatchObject({ cwd: project.rootPath, agentPreset: 'dsh-superagent-project' })
await h.userMessage(primary.sessionId, 'm1', '请修复这个 bug')
const result = await h.runTool(primary.sessionId, 'orchestrator_request', {})
expect(result).toMatchObject({ trigger_id: expect.any(String), card: expect.any(Object) })
const trigger = cell.store.triggers.get((result as { trigger_id: string }).trigger_id)!
expect(trigger).toMatchObject({ source: 'dsh', human: true, addressed: 'direct', actor: { source: 'dsh', id: 'local-operator' } })
const again = await h.runTool(primary.sessionId, 'orchestrator_request', {})
expect(again.trigger_id).toBe(trigger.id)
await h.archiveSession(primary.sessionId)
h.receiveInCell(project.id, manualTriggerFor('background'))
const fallback = await h.host.ensureFallback(project.id)
expect(h.host.cell(project.id)!.masterId).toBe(fallback)
```

Add tests: result/ack outbound for `dsh` trigger delivered to originating session; entry session (second `PROJECT_PRESET` session) cannot call `orchestrator_route`; archive primary then reopen creates/restores primary from checkpoint and lease moves back; fallback processing does not duplicate decisions. Extend `tests/fixtures/host.ts` with the listed helpers before running this test.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/dsh-entry.spec.ts`
Expected: FAIL (project session manager/preset missing).

- [ ] **Step 3: Implement project session manager, tool, preset, and channel**

Add `dsh-superagent-project` preset to `cordis.patch.yml` with the same safe router tools/limits needed for user-visible project chat (read-only fs, bash/job limits, compaction, skills; no write/edit). Add `PROJECT_PRESET` to sessions; register `orchestrator_request` for bound project sessions (primary gets full router tools + request tool; entry gets request/read/status only, no route/eval/settings tools). Implement `ProjectSessionManager` with binding by cwd + preset, message capture, lease/fallback, session availability via DSH catalog/archived state, primary creation with `createSessionInDirectory` and `cwd = rootPath`, checkpoint seeding via existing ContextGovernor/rollover snapshot, and `deliverToSession` via cell `Sessions.prompt` (queue/steer) with idempotency. Wire `HostRuntime` `ensurePrimarySession` and project action `open-main-session`; register `dsh` kind in cells with `deliverToSession`; bootstrap `withDshOperator` on project creation/migration.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm exec vitest run tests/dsh-entry.spec.ts tests/dsh-source.spec.ts tests/bundle-patch.spec.ts tests/sessions.spec.ts tests/model-surface.spec.ts`
Expected: PASS (including model-surface character budget; compress prompt text if needed).

- [ ] **Step 5: Commit**

```bash
git add src/app/dsh-sessions.ts src/app/tools/project.ts src/app/tools/main.ts src/app/sessions.ts src/app/runtime.ts src/app/host.ts cordis.patch.yml src/app/presets.ts tests/dsh-entry.spec.ts tests/bundle-patch.spec.ts
git commit -m "feat: add DSH project chat entry and brain fallback"
```

---

### Task 11: Host operations, backup/health/metrics, project bootstrap wiring, docs

**Files:**
- Modify: `src/app/ops.ts`, `src/app/host.ts`, `src/app/host-http.ts`, `src/app/runtime.ts`
- Modify: project creation/startup bootstrap (write project env, `withDshOperator`, legacy/default loading; migration itself is Task 4/6)
- Modify: `scripts/dsh-superagent`, `docs/006-deployment.md`, `docs/007-architecture.md`, `docs/008-cookbook.md`, `README.md`, `SETUP.md`
- Test: `tests/host-ops.spec.ts`
- Test: `tests/docs.spec.ts`

**Interfaces:**
- Consumes: `HostRuntime`, `ProjectRegistry`, `HostConfigStore`, `OpsService`.
- Produces:
```ts
// HostRuntime methods
diagnostics(): Promise<{ checks: DiagnosticCheck[]; projects: Record<string, unknown> }>
backup(label?: string): Promise<BackupRecord>
verifyBackup(id: string): Promise<{ ok: boolean; checks: DiagnosticCheck[] }>
restoreBackup(id: string, options: { dryRun?: boolean }): Promise<RestoreResult>
health(): Record<string, Health>
metrics(): { projects: Record<string, unknown>; global: unknown }
```
- Host backup includes `projects.json`, `host-config.json`, and each project's consistent SQLite backup; manifest validates file names and rejects path traversal; restore remains under `<hostStateDir>/restore/<id>/` and never overwrites live DB; project-scoped ops still use existing per-project service. Host health aggregates per-project health and shows project errors; metrics include `projectId` label in per-project series and global aggregate. Project creation/startup bootstraps `withDshOperator`, writes project envs, and ensures host dispatcher; migration and legacy/default loading remain as wired in Tasks 4/6. Update docs/scripts for project commands, profile requirement, storage layout, project entries, backup/restore, and limitations; update `scripts/dsh-superagent status` to print host + projects.

- [ ] **Step 1: Write failing host ops test**

```ts
// tests/host-ops.spec.ts
const h = await startHostRuntime()
const a = h.registry.create({ name: 'Alpha', rootPath: h.dir('alpha') })
await h.host.ensureCell(a.id)
const backup = await h.host.backup('test')
expect(backup.id).toBeTruthy()
expect((await h.host.verifyBackup(backup.id)).ok).toBe(true)
expect((await h.host.restoreBackup(backup.id, { dryRun: true })).restored).toBe(false)
expect(existsSync(join(h.directory, 'restore', backup.id))).toBe(true)
const diag = await h.host.diagnostics()
expect(diag.checks.some(c => c.name.includes('projects'))).toBe(true)
expect((await h.host.metrics()).projects[a.id]).toBeTruthy()
```

Also test backup manifest rejects `../` names, project-scoped ops still works, and host health reports one project error without hiding another ready project.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/host-ops.spec.ts`
Expected: FAIL (host ops methods missing).

- [ ] **Step 3: Implement host ops/health/metrics and startup/docs**

Extend `OpsService` or add host wrapper methods using existing `VACUUM INTO`/checkpoint and manifest validation; write `projects.json`/`host-config.json` copies; aggregate health/metrics; update `scripts/dsh-superagent status`; update deployment/architecture docs and README/SETUP where they describe single stateDir/workspace switching/Agent presets; add locale/doc references. Ensure `tests/docs.spec.ts` passes.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm exec vitest run tests/host-ops.spec.ts tests/ops.spec.ts tests/docs.spec.ts tests/class-docs.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/ops.ts src/app/host.ts src/app/host-http.ts src/app/runtime.ts scripts/dsh-superagent docs/006-deployment.md docs/007-architecture.md docs/008-cookbook.md README.md SETUP.md tests/host-ops.spec.ts
git commit -m "feat: add host operations and multi-project docs"
```

---

### Task 12: End-to-end acceptance and full verification

**Files:**
- Test: `tests/multi-project-e2e.spec.ts`
- Modify: any failing tests/fixtures from integration
- Test: existing suite

**Interfaces:**
- Consumes: all prior tasks.
- Produces: verified acceptance coverage for spec §15.

- [ ] **Step 1: Write failing acceptance test**

```ts
// tests/multi-project-e2e.spec.ts
// Two projects in one HostRuntime:
// - create alpha/beta roots; ensure cells; accept one manual request in each concurrently;
// - assert separate DBs/tickets/sessions, parallel worker sessions namespaced by project,
//   global maxWorkers respected, pausing alpha does not block beta;
// - same project receives DSH chat request and a Feishu trigger, assert single shared state
//   and idempotent duplicate submission creates at most one ticket;
// - archive primary DSH session, receive trigger, fallback processes it, reopen primary
//   restores from checkpoint and lease returns without duplicate decisions;
// - legacy migration fixture starts through HostRuntime and serves project-scoped + legacy API;
// - generated host dispatcher routes gh/lark/git per project and fails closed outside roots.
```

Add assertions matching spec §15 acceptance items 1–7 (including paused/archived binding conflict behavior and operator allowlist filtering).

- [ ] **Step 2: Run acceptance test to verify it fails**

Run: `pnpm exec vitest run tests/multi-project-e2e.spec.ts`
Expected: FAIL for any unimplemented acceptance path.

- [ ] **Step 3: Fix integration gaps**

Fix only real acceptance failures; keep existing behavior. Re-run focused tests.

- [ ] **Step 4: Run full verification**

Run: `pnpm check`
Expected: typecheck, all test files/tests, and build pass.

- [ ] **Step 5: Commit**

```bash
git add tests/multi-project-e2e.spec.ts src tests docs
git commit -m "test: add multi-project end-to-end acceptance"
```
