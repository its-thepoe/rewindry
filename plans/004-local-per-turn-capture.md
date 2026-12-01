# Plan 004: Local per-turn capture, done the way the decision guide says

> **Who this is for.** A junior developer who has not worked on Rewindry before. Part A explains the product, the current code and why things change. Part B is the step-by-step build. Read all of Part A before you write any code.
>
> **Source decision.** `reports/UI iteration history decision guide.md`. The user chose **option 1, local per-turn capture**. This plan turns that guide into changes to this repository: what to keep, what to change and what to undo.
>
> **Executor rules.**
> - Do the phases in order. Each phase ends with a **Critique** and a **Verify** pass. Don't start the next phase until both are clean.
> - Stop at every **STOP** line and ask the user or the reviewer.
> - Don't update `plans/README.md`; the reviewer maintains the index.
> - Update `project status.md` at the start and end of every implementation turn, as `AGENTS.md` requires.
>
> **Base.** `main` at `acf1882` (source version `0.1.6`, schema v3, unpublished). Work in a separate worktree on a branch named `plan-004-local-per-turn-capture`.
>
> **Drift check (run first).**
> ```bash
> git diff --stat acf1882..HEAD -- src tests README.md DOCS plans 'project status.md'
> ```
> If any file this plan names changed after `acf1882`, compare the live code with the "Current state" notes in Part A before you go on.

## Status

| Field | Value |
| --- | --- |
| Priority | P0. This is the product's core job. |
| Effort | XL. Phases 1 to 8 are each about 0.5 to 2 days. |
| Risk | High. There is a schema migration on stores that already hold real history, image format changes, and privacy-sensitive capture. |
| Workflow class | Large/high-risk, per the agentic-design-engineering skill: Specify → Plan → Build → Critique → Fix → Verify. Part A is the specification and plan. |
| Depends on | Plans 001 to 003, all on `main` |
| Planned at | `acf1882`, 30 Nov 2026 |

---

# Part A: Context

## A1. What Rewindry is, in one paragraph

Rewindry is a local tool for developers who build UI with AI coding agents (Claude Code, Codex, Cursor). After every agent turn it saves an immutable snapshot of the project's source files, called a **checkpoint**. Then it renders the app in a headless Chromium browser and saves screenshots of each screen and React component at several screen sizes. You browse that history in a read-only viewer, and you can see the code behind any picture. All data stays in the project's `.rewindry/` folder. Review is read-only: Rewindry never writes old code back into your project.

## A2. What the decision guide decided, in plain words

1. **Capture after every agent turn, on the developer's own machine.** Iterations mostly exist *between* commits. CI, preview deploys and the agents' own checkpoints all miss or delete them.
2. **Capture every breakpoint on every turn.** Pay only when pixels change: hash each frame, and store an image only when the hash is new.
3. **Store routine frames small.** Viewport-sized, device pixel ratio (DPR) 1, lossy WebP. Keep lossless, sharp (DPR 2) copies only for frames you pin as **milestones**.
4. **Keep history in lanes.** A lane is one screen or component at one exact capture setting. Never compare or deduplicate frames from different settings as if they were iterations.
5. **Tell "not applicable" from "broken".** A sidebar hidden on mobile by design is *not applicable*. A dialog whose button moved is *broken*, with a reason. Never fill a gap silently with an older image.
6. **Make gaps visible.** A dead hook or a stopped dev server must not look like a quiet week.
7. **Guard against wrong-build frames and noise.** Wait for readiness and fonts, check that the source didn't move, and freeze or mask clocks, animations and carets.
8. **Own the files.** History must be plain files that outlive every tool. The guide pairs option 1 with a bucket you own (its Rule 1).

## A3. Decisions this plan makes for you

These are labelled **assumptions** (agentic-design-engineering rule: never turn an inference into a requirement silently). The reviewer can overturn any of them before Phase 1 starts.

| ID | Decision | Why | Who can change it |
| --- | --- | --- | --- |
| D1 | **Rewindry will not upload anything.** For the off-machine copy (the guide's Rule 1), Phase 9 adds `rewindry export`. It writes a bucket-ready folder on the local disk, and the user copies that folder with their own tool (for example `rclone` or `wrangler r2`). | `AGENTS.md` forbids remote history sync. The technical spec forbids cloud sync (§0) and automatic upload (§9, §14). The PRD calls export "a later portability path" (§16) and postpones cloud sync (§23). | User only. Phase 9 needs the user's approval because it amends the PRD. |
| D2 | The **CI lane** (option 2, per-push Playwright in CI) is out of scope. | The user chose option 1. The archive layout from Phase 9 is the integration point if a CI lane is added later. | User |
| D3 | **New default profiles**, from the guide: mobile 390×844 (touch, mobile user agent), tablet 768×1024, desktop 1440×900, all at DPR 1. | Smaller frames and the guide's breakpoints. Old frames keep their own lane (Phase 3), so history isn't mixed. | Reviewer |
| D4 | The tablet profile has **no touch flags** (as in the guide). Today it has `isMobile` and `hasTouch` set. | Follows the guide. Projects that want touch on tablet can override it in the shared file. | Reviewer |
| D5 | Routine frames are **WebP at quality 0.8**, encoded inside the capture Chromium. Milestone frames are **lossless PNG** (existing encoder). | No new native dependency (no `sharp`). Chromium already encodes WebP. PNG is a safe lossless format. | Reviewer |
| D6 | **Logged-in screens** (`storageState`) stay off by default. Phase 10 is opt-in and needs the user's approval first. | The PRD's design-review addendum says "no persisted browser login state" by default, and a saved auth file can impersonate its account. | User only |
| D7 | The **legacy preview lane** (`capture.ts`: `primary.png` and named targets) stays as the timeline thumbnail. Phase 11 retires it later, behind a gate. | PRD criteria 17 to 21 are verified against it. Removing it now would re-open green criteria. | User |
| D8 | All schema changes go into **one migration, v4**, in Phase 1. Later phases add no further migrations. | Schema v3 already ran on four real stores (bingo-demo, 1 Nov 2026), so v3 can't be edited. One migration means one upgrade and one rollback story. | Reviewer |

## A4. How a turn flows today

```
Agent finishes a turn
  │  Claude Code `Stop` / Codex `Stop` / Cursor `stop` hook
  ▼
src/hooks.ts ── bounded, fail-open forwarder (exits fast; the agent never waits)
  │  unix socket
  ▼
src/daemon.ts ──► src/turn-manager.ts
  │   pairs start/finish events; if no pair (interrupt, unsupported agent),
  │   src/observer.ts file-quiet grouping makes an `unattributed_group` checkpoint
  ▼
src/store.ts  snapshot() ──► immutable checkpoint (source blobs + manifest + SQLite rows)
  │
  ▼
src/runtime.ts queueCapture()
  ├─► src/capture.ts   LEGACY lane: primary.png + named targets → .rewindry/previews/<id>/
  │        │
  │        └── only if that succeeded (runtime.ts:82) ──┐
  │                                                      ▼
  └────────────────────────────────────────► src/ui-capture.ts  SCREEN HISTORY lane
                 landing page + learned screens touched by changed files
                 × every profile → full-page PNG + component crops
                 → .rewindry/visuals/<sha256>.png + screen_frames / component_versions rows
  ▼
src/api.ts + src/viewer/history.{html,js,css}  "Screens" page (read-only, GET-only)
```

Screens are **learned** by `src/recorder.js`, a development-only script that the Vite plugin (`src/vite-plugin.ts`) injects into the page. It watches clicks in any browser and posts click paths to `/__rewindry/states`. `src/ui-states.ts` validates them.

## A5. Key files you will touch

| File | What it does today | Phases |
| --- | --- | --- |
| `src/store.ts` | SQLite index, checkpoints, the visuals folder, frame and component rows, migrations runner (`user_version`) | 1, 2, 5, 6, 8 |
| `src/migration-003-ui-history.ts` | Schema v3 tables `ui_states`, `screen_frames`, `component_versions`. **Do not edit.** | read only |
| `src/migration-004-capture-lanes.ts` | **New.** Schema v4. | 1 |
| `src/runtime.ts` | Queues the legacy capture, then the screen capture | 2 |
| `src/ui-capture.ts` | Profiles, screen selection, the renderer, dedup, crops | 3, 4, 5, 6, 8 |
| `src/capture-config.ts` | **New.** Reads and validates `rewindry.capture.json` | 3, 4, 6, 8 |
| `src/png.ts` | Dependency-free PNG decode, encode and crop | 5 |
| `src/image-codec.ts` | **New.** Pixel digest; WebP encoding through Chromium | 5 |
| `src/api.ts` | Viewer HTTP API: `/api/history*` and `/api/visuals/*` | 2, 5, 7, 8 |
| `src/viewer/history.{html,js,css}` | The Screens page (plain JavaScript, no framework) | 7, 8 |
| `src/cli.ts` | `setup`, `status`, `doctor`, `backfill`, `viewer` and other commands | 2, 8, 9 |
| `src/backfill.ts` | Replays old checkpoints on an isolated server | 3, 5, 8 |
| `src/export.ts` | **New.** Bucket-ready archive writer | 9 |
| `README.md`, `DOCS/*`, `project status.md` | Documentation and status | every phase |

## A6. Keep, change, undo

This is the core of the plan. Each row says what exists, what it becomes and which phase does it.

### Keep (already matches the guide; don't rebuild)

| What | Where | Guide point |
| --- | --- | --- |
| End-of-turn hooks that only forward and exit, fail-open | `src/hooks.ts`, `src/adapters.ts` | "hook writes a marker and exits" |
| Interrupt fallback: file-quiet `unattributed_group` checkpoints | `src/turn-manager.ts`, `src/observer.ts` | "debounced file-change fallback" |
| Wrong-build guard: digest and dev-server generation checked before and after | `src/ui-capture.ts` `identity()` checks | "check the source digest before and after" |
| Content-addressed images, identical frames stored once and marked `unchanged` | `store.writeVisual`, `relinkScreenHistory` | "content-addressed keys; unchanged as a pointer" |
| Changed-file screen selection, landing page always included | `selectStates()` | "landing page plus screens touched by changed files" |
| Component crops from composed pages (not isolated harnesses) | `pickCropSources()`, `component-collector.js` | "take crops from page captures" |
| Replayed history labelled "Replayed from saved source" | `backfill.ts`, viewer | "label pre-install history a reconstruction" |
| Read-only, GET-only, token-gated viewer that serves only referenced images | `src/api.ts` | privacy |
| Capture that blocks non-loopback requests | `createFrameRenderer()` route guard | privacy |

### Change (the guide asks for more than exists)

| Today | After | Phase |
| --- | --- | --- |
| Lane = (screen, profile ID). Changing a profile's size silently mixes settings in one history. | Lane = (screen, profile ID, **profile fingerprint**). A settings change starts a new lane, and the viewer shows a divider. | 3, 7 |
| Profiles live only in `.rewindry/config.json`, which git ignores. | One checked-in `rewindry.capture.json`: profiles, declared screens, masks, readiness, milestone settings. | 3 |
| Readiness = network idle plus a 300 ms DOM-quiet period | Also `document.fonts.ready` and an optional app-owned `readySelector` | 4 |
| Noise control = `animations: 'disabled'` only | Also per-screen `mask` selectors and an opt-in fixed clock (`freezeTime`) | 4 |
| Dedup key = SHA-256 of the PNG file | Dedup key = SHA-256 of the **raw pixels** (format-independent); the file is keyed by its own digest | 5 |
| Statuses: `captured`, `unchanged`, `path_broken`, `skipped`, `failed` | Adds `not_applicable` and a machine-readable `reason_code` on every non-image status | 1, 6 |
| Compare = side by side only | Side by side, **swipe**, **onion skin** and **pixel diff** | 7 |
| Filmstrip without dates | Grouped by day, with "Jump to date", so "two weeks ago at tablet" takes under 60 seconds | 7 |
| No milestones | `rewindry milestone add`: DPR 2 lossless re-capture plus a 320 to 1920 px width sweep | 8 |
| No export | `rewindry export` writes a bucket-ready plain-file archive with an offline viewer (D1) | 9 |

### Undo (current behaviour that works against the guide)

| # | What to undo | Where | Why it must go | Phase |
| --- | --- | --- | --- | --- |
| U1 | Screen capture runs **only if the legacy `primary.png` capture succeeded** | `src/runtime.ts:82` (`if (record.status === 'captured' && …)`) | A failed thumbnail silently skips every screen and breakpoint for that turn. That is exactly the "silent decay" the guide warns about. | 2 |
| U2 | Default profiles at **DPR 2** (mobile, tablet), desktop **1280×800**, tablet with touch | `DEFAULT_PROFILES` in `src/ui-capture.ts` | DPR 2 is 4× the pixels on every routine frame, and the sizes differ from the guide. | 3 |
| U3 | **Full-page** screenshots for every frame | `page.screenshot({ fullPage: true })` in `createFrameRenderer()` | Full-page PNG is the guide's #1 cost trap, and frame heights vary with content. The frame becomes the viewport; crops still come from scrolled shots. Full page stays available per screen as an opt-in. | 4 |
| U4 | **PNG-only** visuals: `<sha>.png` paths, the `.png` regex in `visualStorageBytes`, `/api/visuals/<sha>.png`, `image/png` headers | `src/store.ts`, `src/api.ts` | It locks the store into the 4× costlier format. Readers must accept both formats; old PNGs stay valid. | 5 |
| U5 | **Silent retirement**: states broken three updates in a row disappear from selection with no record | `store.retiredStateIds()` use in `captureUiHistory()` | Gaps must be visible. Retired screens get one `capture_runs` count and a viewer line ("2 screens retired, open them in a browser to relearn"). They are still not rendered. | 2, 7 |
| U6 | **No record** when the preview is down or capture throws before any frame (for example "Source moved during capture") | `queueUiHistory()` swallows errors into `uiCaptureResults` | A checkpoint with no frames and no reason is invisible. Every run gets a `capture_runs` row with an outcome. | 1, 2 |

**What you must not undo.** You must not undo legacy `primary.png` reading, named targets, the v1 to v3 migrations, the recorder privacy rules, the token-gated viewer, or the loopback-only capture.

## A7. Non-negotiable constraints (from `AGENTS.md`, the PRD and the technical spec)

- Review stays read-only. Add no restore or apply endpoint. The viewer stays GET-only. Milestones are created from the CLI, not the viewer.
- No remote history sync and no upload from Rewindry (D1).
- Never claim a source digest reproduces dynamic browser state. Keep "Recorded during development" and "Replayed from saved source" language.
- Any SQLite schema change needs a versioned, idempotent migration, with tests for upgrading from the previous schema and for failure rollback.
- Use Node 26. Run `npm ci`, `npm run typecheck`, `npm test`, `npm run test:e2e` (needs Playwright Chromium) and `npm run build`. Inspect setup with `node dist/cli.js setup --dry-run`.
- Don't publish or claim `npx rewindry@latest`.
- Don't touch real projects (bingo-demo, case-files) or the installed daemon without the user's explicit go-ahead. An older daemon refuses newer schemas: 0.1.6 refuses v4. See Phase 12.
- A fixture does not verify a real agent edition or OS lifecycle. Say "not verified" when you didn't observe it.

## A8. Glossary

| Term | Meaning |
| --- | --- |
| Checkpoint | Immutable snapshot of source files after one agent turn (`agent_turn`) or one group of edits (`unattributed_group`) |
| State / screen | A learned or declared way to reach a picture: route plus click path. Row in `ui_states`. |
| Profile | A breakpoint: width, height, DPR, `isMobile`, `hasTouch`, user agent |
| Profile fingerprint | SHA-256 (first 16 hex characters) of the canonical JSON of a profile's render settings plus the capture area. It defines a lane. |
| Lane | (state, profile ID, fingerprint) for screens; (component, occurrence, state, profile ID, fingerprint) for crops. History, dedup and compare stay inside one lane. |
| Frame | One screenshot of one state at one profile for one checkpoint. Row in `screen_frames`. |
| Pixel digest | SHA-256 over `width ‖ height ‖ RGBA bytes`. It decides "unchanged" regardless of file format. |
| Blob digest | SHA-256 of the stored file (`.webp` or `.png`). It names the file on disk. |
| Capture run | One attempt to capture screens for one checkpoint, successful or not. Row in `capture_runs` (new). |
| Milestone | A checkpoint the user pins with a name and a verdict. It gets sharp, lossless frames and a width sweep. |

---

# Part B: Implementation

Every step lists: **Goal**, **Files**, **Do**, **Tests**, **Done when**. Code blocks are sketches that show the shape. Match the surrounding code style (two-space indent, single quotes in `.ts` outside `store.ts`, small pure helpers, and comments that explain *why*).

## Phase 0: Prepare (about 1 hour)

**Goal:** a clean branch and a known-good baseline.

1. Create the worktree and branch from `acf1882`. Run the drift check at the top of this plan.
2. Use Node 26 (`node -v` prints `v26.x`). Then run each of these:
   ```bash
   npm ci
   ```
   ```bash
   npm run typecheck
   ```
   ```bash
   npm test
   ```
   ```bash
   npx playwright install chromium
   ```
   ```bash
   npm run test:e2e
   ```
   ```bash
   npm run build
   ```
3. Write the baseline counts (unit tests passing, E2E passing or skipped) into your first `project status.md` note. The last recorded baseline was 129/129 unit tests and 9 E2E tests plus 1 skipped. If yours differ, **STOP** and report it before changing code.
4. Read the following: `src/ui-capture.ts` (whole), `src/store.ts` lines 148 to 240 and 470 to 730, `src/runtime.ts`, `src/api.ts` lines 80 to 180, `src/viewer/history.js`, `src/migration-003-ui-history.ts`, `tests/store.test.ts` (migration tests), and `tests/ui-capture.test.ts`.
5. In `project status.md`, add an "M5-17 Plan 004" row marked 🟡 with "Phase 0 started".

**Done when:** all checks pass on the untouched branch and the status row exists.

---

## Phase 1: Schema v4 migration (about 1 to 1.5 days)

**Goal:** one migration that adds every column and table later phases need, without touching existing data.

**Files:** `src/migration-004-capture-lanes.ts` (new), `src/store.ts`, `tests/store.test.ts`.

### Step 1.1: Write the migration

The v3 `screen_frames` table has a `CHECK (status IN (...))` constraint. SQLite can't alter a CHECK constraint, so the table must be **rebuilt**. Follow SQLite's documented rebuild procedure ("Making Other Kinds Of Table Schema Changes"):

1. `PRAGMA foreign_keys = OFF` **outside** any transaction. The pragma is ignored inside one.
2. `BEGIN IMMEDIATE`.
3. Create `screen_frames_new` with the new shape, copy the rows, drop the old table, rename the new one, and re-create its indexes.
4. Run `PRAGMA foreign_key_check`. If it returns any row, throw (and so roll back).
5. Set `PRAGMA user_version = 4` and `COMMIT`.
6. `PRAGMA foreign_keys = ON`, in a `finally` block so it is restored after a failure too.

```ts
// src/migration-004-capture-lanes.ts (sketch)
import { DatabaseSync } from 'node:sqlite';

// v4: capture lanes (profile fingerprint and render metadata), format-independent pixel digests,
// `not_applicable` and reason codes, visible capture runs, and milestones. screen_frames is rebuilt
// because SQLite cannot change a CHECK constraint in place.
export function migrateCaptureLanes(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE screen_frames_new (
          checkpoint_id TEXT NOT NULL REFERENCES checkpoints(id),
          state_id TEXT NOT NULL REFERENCES ui_states(id),
          profile_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('captured','unchanged','path_broken','skipped','failed','not_applicable')),
          image_digest TEXT,                 -- blob digest: names the stored file
          pixel_digest TEXT,                 -- dedup key; NULL on v3 rows until computed (Phase 5)
          image_format TEXT CHECK (image_format IN ('png','webp')),
          unchanged_from TEXT REFERENCES checkpoints(id),
          capture_mode TEXT NOT NULL CHECK (capture_mode IN ('live','replayed')),
          reason TEXT,
          reason_code TEXT CHECK (reason_code IN ('selector_missing','click_path_failed','route_error','timeout',
            'page_error','compiler_error','over_budget','storage_full','declared_not_applicable','other')),
          profile_fingerprint TEXT NOT NULL,
          render_json TEXT NOT NULL DEFAULT '{}', -- width, height, dpr, isMobile, hasTouch, area, browser, platform
          captured_at TEXT NOT NULL,
          PRIMARY KEY (checkpoint_id, state_id, profile_id),
          CHECK ((status IN ('captured','unchanged')) = (image_digest IS NOT NULL)),
          CHECK ((status = 'unchanged') = (unchanged_from IS NOT NULL)),
          CHECK ((image_digest IS NULL) = (image_format IS NULL))
        );
        INSERT INTO screen_frames_new (checkpoint_id, state_id, profile_id, status, image_digest, pixel_digest, image_format,
          unchanged_from, capture_mode, reason, reason_code, profile_fingerprint, render_json, captured_at)
        SELECT checkpoint_id, state_id, profile_id, status, image_digest, NULL,
          CASE WHEN image_digest IS NULL THEN NULL ELSE 'png' END,
          unchanged_from, capture_mode, reason,
          CASE status WHEN 'path_broken' THEN 'click_path_failed' WHEN 'skipped' THEN 'over_budget'
                      WHEN 'failed' THEN 'other' ELSE NULL END,
          'v3:' || profile_id, '{}', captured_at
        FROM screen_frames;
        DROP TABLE screen_frames;
        ALTER TABLE screen_frames_new RENAME TO screen_frames;
        CREATE INDEX screen_frames_history ON screen_frames(state_id, profile_id, profile_fingerprint, checkpoint_id);
        CREATE INDEX screen_frames_image ON screen_frames(image_digest);
        CREATE INDEX screen_frames_pixels ON screen_frames(pixel_digest);

        ALTER TABLE component_versions ADD COLUMN pixel_digest TEXT;
        ALTER TABLE component_versions ADD COLUMN image_format TEXT NOT NULL DEFAULT 'png'
          CHECK (image_format IN ('png','webp'));

        ALTER TABLE ui_states ADD COLUMN declared_id TEXT;   -- set for screens from rewindry.capture.json
        CREATE UNIQUE INDEX ui_states_declared ON ui_states(declared_id) WHERE declared_id IS NOT NULL;

        CREATE TABLE capture_runs (
          checkpoint_id TEXT NOT NULL REFERENCES checkpoints(id),
          capture_mode TEXT NOT NULL CHECK (capture_mode IN ('live','replayed','milestone')),
          started_at TEXT NOT NULL,
          finished_at TEXT,
          outcome TEXT NOT NULL CHECK (outcome IN ('running','completed','preview_unavailable','source_moved','error')),
          reason TEXT,
          counts_json TEXT NOT NULL DEFAULT '{}',   -- captured, unchanged, broken, notApplicable, skipped, retired
          PRIMARY KEY (checkpoint_id, capture_mode, started_at)
        );
        CREATE INDEX capture_runs_recent ON capture_runs(started_at);

        CREATE TABLE milestones (
          id TEXT PRIMARY KEY,
          checkpoint_id TEXT NOT NULL REFERENCES checkpoints(id),
          name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
          note TEXT CHECK (note IS NULL OR length(note) <= 2000),
          verdict TEXT NOT NULL CHECK (verdict IN ('explored','rejected','approved','shipped')),
          created_at TEXT NOT NULL
        );
        CREATE TABLE milestone_frames (
          milestone_id TEXT NOT NULL REFERENCES milestones(id),
          state_id TEXT NOT NULL REFERENCES ui_states(id),
          kind TEXT NOT NULL CHECK (kind IN ('profile','sweep')),
          label TEXT NOT NULL,          -- profile id, or sweep width such as '1100'
          status TEXT NOT NULL CHECK (status IN ('captured','path_broken','failed','not_applicable')),
          image_digest TEXT,
          capture_mode TEXT NOT NULL CHECK (capture_mode IN ('live','replayed')),
          render_json TEXT NOT NULL,
          reason TEXT,
          PRIMARY KEY (milestone_id, state_id, kind, label),
          CHECK ((status = 'captured') = (image_digest IS NOT NULL))
        );
      `);
      const violations = db.prepare('PRAGMA foreign_key_check').all();
      if (violations.length) throw new Error(`Migration 004 foreign key check failed (${violations.length})`);
      db.exec('PRAGMA user_version = 4; COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}
```

Why `'v3:' || profile_id`: we don't know which exact settings produced the old frames. Giving them their own fingerprint keeps them in a "legacy" lane, so a v3 desktop frame (1280×800) is never marked unchanged or compared as an iteration against a v4 desktop frame (1440×900). Phase 7 shows the divider.

### Step 1.2: Wire it into the store

In `src/store.ts`:
- `if (version.user_version > 3)` becomes `> 4`.
- After the v3 line, add `if (version.user_version < 4) migrateCaptureLanes(db);`.
- Add `'not_applicable'` to `FrameStatus` and `FRAME_STATUSES`.
- Extend `ScreenFrameInput` with `profileFingerprint: string`, `render?: RenderInfo`, `pixelDigest?: string`, `imageFormat?: 'png' | 'webp'` and `reasonCode?: ReasonCode`. Validate each, the same way the function already validates digests: a fingerprint matches `/^(v3:[a-z0-9-]{1,48}|[a-f0-9]{16})$/`, and a reason code must be in the list.
- Update `recordScreenFrame`, `listScreenFrames`, `previousFrameImage`, `relinkScreenHistory` and `previousComponentCrops` so every "previous frame" lookup also matches `profile_fingerprint`. **This is what keeps lanes separate.** Search for every `profile_id = ?` in `store.ts` and decide for each one whether it needs `AND profile_fingerprint = ?`. Lookups that feed history or dedup do; status lookups such as `hasRenderedScreenFrame` don't.
- Add these methods: `beginCaptureRun`, `finishCaptureRun`, `listCaptureRuns({ since })`, `addMilestone`, `listMilestones`, `recordMilestoneFrame` and `listMilestoneFrames`. Use transactions, as `recordScreenFrame` does.

### Step 1.3: Tests (`tests/store.test.ts`)

Copy the pattern of the existing v2→v3 tests:

| Test | Assert |
| --- | --- |
| Fresh store | `user_version` is 4; all new tables exist |
| v3 → v4 with real rows (frames of every status, component versions, states) | Row counts equal; statuses equal; `image_format = 'png'` where there was an image; fingerprints `v3:<profile>`; reason codes mapped; checkpoints, files and path history unchanged; `PRAGMA integrity_check` is `ok` |
| Rerun | Opening a v4 store again changes nothing (compare a dump of all rows) |
| Forced failure mid-migration (for example create a conflicting `capture_runs` table first) | Store is still intact v3 (`user_version` 3, old `screen_frames` shape, no `screen_frames_new`), `foreign_keys` back ON; the next open after removing the conflict migrates fine |
| v1 → v4 and v2 → v4 chains | Reach v4 with data intact |
| v5 store | Refused with `Unsupported store schema version 5` |
| Constraints | `not_applicable` with an image is refused; image without format refused; bad fingerprint refused; bad reason code refused |
| Lane separation | Two frames, same state and profile ID, different fingerprints, identical pixels → the second is **not** `unchanged` |

**Done when:** typecheck and all unit tests pass. Older v1 fixtures in `tests/store.test.ts` and `tests/install.test.ts` that drop v3 tables must now also drop v4 additions. Plan 003 did the same for v3.

**Critique:** read the migration as if it will run on bingo-demo's 144-checkpoint store. Is anything lost? Can it half-apply? Is `foreign_keys` always restored?
**Verify:** run the migration on a **copy** of a real v3 store (make one with `sqlite3 <store>/index.sqlite ".backup /path/to/scratch/copy.sqlite"` and open it with `new WorkspaceStore` in a scratch script). Record row counts before and after in `project status.md`. Don't touch the original.

---

## Phase 2: Un-gate capture and make gaps visible (about 1 day). Undoes U1, U5 and U6.

**Goal:** every checkpoint leads to a screen capture attempt, and every attempt leaves a record. "Nothing captured" always comes with a reason.

**Files:** `src/runtime.ts`, `src/ui-capture.ts`, `src/store.ts`, `src/daemon.ts` (status payload), `src/cli.ts` (`status`/`doctor`), `src/api.ts` (`/api/history` summary), tests.

### Step 2.1: Remove the gate (U1)

In `src/runtime.ts`, the screen capture is queued only after a successful legacy capture:

```ts
// today (runtime.ts:82)
if (record.status === 'captured' && (preview.uiRenderer || preview.uiHistory)) void this.queueUiHistory(checkpoint, preview);
```

Change it so the screen capture is queued for **every** checkpoint with a configured preview, whatever the legacy record says. Keep the `preview.uiRenderer || preview.uiHistory` condition, which says screen history is set up at all. Keep the existing serial `uiQueue` (one background browser at a time). The legacy capture and the screen capture must not run in parallel against the same dev server, so screens still start after the legacy job settles, but on **any** outcome:

```ts
// inside queueCapture(), replacing the .then(...) body
const job = captureCheckpoint(/* unchanged */)
  .then((record) => { this.captureResults.set(checkpoint.id, record); return record; })
  .finally(() => {
    this.captureJobs.delete(checkpoint.id);
    // A failed or skipped thumbnail must not skip screen history (U1).
    if (!retrySourceOnly && (preview.uiRenderer || preview.uiHistory)) void this.queueUiHistory(checkpoint, preview);
  });
```

`retrySourceOnly` is the legacy-retry path. It must not queue a second screen run for a checkpoint that already has one. `captureUiHistory` already skips frames that were rendered, so a duplicate would be harmless, but it would add a misleading capture-run row.

### Step 2.2: Record every run (U6)

In `captureUiHistory()`:
- At the very start, call `store.beginCaptureRun(checkpoint.id, captureMode)`. That writes `outcome: 'running'`.
- Wrap the body in `try`/`catch`/`finally`. Map outcomes:
  - Identity fetch fails (dev server not running) → `preview_unavailable`, reason "Dev server not reachable at <url>".
  - "Source moved before capture" or "Source moved during capture" → `source_moved`.
  - Any other error → `error`, with the message cut to 512 characters.
  - Otherwise → `completed`, with the counts.
- Rethrowing is fine, but the run row must be finished first.
- On daemon start, mark any `running` rows older than 10 minutes as `error` with reason "Interrupted (daemon stopped)", so crashed runs don't stay "running" forever.

### Step 2.3: Count retired screens (U5)

Keep the retirement rule as it is (three failed live updates, landing page exempt). Add `retired: retired.size` to the run's counts. **Don't** write a frame row for retired states. That would recreate the noise retirement exists to remove.

### Step 2.4: Show coverage

- `rewindry status` gets one new line:
  `Screen history: last frame 2026-12-02 14:03 · last 7 days: 41 updates, 38 captured, 2 dev server down, 1 failed`
  Build it from `listCaptureRuns({ since: now − 7 days })`.
- `rewindry doctor` warns when the last 3 runs were not `completed`. It also warns when there are checkpoints in the last 24 h but no run rows, which means capture isn't wired.
- `/api/history` gets a `coverage` object: `{ lastFrameAt, days: [{ date, updates, completed, previewUnavailable, sourceMoved, error }] }` for the last 14 days.

### Step 2.5: Tests

| Test | Where | Assert |
| --- | --- | --- |
| Legacy capture fails → screens still captured | `tests/runtime.test.ts` | Fake legacy capture returns `failed`; the fake renderer is still called; frames are recorded |
| Dev server down | `tests/ui-capture.test.ts` | Identity throws → run row `preview_unavailable`; no frames; no unhandled rejection |
| Source moved | same | Run row `source_moved` |
| Crash recovery | `tests/store.test.ts` | Old `running` row becomes `error` on open |
| Status line | `tests/daemon.test.ts` or CLI test | Text matches for a seeded run history |
| Retired count | `tests/ui-capture.test.ts` | Three broken live updates → the fourth run's counts include `retired: 1` and no frame row for it |

**Done when:** unit tests and E2E pass, and `node dist/cli.js status` on the example app shows the new line.
**Critique:** can any path through `queueUiHistory` still end with no run row? Is the queue still serial?

---

## Phase 3: Shared capture file, new profiles, lanes (about 1.5 days). Undoes U2.

**Goal:** one checked-in file defines how a project is captured, the defaults follow the guide, and a settings change starts a new lane instead of corrupting history.

**Files:** `src/capture-config.ts` (new), `src/ui-capture.ts`, `src/runtime.ts`, `src/backfill.ts`, `src/store.ts` (include policy), `tests/capture-config.test.ts` (new), `tests/ui-capture.test.ts`.

### Step 3.1: The file

Name: `rewindry.capture.json` at the project root. It is **checked into git**, unlike `.rewindry/`. Shape (version 1):

```json
{
  "schemaVersion": 1,
  "profiles": [
    { "id": "mobile",  "label": "Mobile",  "width": 390,  "height": 844,  "deviceScaleFactor": 1, "isMobile": true, "hasTouch": true, "userAgent": "device:iPhone 13" },
    { "id": "tablet",  "label": "Tablet",  "width": 768,  "height": 1024, "deviceScaleFactor": 1 },
    { "id": "desktop", "label": "Desktop", "width": 1440, "height": 900,  "deviceScaleFactor": 1 }
  ],
  "readiness": { "selector": "[data-app-ready]", "timeoutMs": 5000 },
  "noise": { "freezeTime": "2026-01-01T09:00:00Z", "mask": ["[data-live-clock]"] },
  "screens": [
    { "id": "checkout", "route": "/checkout" },
    { "id": "filters-sidebar", "route": "/search", "selector": "[data-archive='filters']", "notApplicable": ["mobile"] },
    { "id": "billing", "route": "/settings/billing", "fullPage": true, "mask": [".card-number"] }
  ],
  "notApplicable": [ { "route": "/admin", "profiles": ["mobile"] } ],
  "milestone": { "deviceScaleFactor": 2, "sweep": { "from": 320, "to": 1920, "step": 100, "height": 900 } }
}
```

Rules for the parser (`src/capture-config.ts`; copy the strict style of `parseLearnedState` in `src/ui-states.ts`):
- Unknown keys are an error, so typos don't pass silently.
- `profiles`: 1 to 6 entries, the same rules as `normalizeProfiles()` (move that function here and re-export it from `ui-capture.ts` so old imports keep working). `userAgent` is either a literal string of at most 512 characters or `device:<Playwright device name>`, resolved at render time from `playwright.devices[name].userAgent`. Don't hard-code UA strings.
- `screens[].id` matches `/^[a-z0-9][a-z0-9-]{0,47}$/`, and IDs are unique. `route` must start with `/` and not `//` (reuse the route check in `ui-states.ts`). `selector` is a string of at most 512 characters. `notApplicable` must list known profile IDs. `fullPage` is a boolean. `mask` is at most 20 selectors.
- `freezeTime` is an ISO string, or absent (off by default).
- `readiness.selector` is optional; `timeoutMs` is 500 to 20000, default 5000.
- Return a frozen object, and a list of warnings for doctor.

**Precedence.** `rewindry.capture.json` → else `.rewindry/config.json` `preview.profiles` (back-compat) → else the defaults. If both files define profiles, the shared file wins and `doctor` prints a warning. Everything else in `.rewindry/config.json` (`url`, `appId`, `route`, `widget`, `viteConfig`) stays where it is. Those values are per-machine.

**Snapshots.** Add `rewindry.capture.json` to `DEFAULT_INCLUDE` in `store.ts`, so each checkpoint records which settings it was captured with. **Backfill uses today's file, not the checkpoint's copy.** Lanes must stay comparable, and old code replayed at today's breakpoints is what users want to compare. State this in the backfill CLI output: "Captured with today's rewindry.capture.json".

### Step 3.2: New defaults (U2)

Replace `DEFAULT_PROFILES` in `src/ui-capture.ts`:

```ts
export const DEFAULT_PROFILES: CaptureProfile[] = [
  { id: 'mobile', label: 'Mobile', width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 1, userAgent: 'device:iPhone 13' },
  { id: 'tablet', label: 'Tablet', width: 768, height: 1024, isMobile: false, hasTouch: false, deviceScaleFactor: 1 },
  { id: 'desktop', label: 'Desktop', width: 1440, height: 900, isMobile: false, hasTouch: false, deviceScaleFactor: 1 },
];
```

Add `userAgent?: string` to `CaptureProfile`, and pass the resolved UA to `browser.newContext({ userAgent })`.

### Step 3.3: Fingerprints

```ts
// The settings that change pixels. Labels don't; capture area does.
export function profileFingerprint(profile: CaptureProfile, area: 'viewport' | 'full'): string {
  const canonical = JSON.stringify([profile.width, profile.height, profile.deviceScaleFactor,
    profile.isMobile, profile.hasTouch, profile.userAgent ?? '', area]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}
```

Every `recordScreenFrame` call now passes `profileFingerprint` and `render` (`{ width, height, dpr, isMobile, hasTouch, area, browser: browser.version(), platform: process.platform + '-' + process.arch }`). **The browser version is recorded but is not in the fingerprint.** If it were, every Playwright upgrade would start a new lane. The viewer shows a small "renderer changed" marker instead (Phase 7).

### Step 3.4: Tests

- `tests/capture-config.test.ts`: valid file; each refusal (unknown key, duplicate ID, bad route, `//` route, unknown profile in `notApplicable`, oversize mask list, bad `freezeTime`); precedence and the warning; `device:` UA resolution; the defaults when no file exists.
- `tests/ui-capture.test.ts`: the default profiles are the new ones; fingerprints differ when width or DPR changes and match when only the label changes; two runs with different desktop sizes produce two lanes, and the second is `captured`, not `unchanged`.
- `tests/store.test.ts`: `rewindry.capture.json` is included in snapshots.

**Done when:** all tests pass. On the example app, a turn produces frames at 390, 768 and 1440 CSS px, and the PNG widths are 390, 768 and 1440 (DPR 1).
**Critique:** does any history or dedup query still ignore the fingerprint? Grep for `profile_id` again.

---

## Phase 4: Viewport frames, readiness and noise control (about 1.5 days). Undoes U3.

**Goal:** routine frames are viewport-sized, components below the fold still get crops, and frames stop differing for reasons unrelated to code.

**Files:** `src/ui-capture.ts` (`createFrameRenderer`, `scrollShots`, `FIND_SCROLLER_SCRIPT`, `SETTLE_SCRIPT`), `src/capture-config.ts`, tests.

### Step 4.1: Viewport frame by default (U3)

- In `render()`: `page.screenshot({ type: 'png', fullPage: screen.fullPage === true, animations: 'disabled', caret: 'hide', mask, maskColor: '#FF00FF' })`. Magenta makes a masked area obvious when someone reviews a frame.
- `FrameRenderer.render` gets a fourth argument, `options: { fullPage: boolean; mask: string[]; readiness; freezeTime }`. Build it in `captureUiHistory` from the declared screen (if any) plus the global `noise` settings. Learned states use the global settings only.
- **Crops below the fold.** Today `scrollShots` only scrolls *inner* containers, because the full-page frame already covered the document. Generalise it: when the frame is viewport-only and the document is taller than the viewport, scroll the **document** a viewport at a time (`window.scrollTo`) using the same loop and `MAX_SCROLL_SHOTS = 8`. Keep the inner-container case as it is. Document coordinates still line up because the collector reports document coordinates. Check this in `pickCropSources()`, which multiplies by `scale` against the shot's own image. For document scrolling, subtract `scrollY` from the box before cropping a shot. Write a focused unit test for this before changing the code.
- The fingerprint area is `'viewport'` or `'full'` (from Phase 3), so full-page screens get their own lane.

### Step 4.2: Readiness

Extend the settle step, in this order:
1. `waitForLoadState('networkidle')` (exists).
2. `await page.evaluate(() => document.fonts.ready)`.
3. If `readiness.selector` is set: `await page.waitForSelector(selector, { state: 'attached', timeout })`. On timeout, record `failed` with reason code `timeout` and reason "Readiness marker <selector> did not appear". Don't capture a half-ready frame.
4. The existing DOM-quiet script (`SETTLE_SCRIPT`).

### Step 4.3: Noise

- `freezeTime`: call `await page.clock.setFixedTime(new Date(freezeTime))` before `page.goto`. This is Playwright's clock API (1.45+; the repo uses ^1.64). It is off by default, because freezing time can break apps that poll.
- `mask`: pass `page.locator(selector)` for each selector to `screenshot({ mask })`. Crops are cut from the masked shot, so masks apply to crops too.
- `caret: 'hide'` is Playwright's default; set it explicitly so a future default change can't add noise.

### Step 4.4: Tests

- Unit: the render options built from a declared screen plus global noise; scroll-offset crop maths for the document scroll case.
- E2E (extend `tests/e2e/ui-history.test.ts`, or add `tests/e2e/ui-viewport.test.ts`):
  - Frame height equals the profile height × DPR. A component placed 1500 px down the fixture page is cropped whole from a scrolled shot.
  - A fixture element showing `new Date().toISOString()` yields identical frames on two runs when `freezeTime` is set.
  - A masked element is magenta in the frame.
  - A `readiness.selector` that appears after 800 ms is waited for; one that never appears gives `failed` with reason code `timeout`.
- Keep `tests/e2e/ui-scroll.test.ts` passing (inner-scroll shell).

**Done when:** all tests pass, and frames on the example app are viewport-sized.
**Critique:** does any crop come from the wrong shot after document scrolling? Look at three crops by eye. Does masking leak into the pixel digest in a way that hides real changes? (It does, by design, for masked areas. Document that.)

---

## Phase 5: Pixel-digest dedup and WebP storage (about 1.5 days). Undoes U4.

**Goal:** dedup no longer depends on the file format, routine frames are about 4× smaller, and old PNGs keep working.

**Files:** `src/image-codec.ts` (new), `src/png.ts`, `src/ui-capture.ts`, `src/store.ts`, `src/api.ts`, `src/viewer/history.js`, `src/backfill.ts`, tests.

### Step 5.1: Pixel digest

```ts
// src/image-codec.ts
// Dedup keys on what the user sees, not on how the file was encoded, so re-encoding (PNG→WebP,
// a new encoder version) never turns an unchanged frame into a "change".
export function pixelDigest(image: { width: number; height: number; data: Uint8Array }): string {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(image.width, 0);
  header.writeUInt32BE(image.height, 4);
  return createHash('sha256').update(header).update(image.data).digest('hex');
}
```

`decodePng()` in `src/png.ts` already gives RGBA. Check that it always normalises to 8-bit RGBA (colour type 6, bit depth 8). If it can return another layout, convert first. Add a unit test that the same picture as an RGB PNG and as an RGBA PNG gives the same digest.

### Step 5.2: WebP encoding inside Chromium (D5)

There is no WebP encoder in Node and we don't add native dependencies. The capture browser is already open, so encode there:

```ts
// Runs in the capture browser. Input: base64 PNG. Output: base64 WebP at the given quality.
const ENCODE_WEBP = `async ({ png, quality }) => {
  const blob = new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: 'image/png' });
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  const out = await canvas.convertToBlob({ type: 'image/webp', quality });
  if (out.type !== 'image/webp') throw new Error('WebP encoding unavailable');
  const bytes = new Uint8Array(await out.arrayBuffer());
  let text = ''; for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text);
}`;
```

- Add `encodeWebp(png: Buffer, quality = 0.8): Promise<Buffer>` to `FrameRenderer`. It uses one long-lived `about:blank` page per renderer, so a new page isn't opened for every image.
- **Spike first (30 minutes).** Encode one 1440×900 frame and one 358×342 crop. Check the WebP output decodes (load it back in Chromium and compare dimensions), and record the sizes against the PNG sizes in `project status.md`. This is the guide's first "measure, don't assume" item. **STOP** if the WebP is not smaller, or Chromium returns PNG.
- If encoding fails at runtime, store PNG and set `image_format = 'png'`. Never fail a frame because of encoding.

### Step 5.3: Store and API changes (U4)

- `writeVisual(bytes, format)` writes `.rewindry/visuals/<blobDigest>.<format>`. `readVisual(digest)` looks for `.webp`, then `.png`, and verifies the digest as it does today.
- `visualStorageBytes()`: the regex becomes `/^[a-f0-9]{64}\.(png|webp)$/`.
- In `captureUiHistory`:
  1. Decode the PNG screenshot, then compute `pixelDigest`.
  2. Compare it with the previous frame **in the same lane** (`previousFrameImage` now returns `pixelDigest`).
  3. If unchanged, record `unchanged` pointing at the earlier frame. Don't encode or write anything.
  4. If changed, encode WebP, write it, and record `imageDigest` (the blob), `pixelDigest` and `imageFormat`.
  5. Do the same for every crop: crop RGBA, then pixel digest, compare, encode only when changed. Crops are small, so encode them in one batched `page.evaluate` per frame rather than one call each.
- **v3 rows with a null pixel digest.** When `previousFrameImage` returns a row with no pixel digest, decode its PNG once, compute the digest, and save it with `UPDATE … SET pixel_digest = ?`. Put this in a clearly named store method, `ensurePixelDigest(row)`, so reads that write are easy to find. Do the same for component crops.
- `relinkScreenHistory` compares `pixel_digest`, filling it in through `ensurePixelDigest` where it is null.
- API: `/api/visuals/<digest>.<ext>` accepts `png|webp`, serves `image/webp` or `image/png`, and still serves only referenced digests. Responses add `Cache-Control: private, max-age=31536000, immutable`; the files are content-addressed, so this is safe. Frame and version payloads build `imageUrl` with the row's format.
- Budget: keep the 4 MiB per image limit (now checked on the encoded bytes) and the 256 MiB total limit.

### Step 5.4: Tests

| Test | Assert |
| --- | --- |
| RGB vs RGBA PNG with the same picture | Same pixel digest |
| Unchanged frame after a re-encode | Two runs with the same pixels → second `unchanged`, no new file written |
| WebP written | File ends `.webp`, decodes in Chromium to the right size, is smaller than the PNG (assert `<`, not a ratio) |
| Encode failure fallback | Fake renderer whose `encodeWebp` throws → PNG stored, `image_format = 'png'`, frame `captured` |
| v3 PNG history then v4 capture | Old row gets its pixel digest filled; identical new pixels → `unchanged` pointing at the old PNG frame (same lane only; a different lane stays separate) |
| API | `.webp` served with `image/webp`; unreferenced `.webp` 404; traversal 404; legacy `.png` URLs still work |
| Budget | Encoded size counts toward the 256 MiB limit |

**Done when:** all tests pass, and the measured sizes are recorded.
**Critique:** is any write path still assuming `.png`? Grep for `.png` in `src/`; legacy `capture.ts` is allowed. Is `ensurePixelDigest` called inside a transaction where it could deadlock with the plugin's writes? (The store uses `busy_timeout` 5 s, so keep each update to a single statement.)

---

## Phase 6: Declared screens, "not applicable" vs "broken" (about 1 day)

**Goal:** a gap at a breakpoint always says why, and an intentional gap looks neutral, not broken.

**Files:** `src/ui-capture.ts`, `src/store.ts`, `src/capture-config.ts`, tests.

### Step 6.1: Seed declared screens

At the start of `captureUiHistory`, for each `screens[]` entry, upsert a `ui_states` row with `origin: 'configured'`, `declared_id: screen.id`, the route, an empty path, and `componentSet: 'declared:' + screen.id` (so it never merges with a learned state). Declared screens are **always** selected, like the landing page. They count toward the 36-frame budget first.

A screen removed from the file stays in the store with its history, and is no longer captured.

### Step 6.2: Decide the status for each frame

For each (state, profile):

1. If the profile is in the declared screen's `notApplicable`, or a route rule `notApplicable[]` matches (`state.route` equals or starts with `rule.route + '/'`), record `not_applicable` with reason code `declared_not_applicable` and **don't render**. This saves time too.
2. Otherwise render. For declared screens with a `selector`, after settle:
   - selector missing → `path_broken`, reason code `selector_missing`, reason "Selector [data-archive='filters'] not found";
   - present but hidden (`!isVisible()`) at a profile **not** declared not-applicable → the same, with reason "Selector found but hidden at Tablet; declare notApplicable if this is intended".
   - On success, the frame is still the whole viewport and the selector element is cropped as a component. Its key is `declared:<id>`, so it gets a component lane even in non-React apps.
3. Map every other existing failure to a reason code:

   | Condition | Reason code |
   | --- | --- |
   | No recorded locator matched | `click_path_failed` |
   | HTTP error from `page.goto` | `route_error` |
   | Playwright timeout | `timeout` |
   | Page error | `page_error` |
   | Vite overlay visible | `compiler_error` |
   | Over budget | `over_budget` |
   | Storage limit reached | `storage_full` |
   | Anything else | `other` |

4. **Never** fill a gap with an older image. This is already true. Add a test so it stays true.

Retirement (`retiredStateIds`) must ignore `not_applicable` frames. Otherwise a desktop-only screen with a declared mobile gap could look broken. Retirement already requires "failed at every breakpoint"; check that the SQL treats `not_applicable` as neither a success nor a failure.

### Step 6.3: Tests

- Declared desktop-only element: mobile `not_applicable` (renderer not called for mobile), desktop `captured`.
- Undeclared hidden selector at tablet: `path_broken` with `selector_missing` and the hint text.
- A route rule covers learned states on `/admin/*` at mobile.
- A broken click path keeps the earlier image only as history; the new frame has no image.
- Retirement ignores `not_applicable`.
- A declared selector gets a `declared:<id>` component lane on a non-React fixture page (add `examples/vite-react/plain.html`, a static page with no React).

**Done when:** all tests pass. This matches the guide's "Breakpoint honesty" acceptance check.

---

## Phase 7: Viewer: lanes, statuses, coverage, dates and compare modes (about 2 days)

**Goal:** a person who doesn't know git can find "the version from two weeks ago at tablet" in under 60 seconds and compare any two versions in one lane in four ways.

**Files:** `src/viewer/history.html`, `src/viewer/history.js`, `src/viewer/history.css`, `src/api.ts`, `tests/e2e/ui-history.test.ts`, `tests/api.test.ts`.

The viewer is **plain JavaScript with no framework**. Don't add React or a build step. The react-best-practices rules still apply in spirit:
- Load the summary and the first lane **in parallel** (`Promise.all`), not one after the other (`async-parallel`).
- Derive the visible list from state during render; don't keep a second copy in sync (`rerender-derived-state-no-effect`).
- Use `Map` lookups by ID instead of the repeated `findIndex` calls in `toggleCompare` (`js-index-maps`).
- Add listeners once, not per render, where possible (`client-event-listeners`).
- Use `loading="lazy"` and `decoding="async"` on filmstrip images, and `content-visibility: auto` on filmstrip items (`rendering-content-visibility`).

### Step 7.1: API additions (still GET-only)

- Frame and version payloads add `profileFingerprint`, `render` (width, height, dpr, area, browser), `reasonCode` and `imageFormat`.
- `/api/history` adds `coverage` (Phase 2), `retired` (count) and `milestones` (Phase 8; return `[]` until then).
- Add `/api/history/lanes?state=&profile=`, which lists the fingerprints in that series with their first and last iteration and render settings, so the UI can draw dividers.

### Step 7.2: Filmstrip (family-taste: simplicity first)

Progressive disclosure: the default view is unchanged (component zoom, one picker row, stage, filmstrip). New controls appear only when they mean something.

- **Day groups.** Insert a small sticky day label ("Today", "Yesterday", "Mon 23 Nov") before the first card of each day. Add a "Jump to date" `<select>` listing days that have versions. It appears only when the history spans more than 3 days. Choosing a day scrolls the filmstrip (`scrollIntoView({ inline: 'start', behavior })`, with `behavior: 'auto'` under reduced motion) and selects that day's first version.
- **Lane dividers.** Between cards whose fingerprint differs, add a divider card. It is not focusable and not selectable, 48 px wide, and has a vertical rule with a caption such as "1280×800 → 1440×900". A browser version change *inside* one lane gets a small dot on the first affected card, with the tooltip/`title` "Rendered with Chromium 148 (was 147)".
- **Status tiles.** Today non-image frames show only in the summary count. Add an option "Show gaps" (a checkbox in the filmstrip header, off by default) that also lists non-image frames as tiles:
  - `not_applicable`: a neutral tile with a 45° hatched background (`repeating-linear-gradient` in a low-contrast neutral), the text "Not shown at Mobile" and the subtext "Declared in rewindry.capture.json". **No red, no warning icon.** It is intentional.
  - `path_broken` and `failed`: a tile with a 3 px warm-red left edge (not a full red fill), the reason-code label ("Click path failed", "Selector missing", "Timed out", …) and the first 120 characters of `reason` in `<small>`.
  - `skipped`: a neutral tile, "Skipped (frame budget)".
  - Gap tiles can't be compared (the compare button is disabled, with `aria-disabled` and a `title` saying why).
- **Coverage strip** (above the filmstrip, only when the last 14 days have any non-completed run): 14 small day cells (10 × 10 px, 3 px gap), coloured by the share of completed runs. Each cell has an `aria-label` such as "1 Dec: 6 updates, 5 captured, 1 dev server down". One line of text after it, for example "Dev server was down for 2 updates this week". This is the guide's "weekly glance" made automatic.

### Step 7.3: Compare modes

When exactly two versions are selected **in the same lane**, show a segmented control above the stage: **Side by side · Swipe · Onion skin · Difference**. When two versions come from different lanes, only "Side by side" is offered, with the note "Different capture settings: shown side by side only". Pixel modes on different sizes would mislead.

Implementation details:

| Mode | Markup | Behaviour |
| --- | --- | --- |
| Side by side | the existing `.stage-items.is-compare` | unchanged; stacks below 760 px |
| Swipe | one container, both `<img>` stacked (`position: absolute; inset: 0`), the top one clipped with `clip-path: inset(0 calc(100% - var(--split)) 0 0)`; a visible 2 px handle plus an `<input type="range" min="0" max="100">` laid over it for keyboard and screen readers (`aria-label="Swipe position"`, `aria-valuetext="40% older version"`) | Pointer drag on the container sets `--split` directly (no transition while dragging; it must track 1:1). Arrow keys step 1%, Shift+Arrow 10%. Labels "Iteration 12" and "Iteration 15" pinned to the top corners. |
| Onion skin | same stack; the top image `opacity: var(--mix)` | range input 0 to 100, default 50; the same keyboard rules |
| Difference | a `<canvas>` drawing the newer image, with changed pixels tinted | Computed client-side: load both images into an `OffscreenCanvas`, `getImageData`, and mark a pixel changed when any channel differs by more than 8 (to ignore WebP noise). Draw the newer image at 35% opacity, then changed pixels in a vivid accent at full opacity. Show "3.2% of pixels changed" as text. Run it in `requestIdleCallback` (or `setTimeout(0)`) so the UI doesn't freeze; for images over 4 million pixels, compare at half resolution and say so. The CSP already allows same-origin images and `data:`, so the canvas isn't tainted. |

Motion and feel (design-engineering, better-ui and family-taste):
- Mode switch: cross-fade the stage content, opacity only, 180 ms, `cubic-bezier(0.16, 1, 0.3, 1)` in, 150 ms out. The segmented control's active pill slides with `transform: translateX()` (200 ms, same curve), so it travels instead of teleporting. Name transition properties explicitly; **never `transition: all`** (the current CSS has none; keep it that way).
- Buttons: `:active { transform: scale(0.96) }` with `transition: transform 120ms cubic-bezier(0.2, 0, 0, 1)`. Not on the filmstrip cards. They are pressed 100+ times a session, so no scale there, just the existing border change.
- Hover styles stay behind `@media (hover: hover) and (pointer: fine)`. That pattern exists; follow it.
- Hit areas: segmented buttons and the swipe handle are at least 40×40 px on desktop and 44×44 px under 760 px. Extend the 2 px handle with a transparent `::before` 44 px wide.
- Concentric radii: the stage is 6 px. Anything nested inside it with padding uses `radius = 6 − padding`, or stays square. Images inside the stage get `outline: 1px solid oklch(0 0 0 / 0.1); outline-offset: -1px`. The stage is dark, so use `oklch(1 0 0 / 0.1)` there.
- `@media (prefers-reduced-motion: reduce)`: keep the fades but drop the pill slide, and use `behavior: 'auto'` scrolling.
- No animation on first load (the existing render has none; don't add one).

Delight, kept proportional: compare is used often, so no flourish. A **milestone** arriving through the event stream (rare) gets a one-time 600 ms soft glow on its card's star (`box-shadow` fade, not scale). That is the only "moment".

### Step 7.4: Empty and edge states (no dirty bathrooms)

| State | Copy |
| --- | --- |
| No history yet | "No screens yet. Make a change with your agent while the dev server runs, and the first versions appear here." with a small arrow toward the Timeline link. |
| Dev server was down for the latest update | Inline under the filmstrip head: "The latest update wasn't captured: the dev server wasn't running." |
| Lane with only gap frames | "Nothing to show at Mobile yet." plus the reason of the latest gap |
| Retired screens | "2 screens are no longer replayed because their click path kept failing. Open them in a browser to relearn them." |

Follow the repo's copy style: plain sentences, no exclamation marks.

### Step 7.5: Tests

- `tests/api.test.ts`: new payload fields; `/api/history/lanes`; still GET-only (POST gives 405); auth still required.
- `tests/e2e/ui-history.test.ts`, at both 1280 and 390 px:
  - Day labels render. "Jump to date" appears only for more than 3 days (seed `captured_at` across days in a test store).
  - Lane divider between a v3-fingerprint frame and a v4 frame.
  - "Show gaps" reveals a hatched `not_applicable` tile and a red-edged broken tile with its reason; neither has an enabled compare button.
  - Two same-lane versions: all four modes work. Swipe responds to ArrowRight on the range (`--split` changes). Difference prints a percentage greater than 0 for two different versions and "0% of pixels changed" for identical ones.
  - Two cross-lane versions: only side by side, plus the note.
  - No horizontal page scroll at 390 px (an existing assertion; keep it).
  - Reduced motion: emulate `reducedMotion: 'reduce'`; the controls still work.
- Look at screenshots of both widths yourself, and attach them to the status note.

**Critique (use the skill checklists):** run the better-ui review checklist and the family-taste checklist (Simplicity → Fluidity → Delight) on the new UI, and record findings in a Before/After table. Run the accessibility-review skill on `history.html`: labels, focus order, range inputs, contrast of the hatched tile and the red edge.

---

## Phase 8: Milestones (about 1.5 days)

**Goal:** pinning a version produces showcase-quality evidence: DPR 2 lossless frames, plus a width sweep that catches layouts breaking between breakpoints.

**Files:** `src/cli.ts`, `src/ui-capture.ts` (new `captureMilestone`), `src/backfill.ts` (reuse the isolated historical server), `src/store.ts`, `src/api.ts`, the viewer, tests.

### Step 8.1: CLI

```
rewindry milestone add <checkpoint-id|latest> --name "Checkout v2" --verdict approved [--note "…"] [--run-historical-source]
rewindry milestone list
```

- This writes only to `.rewindry/` (store rows and images), never to source, so review stays read-only.
- `latest`, or any checkpoint whose digest equals the current working copy's digest, renders **live** against the running dev server.
- Any other checkpoint needs `--run-historical-source` (the same consent and isolation as backfill: a temporary copy, loopback only, no installs) and is labelled `replayed`. Without the flag: exit 1, write nothing, and print what the flag does.

### Step 8.2: What gets captured

For every declared screen, plus the landing page, plus learned states that have at least one captured frame at that checkpoint:
- **Profile frames:** each profile at the milestone DPR (default 2), stored as **lossless PNG** (`encodePng`, already exists), `kind: 'profile'`.
- **Width sweep:** widths `from` to `to` in `step` increments (default 320 to 1920 by 100, which is 17 widths) at the sweep height, at DPR 1, as lossless PNG, `kind: 'sweep'`, `isMobile: false`. Click paths replay at each width, so a failure is recorded per width (`path_broken`) and doesn't stop the sweep.
- Not-applicable rules apply to profile frames only. The sweep has no profile IDs, so a hidden declared selector is recorded as `not_applicable` with the reason "hidden at 600 px".
- **Budget:** at most 400 frames per milestone (20 screens × 20); refuse more with a clear message. Milestone images count toward the 256 MiB visual budget. Print the bytes used at the end.

### Step 8.3: Viewer

- Filmstrip cards for milestone checkpoints get a small star with the milestone name in the caption, plus a verdict chip (explored / rejected / approved / shipped). Use text, not colour alone.
- A "Milestones only" toggle filters the filmstrip (progressive disclosure: shown only when at least one milestone exists).
- On a milestone card, the stage offers "Sharp (2×)" frames and **Width sweep**, a contact sheet: a CSS grid of the 17 widths, each labelled "320 px" … "1920 px", lazy-loaded, scaled to fit, keyboard-navigable, and clicking one opens it in the stage.
- API: `/api/milestones`, plus `/api/milestones/frames?milestone=&state=`. GET only; images only through the existing referenced-digest rule (extend `visualReferenced` to check `milestone_frames`).

### Step 8.4: Tests

- CLI: refuses a historical checkpoint without the flag (exit 1, no rows); `latest` works live; name, verdict and note validation.
- Unit: sweep widths list; budget refusal; per-width `path_broken` doesn't stop the run; lossless PNG frames decode to width × 2.
- E2E: add a milestone on the fixture; the contact sheet shows 17 labelled widths; the star and verdict show; "Milestones only" filters; 390 px has no horizontal scroll.

---

## Phase 9: Portable archive export (about 1 day). **STOP: needs the user's approval (D1).**

**STOP before starting.** Ask the user to approve amending PRD §16 and §23 and technical spec §0. The amendment says: "`rewindry export` writes a plain-file archive to a local folder; Rewindry itself never uploads." Without that approval, skip this phase and record it as deferred.

**Goal:** a folder that is a complete, self-verifying copy of the visual history, which the user can copy to R2 or B2 with their own tool, and which opens offline.

**Files:** `src/export.ts` (new), `src/cli.ts`, `tests/export.test.ts`, the README.

### Layout (create-only, content-addressed: safe to `rclone copy` repeatedly)

```
<out>/
  rewindry-archive.json                 # { archiveVersion: 1, workspace: <checkout id>, exportedAt, rewindryVersion }
  blobs/sha256/<blobDigest>.webp|.png   # never rewritten; skipped if present with the same size and digest
  manifests/<checkpointId>.json         # one per checkpoint: trigger kind, createdAt, git SHA + dirty flag if known,
                                        #   changed paths, and for each frame: state, profile, fingerprint, render,
                                        #   status, reasonCode, reason, pixelDigest, blobDigest, format, bytes, captureMode
  milestones/<milestoneId>.json
  index.json                            # list of manifests (id, createdAt) for the viewer
  viewer/index.html                     # static offline viewer: per state × profile filmstrip, A/B swipe; reads index.json
```

Rules:
- `rewindry export --out <dir> [--since <iso-date>]`. The out dir must not be inside the project's source tree, unless it is under `.rewindry/`, so exports never enter checkpoints.
- **Never** export source files, `storageState` or anything under `.rewindry/auth/`. The export holds images and metadata only. Changed **paths** are listed, but not their contents.
- Write each file to a temporary name, then rename it. Skip blobs that already exist with the right digest. Re-running with no new history writes only `index.json` and `rewindry-archive.json`.
- `rewindry export --verify <dir>` re-hashes every blob that a manifest references and reports missing or corrupt ones. This is the guide's "restore drill".
- The README gets a short section, "Keeping a copy off your machine", with two example commands: `rclone copy --immutable <dir> r2:my-bucket/<project> --include "/blobs/**"` for the hash-named images, then `rclone copy <dir> r2:my-bucket/<project> --exclude "/blobs/**"` for the small files that change as history grows (`index.json`, `viewer/data.js`; `rewindry-archive.json` is written once). Say clearly that the user runs this, that the bucket should be private, and that screenshots may contain personal data.

### Tests

- The export of a fixture store has every referenced blob; manifests validate against a small schema; a re-run is create-only (file mtimes of blobs unchanged).
- `--verify` passes, then fails after corrupting one blob.
- No source file content appears anywhere in the export: grep the export for a known fixture string and expect none.
- The offline viewer opens from `file://` in Playwright and shows a filmstrip.
- The acceptance check "Durability": delete the local `.rewindry/visuals`, rebuild the viewer from the export alone, and check that every manifest hash verifies.

---

## Phase 10: Logged-in screens (later). **STOP: needs the user's approval (D6).**

Only if the user approves. Outline (write it up as its own small plan first):
- Opt-in `auth: { storageState: ".rewindry/auth/state.json" }` in `.rewindry/config.json`, which is per-machine and **not** the shared file.
- A `rewindry auth record` command opens a headed Chromium at the dev server, the user signs in with a **synthetic test user**, and the state is saved to that path with mode `0600`.
- Capture contexts use `storageState` only for the declared screens that set `"auth": true`.
- `doctor` and `setup --dry-run` say plainly that a saved sign-in file exists and what it can do. Export never includes it. The observer already excludes `.rewindry/`; add a test that proves it.

## Phase 11: Retire the duplicate legacy lane (later). **STOP: needs the user's approval (D7).**

When the Screens page fully covers what named targets and `primary.png` give:
- The timeline thumbnail comes from the landing page's desktop frame (or the first declared screen).
- New checkpoints stop writing `.rewindry/previews/<id>/`. Old ones stay readable forever.
- `preview.targets` is converted to `screens[]` on `setup`, with a dry-run diff.
- Re-verify PRD criteria 17 to 21 with evidence before marking them green again.

---

## Phase 12: Documentation, status and real-host verification (about 1 day, plus observation time)

### Step 12.1: Documentation

- README "Screen and component history": new defaults, `rewindry.capture.json` (with the full example), viewport frames, WebP, lanes, not-applicable versus broken, compare modes, milestones, export (if Phase 9 is approved), coverage in `status`. Keep "Not yet in the published npm package".
- `DOCS/rewindry_technical_spec_mvp.md` §8 (database model: v4 tables), §9 (visual capture: formats, fingerprints, lanes) and §12 (configuration: `rewindry.capture.json`).
- `DOCS/rewindry_implementation_plan_mvp.md`: add rows M5-17 (Plan 004 phases 1 to 8) and M6-15 (export, if approved).
- `DOCS/failure-recovery.md`: "Older daemon refuses schema v4", "Dev server down: how it shows in status", "Frames look different after a Playwright upgrade (renderer marker)".
- `DOCS/test-evidence.md`: the new tests.

### Step 12.2: Rollout safety

- **Version:** bump `package.json` to `0.1.7` (unpublished). The installed daemon and runtimes at 0.1.6 refuse v4 stores. Before running this branch's CLI against any real project, back up its `.rewindry/index.sqlite` (`sqlite3 … ".backup …"`), and record the location in `project status.md`. Do this only with the user's go-ahead. Rollback means restoring the backup and the previous runtime.
- **Setup dry-run:** `node dist/cli.js setup --dry-run` on the example app shows no unexpected changes. `rewindry.capture.json` is **not** created automatically; setup only mentions it.

### Step 12.3: Acceptance checks (from the decision guide, mapped to evidence)

Record each result in `project status.md` as observed, fixture-only, or not verified. **A fixture doesn't verify a real agent edition.**

| Guide check | How to test here | Pass |
| --- | --- | --- |
| Turn capture | 10 real Claude Code (2.1.296) or Codex (0.144.4) turns that change UI on the example app | 10 checkpoints, 10 `completed` capture runs, every profile has a frame or an explicit status |
| Interrupt fallback | Interrupt a Claude Code turn after an edit (Esc) | An `unattributed_group` checkpoint and a capture run appear after the quiet period |
| Dedup | A turn that changes one screen | New blobs only for that screen's lanes; everything else `unchanged` |
| Breakpoint honesty | Phase 6 fixture plus one real declared screen | `not_applicable` neutral tile; broken shows its reason; no stale image |
| Wrong-build guard | Edit during a slow rebuild (fixture plugin with a 3 s transform delay) | Run `source_moved` or the frame retried; never attached to the wrong checkpoint |
| Gap visibility | Stop the dev server, make 2 agent turns | `status` shows "2 dev server down"; the coverage strip shows it |
| Durability (if Phase 9 approved) | Export, delete local visuals, verify, open the offline viewer | All hashes verify; the viewer works |
| Size | 20 real updates on the example app | Record the average WebP frame and crop size and the dedup rate; compare with the guide's 50 KB and 80% assumptions |
| Retrieval | Ask the user to find "a version from N days ago at tablet" | Under 60 seconds |
| Hook latency | Time from the agent's `Stop` to the hook process exiting (add a debug timestamp in the forwarder log) | Under 200 ms; the agent never waits on the browser |

### Step 12.4: Final report

Finish the last turn with the agentic-design-engineering completion report (**Built / Verified / Findings / Decisions**), and update every affected M5 row and PRD criterion honestly.

---

## Appendix 1: Per-phase Critique checklist

Before each phase is called done, a second pass (a fresh subagent, or you after a break, reading only this plan and the diff) checks:

- [ ] Does the diff do only what this phase says? Is there no scope creep and no "while I'm here" refactor?
- [ ] Do all history and dedup lookups respect the lane (fingerprint)?
- [ ] Can any failure path leave no record (no run row, no frame status)?
- [ ] Is review still read-only? Are there no new POST routes in `api.ts`? Is the viewer still GET-only?
- [ ] Does nothing leave the machine? Are there no new network calls outside loopback?
- [ ] Are typed text, cookies, storage and auth files still never stored or exported?
- [ ] Are old v3 data and legacy `primary.png` still readable?
- [ ] Are tests failing without the change? (Revert the fix locally once and watch the test fail.)
- [ ] For UI: no `transition: all`; specific properties; reduced motion respected; hit areas; contrast; keyboard; 390 px without horizontal scroll.

## Appendix 2: Commands you will run a lot

```bash
npm run typecheck
```
```bash
npm test
```
```bash
node --import tsx --test tests/ui-capture.test.ts
```
```bash
npm run test:e2e
```
```bash
npm run build && node dist/cli.js setup --dry-run --root examples/vite-react
```
```bash
git diff --check
```

## Appendix 3: Known unknowns (measure, don't assume)

| Unknown | Measured in |
| --- | --- |
| Real WebP frame and crop sizes | Phase 5 spike, Phase 12 size check |
| Dedup rate under agent churn | Phase 12 size check |
| Capture time per update with viewport frames (was 100 to 190 s for 30 to 42 frames full-page on bingo-demo) | Phase 12, example app, then bingo-demo only with approval |
| Chromium WebP encode cost per frame | Phase 5 spike |
| Click-path survival across agent changes | `capture_runs` counts over a week of real use |
