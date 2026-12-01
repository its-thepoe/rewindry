# Rewindry — MVP Technical Specification

**Version:** 1.0 · 10 October 2026  
**Status:** Proposed engineering specification; not implemented  
**Companion documents:** `rewindry_mvp_prd_v1_3.md` (product requirements) and `rewindry_implementation_plan_mvp_v1.md` (delivery order).  
**Product:** Rewindry — a local-first, open-source visual timeline of completed coding iterations.

## 0. Reading contract

- This document specifies **how** to implement the approved Rewindry MVP. The PRD specifies **what** to build. When documents disagree about product scope, follow the PRD and log the mismatch before coding.
- Every implementation milestone must include automated tests, observable status, a working demo and evidence against its exit criteria. No placeholder integrations may be labelled supported.
- Proposed internal names, schema, durations and paths below are design decisions for implementation, **not assertions about a shipped product or guaranteed third-party capabilities**.
- **Invariant:** one *completed, changed, recognised agent user turn* produces at most one visible checkpoint; no intermediate writes produce visible dots. Non-agent edits group after inactivity. Source-only checkpoints are valid.
- **MVP is read-only:** do not implement restore, apply patch, revert, checkout, fork, historical execution, code-to-workspace copy, video export, accounts or cloud sync.
- **Amendment (plan 004 phase 9, approved 1 Dec 2026):** `rewindry export` writes a plain-file archive (images, manifests, milestones, offline viewer) to a local folder; Rewindry itself never uploads. Copying that folder anywhere is the user's own action. The archive is built so the images (`blobs/`, named by SHA-256) can be copied with an immutable-copy flag, while `index.json` and `viewer/data.js` are rebuilt as history grows and `rewindry-archive.json` is written once and never rewritten.

## 1. Supported baseline and deliberate limitations

| Area | MVP baseline | Fallback / explicit gap |
|---|---|---|
| Host | macOS user-level installation as first tested target; test a declared macOS version matrix | Linux/systemd-user and Windows startup registration are separate platform tasks; never claim verified until tested |
| Runtime | Supported active Node.js LTS (pin exact major at implementation); TypeScript, ESM | Detect and explain unsupported runtimes |
| Frontend | React application using conventional Vite HTML entry | Frameworks with custom entry handling: standalone history viewer; no promise of overlay |
| IDE/agent | Editor-neutral local file capture; boundary adapters tested separately for Cursor, Claude Code, Codex CLI | Unsupported editor, remote agent, unattached worktree: `Grouped edits`/not observed, not guaranteed one-per-prompt |
| Storage | All **project-owned** data inside `<repo>/.rewindry/` | Only daemon binary, repo registrations, service logs and locks may live in user application-data directories |
| Rendering | Up to 12 configured named route/component and viewport combinations per checkpoint; root page at 1280×800 when omitted. Plan 003 (on `main`, source 0.1.6, unpublished): passive per-screen and per-component history at mobile/tablet/desktop, up to 36 frames per checkpoint | Named targets need an app-supplied deterministic route/state and optional stable CSS selector. Passive history learns states from developer clicks and attributes components only in React development builds; other frameworks get screen-level history. Historical variants only via explicit acknowledged backfill (§9) |
| Git | Index locally reachable commits read-only | Missing commit objects/shallow history must be disclosed; Git history cannot recover uncommitted pre-install prompts |

**Important interpretation:** `one turn = one iteration` is only promised for agent editions where *outer-turn start, completion and workspace identity can actually be correlated*. A completion-only event is useful but cannot, by itself, prevent premature manual-idle checkpoint creation. Agent capability must be measured and shown per installed edition.

## 2. System layout

```text
IDE / CLI / coding agent                   Developer editor / shell
  recognised outer-turn hooks                      file writes
           |                                           |
           v                                           v
   hook adapter (tiny; fail-open)             workspace observer
           |                                           |
           +------------------+------------------------+
                              |
                       user-level daemon
                 [event journal + turn manager]
                              |
                  [checkpoint finaliser]
                       |              |
           repository .rewindry/    [Git importer]
             objects + manifests        |
             index.sqlite              |
                       +--------------+
                              |
                   read-only localhost API
                        |            |
              Vite dev overlay     standalone viewer
                        ^
                 screenshot worker
               (Playwright, dev-only)
```

### Package boundaries (proposed workspace)

```text
rewindry/
  packages/
    cli/                    # setup, status, doctor, uninstall, viewer
    core/                   # rules, digest, event types, state machine
    store/                  # immutable blobs/manifests, SQLite, migrations
    daemon/                 # watcher, event ingest, service lifecycle
    adapters/               # Cursor, Claude Code, Codex CLI adapters
    git/                    # read-only commit indexing
    vite-plugin/            # apply:'serve', dev-only overlay injection
    capture/                # Playwright screenshot queue/verification
    viewer/                 # React UI, timeline, code browser, copy
    test-fixtures/          # fake agent, fake dev server, sample repos
  examples/vite-react/
  docs/
```

Package boundaries should be a single pnpm/npm workspace if practical; avoid independent services or elaborate plugin registries until a real extension use case appears. Use narrow TypeScript interfaces between the modules.

## 3. Installation and lifecycle contract

### User-facing command

```sh
npx rewindry@latest setup
```

It must be a **single invocation** that completes setup. It may ask for permissions and must make truthful claims about capabilities. It is not acceptable to require developers to run `rewindry watch`, `rewindry init` or start a second terminal every day.

### Setup flow

1. **Preflight:** find repo/workspace root, operating system, Node version, package manager, Git status, Vite configuration and installed supported agent editions. Do not assume a monorepo root is the correct frontend application.
2. **Plan before modification:** show specific files/configurations the installer intends to change, capability limitations and whether OS startup permission is needed; request approval once for required invasive changes.
3. **Install stable binaries:** install a pinned project package for the development adapter, plus a versioned stable agent runtime in user application data. **Never register an ephemeral `npx` cache path** with the OS service manager.
4. **Register one user-level daemon:** reuse an existing healthy Rewindry daemon on that machine; add repository registration rather than starting one daemon per project. Never require elevated/system-wide installation.
5. **Configure adapters:** patch only agent-supported hook configs; preserve existing hook order and handlers. If a provider offers one exclusive callback (e.g. Codex `notify`), chain through a reversible, tested dispatcher only with consent, or report limited integration. The dispatcher must not swallow the previous callback.
6. **Configure Vite:** install a development-only plugin using a parsed AST/config-aware change where safe. Do not rewrite unknown Vite configuration formats blindly; use standalone viewer fallback when safe patching isn't possible. Prefer not to alter the existing `dev` script.
7. **Create `.rewindry/`:** config, object storage and index; add user-approved `.gitignore` rules. Snapshot the baseline eligible working state; begin read-only Git indexing.
8. **Verify:** daemon heartbeat, change observer, hook test where possible, working dev plugin registration (if dev server running), and secure local API. Print distinct statuses for Source capture / Agent boundary capture / Visual capture.
9. **Rollback partial setup:** restore exactly the files changed by the installer if setup aborts; leave pre-existing user changes untouched. Logs must explain skipped changes.

### Ongoing lifecycle

- OS login resumes the **user-level** daemon; after sleep/wake or a crash, it rescans registered projects, reconciles digests and marks observational gaps.
- Exit/restart of IDE, dev server, terminal or agent does not require manual restart.
- Source capture and agent-hook reception work even when Vite is stopped. Screenshots require a reachable, compatible **local** dev server.
- A per-project lock or SQLite-based lease prevents competing writers. The daemon performs bounded async work and does not block IDE hooks.
- `rewindry status` and `rewindry doctor` are diagnostics, **not daily operating requirements**.
- `rewindry uninstall` removes *only its own* hooks, Vite integration and service/project registration; it retains `.rewindry/` history unless the user explicitly elects to delete it.
- Rerunning setup is idempotent; upgrade and downgrade paths preserve the source history.

### Proposed daemon service

macOS: user `launchd` LaunchAgent pointing to the stable installed runtime, running under the current user. Linux: user `systemd` service once separately validated. Windows: user-level startup task or service only after suitable non-elevated lifecycle tests. Registration metadata may live outside the repo, but **checkpoint data may not**.

## 4. Core terminology and provenance

- **Raw observation:** filesystem event, hashing result or agent lifecycle event. Never creates a visible timeline dot by itself.
- **Active turn:** a uniquely correlated *outer user prompt* from a supported provider in a registered workspace.
- **Visible iteration / checkpoint:** immutable manifest of the complete eligible project source tree after a completed changed turn or grouped manual/unattributed period. One dot in the UI.
- **Baseline:** initial working state on setup, visually different from later iterations; not misrepresented as an agent prompt.
- **Git revision:** imported reachable commit, separately typed and rendered; not an agent iteration.
- **Visual:** screenshot associated with one exact checkpoint manifest, named target (route and optional CSS selector), and named viewport profile.
- **Confidence:** `confirmed` only for tested lifecycle correlation; `grouped` for quiet-time fallback; `overlap` for mixed concurrent writes.

Suggested checkpoint kinds: `baseline`, `agent_turn`, `manual_group`, `unattributed_group`, `git_commit`.

## 5. Normalised lifecycle protocol

Adapter callbacks send **events**, never private agent checkpoint databases, source blobs or prompt/transcript text. Use an append-only local journal and a tiny hook-forwarder executable that can exit without blocking the host.

```ts
type Provider = 'cursor' | 'claude-code' | 'codex-cli' | 'unknown';
type TurnStatus = 'completed' | 'failed' | 'aborted' | 'unknown';

type AgentEvent = {
  protocolVersion: 1;
  eventId: string;                 // stable dedupe key or derived hash
  eventType: 'outer_turn_started' | 'outer_turn_finished';
  provider: Provider;
  adapterVersion: string;
  occurredAt: string;              // ISO timestamp
  workspaceId: string;             // canonical registered worktree identity
  hostSessionId?: string;
  hostTurnId?: string;
  status?: TurnStatus;              // mandatory for finished events
  boundaryQuality: 'paired' | 'end_only' | 'unverified';
};
```

**Never assume missing turn IDs can be manufactured reliably across unrelated processes.** When the provider has no stable turn identifier, the adapter may correlate a start and terminal event only if a scoped single-active-turn constraint and ordering can be demonstrated in tests; otherwise mark `unverified`.

### Provider adapter mapping and verification requirements

| Provider | Candidate supported signals | Important risk | MVP support bar |
|---|---|---|---|
| Cursor IDE Agent | `beforeSubmitPrompt` and `stop` | Distinguish outer prompt vs continued loop/subagent; incomplete or changed payload IDs | Real paired-hook test, stable workspace/session correlation, duplicate/abort handling |
| Claude Code | `UserPromptSubmit`, `Stop`, `StopFailure` | Ignore `SubagentStop`; stop hooks may continue run; user interruption can lack `Stop` | Validate complete user-turn stop, status and correlation in supported editions |
| Codex CLI | `notify` `agent-turn-complete` (end-only in published config) | No universal start signal from `notify`; source idle may create dots *before* completion | Label `end_only` and **do not claim exact one-per-turn support** until a proven start/correlation mechanism exists |
| Other / unknown | Filesystem observer only | No reliable prompt boundary | Group by inactivity, label `Grouped edits` |

Hook configuration is **read-modify-write with backups** and never clears other tools' handlers. Hook failures must be fail-open and low latency. Do not store raw prompt content or assistant responses as part of Rewindry history.

### Local event transport

- Prefer restricted-permission Unix domain socket on macOS/Linux (or loopback endpoint with short-lived bearer token); Windows may require a named-pipe equivalent. API accessible only to the current user.
- Validate message schema, size limits, path and origin identity. Reject events outside registered roots.
- Hook-forwarder writes small event payloads, retries briefly on a transient daemon restart then exits successfully. Do not block the coding agent or prevent a prompt from submitting/completing.
- Events persist before state transitions; deduplicate via `(provider, workspaceId, eventId)` and completed turn key.
- Diagnostics show unsupported hook versions and last successful event time.

## 6. Turn manager state machine

Maintain an event-ordered state per `(workspaceId, provider, hostSessionId, hostTurnId or provisional scope)` and a workspace-level list of active turn leases.

```text
IDLE
  -- paired outer-turn start --> AGENT_ACTIVE
AGENT_ACTIVE
  -- writes --> AGENT_ACTIVE   [observe changes, no visible checkpoints]
  -- completed finish --> SETTLING
  -- failed / cancelled --> INCOMPLETE  [diagnostic only]
SETTLING
  -- stable final tree + changed --> COMMITTED_CHECKPOINT [one visible dot]
  -- stable final tree + unchanged --> NO_OP [no dot]
  -- source changes / conflicting active turn --> WAIT / mark overlap
INCOMPLETE
  -- timeout/reconcile --> CLOSED_UNKNOWN [no fake successful dot]
IDLE
  -- local unowned write --> GROUP_PENDING
GROUP_PENDING
  -- another write --> GROUP_PENDING [reset 15s timer]
  -- paired outer-turn starts --> FLUSH_OR_HOLD [preserve pending manual pre-turn changes]
  -- 15s quiet --> COMMITTED_GROUP_CHECKPOINT [one visible dot]
```

### Non-negotiable finalisation rules

1. **Suppression:** no manual idle timer may finalise a checkpoint while a **known active** agent turn affects that checkout. A 60-second pause inside one turn still yields zero intermediate dots.
2. **Completion:** after a confirmed outer-turn end, wait for all observed writes to quiesce (short settling window, e.g. 1–3 seconds), compute the final eligible manifest and compare with its parent. If unchanged, emit nothing.
3. **Deduplication:** unique index on `provider + workspace + host session/turn identity` where available. Duplicate stop hooks, retries or process restarts must not duplicate dots. For events without a stable ID, confidence stays unverified and event replay must be idempotent on the journal sequence.
4. **Subagents:** subagent completion, file-edit notifications, test commands and assistant-message callbacks are not outer-turn completion.
5. **Failed/aborted turn:** retain a diagnostic/recovery record if needed, but no normal completed-agent dot. A subsequent manual edit must not be silently attributed to the failed prompt.
6. **Missing finish:** a stale active turn becomes `status_unknown`, with observational-gap messaging; never silently turn it into several purportedly completed prompts. A deliberate, explicitly labelled grouped-edits fallback can be offered after reconciliation.
7. **Concurrent agents:** snapshot reflects the *shared checkout state*, not proof of exclusive ownership. Mark `overlap` and avoid falsely attributing individual files; do not guarantee distinct screenshot fidelity if one agent writes during the other's capture.
8. **Cross-turn boundaries:** for back-to-back prompts, settle the first before attributing later writes, when the provider exposes reliable ordering; otherwise mark ambiguous rather than claiming a verified first-turn screenshot.
9. **Manual grouping:** use **15 seconds of eligible-write inactivity** as a configurable first default; origin is `manual_group` only when independently established, else `unattributed_group`.
10. **No-change turns:** a user prompt that makes no net eligible change creates no visible dot.

### Example run: one dot

```
13:00:00 outer_turn_started (Cursor, Turn A)
13:00:01 writes Dashboard.tsx
13:00:10 writes dashboard.css
13:00:40 edits Dashboard.tsx again
13:01:10 writes icon.svg
13:01:45 outer_turn_finished (Turn A, completed)
13:01:47 source stable; manifest differs from parent
13:01:47 CHECKPOINT agent_turn / A published (one dot)
13:01:48 screenshot queued (only if dev preview is active)
```

There must be **no** visible checkpoint at 13:00:10 or 13:00:40.

## 7. File observer and immutable source storage

### Eligibility and isolation

- Watch registered project roots and known eligible paths; exclude `.rewindry/`, `.git/`, `node_modules/`, build output, generated assets, secrets, environment/config credentials and oversized binaries by default.
- Config-driven allowlist/denylist; ignore patterns and symlink safety checked before reads. Do not follow symlinks that escape the registered root.
- Worktrees are **distinct workspace IDs**. Only worktrees actively registered and watched have coverage; discovering a linked worktree is not the same as observing it.
- On filesystem overflow/missed-event suspicion, rescan eligible files and record a capture-gap status.
- Treat atomic editor saves (temp file + rename), deletes and changes across folders as ordinary tree changes; never infer the application state from a single changed file alone.

### Manifest and object strategy

- Content-addressed objects `objects/<first-two-hex>/<sha256>`; hash exact eligible file bytes; store compressed content if useful, with a stable codec identifier.
- A checkpoint is a canonical, deterministically ordered manifest of **every eligible file** at the end of the iteration, mapping relative path, mode, size and blob digest. Manifest itself receives a SHA-256 digest. This reconstructs source for code inspection, including unchanged files without duplicating bytes.
- Write object to temporary file, flush, atomically rename, then write manifest and commit index transaction. A checkpoint isn't visible until its referenced objects are verified.
- Build digest must be computed over eligible files; omitted secrets and environment data mean screenshot fidelity is **source association**, not proof of deterministic runtime output.
- Diff against the prior comparable checkpoint using path sets and blob digests; Git commits use Git's revision graph rather than pretending to be linearly related to local turns.
- Immutable references; corruption or missing blobs become `unavailable`, not fabricated content. Background garbage collection must preserve all blobs reachable from retained manifests.
- Background hashing, rate limits and size budgets avoid blocking the editor.

### Suggested project directory

```text
my-project/
  .git/
  src/
  package.json
  .rewindry/
    config.json
    index.sqlite
    manifests/<checkpoint-id>.json
    objects/ab/<sha256>
    previews/<checkpoint-id>/primary.json
    previews/<checkpoint-id>/primary.png
    previews/<checkpoint-id>/<target-id>--<viewport-id>.png
    journal/events.jsonl
    cache/
    tmp/
```

All persistent **project history** is under `.rewindry/`. The SQLite index must be rebuildable from immutable manifests and an event journal as far as possible. Include format/schema version in each manifest.

## 8. Database model

Prefer SQLite with WAL while daemon runs; use prepared queries and explicit transactions. Conceptual schema (types may be adjusted during implementation with versioned migrations):

```sql
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  relative_identity TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  capture_state TEXT NOT NULL
);

CREATE TABLE agent_turns (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  session_key TEXT,
  host_turn_key TEXT,
  start_event_id TEXT,
  finish_event_id TEXT,
  state TEXT NOT NULL,
  boundary_quality TEXT NOT NULL,
  began_at TEXT,
  finished_at TEXT,
  CHECK (state IN ('active','settling','completed','failed','aborted','unknown'))
);
CREATE UNIQUE INDEX ux_agent_turn_identity
  ON agent_turns(workspace_id, provider, session_key, host_turn_key)
  WHERE host_turn_key IS NOT NULL;

CREATE TABLE checkpoints (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  parent_id TEXT,
  tree_digest TEXT NOT NULL,
  manifest_path TEXT NOT NULL,
  agent_turn_id TEXT UNIQUE,
  git_oid TEXT,
  attribution TEXT NOT NULL,
  created_at TEXT NOT NULL,
  source_state TEXT NOT NULL DEFAULT 'available'
);
CREATE INDEX ix_checkpoint_workspace_time ON checkpoints(workspace_id, created_at);

CREATE TABLE checkpoint_files (
  checkpoint_id TEXT NOT NULL,
  path TEXT NOT NULL,
  blob_digest TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  PRIMARY KEY (checkpoint_id, path)
);
CREATE INDEX ix_checkpoint_files_path ON checkpoint_files(path);

CREATE TABLE previews (
  id TEXT PRIMARY KEY,
  checkpoint_id TEXT NOT NULL,
  route TEXT NOT NULL,
  viewport_key TEXT NOT NULL,
  status TEXT NOT NULL,
  image_path TEXT,
  verified_tree_digest TEXT,
  failure_reason TEXT,
  captured_at TEXT,
  UNIQUE(checkpoint_id, route, viewport_key)
);

CREATE TABLE events (
  event_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  provider TEXT,
  event_type TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  received_at TEXT NOT NULL
);
```

**Migration constraint:** support creating fresh stores, upgrading compatible stores and refusing unknown newer schemas with a readable error (rather than corrupting them).

**Implemented schema v3 (plan 003, `migration-003-ui-history.ts`):**
- `ui_states` holds one row per route plus visible-component set. Landing states use a fixed set, so they are keyed by URL alone. Each row stores its origin (learned or configured), path, current components and modules, active/path_broken status, and first/last seen times.
- `screen_frames` holds one row per checkpoint, state and profile. Each has a status (captured, unchanged, path_broken, skipped or failed), an image digest, the checkpoint it is unchanged from, a capture mode (live or replayed) and a reason. Checks keep status, digest and unchanged-from consistent.
- `component_versions` holds one row per component instance in a frame: crop digest, unchanged-from and box.
- Images live content-addressed in `.rewindry/visuals/<sha256>.png`.
- Older running runtimes refuse v3 stores, so a runtime upgrade must accompany the first v3 write. Imported Git commit records can use a separate `git_commits` table with all parent edges rather than forcing multiple parents into `checkpoints.parent_id`.

**Implemented schema v4 (plan 004, `migration-004-capture-lanes.ts`, on `main` as source 0.1.7, unpublished; npm `latest` is 0.1.5):**
- `screen_frames` is rebuilt (SQLite cannot change a CHECK in place) by the documented procedure: foreign keys off outside the transaction, copy, drop, rename, `foreign_key_check` before commit, foreign keys restored in `finally`. It adds the status `not_applicable`; `reason_code` (`selector_missing`, `click_path_failed`, `route_error`, `timeout`, `page_error`, `compiler_error`, `over_budget`, `storage_full`, `declared_not_applicable`, `other`); `profile_fingerprint` (the lane); `render_json`; `pixel_digest`; and `image_format` (`png` or `webp`, present exactly when there is an image). v3 rows get the fingerprint `v3:<profile id>`, format `png`, and reason codes mapped from their status.
- `component_versions` gains `pixel_digest` and `image_format`. `ui_states` gains `declared_id` (unique when set).
- New tables: `capture_runs` (one row per capture attempt: mode live, replayed or milestone; outcome running, completed, preview_unavailable, source_moved or error; reason; counts); `milestones` (name, note, verdict explored/rejected/approved/shipped); and `milestone_frames` (per state, `profile` or `sweep` kind, label, status, image, render settings).
- Images live at `.rewindry/visuals/<sha256>.png` or `.webp`, named by the stored bytes.
- 0.1.6 and older runtimes refuse v4 stores, so the first v4 write needs the matching runtime. Tests cover v1, v2 and v3 to v4 with data, a rerun no-op, and a forced failure partway through that leaves an intact v3 store.

## 9. Visual capture — exact checkpoint association

The browser screenshot is a **record of one finalised iteration**, not a recording of all edits.

### Pipeline

1. Turn/group finaliser commits checkpoint `C` with immutable `tree_digest=D`.
2. If a configured Vite dev preview is **already active** and permitted, enqueue one visual job for checkpoint `C`, then capture each configured target/profile combination sequentially; a bounded retry does not create new jobs or dots.
3. Wait for the dev-server readiness signal and HMR settle (including page-load and selected fonts-ready checks). The UI overlay must be hidden or excluded from the screenshot.
4. Re-hash the eligible source tree immediately **before** capture. If different from `D`, record `source_changed` and mark the checkpoint visual unavailable; do not display the latest UI as the old checkpoint.
5. For each combination, a fresh isolated browser context navigates to its same-origin local route, applies the named viewport/device-emulation settings, and captures the page viewport or exactly one match for its CSS selector. Named-target capture does not click app controls; only passive screen history (below) replays clicks the developer made. Never hit production services. The first successful variant is also stored as `primary.png` for old clients.
6. Re-hash immediately **after** the image is taken; attach only if both hashes equal `D`, the dev preview belongs to the intended registered workspace and route, and no readiness error was observed. Persist as `.webp` or `.png` plus metadata. Otherwise discard image and record an explicit status.
7. Handle rapid sequential turns with back-pressure. If current source has moved on, old source-only dots stay navigable; **automatic capture must not execute earlier source or backfill missing images** (only the explicit backfill command may).

**Limits of verification:** Matching source digests does not guarantee the pixels are deterministic if the app uses remote APIs, local storage, date/time, random data or unseen environment files. The UI labels a capture `Recorded during development`, not a perfect deterministic reconstruction. Preview setup must support explicit local/test data assumptions.

### Capture statuses

`pending`, `recorded`, `waiting_for_preview`, `source_changed`, `preview_unavailable`, `readiness_timeout`, `blocked_by_configuration`, `unsafe_remote_dependency`, `capture_failed`.

### Screenshot settings (MVP)

- `preview.targets` configures named routes and optional CSS selectors, each with named viewports; an absent target list preserves the root-page 1280×800 behavior. At most 12 target/profile combinations are accepted per checkpoint.
- A named component selector must match exactly one DOM element on a deterministic local route/state that the app provides. Named targets do not discover components, click UI controls, or inject app code to create state.
- Width/height are integer pixels from 1 through 4096; IDs use lowercase letters, numbers and hyphens; IDs are unique within target and viewport lists. Each image records its route, selector, viewport/device settings, status, reason and filename.
- The viewer and overlay provide accessible screen/component and viewport selectors for the current iteration. Selection is preserved through navigation; an unavailable variant is named as missing and is never replaced silently by a different image. The timeline remains one dot per source checkpoint.
- Historical preview records with only `route`, `viewport` and `primary.png` remain readable as one default page/Desktop variant. Existing checkpoints are immutable and are not retroactively captured by normal operation.

### Passive screen and component history (plan 003, on `main`, source 0.1.6, unpublished)

**Learning:**
- The Vite plugin always injects a serve-only recorder (`/__rewindry/recorder.js`, wrapped with the component collector). It injects the widget only when `preview.widget` is not `false`.
- The recorder observes trusted clicks, Escape and `select` changes, plus URL changes. Each click is stored as up to three locators: `data-testid`; role plus accessible name (never from editable fields); and a short CSS path, each with a match index.
- It saves a state when a step makes a component appear that was not visible before, and saves the landing state of each URL. A URL change starts a fresh state that replays by loading that URL.
- Path compaction: after each settle, if the visible component set equals one already reached since the URL loaded, the path resets to that screen's earlier (shorter) path. Open-and-dismiss steps, Escape and no-op clicks therefore drop out. Clicks less than the 300 ms settle window apart are recorded together, and a click that changes app state without changing the component set is dropped. Routes beginning `//` or containing a backslash are refused, since they resolve to another host.
- Route carry-over: a URL change detected after a click keeps the steps so far, and the report's path starts with `{ action: 'load', route: <URL where the steps began> }` (allowed only as step 0, same route rules). Replay loads that URL and performs the remaining steps; the state is still keyed by its current URL and component set. Load-time redirects and Back/Forward (`popstate`) reset the path to the new URL.
- Reports go to `POST /__rewindry/states`, which accepts only loopback, same-origin JSON (≤128 KiB) passing a strict allowlist parser. Equivalent states merge, keeping the shortest path. A working path repairs a broken one.
- Learned states are capped at 200. The cap evicts the least recently seen learned state that has no frames; history is never deleted to make room.
- Rewindry's own capture contexts set `__rewindryCapture`, so they never teach the recorder.

**Attribution:** `component-collector.js` runs in the captured page. It walks React development fibers from each root and credits each component to the first stack frame after React's own `jsxDEV`/`createElement` (or JSX wrapper) frames in an owned fiber's `_debugStack` (React 19). On React 18 it uses the owned fiber's `_debugSource.fileName`, an absolute path that the capture and the learning endpoint make relative to the served root; files outside it are dropped. It returns per-instance document boxes (including portal content) and occurrence indexes. A `position: fixed` element covering the whole viewport that is empty (a sheet or dialog backdrop) or has a transparent background (a layer that only positions a panel) is left out of its component's box unless it is all that component draws, so the crop is the panel and the page behind cannot create new versions. A full-viewport overlay with its own background keeps the whole viewport. Production builds contain none of this.

**Capture:**
- After a checkpoint's legacy capture succeeds, the runtime queues per-screen capture, one browser at a time.
- The landing route (seeded as a state, so it has history without any browser visit) comes first. Next come states whose components or loaded modules include a changed file, falling back to the most recently used states.
- Default profiles are mobile 390×844 @2x touch, tablet 768×1024 @2x touch and desktop 1280×800 @1x (`preview.profiles`, at most 6). The budget is 36 frames per checkpoint, and touched states over budget are recorded as `skipped`.
- Each frame uses a fresh capture-marked, loopback-only context. It replays the path step by step, falling back through locators; an unmatched step yields `path_broken`. The page then settles and scrolls to the top, the component map is collected, and a full-page PNG is taken.
- Component crops are cut in device pixels. When the document does not scroll but an inner container hides more content than the page, the renderer scrolls that container a viewport at a time (up to 8 extra screenshots). Each component is cropped from the first screenshot that shows it whole, otherwise the one showing most of it. The frame itself stays the first viewport.
- Frames and crops identical to the previous version for that state/profile (or component instance) are recorded as `unchanged`, pointing at the first identical version.
- The run is published only if the source digest and preview server identity/generation are unchanged across it.
- Visuals share the 256 MiB budget with legacy previews, with a 4 MiB limit per frame.

**Review:** the standalone viewer's **Screens** page (`/history`) uses these GET-only routes: `/api/history`, `/api/history/frames?state=&profile=`, `/api/history/components?key=&state=&profile=` and `/api/visuals/<sha256>.png`. The image route serves only digests referenced by a recorded frame or crop.

**Backfill:** the explicit backfill command also replays learned states against each checkpoint's isolated historical server. It checks the historical identity endpoint and the temporary tree's digest, and records frames as `replayed`. Replays never change a state's current components or path status.

**Known limits:**
- Clicked states are keyed by their visible component set, so a dialog that gains a child component is relearned as a new state.
- Relinking: write-time dedup compares with the nearest earlier image, so rendering out of checkpoint order (backfill after live capture) left identical later images marked as changes. After each capture run, every rendered state/profile series is walked in checkpoint order: an image identical to the previous one becomes `unchanged` from the first of that run, and a changed one becomes `captured`. Images are never altered; no schema change.
- Recorder settle: the recorder waits for DOM quiet, then two animation frames or 200 ms, whichever comes first, because browsers pause animation frames in background tabs and hidden panes.
- Retirement: a learned state still marked `path_broken` whose path failed at every breakpoint in each of its last three live updates is left out of live and replayed selection (not rendered, not counted as skipped). The landing page is never retired. Any later visit that reports the state again makes it `active`.
- Menu counts: `/api/history` reports `changed` as the number of iterations with a real change, for screens (captured frames) and components (changed crops), not the number of rows across breakpoints, screens and copies.
- Manifest paths: new checkpoints record `manifests/<id>.json`, relative to `.rewindry`. Manifests are always read from the store's own `manifests/` folder; an absolute path recorded by earlier versions is accepted when it names `.rewindry/manifests/<id>.json`, so a copied or moved store reads its history without rebasing. `setup --rebind-moved` rewrites old rows to the relative form. No schema change.
- Repeated components are matched by occurrence order. The Screens page follows one occurrence at a time (an *Instance* picker appears when a screen has several) and defaults to the screen where one occurrence changed in the most iterations at one breakpoint (ties: fewer occurrences, then more captured iterations), so rows from many copies or breakpoints are never pooled.
- Hover-only and typed-input states are not learned.
- Only Chromium is verified.

### Local per-turn capture (plan 004, on `main` as source 0.1.7, unpublished)

This supersedes parts of the plan 003 capture above.
- **Every update is attempted and recorded.** Screen capture is queued after the legacy thumbnail job settles, whatever its outcome (not only after a successful thumbnail). Each attempt opens a `capture_runs` row before anything can fail, and finishes it as `completed` (with counts, including retired and not-applicable screens), `preview_unavailable` (dev server unreachable, stopped mid-run, or another app answering), `source_moved` or `error`. A runtime start marks runs left `running` for over 10 minutes as `error` ("Interrupted (daemon stopped)"). `status` summarises the last 7 days of live runs; `doctor` warns when the last 3 did not complete, or when updates in the last 24 h have no run.
- **Settings and lanes.** A checked-in `rewindry.capture.json` (see §12) wins over `.rewindry/config.json` `preview.profiles`, which wins over the defaults: mobile 390×844 (touch, `device:iPhone 13` user agent), tablet 768×1024 and desktop 1440×900, all DPR 1. A frame's lane is the first 16 hex characters of SHA-256 over its width, height, DPR, mobile and touch flags, user agent and capture area. History, dedup, relinking and compare never cross lanes. The Chromium version is stored in `render_json` but is not part of the lane. Backfill uses today's file.
- **Frames.** One viewport by default (a declared screen may ask for the full page, which is its own lane). Crops of components below the fold come from extra shots that scroll the document a viewport at a time (or the largest inner scroller), at most 8, each recording its scroll offset. Before the screenshot: network idle, `document.fonts.ready`, an optional readiness selector (missing gives `failed`/`timeout`), then DOM quiet. Optional frozen clock (`page.clock.setFixedTime`) and magenta masks; `caret: 'hide'`.
- **Dedup and storage.** Unchanged means an equal pixel digest (SHA-256 over width, height and RGBA) in the same lane. v3 PNG rows get their pixel digest the first time their lane is used. Changed images are encoded to WebP (quality 0.8) in the capture Chromium, in one batch per frame; the smaller of WebP and PNG is stored, and a failed encode stores PNG. Measured on Chromium 156: a 1440×900 dashboard frame went from 161,832 B PNG to 66,000 B WebP (40.8%), and a 358×342 crop from 19,738 B to 8,740 B (44.3%).
- **Declared screens and gaps.** `screens[]` entries are seeded as configured states keyed by `declared_id`. They are always selected right after the landing page, are never retired, and keep their history when removed from the file. A profile in a screen's `notApplicable`, or covered by a route rule, is recorded `not_applicable` and never rendered. A declared `selector` that is missing, or hidden where not declared not applicable, gives `path_broken`/`selector_missing` with a hint; a visible one is cropped as the component `declared:<id>#<id>`, also on pages without React. Not-applicable frames count neither as success nor failure for path repair or retirement. A gap is never filled with an older image.
- **Review routes (GET only).** Frames and versions carry `profileFingerprint`, `render`, `reasonCode` and `imageFormat`. `/api/history/lanes?state=&profile=` lists a series' lanes. `/api/history` adds `coverage` (14 local days), `latestRun`, `retired` and `milestones`. `/api/visuals/<sha256>.(png|webp)` serves only referenced digests under their stored extension, with an immutable cache header. `/api/milestones` and `/api/milestones/frames?milestone=&state=` list milestones and their frames.
- **Viewer.** Day groups with "Jump to date" (over 3 days); lane dividers and renderer marks; a "Show gaps" toggle with neutral hatched not-applicable tiles and red-edged broken tiles; a coverage strip when an update was missed; and compare modes: Side by side, Swipe, Onion skin and Difference (client-side, per-channel threshold 8, half resolution over 4 MP). Pixel modes are offered only within one lane.
- **Milestones.** `rewindry milestone add <checkpoint|latest> --name --verdict [--note] [--run-historical-source]` captures the landing page, declared screens, and learned screens with a frame at that iteration. It takes profile frames at the milestone DPR (default 2) and a width sweep (default 320–1920 px by 100) at DPR 1, all lossless PNG, at most 400 frames. All frames are rendered first; nothing is written if the source or the dev server moved, or if the 256 MiB budget would be exceeded. The working copy is captured live. Other iterations need the flag and replay in backfill's isolated temporary copy.

### Historical visual backfill

- Trigger: only `rewindry backfill --run-historical-source` (optionally `--last N` for the newest N checkpoints). Without the acknowledgement flag the command exits nonzero before any write. Setup, daemon start and Vite startup never run historical code.
- Input: each checkpoint's files are read with `WorkspaceStore.readFile` and materialized under a unique `.rewindry/tmp/<checkpoint>-*` directory after path validation; the materialized digest must equal the checkpoint digest. Manifest/object corruption stops the run. The directory is removed in `finally`.
- Named config: `preview.viteConfig` (a project-relative `.ts`/`.js` path; absolute, dot-prefixed and `..` paths are refused) is added to the snapshot include policy and passed to Vite as `configFile`; `preview.viteConfigLoader` (`bundle`/`runner`/`native`) is passed as `configLoader`. A checkpoint that did not save the named file is served with today's copy, copied into the temporary tree outside its file list (so the source digest is unchanged) and reported per checkpoint.
- Capture pages: the widget script returns early when `__rewindryCapture` is set, and replay also hides any `#rewindry-overlay-root` before the first step, so a widget served by an older plugin or enabled because the temporary tree has no `.rewindry/config.json` cannot intercept replayed clicks (it covered bingo-demo's bottom welcome button at mobile and tablet).
- Retry: a frame with an image (`captured`/`unchanged`) is final; `path_broken`, `failed` and `skipped` frames are re-rendered by a later run and replaced in the same transaction as the new row.
- Shutdown: before closing a historical server, backfill waits (up to 30 s) until Vite's dependency optimizer has no `deps_temp_*`/`deps_ssr_temp_*` bundle in progress; closing mid-bundle made Vite 6.4 throw an unhandled `reading 'imports'` error that ended the process and left a cache in `.rewindry/tmp`.
- Execution: the checkpoint's own Vite config runs on `127.0.0.1` with an ephemeral port, an isolated cache dir, no proxy, and a symlink to the active project's installed `node_modules`. A dedicated identity endpoint (`/__rewindry/backfill-preview`) replaces the normal preview proof. No package-manager install or package script runs.
- Capture: the current `preview.targets` catalogue is applied with the existing loopback-only, fresh-context, digest/generation-stability, 4 MiB per-image and 256 MiB total guards.
- Publication: successful pairs are skipped; new or failed pairs are (re)attempted. Targets carry `captureMode: "replayed"` and `replayedAt`. An existing `primary.png` is never replaced; the first successful replay becomes `primary.png` only when none exists. Images and JSON are written atomically. Checkpoint manifests, digests, `createdAt` and Git refs are unchanged; no timeline entries are added.
- API: both iteration APIs pass `captureMode`/`replayedAt` through on targets and add `previewCaptureMode: "replayed"` only when `primary.png` came from a replay, so live and legacy payloads are unchanged.
- UI: both viewers show **Replayed from saved source** with a note that omitted runtime inputs can change pixels, only while a replayed image is displayed. Failed replays stay source-only with their reason.
- Only `127.0.0.1`/localhost URLs in default setup; no production websites, accidental external DNS requests or automatic cloud upload.
- Browser session uses no persisted authentication unless developer explicitly configures safe local test state.
- Fixed timeout with retry budget; missing visual does not block the source checkpoint.
- `captureEveryFinalisedCheckpoint=true` when compatible dev server is available, **never** capture intermediate writes.

## 10. Git history import (read-only)

- Query locally reachable refs/commit parents using read-only Git commands; preserve commit OIDs, parents, timestamps and changed paths.
- A commit becomes a **Git history node**, not a completed agent turn. UI must distinguish Git and local checkpoints.
- Lazily retrieve source blobs/diff from Git when viewing commits. If an object disappears after GC/rebase, display `source unavailable` and an appropriate cause. Optional materialisation into `.rewindry/` can be added when required for offline portability.
- Shallow clones and missing ancestry are reported, not guessed. Do not run `git fetch` by default or change branches/working tree.
- Git repository itself may be absent: local snapshots still work, no Git importer.
- If Git histories branch/merge, preserve graph parents in expanded view; the compact timeline can show only selected branch/context and must not invent a single total order of ancestry.

## 11. Local API, browser overlay and code copy

### API boundary

The agent service offers read-only HTTP endpoints on **loopback only** for the viewer. Use a per-session access token/capability, restrictive Origin policy, Host validation and path sanitisation; avoid a public network interface. Mutation endpoints are not present in MVP.

Implemented viewer routes for screen history (plan 003) are listed in §9. The original illustrative routes follow (not an already published API):

```text
GET /v1/status
GET /v1/workspaces/:id/checkpoints?cursor=...&limit=...
GET /v1/checkpoints/:id
GET /v1/checkpoints/:id/files?path=...
GET /v1/checkpoints/:id/diff?base=...&path=...
GET /v1/checkpoints/:id/previews?route=...
GET /v1/previews/:id/image
GET /v1/events/stream             # SSE with read-only checkpoint/status notifications
```

For every route: validate workspace access, checkpoint ID, canonical path inside approved manifest, size limits and excluded/private paths. Never use an arbitrary filesystem path from URL as a file read. Escape displayed source; do not interpret code as HTML. Copy uses the selected immutable blob or diff, **never** the current workspace file.

### Browser overlay

- A Vite plugin with `apply: 'serve'` and controlled `transformIndexHtml` injection creates the hidden trigger in supported browser development previews. When a framework bypasses standard HTML transformation, fall back to standalone viewer.
- Default bottom-centred compact pill, one dot per visible iteration. Hide/show keyboard shortcut and click trigger. Dot click displays **recorded image**, not live historical code execution.
- Hover/focus thumbnail and metadata: time, kind, provider/confidence, changed-file count, visual status. Expansion opens read-only file/code/diff drawer with Copy selection/file/diff.
- Play/Pause advances finalised checkpoints like a slideshow (suggested default one frame/second); source-only dot gets an explicit placeholder.
- Accessibility: keyboard Left/Right, Home/End, Space, Escape; focus rings, screen-reader labels, reduced-motion support, touch-friendly hit areas and responsive scrolling/virtualisation for 1,000+ dots.
- Support one-click standalone viewer when dev preview is stopped; source-only history must still be browsable.

### Network exposure prevention

A Vite dev server may run on a public/LAN interface. **Do not blindly proxy historical source endpoints through Vite.** Keep the local history service bound to loopback; block requests from non-loopback contexts and enforce an explicit browser-origin allowlist/capability handshake. If safe local access cannot be established, hide source-copy features in the overlay and launch a separate secured loopback viewer instead. Ensure Rewindry is absent from production output and from build-time bundle entrypoints.

## 12. Configuration file (proposed)

```json
{
  "schemaVersion": 1,
  "workspace": { "root": ".", "displayName": "my-project" },
  "capture": {
    "manualQuietMs": 15000,
    "agentSettleMs": 2000,
    "include": ["src/**", "public/**", "package.json", "*lock*"],
    "exclude": [".rewindry/**", ".git/**", "node_modules/**", "dist/**", "**/.env*", "**/*secret*"],
    "maxFileBytes": 5242880
  },
  "agents": { "cursor": "auto", "claudeCode": "auto", "codexCli": "detect" },
  "git": { "indexReachableHistory": true, "fetchRemote": false },
  "preview": {
    "enabled": true,
    "baseUrl": "http://127.0.0.1:5173",
    "route": "/",
    "viewport": { "width": 1440, "height": 900 },
    "timeoutMs": 10000,
    "widget": true,
    "profiles": [{ "id": "mobile", "label": "Mobile", "width": 390, "height": 844, "isMobile": true, "hasTouch": true, "deviceScaleFactor": 2 }]
  },
  "storage": { "maxLocalBytes": 2147483648 },
  "privacy": { "telemetry": false, "remoteUpload": false }
}
```

**Implemented: `rewindry.capture.json` (plan 004, on `main`, source 0.1.7).** A checked-in, project-root file for settings that must match across machines; per-machine values (`preview.url`, `appId`, `route`, `widget`, `viteConfig`) stay in `.rewindry/config.json`. Version 1 keys: `schemaVersion` (required, `1`), `profiles` (1–6, the `preview.profiles` shape plus `userAgent`, a literal or `device:<Playwright device>`), `readiness` (`selector`, `timeoutMs` 500–20000, default 5000), `noise` (`freezeTime` ISO, `mask` up to 20 selectors), `screens` (up to 100: `id`, `route`, `selector`, `notApplicable` profile IDs, `fullPage`, `mask`), `notApplicable` (route rules), and `milestone` (`deviceScaleFactor` 1–3, default 2; `sweep` `from`/`to` 200–4096, `step` 10–1000, `height`, at most 40 widths). Unknown keys, duplicate screen IDs, routes not starting with a single `/`, unknown profile IDs and invalid times are refused. A broken file fails the capture run instead of falling back to other settings. It is included in checkpoints.

Schema defaults are a starting point; do not claim glob patterns cover every secret. Treat rules as a best-effort barrier plus an explicit warning when files might contain credentials. User-config changes must be validated and versioned. Only user-owned project configuration and history live inside `.rewindry/`.

## 13. Status, failures and recovery

Display truthfully:

| Condition | User-facing status |
|---|---|
| Watcher running, no known hooks | `Source capture active · Agent turns unverified` |
| Supported paired lifecycle hooks live | `Source capture active · Agent turns detected (provider/version)` |
| Service registration refused | `Limited capture: development sessions only` |
| Dev server stopped | `Visual capture waiting for local preview` |
| Screenshot digest mismatch | `Source saved · visual unavailable (source changed)` |
| Hook completion failed/interrupted | `Incomplete/unknown turn; no completed-turn dot` |
| Overlapping agent writes | `Overlapping activity · source attribution uncertain` |
| Workspace moved without registration update | `Workspace needs re-registration` |
| Storage full | `Capture paused: insufficient storage; existing checkpoints safe` |

Crash recovery: replay validated journal records and rebuild indexes; reconcile current tree without inventing historical intervals. Recover temp files/unfinished transactions and preserve all complete manifests. A corrupted object never silently resolves to the current source code.

## 14. Observability and privacy

- Local structured logs: service start/stop, workspace IDs, boundary confidence, checkpoint counts, capture timings, failure reasons and schema migration results.
- Do **not** record full user prompts, transcripts, secrets, file contents or screenshots in diagnostic logs. Source and screenshot payloads live only in their authorised repository store.
- Health checks, process uptime, last observed edit, last completed turn, last visual capture, queue depth and storage use available through `rewindry status` / `rewindry doctor`.
- Telemetry off by default. No remote requests except user-approved package installation or application dev-server requests.
- Log rotation and local retention limits for operational daemon logs outside repository.

## 15. Non-functional requirements and performance budgets

Targets to validate on representative fixtures (not production measurements):

- One changed recognised turn with 20–100 writes and a 60-second pause -> **exactly one** dot, final eligible tree only.
- No additional perceived latency imposed on agent execution by hook forwarding; hook scripts must fail open under unavailable-daemon conditions.
- After settled completed turn, persist the source checkpoint promptly (aim p95 <3 seconds for medium fixture repos, excluding very large assets).
- Cached screenshot dot navigation perceived p95 <=250 ms for test fixtures; fetch thumbnails lazily.
- No source file modified by viewing, seeking, copying or playback.
- Bounded CPU and memory while idle; no repeated rehash of entire repo without reason.
- Configurable storage threshold; warn before reaching quota and prioritise source manifests over images.
- Test across slow disks, frequent file changes, restart, process kill, sleep/wake and overlapping agents.

## 16. Security constraints and red-team tests

- Exclude known secrets and generated/large directories by default; document that exclusion rules cannot detect secrets hidden in normal source files.
- Refuse path traversal, symlink escape, unauthorised cross-origin access, remote bind, oversized API responses and ambiguous repo ownership.
- Keep browser source viewer as escaped plain text, with restrictive content security and no remote HTML execution.
- No write-to-project endpoints or unsafe Git commands; no external cloud services, auto-sharing or remote agent access.
- Setup/uninstall must preserve existing configs and not override project tooling. Check for shell injection in workspace paths and injected hook commands.
- Browser screenshot worker should not inherit production secrets or login cookies by default; configure preview fixtures explicitly.

## 17. Required test fixtures and acceptance mapping

### Unit / property tests

- Canonical path policy, symlinks, ignore patterns, content digests, deterministic manifests, event idempotence, state machine transitions, quiet timers and checkpoint deduplication.
- Simulate 100 writes within one paired turn including 60-second idle, self-correction, duplicate finish and no-change finish.
- Simulate manual burst, manual/agent overlap, unknown agent and stale turn.

### Integration tests

- SQLite transactions, power loss before index commit, corrupted/missing blobs, replays after restart, Git merge/shallow clone/history import, filesystem rename/delete.
- Real agent edition/version probes for Cursor, Claude Code and Codex CLI; record fixtures and capability results. Do not advertise untested editions.
- macOS user-agent registration/upgrade/uninstall, permissions denied, renamed/moved repo, OS sleep/wake. Platform-specific tests for Linux/Windows when supported.
- React/Vite dev-only plugin, HMR readiness, no production output, screenshot pre/post source digest rejection, no dev server.

### End-to-end test journeys

1. **Install:** one command -> agent active -> close setup terminal -> edit manually -> one grouped dot after quiet period.
2. **Agent:** prompt -> 20–100 writes -> long pause -> self-correct -> complete -> one agent dot and one capture attempt.
3. **Second prompt:** run another changed prompt -> exactly one additional dot.
4. **Visual:** run normal `npm run dev` -> screenshot captured -> open bottom pill -> scrub/play -> copy historical file -> verify source tree unchanged.
5. **Offline visual:** stop dev server -> complete turn -> source-only dot, no fabricated image.
6. **Git:** install on repo with old commits -> Git nodes in source history, not incorrectly labelled as AI prompts.
7. **Safety:** CI/build runs -> no timeline code, API or history in production output.
8. **Resilience:** kill agent mid-turn -> restart -> show unknown gap, no false completed dots, persisted checkpoints intact.

Map all 25 product acceptance criteria in PRD v1.3 to named test cases and attach evidence in the implementation plan. Release fails if a declared supported integration violates the one-turn rule or if any browser action writes to the current project.

## 18. Decisions needing explicit engineering evidence

1. Whether Cursor on tested editions exposes adequate stable identity for concurrent conversations; if not, scope to one active run per workspace and disclose ambiguity.
2. Whether Codex CLI can provide or derive a **reliable start boundary** through a supported public mechanism; completion-only `notify` is insufficient for the exact policy.
3. How to ensure screenshot HMR readiness when the dev server is busy and runtime content is dynamic. Missing screenshot is preferable to a wrong one.
4. The first official macOS versions and Node LTS major; list versions in test/release docs, not broad universal claims.
5. Default blob/image retention after measurement and whether Git nodes are lazy references or fully materialised source.
6. Whether Vite configuration can be changed safely on each supported template; no regex-only edits of unknown configs.
7. How to handle manual edits during active agent turns: retain combined snapshot with explicit overlap, do not attribute confidently.

## 19. Official implementation references (checked 10 October 2026)

- Cursor hooks: https://cursor.com/docs/hooks — `beforeSubmitPrompt`, `stop`, distinct agent/subagent events; some events vary by host.
- Claude Code hook reference: https://code.claude.com/docs/en/hooks — per-turn `UserPromptSubmit`, `Stop`, `StopFailure`; stop may not fire on user interruption.
- Codex CLI advanced configuration: https://developers.openai.com/codex/config-advanced — `notify` receives `agent-turn-complete` with `turn-id`, `thread-id` and `cwd`; published notifier is completion-only.
- Vite plugin API: https://vite.dev/guide/api-plugin.html — `apply:'serve'`, `configureServer` and `transformIndexHtml` (not universal for framework-owned HTML entrypoints).
- Playwright screenshot guide: https://playwright.dev/docs/screenshots
- Git worktree reference (future work; not historical execution in MVP): https://git-scm.com/docs/git-worktree

**Final implementation rule:** preserve accuracy above coverage. A source-only or `Grouped edits` checkpoint is an acceptable honest result; an incorrectly labelled completed agent turn or mismatched historical screenshot is not.

---

## Design and product engineering review addendum — proposed, 10 October 2026

**Status:** Engineering changes to investigate before treating the spec above as fixed. The existing design is preserved; accepted changes need a recorded decision and corresponding tests.

### 1. Define what a checkpoint covers

The default include list in §12 omits common files that change rendered output, including `index.html`, Vite and PostCSS/Tailwind configuration, local workspace packages, and assets outside `public/`. It includes lockfiles that may be large and rarely relevant to a UI iteration. A digest over this incomplete set can remain equal while the browser output changes.

**Proposal:** At setup, resolve the selected Vite app root and enumerate its initial included files. Start with source, public assets, HTML entry, and build/style configuration under that app; let the user review additions and exclusions. Record the include-policy version and an `excluded_or_untracked_inputs` flag in every manifest. Treat dependency, environment, and network inputs as outside the digest unless explicitly captured. Test a change to each input class and require either a changed digest or a visible fidelity limitation. Keep `.rewindry/`, VCS internals, generated output, credentials, and symlinks escaping the root excluded.

### 2. Give each workspace a stable identity

§3 locates a repo, §7 distinguishes worktrees, and §12 stores `workspace.root = "."`, but the identity rule for a monorepo app, linked worktree, moved checkout, or second app in one repo is unspecified. Wrong identity can mix events and images from separate previews.

**Proposal:** Store separate canonical IDs for Git common directory, physical checkout root, and selected app root. Bind each hook event, source manifest, Vite preview, and screenshot job to the checkout/app pair. Verify the actual preview handshake against that pair, not just the port. Moving a checkout requires re-registration with an explicit migration path; do not infer identity from a display name or URL. Fixture: two Vite apps in one repo, two linked worktrees, and a dev server on the same port after restart.

### 3. Treat event order and ownership as evidence, not a total order

§5–6 mention `occurredAt`, received time, provisional scopes, and active leases, but do not define a boundary for delayed/replayed hooks, stale active turns, or manual writes just before a start event. Comparing only wall-clock timestamps is vulnerable to delayed delivery and clock differences.

**Proposal:** Persist a monotonic daemon receipt sequence alongside provider event IDs. Use provider turn IDs where verified; otherwise keep the boundary unverified. Define a bounded reorder/settle window and an explicit `ambiguous_boundary` state when a write cannot confidently belong to one turn. A stale lease must close with `unknown` provenance and a capture-gap marker. Test delayed starts, end-before-start delivery, replay after restart, and two simultaneous agents. Never turn these cases into a confirmed checkpoint by guessing ownership.

### 4. Make screenshot provenance stronger and narrower

The pre/post eligible-tree hash in §9 protects against some races but does not prove that the browser actually rendered the intended Vite generation. HMR can lag; compilation can fail; the page can show stale content; runtime data and excluded inputs can change. The current wording “exact checkpoint association” is stronger than this evidence.

**Proposal:** Add a dev-only preview handshake with registered workspace/app ID, route, Vite server instance ID, and a monotonically increasing rebuild generation. After a checkpoint, wait for the generation that includes its observed changes, verify no compile error, navigate in an isolated browser context, and collect an app-ready signal or a bounded page-stability result. Retain the digest checks. Store `capture_evidence` (source digest, generation, server ID, route, viewport, readiness result) and `fidelity_limits` with the image. If any required signal is unavailable, downgrade to `visual_unverified` or source-only; do not imply pixel determinism. Test stale HMR, compile error, dynamic API data, server restart, and changes during capture.

### 5. Isolate source history from preview scripts if code inspection ships

§11 proposes an overlay and a token-protected loopback API. If a bearer token is exposed to JavaScript in the developer's app origin, any script executing there, including dependencies or injected third-party scripts, can use that token to read historical source. Binding to loopback and checking Origin do not distinguish trusted overlay code from untrusted code on the same page.

**Proposal:** The user-confirmed first UI only needs iteration navigation, the visual, and time; it need not expose a source API. If code inspection is added later, keep source and diff rendering in a separate loopback viewer origin with a short-lived, per-workspace capability held there. The injected overlay may show non-sensitive checkpoint status and open the viewer, but must not receive a source-reading token. If an embedded viewer is used, make it a sandboxed cross-origin frame with a narrow `postMessage` protocol that never returns source bytes to the app page. Test that code executing in the preview origin cannot fetch or message its way to historical file contents before exposing Copy in the browser.

### 6. Avoid two authorities for checkpoint commit state

§7–8 propose blob files, manifests, an event JSONL journal, and SQLite. The statement that the index is rebuildable is useful, but the exact commit point and recovery behavior across these stores are unspecified. A crash can otherwise leave a manifest indexed without its objects, or a journal state that republishes a dot.

**Proposal:** Make a single durable checkpoint publication record authoritative. Write/verify blobs and the manifest first, then commit the publication and idempotency key in one SQLite transaction; the UI reads only committed rows. Treat the event journal as replay input, with a recorded sequence high-water mark. On restart, verify reachable objects, discard orphan temp files, and rebuild only from validated manifests. Version every schema change with a migration; migrations must be rerunnable or transactionally rolled back. Fault-inject at each write boundary and assert no duplicate dot and no readable partial checkpoint.

### 7. Resolve the storage quota policy

§12 gives a 2 GiB cap while §7 promises not to delete blobs needed by retained checkpoints. There is no explicit order for what to drop when images consume the quota or source history alone exceeds it.

**Proposal:** Separate source and image budgets. Evict only regenerable thumbnails/cache automatically; require a visible retention policy before deleting recorded images or checkpoints. When source storage reaches its cap, pause new capture and show the exact status rather than silently breaking old manifests. Report estimated daily growth during the beta. Test quota hit while a checkpoint is being committed and while a screenshot is pending.

### 8. Shrink the initial package graph

Nine packages in §2 create cross-package interfaces before the critical event and visual paths are known. For the first vertical slice, use a single workspace with internal modules for CLI, daemon/core/store, Vite/capture, and viewer. Extract independently versioned packages only after a real reuse or distribution need appears. Preserve the documented module boundaries in TypeScript imports and tests. This lowers install and release complexity without changing the product behavior.

### Required spike outputs

| Spike | Pass evidence | If it fails |
| --- | --- | --- |
| Eligible-tree coverage | Changing HTML, styles, assets, config, and nested app files is detected or explicitly excluded | Narrow the supported template and label the gap |
| Agent boundary | Real outer-turn start/end and workspace identity in one edition | Ship grouped provenance or change the supported agent |
| Preview association | Correct app/generation captured; stale HMR and compile errors rejected | Use source-only checkpoint and revise visual claim |
| Source isolation, if code inspection ships | Preview-origin script cannot read history | Keep code inspection in standalone viewer only |
| Crash recovery | Fault injection never publishes duplicate or partial checkpoint | Fix commit protocol before UI work |

### References used for these proposals

- Existing source: §3, §5–9, §11–12, §16–17 above; product addendum A–F.
- Official [Vite plugin API](https://vite.dev/guide/api-plugin.html) documents dev-server and HTML transform hooks; these hooks alone do not certify what a page rendered.
- Official [Playwright screenshots guide](https://playwright.dev/docs/screenshots) documents image capture, not application-state determinism.

### Follow-on implemented 17 October 2026 — named visual captures

The Rewindry implementation stores named visual variants in filesystem preview records and PNG files; it does not add a SQLite schema or timeline lanes. Page targets capture a viewport screenshot. Selector targets capture one unique CSS match. Mobile viewport profiles use Playwright mobile and touch emulation when configured; opening the viewer on a phone does not resize an already stored screenshot. All successful target images count toward the existing 256 MiB preview budget. Failed target variants keep an explicit reason while successful siblings remain available. The API preserves the legacy `previewUrl`/`primary.png` contract and applies the same local-request, standalone cookie, checkpoint membership, path, symlink, and size checks to target images.
