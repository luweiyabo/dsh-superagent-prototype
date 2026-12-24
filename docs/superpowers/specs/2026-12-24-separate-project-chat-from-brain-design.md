# Separate project chat from the hidden orchestrator brain

## Intent

Make DSH project chat behave like the Feishu conversation: the visible DSH Session is only a
conversation entry/reply stream. Internal orchestration, Worker reports, candidate cards, and
events from other Sources must never appear in a visible DSH chat Session. A project always uses
one hidden headless `dsh-superagent-router` Session as its orchestrator brain.

## Goals

- Visible project primary and entry Sessions (`dsh-superagent-project`) are chat-only entries with
  `orchestrator_request`, `orchestrator_read`, and `orchestrator_ticket_request_status`; they never
  hold the brain lease and never receive `relay`/`notice`/`steer` messages intended for the brain.
- Every project has one hidden router-preset brain in the project state directory. All Sources
  (DSH, Feishu, GitHub, manual, chat intake) share that brain and the project Engine; the brain is
  the only Session with routing/assessment/reply tools and the orchestrator prompt.
- DSH chat replies from the Outbox are appended to the originating chat Session as assistant
  messages without waking its model or starting a turn. Delivery stays idempotent by message ID.
- Existing mixed visible primary Sessions (created before this change, containing internal brain
  history) are retired and replaced by a new clean visible chat Session. A persisted chat-format
  marker distinguishes new clean Sessions from legacy mixed ones.
- Feishu/GitHub/manual traffic and replies stay on their own channels; only a DSH-originated
  request's replies are delivered into the originating DSH chat Session.

## Non-goals

- No change to Ticket/Assignment/Engine semantics, Worker execution, or Source ingress routing.
- No new client UI in DSH; the existing DSH chat renderer displays assistant messages.
- Legacy single-project Runtime behavior (non-cell mode) keeps its hidden orchestrator main Session.

## Design

### Roles

- `fallback` is repurposed as the **hidden brain** role (always active in project cells). It keeps
  the hidden `dsh-superagent-router` preset in `<project state dir>`.
- `primary` is the visible project chat Session in the project root Workspace; `entry` remains an
  additional visible chat Session. In project cells both behave as chat entries.
- `Sessions.decorate` treats only `fallback` (and non-cell legacy main Sessions) as master: full
  orchestrator prompt and `mainTools`. In cell mode `primary` and `entry` get the entry prompt and
  `entryTools`; the brain lease guard and Lease APIs apply only to the hidden brain.

### Brain lifecycle

- `ensureBrain(projectId)` always makes the hidden `fallback` Session the active brain and moves
  `ContextGovernor`'s physical Session to it; it reuses the persisted hidden Session or creates it.
- `ensurePrimarySession(projectId)` creates/restores the visible chat Session only. It does not
  hand the brain lease to it and does not retire the hidden brain.
- `StoredProjectSessions` gains `chatVersion?: 2`. When a cell loads or `ensurePrimarySession` runs
  on a persisted `primary` without `chatVersion === 2`, that legacy mixed Session is archived,
  removed from roles/entries/entry bindings, and a fresh visible chat Session is created and marked
  `chatVersion = 2`. New Sessions are created directly with the marker.
- The hidden brain is created lazily by passes/work (`ensureBrain`), not eagerly on cell load.

### Entry prompt and tools

- Add `prompts/entry.md` and an entry prompt composition path that uses shared chat safety basics
  plus entry instructions instead of the orchestrator prompt. Entry Sessions answer chat/status
  questions conversationally and call `orchestrator_request` to submit real work; they do not
  implement work or expose internal routing.
- Visible chat Sessions retain `dsh-superagent-project`; the brain keeps `dsh-superagent-router`.

### DSH Outbox delivery

- `deliverToSession` appends an `assistant/message` surface event to the target Session log with a
  deterministic message ID (`dsh-superagent:<outbox message id>`), text content, synthetic model
  source, and a compact text stream. It checks the Session's event history first to stay
  idempotent, then flushes persistence.
- It does not call `Sessions.prompt`/`followup`/`steer`, so the visible chat model is not woken and
  no user-role notice row appears. Held/gone/archived semantics stay as today.

## Verification

- Visible chat Session has only entry tools and entry prompt; hidden brain has main tools and
  orchestrator prompt.
- A Feishu request accepted by the hidden brain never delivers relay/notice/steer or appended
  chat messages to the visible DSH chat Session; its replies go only to Feishu.
- A DSH request is submitted from the visible chat Session, routed by the hidden brain, and its
  reply is appended once as an assistant message to the originating chat Session.
- Legacy mixed primary migration creates a new clean Session, archives the old one, clears old role
  and binding, and is idempotent on later loads.
