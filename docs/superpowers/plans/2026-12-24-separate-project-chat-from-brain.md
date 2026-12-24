# Separate Project Chat from Brain Implementation Plan

> **For agentic workers:** Steps use checkbox (`- [ ]`) syntax for tracking. Execute task by task; run the named tests after each task.

**Goal:** Make visible DSH project chat Sessions pure chat entries, keep one hidden router brain per project, and stop cross-channel internal messages from leaking into DSH chat.

**Architecture:** `fallback` role becomes the always-hidden orchestrator brain; `primary`/`entry` are cell-mode chat entries with entry tools and prompt. `ensurePrimary` no longer takes the brain lease and migrates legacy mixed primaries to a fresh clean Session (`chatVersion: 2`). DSH Outbox replies are appended as idempotent assistant messages instead of waking the chat model.

**Tech Stack:** TypeScript, DSH Cordis/Session APIs, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-24-separate-project-chat-from-brain-design.md`

## Global Constraints

- Keep Ticket/Assignment/Engine/Source semantics unchanged.
- Preserve legacy non-cell Runtime orchestrator behavior.
- Keep DSH reply idempotency and held/gone behavior.

## Review Focus

- Legacy mixed primary replacement must archive the old Session and never reuse it.
- Other Source events and worker reports must not reach visible chat Sessions.
- Appended DSH replies must be idempotent and not wake the chat model.
- Visible chat Sessions must still submit DSH requests and answer/status entries.
- Hidden brain must be created/reused lazily and remain invisible.

## Tasks

### Task 1: Entry prompt and role-based decoration

**Files:** `prompts/entry.md`, `src/app/context.ts`, `src/app/prompts.ts`, `src/app/sessions.ts`, `tests/prompts.spec.ts`, `tests/dsh-entry.spec.ts`.

- [x] Add `prompts/entry.md`; export `entryPrompt` and `Prompts.composeEntry`.
- [x] In `Sessions.decorate`, cell-mode `primary`/`entry` get entry prompt + `entryTools`; only `fallback` (and non-cell main) gets orchestrator prompt + `mainTools`.
- [x] Test visible primary/entry tools and hidden brain tools.

### Task 2: Hidden brain lifecycle and clean primary migration

**Files:** `src/app/dsh-sessions.ts`, `src/app/host.ts`, `tests/dsh-entry.spec.ts`, `tests/multi-project-runtime.spec.ts`, `tests/multi-project-e2e.spec.ts`.

- [x] Add `chatVersion?: 2` to `StoredProjectSessions`; set on new clean primary creation.
- [x] `ensurePrimary` creates/restores visible chat only; detects legacy primary without marker, archives it, removes role/entry binding, creates new clean primary.
- [x] `ensureBrain` always ensures/activates hidden `fallback` brain; reuse persisted hidden brain; apply on passes.
- [x] Migrate legacy mixed primary on cell load when present.
- [x] Tests for clean replacement and hidden-brain ownership.

### Task 3: DSH Outbox replies as assistant messages

**Files:** `src/app/dsh-sessions.ts`, `tests/fixtures/host.ts`, `tests/dsh-entry.spec.ts`, `tests/multi-project-e2e.spec.ts`.

- [x] Implement idempotent `assistant/message` append in `deliverToSession` (no `prompt`/wake), with deterministic ID and compact stream; flush persistence.
- [x] Track current step in session message state for appended message turn/step.
- [x] Record appended events in fixture and update reply assertions; keep held/gone semantics.

### Task 4: Isolation tests, docs, full verification

**Files:** `tests/dsh-entry.spec.ts`, `tests/multi-project-e2e.spec.ts`, `docs/006-deployment.md`, `docs/007-architecture.md`.

- [x] Add Feishu-to-DSH isolation test and DSH reply delivery test.
- [x] Update deployment/architecture docs to describe hidden-only brain and chat entries.
- [x] Run `pnpm typecheck`, targeted tests, then full `pnpm test` and `pnpm build`.
