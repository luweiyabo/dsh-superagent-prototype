# Multi-Project Superagent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn dsh-superagent from one active Workspace with restart-switch into a single-DSH-profile host running multiple isolated project Cells in parallel, with one shared authoritative state per project across DSH chat, GitHub, Feishu, and future entries.

**Architecture:** Shared host control plane (project registry, host config, entry binding store, worker scheduler, DSH/session bridge, source ingress, HTTP/panel) owns project Cells. Each Cell keeps its own SQLite, Engine, Policy/Prompts, logical main Session/checkpoint, and worker execution context; all entries submit idempotent project-scoped commands to the Cell. DSH project chat is a visible frontend attached to the project DSH Workspace; the primary brain is lease-fenced, can hibernate, and falls back to a headless Router Session with checkpoint handover.

**Tech Stack:** TypeScript, Node 24, Cordis/DSH `0.3.0-rc.4`, `node:sqlite`, zod, vitest, React panel client.

**Spec:** `docs/superpowers/specs/2026-12-22-multi-project-superagent-design.md`

## Global Constraints

- Deployment remains a dedicated Superagent DSH profile/process; do not promise coexistence with non-Superagent sessions in one profile.
- Do not add npm dependencies; use existing zod, node:sqlite, proper-lockfile, React, vitest.
- Keep existing 15 BACKLOG capabilities working per project; `pnpm check` must pass at every task boundary. Every task that adds/changes `src` or `tests` files must also update `docs/007-architecture.md` module/test tables and add class JSDoc immediately before new classes (`tests/docs.spec.ts`, `tests/class-docs.spec.ts`).
- Project state lives at `<hostStateDir>/projects/<projectId>/`; never inside user repositories. Host root remains `<hostStateDir>`.
- Host registry is authoritative for project identity, rootPath, repository binding, status, maxWorkers, weight; host config owns globalMaxWorkers; project DB owns project domain settings including explicit `operatorId`. GitHub Source repository is read-only from registry; project `rootPath`/`executionRoot`/managed checkouts must not overlap or nest across non-archived projects.
- All DSH-managed Session IDs entering the global catalog must be project-namespaced and reverse-lookupable; legacy single-project IDs (`orchestrator-*`, `worker-<ticketId>`) remain compatible for the legacy/default project. Always persist the actual `sessionId` returned by DSH.
- No per-project mutation of global `process.env`; host Setup installs dispatcher/gitconfig once and applies/restores global env once. Worker shell tools inject non-secret `SUPERAGENT_PROJECT_ID`; host dispatcher verifies it matches the resolved cwd/project and fails closed on mismatch/unknown. Worker `rootPath`/`executionRoot`/managed checkout are covered by host gitconfig includeIf fragments.
- Per-project Setup capabilities (GitHub, Feishu, Manual/DSH) are optional and independent; a project without GitHub must still initialize sessions/executor/effects/passes and run local entries.
- New project/API files are 0600/0700 where secrets or state are written; HTTP remains loopback + same-origin + `x-orchestrator-request: 1`; strict project ID validation; aggregated health/errors/audit redact secrets and exclude `env.json`.
- Do not edit DSH storage files directly; use DSH APIs (`workspaceRegistry.resolveByPath`/`create`, `attachSession`, `unarchiveSession`, `sessionController.create` return value). Legacy migration backs up consistently and uses a journal/staging with rollback/resume before writing registry last.
- WeChat remains a future SourceKind; do not implement a WeChat client in this plan.

## Review Focus

- Two projects with the same GitHub issue number or same ticket ID must not collide in DSH Session catalog/decorations; master/primary/fallback/entry/worker IDs must parse by project (tested in Task 8).
- Feishu same resolved bot/chat, catch-all, or direct-message binding across two projects must reject ambiguity atomically on save/restore and never leak an event to the wrong project (tested in Task 9).
- A worker that `cd`s outside its project/execution root (including into another project) and calls `gh`, `lark-cli`, or `git` must fail closed because `SUPERAGENT_PROJECT_ID` mismatches the resolved cwd, not use another project's CLI/credentials (tested in Tasks 3/8).
- Legacy migration rerun/crash/partial state, WAL-only data, non-default Workspace in-flight ticket paths, or missing workspace dirs must not lose data or break execution paths (tested in Task 5).
- Archiving/deleting the visible primary DSH Session while triggers/replies are pending must automatically hand over to headless fallback, retain/replay pending outbound messages, and later restore/handover from checkpoint without duplicate decisions or in-flight tool races (tested in Task 11).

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
- `ProjectRegistry` persists `<stateDir>/projects.json` `{ version: 1, projects: ProjectRecord[] }` atomically with 0600; constructor does **not** persist a file when absent (migration checks file existence). Project dirs `<stateDir>/projects/<id>` are 0700. `rootPath` canonicalized with `realpathSync` when present; `matchRoot(cwd)` canonicalizes the existing ancestor + remaining path and uses path-component-aware longest prefix. Non-archived projects must have unique non-overlapping `rootPath` (reject nested paths) and unique case-insensitive normalized `repository`; archive releases bindings; restore checks conflicts and returns `paused`; remove only allows paused/archived and keeps files. `create` requires an existing directory; `adopt` is for migration and allows `rootPath` undefined. `HostConfigStore` persists `<stateDir>/host-config.json` atomically 0600 and validates positive integer `globalMaxWorkers`.

- [ ] **Step 1: Write failing registry tests**

```ts
// tests/projects.spec.ts
const root = mkdtempSync(join(tmpdir(), 'dsh-projects-'))
const whale = join(root, 'proj', 'whale-pet'); mkdirSync(whale, { recursive: true })
mkdirSync(join(root, 'other'))
const reg = new ProjectRegistry({ stateDir: join(root, 'host'), now: () => NOW })
const p = reg.create({ name: 'Whale Pet', rootPath: whale, repository: 'acme/whale' })
expect(p).toMatchObject({ id: 'whale-pet', status: 'active', rootPath: realpathSync(whale), repository: 'acme/whale' })
expect(reg.stateDirOf(p.id)).toBe(join(resolve(root, 'host'), 'projects', 'whale-pet'))
expect(() => reg.create({ name: 'Dup', rootPath: whale })).toThrow('rootPath')
expect(() => reg.create({ name: 'Nested', rootPath: join(whale, 'sub') })).toThrow('overlap')
expect(() => reg.create({ name: 'Dup repo', rootPath: join(root, 'other'), repository: 'ACME/Whale' })).toThrow('repository')
expect(reg.action(p.id, 'archive')).toMatchObject({ status: 'archived' })
expect(reg.create({ name: 'Other', rootPath: join(root, 'other'), repository: 'acme/whale' }).repository).toBe('acme/whale')
expect(() => reg.action(p.id, 'restore')).toThrow('conflict')
expect(statSync(join(resolve(root, 'host'), 'projects.json')).mode & 0o777).toBe(0o600)
expect(reg.matchRoot(join(whale, 'src', 'x.ts'))?.id).toBe('whale-pet')
```

Also test `adopt`/reopen persistence (and no file before first write), invalid IDs, `maxWorkers`/`weight`, and remove-only-paused/archived. In `tests/host-config.spec.ts` assert default `{ version: 1 }`, `update({ globalMaxWorkers: 2 })`, rejection of `0`, and 0600 file.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm exec vitest run tests/projects.spec.ts tests/host-config.spec.ts`
Expected: FAIL because modules do not exist.

- [ ] **Step 3: Implement `ProjectRegistry` and `HostConfigStore`**

Follow interfaces. Use atomic temp-file + rename pattern from `src/app/workspaces.ts`; validate IDs `/^[a-z0-9][a-z0-9-]*$/`, names non-empty, `maxWorkers`/`weight` positive integers, repository `owner/name` normalized case-insensitively for uniqueness. Compare canonical paths by path components (`/proj/a` vs `/proj/ab` not overlap). Add JSDoc and update `docs/007-architecture.md` module/test tables.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm exec vitest run tests/projects.spec.ts tests/host-config.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/projects.ts src/app/host-config.ts docs/007-architecture.md tests/projects.spec.ts tests/host-config.spec.ts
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
  refresh(): void
}
```
- `refresh()` re-evaluates capacity and wakes queued waiters (called when host/project quota changes). `tryAcquire`/`acquire` enforce `min(globalMaxWorkers(), projectLimit(projectId) ?? Infinity)`. Waiters are served weighted round-robin; abort removes waiter and rejects; release idempotent.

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
const queued = s.acquire('a'); limits.global = 3; s.refresh()
await expect(queued).resolves.toBeTruthy()
```

Add tests: releasing twice is idempotent; flooding project A's queue does not starve B when both have queued waiters; `refresh()` wakes waiters when limits increase; `refresh()` cancels/keeps waiters per current limits.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/worker-scheduler.spec.ts`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement `WorkerScheduler`**

Maintain active counts per project, waiter queue, and weighted round-robin order. `refresh()` pumps; release pumps. Add JSDoc and docs table entries.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/worker-scheduler.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/worker-scheduler.ts docs/007-architecture.md tests/worker-scheduler.spec.ts
git commit -m "feat: add shared worker scheduler"
```

---

### Task 3: Project execution environment, dispatcher, and worker identity

**Files:**
- Create: `src/app/project-env.ts`
- Modify: `src/infra/environment.ts` (reuse helpers; no per-project global env application)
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
  resolveByCwd(cwd: string, projectId?: string): ProjectEnvironment | undefined
  list(): ProjectEnvironment[]
}
export async function writeHostDispatcher(options: { hostStateDir: string }): Promise<HostDispatcherPaths>
```
- `ProjectEnvironmentStore.write` creates directories, writes `<hostStateDir>/projects/<id>/env.json` (0600), per-project gitconfig fragment, updates `<hostStateDir>/dispatch-index.json` (0600) with canonical roots (rootPath, executionRoot, managed checkout). It rejects overlapping roots/executionRoots across non-archived projects (path-component compare) and checks `rootPath` overlap. `remove` removes env/gitconfig/index entry. `resolveByCwd(cwd, projectId?)` maps canonical existing ancestor + remainder to a project; if `projectId` is supplied it must match the resolved project (else undefined). `writeHostDispatcher` writes host `<hostStateDir>/worker-bin/dispatch.mjs`, `gh`, `lark-cli`, union of blocked-command shims, and `<hostStateDir>/worker-gitconfig` with `includeIf "gitdir:<root>/"` for each project's root/executionRoot/managed checkout. Shims resolve project by `SUPERAGENT_PROJECT_ID` env + cwd; both must agree and match; unknown/mismatch exits 1. Blocked-command shim checks the resolved project's `env.json.blockedCommands` at runtime.

- [ ] **Step 1: Write failing dispatcher tests**

```ts
// tests/project-env.spec.ts
const host = mkdtempSync(join(tmpdir(), 'dsh-env-'))
const projA = join(host, 'proj-a'), projB = join(host, 'proj-b')
mkdirSync(projA); mkdirSync(projB)
const cliA = join(host, 'gh-a'); writeFileSync(cliA, '#!/bin/sh\necho A "$@"\n', { mode: 0o755 })
const cliB = join(host, 'gh-b'); writeFileSync(cliB, '#!/bin/sh\necho B "$@"\n', { mode: 0o755 })
const store = new ProjectEnvironmentStore({ hostStateDir: host })
const rootA = realpathSync(projA), rootB = realpathSync(projB)
await store.write({ projectId: 'a', rootPath: rootA, executionRoot: join(host, 'projects/a/work'),
  githubCli: cliA, githubLogin: 'a-bot', blockedCommands: ['rm'], gitConfigPath: join(host, 'projects/a/gitconfig'),
  workerBinDir: join(host, 'worker-bin') })
await store.write({ projectId: 'b', rootPath: rootB, executionRoot: join(host, 'projects/b/work'),
  githubCli: cliB, githubLogin: 'b-bot', blockedCommands: [], gitConfigPath: join(host, 'projects/b/gitconfig'),
  workerBinDir: join(host, 'worker-bin') })
const paths = await writeHostDispatcher({ hostStateDir: host })
const run = (cmd: string, args: string[], cwd: string, projectId?: string) => execFileSync(join(paths.workerBinDir, cmd), args, {
  cwd, encoding: 'utf8', env: { ...process.env, ...(projectId ? { SUPERAGENT_PROJECT_ID: projectId } : {}) } })
expect(run('gh', ['api', 'user'], rootA, 'a')).toContain('A api user')
expect(run('gh', ['api', 'user'], rootB, 'b')).toContain('B api user')
expect(() => run('gh', ['api', 'user'], rootB, 'a')).toThrow()
expect(() => run('gh', ['api', 'user'], rootA)).toThrow()
expect(() => run('gh', ['api', 'user'], tmpdir(), 'a')).toThrow()
expect(() => run('rm', ['x'], rootA, 'a')).toThrow()
expect(run('rm', ['x'], rootB, 'b')).toBe('')
await expect(store.write({ projectId: 'b', rootPath: join(rootA, 'nested'), executionRoot: join(host, 'projects/b/work') })).rejects.toThrow('overlap')
```

Also assert generated gitconfig has `includeIf "gitdir:<rootA>/"` and `includeIf "gitdir:<rootA-work>/"`, execute `git -C <rootA> init && git -C <rootA> config --file <paths.gitConfigPath> --includes --get credential.https://github.com.helper` contains `cliA`, and `remove('a')` makes cwd A fail closed. Test managed checkout/executionRoot/worktree paths.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/project-env.spec.ts`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement environment store, dispatcher, and gitconfig**

Use Node `fs` atomic writes and executable modes. `dispatch.mjs` resolves cwd canonical path and checks `SUPERAGENT_PROJECT_ID`; execs project CLI via `spawnSync`/`execFileSync` with args array (no shell interpolation). Generate gitconfig includeIf fragments for root/executionRoot/managed checkout; base gitconfig has `[user] useConfigOnly=true`, credential helper dispatcher script validates `SUPERAGENT_PROJECT_ID` and repo/worktree path; unknown/mismatch exits non-zero. Keep legacy exports in `environment.ts`; do not call `applyEnvironment` per project.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/project-env.spec.ts tests/environment.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/project-env.ts src/infra/environment.ts docs/007-architecture.md tests/project-env.spec.ts
git commit -m "feat: add per-project environment dispatcher"
```

---

### Task 4: DSH SourceKind, operator identity, and outbox held result

**Files:**
- Create: `src/app/operator.ts`
- Create: `src/sources/dsh.ts`
- Modify: `src/policy.ts` (Settings `operatorId` explicit field), `src/app/settings.ts` (operator settings block + sync)
- Modify: `src/sources/kind.ts` (`ChannelSendResult = 'sent' | 'gone' | 'held'`)
- Test: `tests/dsh-source.spec.ts`

**Interfaces:**
- Consumes: `Settings` from `src/policy.ts`, `Trigger`/`OutboundMessage` from `src/core/index.ts`, `SourceKind` from `src/sources/kind.ts`.
- Produces:
```ts
// src/policy.ts
SettingsSchema: { ...existing, operatorId: z.string().trim().min(1).max(200).default('local-operator') }
// src/app/operator.ts
export const DEFAULT_OPERATOR_ID = 'local-operator'
export function projectOperatorId(settings: Settings): string
export function withDshOperator(settings: Settings, operatorId: string): Settings
// src/sources/kind.ts
export type ChannelSendResult = 'sent' | 'gone' | 'held'
// SourceChannel.send returns Promise<ChannelSendResult>
// src/sources/dsh.ts
export const SOURCE = 'dsh'
export const DshConfigSchema: z.ZodType<Record<string, never>>
export interface DshTriggerInput { projectId: string; sessionId: string; messageId: string; text: string; operatorId: string; at?: string }
export function dshTrigger(input: DshTriggerInput): Trigger
export function createDshKind(options: { deliver: (sessionId: string, message: OutboundMessage) => Promise<ChannelSendResult> }): SourceKind<Record<string, never>>
```
- `projectOperatorId(settings)` returns `settings.operatorId`. `withDshOperator` returns settings with `policy.sources.dsh.allowed` containing the operator (preserving other sources). `Settings` supports block `operator` (or equivalent `save` path) that updates `operatorId` and synchronizes `dsh` allowlist in one save/transaction and writes audit. `dshTrigger` uses deterministic ID `key('dsh', projectId, sessionId, messageId)`, `source: 'dsh'`, `human: true`, `addressed: 'direct'`, `actor: { source: 'dsh', id: operatorId }`, `threads: [{ source: 'dsh', id: sessionId }]` (no `thread` field), `channel: { source: 'dsh', thread: \`dsh:${sessionId}\`, address: { sessionId } }`, `meta: { messageId }`. `createDshKind` defines `kind/title/description/schema/fields/health/scope/channel/policy`; policy schema `{ allowed: AllowedSchema[] }`; scope `{ listened: true, observed: false }`; channel `send` calls `deliver(sessionId, message)`; `link` returns label.

- [ ] **Step 1: Write failing tests**

```ts
// tests/dsh-source.spec.ts
const settings = SettingsSchema.parse({ operatorId: 'alice', sources: { 'chat-intake': { enabled: true, config: { operatorId: 'alice' } } } })
expect(projectOperatorId(settings)).toBe('alice')
expect(projectOperatorId(SettingsSchema.parse({}))).toBe('local-operator')
expect(withDshOperator(settings, 'alice').policy.sources.dsh?.allowed).toEqual([{ id: 'alice' }])
const t = dshTrigger({ projectId: 'p1', sessionId: 's1', messageId: 'm1', text: 'fix bug', operatorId: 'alice', at: NOW })
expect(t).toMatchObject({ source: 'dsh', human: true, addressed: 'direct', actor: { source: 'dsh', id: 'alice' },
  threads: [{ source: 'dsh', id: 's1' }], channel: { source: 'dsh', thread: 'dsh:s1', address: { sessionId: 's1' } } })
expect(t.id).toBe(dshTrigger({ projectId: 'p1', sessionId: 's1', messageId: 'm1', text: 'changed', operatorId: 'alice', at: NOW }).id)
const deliver = vi.fn(async () => 'sent' as const)
const kind = createDshKind({ deliver })
expect(kind.policy?.schema.parse({ allowed: [{ id: 'alice' }] })).toMatchObject({ allowed: [{ id: 'alice' }] })
expect(await kind.channel!.send({} as never, { id: 'o1', channel: t.channel!, text: 'done', kind: 'reply' })).toBe('sent')
expect(deliver).toHaveBeenCalledWith('s1', expect.objectContaining({ id: 'o1' }))
```

Also test `Settings` operator save updates `dsh` allowlist and rejects stale revision; migration helper withDshOperator preserves other policy parts. Update existing tests expecting Settings shape if needed.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/dsh-source.spec.ts`
Expected: FAIL (modules missing).

- [ ] **Step 3: Implement operator settings and DSH SourceKind**

Add `operatorId` to `SettingsSchema` with default; add settings block `operator` in `Settings` (merge updates `operatorId` and `policy.sources.dsh` via `withDshOperator`; block revision/conflict semantics same as others). Implement `src/app/operator.ts` and `src/sources/dsh.ts` per interfaces; extend `SourceChannel.send` return type in `kind.ts` and update callers compile (Outbox handling in Task 11; existing callers treat non-`gone` as sent/pending compatibly). Add JSDoc and docs tables.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/dsh-source.spec.ts tests/settings.spec.ts tests/intake.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/policy.ts src/app/settings.ts src/app/operator.ts src/sources/dsh.ts src/sources/kind.ts docs/007-architecture.md tests/dsh-source.spec.ts
git commit -m "feat: add DSH source kind and operator setting"
```

---

### Task 5: Legacy state migration

**Files:**
- Create: `src/app/project-migration.ts`
- Test: `tests/project-migration.spec.ts`

**Interfaces:**
- Consumes: `ProjectRegistry`, `HostConfigStore` (Task 1), `withDshOperator`/`projectOperatorId` (Task 4), `Store`, `ProjectEnvironmentStore`.
- Produces:
```ts
export interface ProjectMigrationReport {
  migrated: boolean; projects: string[]; warnings: string[]; backupDir?: string
}
export async function migrateLegacyProjects(options: { stateDir: string; now?: () => string }): Promise<ProjectMigrationReport>
```
- Acquire host lock (`<stateDir>/.migration.lock` or proper-lockfile) before touching state. If `projects.json` exists and no `.migration-journal.json`, return `{ migrated: false, projects: registry ids, warnings: [] }`. If legacy state exists, create consistent backup directory `<stateDir>/backups/legacy-<timestamp>/` with manifest + checksums containing each legacy SQLite via `VACUUM INTO` (or closed DB copy + WAL/SHM), `workspaces.json`, `ops-config.json`, legacy `worker-bin`/`worker-gitconfig`, and every non-default workspace DB/state; report `backupDir`. Use staging + journal `<stateDir>/.migration-journal.json`: prepare target project dirs/DB/settings in staging, migrate each project DB settings (schema, `operatorId` from old chat-intake config or `local-operator`, `withDshOperator`, audit event, `executor.directory` set to old `<oldStateDir>/work` when empty), rewrite maxWorkers precedence `min(executor.maxWorkers, workspaceQuota.maxWorkers)`, globalMaxWorkers to host-config (min across workspaces), repository binding; then move/rename staging into `projects/<id>`, move workspace dirs if present, write `projects.json`/binding files last, remove journal. On partial failure resume/rollback per journal; repeat call recovers. Missing workspace dirs are warnings not crashes; validate legacy IDs/symlinks. `work/` stays at old path for all migrated workspaces so ticket absolute paths remain valid.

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
// create alpha DB with settings executor.maxWorkers=5 and chat-intake operatorId='bob'
const report = await migrateLegacyProjects({ stateDir: state, now: () => NOW })
expect(report).toMatchObject({ migrated: true, projects: expect.arrayContaining(['default', 'alpha']) })
expect(report.backupDir).toBeTruthy()
const reg = new ProjectRegistry({ stateDir: state })
expect(reg.get('default')).toMatchObject({ repository: 'acme/widgets', maxWorkers: 3 })
expect(new HostConfigStore({ stateDir: state }).get().globalMaxWorkers).toBe(2)
expect(existsSync(join(state, 'projects', 'default', 'orchestrator.sqlite'))).toBe(true)
expect(existsSync(join(state, 'orchestrator.sqlite'))).toBe(false)
const migrated = new Store(join(state, 'projects', 'default', 'orchestrator.sqlite'))
expect(migrated.settings().operatorId).toBe('alice')
expect(migrated.settings().policy.sources.dsh?.allowed).toEqual([{ id: 'alice' }])
expect(migrated.settings().executor.directory).toBe(join(state, 'work'))
expect(migrated.keys('security:audit:').length).toBeGreaterThan(0)
migrated.close()
expect((await migrateLegacyProjects({ stateDir: state, now: () => NOW })).migrated).toBe(false)
```

Also test WAL-only recent write is in backup, missing alpha directory warns, crash after staging before registry leaves recoverable journal, partial rerun resumes, backup manifest validates checksums, and non-default alpha DB settings/operator/audit/work path migrate.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/project-migration.spec.ts`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement migration**

Follow interfaces/behavior. Reuse `Store`/`OpsService` consistency helpers where appropriate; ensure lock release in `finally`; validate project IDs `/^[a-z0-9][a-z0-9-]*$/`; never write outside `stateDir/projects/<id>` or backup dir. Add JSDoc/docs.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/project-migration.spec.ts tests/ops.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/project-migration.ts docs/007-architecture.md tests/project-migration.spec.ts
git commit -m "feat: migrate legacy single-project state with journal"
```

---

### Task 6: Per-project Setup capabilities and host environment installer

**Files:**
- Create: `src/app/project-setup.ts`
- Modify: `src/app/setup.ts` (legacy path stays for legacy Runtime/tests; add host install helper or reuse project-setup), `src/app/deployment.ts` (optional capability resolution helpers), `src/app/settings.ts` (cell-mode account change reloads cell instead of plugin restart)
- Test: `tests/project-setup.spec.ts`

**Interfaces:**
- Consumes: `ProjectEnvironmentStore`/`writeHostDispatcher` (Task 3), `ProjectRecord`, `Settings`.
- Produces:
```ts
export interface ProjectCapabilities {
  github?: { cli: string; login: string; noreply: string; repository?: string }
  feishu?: FeishuBot
  problems: SetupProblem[]
}
export interface ProjectSetupResult {
  configured: boolean; capabilities: ProjectCapabilities
  problem?: SetupProblem; feishuProblem?: SetupProblem
}
export class ProjectSetup {
  constructor(options: { hostStateDir: string; project: ProjectRecord; probe: Probe; repository?: string })
  run(settings: Settings): Promise<ProjectSetupResult>
  checkAccounts(block: SettingsBlock, settings: Settings): Promise<void>
}
export async function installHostEnvironment(options: { hostStateDir: string; machine: Machine }): Promise<{ restore: () => void; paths: HostDispatcherPaths }>
```
- `installHostEnvironment` calls `writeHostDispatcher` and applies global `PATH`/`GIT_CONFIG_GLOBAL`/git safety vars once, returning restore callback. `ProjectSetup.run` resolves GitHub/Feishu capabilities independently using absolute CLI paths and explicit subprocess env; no `writeEnvironment`/`applyEnvironment`/global env mutation. A project without GitHub config returns `configured: true` with `github: undefined` and no blocking `problem` (health shows GitHub unconfigured only when GitHub Source enabled). `checkAccounts` validates only changed capability and invokes a provided `reloadCell` callback instead of plugin restart when cell mode; legacy `Setup` unchanged for existing tests.
- `ProjectSetup` uses repository from registry argument (authoritative) not from project source config; reject/ignore repository in source config in cell mode.

- [ ] **Step 1: Write failing setup tests**

```ts
// tests/project-setup.spec.ts
const host = mkdtempSync(join(tmpdir(), 'dsh-setup-'))
const proj = join(host, 'proj'); mkdirSync(proj)
const beforePath = process.env.PATH, beforeGit = process.env.GIT_CONFIG_GLOBAL
const probe = vi.fn(async (argv: string[]) => argv.join(' ').includes('api user')
  ? '{"login":"bot","id":7}' : argv.join(' ').includes('repos/') ? '{"name":"acme/widgets","push":true}' : '')
const noGithub = new ProjectSetup({ hostStateDir: host, project: { id: 'local', name: 'Local', rootPath: realpathSync(proj), status: 'active', createdAt: NOW, updatedAt: NOW }, probe })
const result = await noGithub.run(SettingsSchema.parse({}))
expect(result.configured).toBe(true)
expect(result.capabilities.github).toBeUndefined()
expect(process.env.PATH).toBe(beforePath)
expect(process.env.GIT_CONFIG_GLOBAL).toBe(beforeGit)
```

Also test GitHub project with mocked probe resolves capabilities and uses absolute CLI; Feishu optional; account change invokes `reloadCell` callback and not `restart`; two ProjectSetup instances with different CLIs do not mutate global env; `installHostEnvironment` applies/restores env and creates dispatcher.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/project-setup.spec.ts`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement ProjectSetup and host env installer**

Implement capability resolution without global mutation; use `executable`/`Probe`/`resolveFeishuBot` logic factored so no global env needed. Extend `SettingsHost` with optional `reloadCell?: () => void`; in cell mode `Settings.save` calls reloadCell instead of `setup.restart` when setup-read fields change; legacy path keeps restart. Add JSDoc/docs.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/project-setup.spec.ts tests/deployment.spec.ts tests/setup.spec.ts tests/settings.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/project-setup.ts src/app/setup.ts src/app/deployment.ts src/app/settings.ts docs/007-architecture.md tests/project-setup.spec.ts
git commit -m "feat: add per-project setup capabilities and host environment installer"
```

---

### Task 7: Extract ProjectCell and add HostRuntime

**Files:**
- Modify: `src/app/runtime.ts` (make cell non-`Service`; add `ProjectCellOptions`; legacy path preserved)
- Create: `src/app/host.ts`
- Modify: `src/index.ts`
- Modify: `src/app/runtime.ts`/`src/app/ops.ts` (cell mode bypasses `WorkspaceManager`; project-scoped Ops stateDir/backup dirs)
- Test: `tests/multi-project-runtime.spec.ts`
- Modify: `tests/fixtures/host.ts` (add `startHostRuntime` and helpers)
- Modify: `tests/index.spec.ts` (mock HostRuntime)

**Interfaces:**
- Consumes: Tasks 1–6.
- Produces:
```ts
// src/app/runtime.ts
export interface ProjectCellOptions {
  project: ProjectRecord; hostStateDir: string; registerHttp?: boolean
  host: {
    hostStateDir: string; scheduler: WorkerScheduler
    setup: { probe: Probe; install?: () => Promise<void> }
    ensureProjectEnvironment: (project: ProjectRecord) => Promise<void>
  }
}
export class Runtime implements SourceHost { // no longer extends Service
  readonly project: ProjectRecord
  constructor(ctx: Context, inputMachine: Machine, restart: () => void, options?: ProjectCellOptions)
  // existing public members/methods remain
}
// src/app/host.ts
export class HostRuntime extends Service implements SourceHost {
  readonly ready: Promise<void>
  get registry(): ProjectRegistry
  get hostConfig(): HostConfigStore
  readonly scheduler: WorkerScheduler
  readonly cells: Map<string, Runtime>
  constructor(ctx: Context, machine: Machine, restart: () => void)
  configured(): boolean
  cell(projectId: string): Runtime | undefined
  ensureCell(projectId: string): Promise<Runtime>
  unloadCell(projectId: string): Promise<void>
  projectAction(projectId: string, action: 'pause' | 'resume' | 'archive' | 'restore'): Promise<ProjectRecord>
  stop(): Promise<void>
  // temporary legacy SourceHost facade until Task 9:
  readonly sources: SourceRegistry
  context(kind: { kind: string; health: readonly string[] }): SourceContext
}
```
- `Runtime` legacy no-options mode keeps current behavior (project id `default`, stateDir `machine.stateDir`, HTTP registration, legacy `Setup`, `WorkspaceManager` only for legacy compatibility? In cell mode bypass `WorkspaceManager`/active-workspace override and use project stateDir; cell mode uses `ProjectSetup` + host env; no `writeEnvironment`/`applyEnvironment`; `OpsService` backup/restore scoped to project stateDir/backups). `HostRuntime` constructor creates scheduler/registry after `ready`: `ready` runs `migrateLegacyProjects` first, then constructs `ProjectRegistry`/`HostConfigStore`/binding store (later Task 9), installs host environment via Task 6 `installHostEnvironment`, and loads legacy/default project if present (lazy for others). `ensureCell` refuses archived; paused loads with pause gate; `unloadCell` stops/removes; cell error isolated. `tests/fixtures/host.ts` adds `startHostRuntime()` with `directory`, `dir(name)`, `host`, `registry`, `api` (host route handler), session headers/archive/workspace mock support for later tasks; existing `startRuntime()` unchanged.

- [ ] **Step 1: Write failing multi-cell test**

```ts
// tests/multi-project-runtime.spec.ts
const h = await startHostRuntime()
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
expect(process.env.PATH).toBe(h.originalPath)
```

Also assert legacy `new Runtime(ctx, testMachine({ stateDir: dir }), vi.fn())` still starts/serves existing fixture tests; non-code projects initialize sessions/executor/effects; archived `ensureCell` throws; reloading/unloading preserves DB.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm exec vitest run tests/multi-project-runtime.spec.ts`
Expected: FAIL because `HostRuntime`/fixture missing.

- [ ] **Step 3: Refactor Runtime and implement HostRuntime**

Remove `extends Service`/`super(ctx,'orchestrator')` from Runtime; legacy path registers HTTP itself and provides SourceHost object directly to tests/source fixtures; `HostRuntime` extends Service `'orchestrator'`. Cell mode: use project stateDir (`registry.stateDirOf`), no WorkspaceManager, ProjectSetup, host scheduler/env, no global env mutation; `Runtime.initialize` installs sessions/executor/effects/passes even when GitHub is absent (capability gating); `Sessions.install` etc. adapted for cell mode. `HostRuntime.ready` runs migration before constructing registry/hostConfig; source plugin facade delegates to legacy/default cell until Task 9. Update `src/index.ts`, `tests/index.spec.ts`, fixture. Add JSDoc/docs.

- [ ] **Step 4: Run focused and existing tests**

Run: `pnpm exec vitest run tests/multi-project-runtime.spec.ts tests/index.spec.ts tests/runtime.spec.ts tests/operations-api.spec.ts`
Expected: PASS (legacy tests preserved).

- [ ] **Step 5: Commit**

```bash
git add src/app/runtime.ts src/app/host.ts src/app/ops.ts src/index.ts docs/007-architecture.md tests/multi-project-runtime.spec.ts tests/fixtures/host.ts tests/index.spec.ts
git commit -m "feat: extract project cells and add host runtime"
```

---

### Task 8: Shared scheduler lifetime, session ID namespacing, lifecycle, and worker shell identity

**Files:**
- Create: `src/app/session-ids.ts`
- Modify: `src/executor/dsh.ts` (full-lifetime scheduler lease; namespaced worker IDs)
- Modify: `src/app/runtime.ts`, `src/app/sessions.ts`, `src/app/session-view.ts`, `src/app/cleanup.ts`, `src/app/resources.ts`, `src/app/views/tickets.ts`, `src/app/views/records.ts`, `src/app/tools/main.ts`/`tool.ts` as needed
- Modify: `src/app/host.ts` (host-level DSH event listener lazy load; lifecycle; scheduler refresh; worker shell wrapper injection in Sessions)
- Test: `tests/session-ids.spec.ts`
- Test: `tests/multi-project-runtime.spec.ts` (extend)

**Interfaces:**
- Consumes: `WorkerScheduler` (Task 2), `HostRuntime`/`Runtime` (Task 7), DSH context.
- Produces:
```ts
// src/app/session-ids.ts
export type SessionRole = 'primary' | 'fallback' | 'entry' | 'worker'
export function masterSessionId(projectId: string, epoch: number, role: 'primary' | 'fallback'): string
export function workerSessionId(ticketId: string, projectId?: string): string
export function ticketOfSession(sessionId: string, projectId?: string): string | undefined
export function projectOfSession(sessionId: string): string | undefined
export function isManagedSession(sessionId: string, projectId: string): boolean
// src/executor/dsh.ts
interface ExecutorHost { scheduler?: WorkerScheduler; projectId?: string; /* existing */ }
// src/app/sessions.ts
export interface SessionRoleHost { sessionRole(sessionId: string): SessionRole | undefined }
```
- `masterSessionId`/`workerSessionId` preserve legacy default IDs (`orchestrator-<key(stateDir)>`, `worker-<ticketId>`); non-default use `superagent-<projectId>-primary-<epoch>`, `superagent-<projectId>-fallback-<epoch>`, `superagent-<projectId>-entry-<uuid>`, `worker-<projectId>-<ticketId>`. `ticketOfSession(sessionId, projectId)` returns ticket only for that project; `projectOfSession` reverse lookup. All call sites use these helpers; no `startsWith('worker-')` ownership checks.
- `DshExecutor`/`WorkerSlots` acquire scheduler lease for full worker slot lifetime: reserve/wake/person launches acquire (if scheduler present; unavailable slot throws `Later`/waits), release when slot freed on idle/stop/handoff/end; not only `launchQueued` finally. Host `scheduler.refresh()` called on config/project changes; pause/archive/remove cancels project waiters. Runtime maxWorkers uses registry project maxWorkers + host global config via scheduler, not `workspaces.active()`.
- `HostRuntime` installs DSH `agent/created`/session-open listener: resolve cwd via `registry.matchRoot`, await `ensureCell`, then call `cell.sessions.adopt(agent)`/decorate before turn; host-level listener stays during hibernate. `Sessions` adds public `adopt(agent)` and cell `sessionRole` map for primary/entry/fallback/worker. Hibernate/unload only when no active turns/effects/tickets/pending lease; `unloadCell` stops/removes cell; next event/reopen reloads and decorates.
- `Sessions.decorate` for workers wraps agent-scoped `bash`/`pwsh` tools (shadow inherited via `agent.ctx.tools.register`, call parent tool with command prefixed `export SUPERAGENT_PROJECT_ID='<projectId>'; ` / `$env:SUPERAGENT_PROJECT_ID='<projectId>'; `) so dispatcher can verify identity; only worker sessions get wrapper; tests inspect wrapped command or invoke dispatcher with injected env.

- [ ] **Step 1: Write failing ID/lifecycle tests**

```ts
// tests/session-ids.spec.ts
expect(workerSessionId('t1')).toBe('worker-t1')
expect(workerSessionId('t1', 'alpha')).toBe('worker-alpha-t1')
expect(ticketOfSession('worker-t1')).toBe('t1')
expect(ticketOfSession('worker-alpha-t1', 'alpha')).toBe('t1')
expect(ticketOfSession('worker-alpha-t1', 'beta')).toBeUndefined()
expect(projectOfSession('worker-alpha-t1')).toBe('alpha')
expect(masterSessionId('alpha', 2, 'primary')).toBe('superagent-alpha-primary-2')
expect(masterSessionId('alpha', 2, 'fallback')).toBe('superagent-alpha-fallback-2')
```

In `tests/multi-project-runtime.spec.ts`: host `globalMaxWorkers: 1`; accept manual trigger in A and B; only one worker runs initially, other waits; finishing/releasing A allows B (not 5s timer); seed same ticket ID in both cells and assert only own namespaced worker session decorated; `unloadCell` then open/event reloads and decorates existing DSH session; test `scheduler.refresh()` after raising global limit; test worker shell wrapper includes `SUPERAGENT_PROJECT_ID` (via fixture parent bash tool or command capture). Also test archived project waiters cancelled.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm exec vitest run tests/session-ids.spec.ts tests/multi-project-runtime.spec.ts`
Expected: FAIL (IDs/scheduler/lifecycle absent).

- [ ] **Step 3: Implement session IDs, scheduler lifetime, lifecycle, and wrapper**

Implement `src/app/session-ids.ts` and update all listed call sites/project-aware options (`SessionViewService`, `CleanupService`, resources/views, usage/metrics filters, Runtime archive/shutdown). Integrate scheduler lease into `WorkerSlots`/`DshExecutor` reserve/free paths and host refresh/pause cancel. Add host DSH listener/lazy load + `Sessions.adopt` + role map + worker shell wrapper. Add JSDoc/docs.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm exec vitest run tests/session-ids.spec.ts tests/multi-project-runtime.spec.ts tests/worker-scheduler.spec.ts tests/runtime-concurrency.spec.ts tests/worker-visibility.spec.ts tests/cleanup.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/session-ids.ts src/executor/dsh.ts src/app/runtime.ts src/app/sessions.ts src/app/session-view.ts src/app/cleanup.ts src/app/resources.ts src/app/views/tickets.ts src/app/views/records.ts src/app/tools src/app/host.ts docs/007-architecture.md tests/session-ids.spec.ts tests/multi-project-runtime.spec.ts
git commit -m "feat: isolate project sessions and share worker slots"
```

---

### Task 9: Shared source ingress, binding store, and Feishu/GitHub routing

**Files:**
- Create: `src/app/entry-bindings.ts`
- Create: `src/sources/feishu-router.ts`
- Modify: `src/sources/host.ts` (optional per-project hooks + legacy fallback)
- Modify: `src/sources/feishu.ts`, `src/sources/feishu-loops.ts`, `src/sources/github.ts`
- Modify: `src/app/host.ts`, `src/app/settings.ts`, `src/app/runtime.ts` (binding validation hooks, repository authoritative)
- Test: `tests/entry-bindings.spec.ts`
- Test: `tests/feishu-router.spec.ts`
- Test: `tests/source-routing.spec.ts`

**Interfaces:**
- Consumes: `HostRuntime`, `ProjectRegistry`, `ProjectSetup`, source kinds.
- Produces:
```ts
// src/app/entry-bindings.ts
export type BindingKind = 'github-repo' | 'feishu-chat' | 'feishu-dm' | 'feishu-wildcard' | 'dsh-session'
export interface EntryBinding { kind: BindingKind; key: string; projectId: string }
export class EntryBindingStore {
  constructor(options: { stateDir: string; now?: () => string })
  list(): EntryBinding[]
  find(kind: BindingKind, key: string): string | undefined
  claim(projectId: string, bindings: { kind: BindingKind; key: string }[]): void // atomic validate+replace, throws conflict
  releaseProject(projectId: string): void
  setFeishuDefault(botKey: string, projectId: string | undefined): void
  feishuDefault(botKey: string): string | undefined
}
// src/sources/feishu-router.ts
export interface FeishuBindingProject { projectId: string; status: ProjectStatus; botKey: string; cli: string; config: FeishuConfig }
export interface FeishuRouteResult { consumers: { botKey: string; cli: string; projectIds: string[] }[]; chatToProject: Map<string, string>; conflicts: string[] }
export class FeishuRouter {
  configure(projects: FeishuBindingProject[], defaults?: Record<string, string>): FeishuRouteResult
  route(botKey: string, chatId: string, direct: boolean): string | undefined
  chatBinding(botKey: string, chatId: string): string | undefined
}
// src/sources/host.ts optional hooks (keep legacy context/sources for existing tests)
export interface SourceHost {
  projects?(): { id: string; status: string }[]
  contextFor?(projectId: string, kind: { kind: string; health: readonly string[] }): SourceContext
  onProjectsChanged?(listener: () => void): () => void
  registerKind?<C extends Record<string, unknown>>(kind: SourceKind<C>): () => void
}
```
- `EntryBindingStore` persists `<hostStateDir>/entry-bindings.json` atomically 0600; `claim` validates all keys against non-archived projects (repo keys normalized lowercase; Feishu keys include resolved botKey + chatId/wildcard/dm; explicit chat conflicts with wildcard on same bot; DM default project stored per botKey; if multiple non-archived projects enable DM on same botKey and no default set or default not among them -> conflict). `releaseProject` on archive/delete; paused keeps bindings. Host validates bindings on project create/update, `Settings.save` source changes, restore; `HostRuntime` reloads router/consumers and cancels project loops on changes; route checks target project status.
- Feishu plugin uses `registerKind`/`contextFor`/`onProjectsChanged` when available, falls back to legacy `sources.register`/`context` for existing `tests/sources.spec.ts` fake hosts. One `lark-cli event consume` per resolved botKey (appId/botId from resolved Feishu capability) across projects; parse events with host-resolved bot metadata; per-project backfill/chat-name/thread polling loops; catch-all `otherChats` modeled.
- GitHub: registry `repository` authoritative; ProjectSetup/Cell deployment/Commands/GitHub Source get repository from registry; Settings save rejects changes to `source:github` config.repository when registry has repository (and project settings API rejects repository writes); registry update reloads/rebuilds poller/Commands; case-insensitive uniqueness; per-project loops via `contextFor`; paused records trigger (cell pause gate), archived excluded.

- [ ] **Step 1: Write failing binding/router tests**

```ts
// tests/entry-bindings.spec.ts
const store = new EntryBindingStore({ stateDir: join(root, 'host') })
store.claim('a', [{ kind: 'github-repo', key: 'acme/widgets' }, { kind: 'feishu-chat', key: 'cli_1:oc_a' }])
expect(store.find('github-repo', 'ACME/Widgets')).toBe('a')
expect(() => store.claim('b', [{ kind: 'feishu-chat', key: 'cli_1:oc_a' }])).toThrow('conflict')
expect(() => store.claim('b', [{ kind: 'feishu-wildcard', key: 'cli_1' }])).toThrow('conflict')
store.setFeishuDefault('cli_1', 'a')
expect(store.feishuDefault('cli_1')).toBe('a')
store.releaseProject('a')
expect(store.find('feishu-chat', 'cli_1:oc_a')).toBeUndefined()
```

`tests/feishu-router.spec.ts` tests same botKey with different CLI wrappers grouped into one consumer, explicit chat vs wildcard conflict, archived releases, paused retains, DM default/conflict, route returns undefined for unbound. `tests/source-routing.spec.ts` tests two projects GitHub repos route to correct cells; duplicate/case-variant repo rejected; paused records trigger but does not evaluate; archived stops receiving; settings save conflicting Feishu config rejected atomically; restore conflict; delete releases binding/consumer.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm exec vitest run tests/entry-bindings.spec.ts tests/feishu-router.spec.ts tests/source-routing.spec.ts`
Expected: FAIL (modules missing).

- [ ] **Step 3: Implement binding store, router, and host/source integration**

Implement `EntryBindingStore`/`FeishuRouter`; extend `SourceHost` optional hooks and update HostRuntime to register kinds into loaded/future cells, expose `contextFor`, notify project changes, validate bindings in Settings.save via callback, reload/stop ingress on project actions; update Feishu/GitHub plugins with legacy fallback; enforce authoritative repository in ProjectSetup/Runtime/Settings; add `source:github` repository write rejection and registry update propagation. Add JSDoc/docs.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm exec vitest run tests/entry-bindings.spec.ts tests/feishu-router.spec.ts tests/source-routing.spec.ts tests/sources.spec.ts tests/settings.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/entry-bindings.ts src/sources/feishu-router.ts src/sources/host.ts src/sources/feishu.ts src/sources/feishu-loops.ts src/sources/github.ts src/app/host.ts src/app/settings.ts src/app/runtime.ts docs/007-architecture.md tests/entry-bindings.spec.ts tests/feishu-router.spec.ts tests/source-routing.spec.ts
git commit -m "feat: route shared source ingress per project"
```

---

### Task 10: Host and project HTTP API plus panel project switcher

**Files:**
- Create: `src/app/http-core.ts` or export shared helpers from `src/app/http.ts` (`routes`, `match`, `RouteError`, `failure`, `sameOrigin`)
- Create: `src/app/host-http.ts`
- Modify: `src/app/api.ts` (separate HostApi/ProjectApi types), `src/client/api.ts`, `src/client/provider.tsx`, `src/client/operations.tsx`, `src/client/index.tsx`, `src/client/locales.ts`
- Test: `tests/host-api.spec.ts`
- Test: `tests/panel-projects.spec.tsx`
- Modify: `tests/service-script.spec.ts` if host state shape changes (preserve legacy fields where possible)

**Interfaces:**
- Consumes: `HostRuntime`, existing `HttpHost`/`routes`.
- Produces:
```ts
// src/app/host-http.ts
export function registerHostHttp(ctx: Context, host: HostRuntime): () => void
// Host routes under /orchestrator/api:
// GET state (host health + projects + legacy setup/load/masterId compatibility fields),
// GET/POST projects, GET/PATCH/DELETE projects/:id,
// POST projects/:id/action { action: 'pause'|'resume'|'archive'|'restore' } (open-main-session added Task 11),
// GET/PUT metrics/quota (host global), GET ops (host),
// GET/POST projects/:id/... (project routes mirroring existing routes)
```
- `registerHostHttp` enforces `ctx.webServer.host === '127.0.0.1'` + `sameOrigin`; validates project IDs against registry regex before path/DB use; archived project routes return read-only summary or 409 without `ensureCell`; paused loads with gate; host/project errors/health redact secrets and never return `env.json`/secret fields. Legacy unprefixed routes delegate to legacy/default cell (404/400 when none). Project `PUT metrics/quota` rejects `globalMaxWorkers` and updates project fields only; host quota updates call `scheduler.refresh()`. Panel adds project selector/create/actions; `provider.tsx` handles host state/project-scoped state; legacy fields preserve existing panel tests. `scripts/dsh-superagent status` remains compatible with host state legacy fields or update script+tests together.

- [ ] **Step 1: Write failing API tests**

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
expect((await h.api('GET', `projects/${id}/state`)).status).toBe(409)
expect((await h.api('POST', `projects/${id}/action`, { action: 'restore' })).body).toMatchObject({ project: { status: 'paused' } })
expect((await h.api('DELETE', `projects/${id}`)).body).toMatchObject({ removed: { id } })
expect((await h.api('PUT', `projects/${id}/metrics/quota`, { globalMaxWorkers: 1 })).status).toBe(400)
expect((await h.api('PUT', 'metrics/quota', { globalMaxWorkers: 2 })).body).toMatchObject({ globalMaxWorkers: 2 })
```

Also assert loopback/same-origin rejection (bad Host/origin/header -> 403), malformed project ID -> 400, redaction of secret in error/health, legacy unprefixed route works for legacy default or fails clearly, host state contains legacy fields (`setup`, `load`, `masterId`) for script tests. `panel-projects.spec.tsx` asserts project list/create calls.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm exec vitest run tests/host-api.spec.ts tests/panel-projects.spec.tsx`
Expected: FAIL (host HTTP missing).

- [ ] **Step 3: Implement host HTTP and panel**

Export shared route helpers; separate host/project API type maps so `Routes` doesn't require host handlers on cells; implement `registerHostHttp` with security/status checks; keep `registerHttp` for legacy cells. Update `Api` types, client `call`, provider/panel project selector/actions/locales. Update `tests/service-script.spec.ts` if needed while preserving legacy state fields.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm exec vitest run tests/host-api.spec.ts tests/panel-projects.spec.tsx tests/operations-api.spec.ts tests/http.spec.ts tests/client.spec.tsx tests/service-script.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/http.ts src/app/http-core.ts src/app/host-http.ts src/app/api.ts src/client/api.ts src/client/provider.tsx src/client/operations.tsx src/client/index.tsx src/client/locales.ts scripts/dsh-superagent docs/007-architecture.md tests/host-api.spec.ts tests/panel-projects.spec.tsx tests/service-script.spec.ts
git commit -m "feat: expose multi-project management API and panel"
```

---

### Task 11: DSH project chat entry, lease-fenced brain, fallback, and held replies

**Files:**
- Create: `src/app/dsh-sessions.ts` (`ProjectSessionManager`)
- Create: `src/app/tools/project.ts` (`orchestrator_request`)
- Modify: `src/app/context-governance.ts` (active physical session switch/checkpoint seed), `src/app/sessions.ts` (roles, tool sets, adopt), `src/app/tools/main.ts`, `src/app/runtime.ts`, `src/app/host.ts` (ensurePrimarySession/ensureFallback), `src/app/outbox.ts` (held/replay), `src/app/host-http.ts`/panel (open-main-session action/button)
- Modify: `cordis.patch.yml` (visible `dsh-superagent-project` preset), `src/app/presets.ts` (keep internal hidden)
- Modify: `tests/fixtures/host.ts` (session headers/archive/workspace attach/user messages/tool parent/receiveInCell helpers)
- Test: `tests/dsh-entry.spec.ts`
- Test: `tests/bundle-patch.spec.ts`

**Interfaces:**
- Consumes: `HostRuntime`, `Runtime`, `dsh` SourceKind/operator settings, `Sessions`, `ContextGovernor`, `EntryBindingStore`.
- Produces:
```ts
// src/app/dsh-sessions.ts
export const PROJECT_PRESET = 'dsh-superagent-project'
export interface ProjectSessionBinding { projectId: string; sessionId: string; role: 'primary' | 'entry' }
export interface BrainLease { projectId: string; logicalMasterId: string; activeSessionId: string; role: 'primary' | 'fallback'; epoch: number; leaseToken: string }
export class ProjectSessionManager {
  constructor(options: { context: Context; host: HostRuntime })
  bindSession(sessionId: string, cwd: string): ProjectSessionBinding | undefined
  ensurePrimary(projectId: string): Promise<{ sessionId: string; created: boolean }>
  ensureFallback(projectId: string): Promise<string>
  recordUserMessage(sessionId: string, messageId: string, text: string, seq?: number): Promise<void>
  recordTurn(sessionId: string, turn: number, messageId: string): Promise<void>
  claimRequest(sessionId: string): Promise<{ messageId: string; text: string } | undefined> // returns current/last message idempotently
  deliverToSession(sessionId: string, message: OutboundMessage): Promise<ChannelSendResult>
  isAvailable(sessionId: string): Promise<boolean>
  lease(projectId: string): BrainLease | undefined
  handoff(projectId: string, target: { sessionId: string; role: 'primary' | 'fallback' }): Promise<BrainLease>
}
// HostRuntime additions
ensurePrimarySession(projectId: string): Promise<{ sessionId: string; created: boolean }>
ensureFallback(projectId: string): Promise<string>
// ContextGovernor addition
switchActiveSession(sessionId: string): Promise<void> // validates/updates active physical session while keeping logicalMasterId/checkpoints
// main tools / tool host
checkLease(sessionId: string): void // throws stale lease/not active brain
```
- `ensurePrimary` resolves/creates DSH Workspace for `rootPath` (`resolveByPath`/`create`), reuses existing primary session or unarchives archived via `workspaceRegistry.unarchiveSession`, creates with `workspaceId` (or attaches via `attachSession`), consumes returned actual `sessionId` and persists in project KV/brain lease. Missing `rootPath` rejects with clear error. Extra `dsh-superagent-project` sessions in same project root bind as `entry`; preset selection logic is role-aware (primary/entry keep `PROJECT_PRESET`, fallback keeps `ROUTER_PRESET`, worker keeps `WORKER_PRESET`).
- `ensureFallback` creates/restores hidden `ROUTER_PRESET` session in project stateDir, persists lease; automatic fallback when a trigger/candidate arrives while primary unavailable; handoff sequence: freeze new brain work → cancel/drain/await old agent → checkpoint → project mailbox commit new lease/epoch/token → activate new brain; every main tool checks `checkLease(sessionId)` inside project mailbox/transaction, so in-flight old-brain tool call fails stale and cannot decide. `ContextGovernor.switchActiveSession` updates physical session while preserving logical master/checkpoint; fallback/primary switch seeds new session from checkpoint snapshot.
- `orchestrator_request` registered on primary/entry sessions (primary also full router tools; entry only request/read/status tools; `SessionsHost.sessionRole` selects). Tool claims current turn's recorded user message (prefer tool execution context message/turn if available; otherwise `turn/start`/`user/message` mapping), creates `dsh` Trigger via `dshTrigger` with operatorId, returns `{ trigger_id, card }`; repeated calls for same message/turn return same trigger/disposition; no associated message -> error. Queued/steered messages tested.
- `dsh` channel uses `deliverToSession`; if session archived/restorable returns `'held'`; Outbox keeps pending row/receipt for held, project panel exposes pending; `ensurePrimary`/unarchive replays pending messages by messageId idempotently. Permanent missing/deleted session returns `'gone'`. `open-main-session` action/API/panel button calls `ensurePrimarySession` and opens/returns session id.

- [ ] **Step 1: Write failing DSH entry tests**

```ts
// tests/dsh-entry.spec.ts
const h = await startHostRuntime()
const project = h.registry.create({ name: 'Alpha', rootPath: h.dir('alpha') })
const cell = await h.host.ensureCell(project.id)
const primary = await h.host.ensurePrimarySession(project.id)
expect(h.sessionHeaders.get(primary.sessionId)).toMatchObject({ cwd: project.rootPath, agentPreset: 'dsh-superagent-project' })
expect(h.workspaceSessions.get(realpathSync(project.rootPath!))).toContain(primary.sessionId)
await h.userMessage(primary.sessionId, 'm1', '请修复这个 bug')
const result = await h.runTool(primary.sessionId, 'orchestrator_request', {})
expect(result).toMatchObject({ trigger_id: expect.any(String), card: expect.any(Object) })
const trigger = cell.store.triggers.get((result as { trigger_id: string }).trigger_id)!
expect(trigger).toMatchObject({ source: 'dsh', human: true, addressed: 'direct', actor: { source: 'dsh', id: 'local-operator' } })
const again = await h.runTool(primary.sessionId, 'orchestrator_request', {})
expect(again.trigger_id).toBe(trigger.id)
await h.archiveSession(primary.sessionId)
h.receiveInCell(project.id, { id: 'manual-background', source: 'manual', threads: [{ source: 'manual', id: 'manual-background' }],
  actor: { source: 'manual', id: 'alice' }, human: true, addressed: 'direct', at: NOW, text: 'background', meta: {} })
const fallback = await h.host.ensureFallback(project.id)
expect(h.host.cell(project.id)!.masterId).toBe(fallback)
expect(h.host.cell(project.id)!.store.triggers.get('manual-background')).toBeTruthy()
```

Add tests: automatic fallback when trigger arrives after primary archived; reopen creates/restores primary from checkpoint and lease moves back; in-flight tool call during handoff rejected stale and no duplicate decision; entry session cannot call `orchestrator_route`; preset remains `PROJECT_PRESET` after DSH preset selection; held outbound reply retained when primary archived and replayed on reopen; queued/steered messages map to correct trigger; missing rootPath rejects; fallback/primary IDs namespaced and reverse-lookup; `ContextGovernor` logical master/checkpoint preserved across switches. Update `bundle-patch` tests for visible project preset.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/dsh-entry.spec.ts`
Expected: FAIL (manager/preset/lease missing).

- [ ] **Step 3: Implement project session manager, lease, tool, preset, and channel**

Add visible `dsh-superagent-project` preset in `cordis.patch.yml` with safe router tools/limits (read-only fs, bash/job limits, compaction, skills; no write/edit); keep internal presets hidden. Implement `ProjectSessionManager`, `BrainLease` KV/DB persistence, `ContextGovernor.switchActiveSession`, lease checks in all main tools, `orchestrator_request`, role-aware decoration/tools/preset selection, Workspace attach/unarchive/actual sessionId persistence, fallback automatic, held outbox/replay, open-main-session route/button. Add JSDoc/docs.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm exec vitest run tests/dsh-entry.spec.ts tests/dsh-source.spec.ts tests/bundle-patch.spec.ts tests/sessions.spec.ts tests/context-governance.spec.ts tests/model-surface.spec.ts tests/outbox.spec.ts`
Expected: PASS (compress prompt text if model-surface budget exceeded).

- [ ] **Step 5: Commit**

```bash
git add src/app/dsh-sessions.ts src/app/tools/project.ts src/app/tools/main.ts src/app/context-governance.ts src/app/sessions.ts src/app/runtime.ts src/app/host.ts src/app/outbox.ts src/app/host-http.ts src/client cordis.patch.yml src/app/presets.ts docs/007-architecture.md tests/dsh-entry.spec.ts tests/bundle-patch.spec.ts tests/fixtures/host.ts
git commit -m "feat: add DSH project chat entry and lease-fenced brain"
```

---

### Task 12: Host operations, backup/health/metrics, project bootstrap wiring, docs

**Files:**
- Modify: `src/app/ops.ts`, `src/app/host.ts`, `src/app/host-http.ts`, `src/app/api.ts`, `src/client/api.ts`, `src/app/runtime.ts` (project bootstrap)
- Modify: `scripts/dsh-superagent`, `docs/006-deployment.md`, `docs/007-architecture.md`, `docs/008-cookbook.md`, `README.md`, `SETUP.md`
- Test: `tests/host-ops.spec.ts`
- Test: `tests/docs.spec.ts`, `tests/class-docs.spec.ts`, `tests/service-script.spec.ts`

**Interfaces:**
- Consumes: `HostRuntime`, `ProjectRegistry`, `HostConfigStore`, `EntryBindingStore`, `OpsService`, `ProjectSetup`.
- Produces:
```ts
// HostRuntime methods
diagnostics(): Promise<{ checks: DiagnosticCheck[]; projects: Record<string, unknown> }>
backup(label?: string): Promise<BackupRecord>
verifyBackup(id: string): Promise<{ ok: boolean; checks: DiagnosticCheck[] }>
restoreBackup(id: string, options: { dryRun?: boolean }): Promise<RestoreResult>
health(): Record<string, Health>
metrics(): { projects: Record<string, unknown>; global: unknown }
// ops.ts manifest extension
export interface BackupManifest { version: 2; createdAt: string; database?: string; projects?: { id: string; database: string; files?: string[] }[]; stateFiles?: string[]; checksums?: Record<string, string> }
```
- Extend manifest/verify/restore for host+multiple project DBs: project IDs validated against registry regex, safe basenames only, reject absolute/`..`/symlink escapes using `realpath`/`lstat`; backup via live DB `VACUUM INTO`/checkpoint coordinated per cell, include `projects.json`/`host-config.json`/`entry-bindings.json`; permissions 0700 dirs/0600 files; dry-run restore does not create target dir (existing ops semantics). Host `DiagnosticCheck` uses `id` field; keep existing `OpsDiagnostics`/API shapes compatible or extend types explicitly in `api.ts`/client. Host health aggregates per-project health/errors (redacted); metrics include `projectId` labels + global aggregate. Project OpsService scoped to project stateDir (no host backups collision). Project creation/startup hook writes `operatorId`/`withDshOperator`/audit + env + host dispatcher + binding validation; legacy unbound rootPath guard. Update docs/scripts/presets descriptions; update `docs/007-architecture.md` tables so docs/class-docs pass; update `scripts/dsh-superagent status` with tests for legacy/new shapes.

- [ ] **Step 1: Write failing host ops test**

```ts
// tests/host-ops.spec.ts
const h = await startHostRuntime()
const a = h.registry.create({ name: 'Alpha', rootPath: h.dir('alpha') })
await h.host.ensureCell(a.id)
const backup = await h.host.backup('test')
expect(backup.id).toBeTruthy()
expect((await h.host.verifyBackup(backup.id)).ok).toBe(true)
const dry = await h.host.restoreBackup(backup.id, { dryRun: true })
expect(dry.restored).toBe(false)
expect(existsSync(join(h.directory, 'restore', backup.id))).toBe(false)
expect((await h.host.restoreBackup(backup.id)).restored).toBe(true)
const diag = await h.host.diagnostics()
expect(diag.checks.some(c => c.id.includes('projects'))).toBe(true)
expect((await h.host.metrics()).projects[a.id]).toBeTruthy()
```

Also test manifest rejects `../`/absolute project IDs, symlink escape in restore, malformed manifest, concurrent backup while project writes (consistent snapshot), backup permissions, project-scoped ops backup separate from host, one project error health doesn't hide other ready project, redaction in aggregated health/errors.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/host-ops.spec.ts`
Expected: FAIL (host ops methods/manifest missing).

- [ ] **Step 3: Implement host ops/health/metrics/bootstrap/docs**

Extend `OpsService` manifest/verify/restore with multi-project support, containment/realpath checks, permissions, dry-run semantics; add HostRuntime diagnostics/backup/verify/restore/health/metrics; scope project OpsService; wire project bootstrap operator/env/audit/bindings; update host HTTP/API/client types; update docs/scripts/presets descriptions and architecture tables; add JSDoc for new classes/methods.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm exec vitest run tests/host-ops.spec.ts tests/ops.spec.ts tests/docs.spec.ts tests/class-docs.spec.ts tests/service-script.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/app/ops.ts src/app/host.ts src/app/host-http.ts src/app/api.ts src/client/api.ts src/app/runtime.ts scripts/dsh-superagent docs/006-deployment.md docs/007-architecture.md docs/008-cookbook.md README.md SETUP.md tests/host-ops.spec.ts
git commit -m "feat: add host operations and multi-project docs"
```

---

### Task 13: End-to-end acceptance and full verification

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
//   global maxWorkers respected, scheduler.refresh wakes waiters, pausing alpha does not block beta;
// - same project receives DSH chat request and a Feishu trigger, assert single shared state
//   and idempotent duplicate submission creates at most one ticket;
// - archive primary DSH session, receive trigger, automatic fallback processes it,
//   pending outbound reply retained/replayed, reopen primary restores from checkpoint and lease returns
//   without duplicate decisions or stale in-flight tool success;
// - non-code local project without GitHub initializes and processes Manual/DSH request;
// - legacy migration fixture starts through HostRuntime and serves project-scoped + legacy API;
// - generated host dispatcher routes gh/lark/git per project, rejects cross-project cd/mismatch,
//   and one Feishu resolved bot starts only one event consumer.
```

Add assertions matching spec §15 items 1–7 including paused/archived binding conflict behavior, operator allowlist filtering/revocation, entry session tool restriction, workspace membership, and project root/execution overlap rejection.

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
