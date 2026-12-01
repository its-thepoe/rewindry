# Rewindry

Local visual history for code-driven product iterations.

Rewindry records local source checkpoints as you build. When a supported local Vite preview is available, it also captures a screenshot for the finished checkpoint. Review earlier iterations in a small development timeline or the standalone viewer, inspect historical files and diffs, and copy code without changing your working tree.

## Quick start

Requires Node.js 26 or newer. The verified persistent setup target is macOS on Apple silicon.

From the root of your project, run:

```sh
npx rewindry@latest setup
```

Then start your app with its usual development command, for example:

```sh
npm run dev
```

Setup creates a baseline and starts local source capture. In a supported Vite project, it adds a reversible development-only preview integration while preserving your existing dev command. It also detects installed coding agents and merges hooks only for editions with verified integrations. Review any project-trust prompt shown by your agent; Rewindry does not bypass it.

Once the preview is running, use your app and coding tools as usual. Changed, completed turns and groups of local edits become timeline checkpoints. When the dev preview is unavailable, source history can still be reviewed without screenshots.

The preview stays clear while the timeline is closed. Press `Alt+Shift+R` to open or close it, move the pointer to the bottom-centre trigger to reveal it, or tap the trigger's former position on touch devices. Press `Escape` to close the timeline.

## What you can do

- Browse a timeline of recorded source iterations and available screenshots.
- Inspect historical files and diffs, and copy their contents.
- Review Git history separately from Rewindry checkpoints.
- Continue capturing source while the dev server is stopped.
- Use the standalone viewer when the app preview is unavailable.
- See how one component, a whole screen, or a screen at one breakpoint changed across iterations (from a source build; see below).

The timeline is read-only: it does not restore, revert, apply, or execute historical code. It is a sequence of local browser captures, not a video recording.

## Screen and component history

> Not yet in the published npm package. Available from a source build (`npm run build`, then `node dist/cli.js …`).

Rewindry can keep a separate history for every screen and React component you work on, at mobile, tablet and desktop sizes. There is nothing to configure or press.

**How it learns screens.** While your Vite dev server runs with the Rewindry plugin, a small development-only recorder watches how you use the app in any browser: yours, a second browser, or a coding agent's test browser.
- It records page URLs, clicks, the Escape key and dropdown choices, each as a few ways to find that control again (test ID, role and label, short CSS path).
- When a click makes something new appear, such as a dialog, popover or sheet, the recorder saves how to get there from page load. Opening a screen once is enough.
- Clicks that end up back on a screen you already had, such as opening and closing a dialog, pressing Escape or tapping a backdrop, are dropped from the saved path. This only works when the page settles (about 0.3 s) between clicks.
- When a click changes the URL, such as an onboarding button that also closes a welcome popup, the saved path keeps the earlier clicks and replays from the URL where they began. Typing a URL, reloading, and Back or Forward start a fresh path from the new URL.

**What it never records.** Typed text, input values, clipboard, cookies and browser storage. The dev server rejects any report that carries them.

**How it captures, with no browser open.** After each update (an agent turn or a group of edits), Rewindry renders screens in a background browser:
- It renders your landing page, every screen declared in `rewindry.capture.json` (see below), and every learned screen that uses a file you changed. Screen capture runs even when the timeline thumbnail fails.
- It replays the saved clicks and screenshots each screen at every breakpoint. Each frame is one viewport (for example 390×844 on mobile). A declared screen can ask for the full page.
- Before each screenshot it waits for network idle, web fonts, your readiness marker if you set one, and the page to stop changing.
- It cuts out every React component it can attribute to a source file. Components below the fold are still cropped whole: the page is scrolled a viewport at a time for crops only. A sheet or dialog is cut to its own panel: an empty full-screen backdrop, or a transparent full-screen layer that only positions the panel, is left out, so changes to the page behind it don't count as new versions.
- Screenshots that show the same pixels as the previous version are stored once and recorded as unchanged, whatever format either was saved in. A history therefore shows only real visual changes, even when older iterations are backfilled after newer ones were captured.
- Changed images are stored as WebP, which is about 2.4 times smaller than PNG on a typical dashboard frame. PNG is kept when it is smaller or when WebP encoding is unavailable.
- At most 36 screenshots are taken per update. Screens over that limit are recorded as skipped.
- **Every update leaves a record**, even when nothing could be captured. The record says why: dev server not running, code changed during capture, or an error. `rewindry status` sums the last 7 days, and `rewindry doctor` warns when the last 3 captures did not complete.
- If a saved click no longer matches anything, that screen is marked unreachable for the update and keeps its earlier images, which are never reused as the new version. The next time you open it in a browser, the path is relearned. A screen that could not be reached in three updates in a row is retired: it is no longer replayed, and keeps its history, until you open it in a browser again. Retired screens are counted in the viewer and in `status`.

**Capture settings and lanes.** A frame's capture settings (size, sharpness, touch, browser identity, viewport or full page) define its *lane*. Versions are compared only within one lane. When you change a setting, history continues in a new lane and the viewer marks where. Frames captured before this release form their own lane. A Chromium upgrade is noted on the frame but does not start a new lane.

**Not applicable versus broken.** A screen that is meant to be missing at a breakpoint (declared in `rewindry.capture.json`) is recorded as *not applicable* and is not rendered. A screen that should be there but could not be captured is recorded as broken, with the reason: click path failed, selector missing, page did not load, timed out, page error or compiler error.

**Looking back.** Run `rewindry viewer` and choose **Screens**:
- The menus show how many iterations each component and screen changed in.
- *Component* shows one component's real versions. It opens on the screen where one copy of the component changed in the most iterations at one breakpoint. A component drawn several times on a screen, such as list items or board cells, is followed one *Instance* at a time, in page order.
- *Screen* shows a whole screen's versions. *Show gaps* adds a tile for each update without an image: hatched and neutral when not applicable, with a red edge and the reason when broken.
- *Breakpoint* narrows either view to one size.
- Versions are grouped by day. *Jump to date* appears when history spans more than three days.
- Select two versions to compare them side by side. Two versions in the same lane can also be compared by **Swipe**, **Onion skin** or **Difference**, which highlights changed pixels and says what share changed.
- A strip of 14 day cells appears when a recent update was not captured.
- *Code at this iteration* opens that iteration's files and diff.

**Milestones.** Pin an iteration you want to keep as evidence:

```sh
node dist/cli.js milestone add latest --name "Checkout v2" --verdict approved --note "Reviewed with design"
node dist/cli.js milestone list
```

- A verdict is `explored`, `rejected`, `approved` or `shipped`.
- A milestone captures every declared screen, the landing page, and the learned screens captured at that iteration. Each breakpoint is captured at 2× sharpness, plus a width sweep from 320 to 1920 px in 100 px steps, all as lossless PNG. A sweep catches layouts that break between your breakpoints.
- `latest` (or any iteration that matches your working copy) is captured from your running dev server. An older iteration runs its saved code in a temporary copy, the same way backfill does, and needs `--run-historical-source`.
- At most 400 frames per milestone. Nothing is saved if the code or the dev server changes during capture.
- In the viewer, pinned versions carry a star and their verdict. *Milestones only* filters to them, and a pinned version offers *Sharp (2×)* and *Width sweep* views.

**Keeping a copy off your machine.** `.rewindry/` lives only on this machine. To keep the screen history somewhere safer, export it to a folder and copy that folder to storage you own:

```sh
node dist/cli.js export --out ~/rewindry-archives/my-app
rclone copy --immutable ~/rewindry-archives/my-app r2:my-bucket/my-app --include "/blobs/**"
rclone copy ~/rewindry-archives/my-app r2:my-bucket/my-app --exclude "/blobs/**"
node dist/cli.js export --verify ~/rewindry-archives/my-app
```

The images go first and with `--immutable`: each file is named by its hash, so it never changes, and the copy fails loudly if one ever does. The second command copies the small files: `index.json` and `viewer/data.js` are rebuilt whenever history grows, so `--immutable` would refuse them on the next export. Running images first means no manifest ever points at an image that has not arrived yet.

- The folder holds every screenshot and crop once, named by its SHA-256 hash, plus one JSON file per update, your milestones, and a viewer (`viewer/index.html`) that opens offline with no server.
- Images and metadata only. The export lists which files each update changed, never their contents.
- Re-running only adds what is new: existing images, update files and `rewindry-archive.json` are never rewritten, so the same two copy commands can run after every export. `--since 2026-11-01` exports only newer updates.
- `--verify` checks every image against its hash, on the folder alone. Run it on a fresh download of your bucket to prove the copy is restorable.
- **Rewindry never uploads anything.** You run the copy, with your own tool and credentials. Keep the bucket private: screenshots can show personal data.
- The folder can't be inside your project's source tree (it would end up in your checkpoints); anywhere else, or under `.rewindry/`, is fine.

**`rewindry.capture.json`.** Check this file into your project to share capture settings with every machine and teammate. Every key is optional except `schemaVersion`, and unknown keys are refused so typos are caught:

```json
{
  "schemaVersion": 1,
  "profiles": [
    { "id": "mobile", "label": "Mobile", "width": 390, "height": 844, "deviceScaleFactor": 1, "isMobile": true, "hasTouch": true, "userAgent": "device:iPhone 13" },
    { "id": "tablet", "label": "Tablet", "width": 768, "height": 1024, "deviceScaleFactor": 1 },
    { "id": "desktop", "label": "Desktop", "width": 1440, "height": 900, "deviceScaleFactor": 1 }
  ],
  "readiness": { "selector": "[data-app-ready]", "timeoutMs": 5000 },
  "noise": { "freezeTime": "2026-01-01T09:00:00Z", "mask": ["[data-live-clock]"] },
  "screens": [
    { "id": "checkout", "route": "/checkout" },
    { "id": "filters-sidebar", "route": "/search", "selector": "[data-archive='filters']", "notApplicable": ["mobile"] },
    { "id": "billing", "route": "/settings/billing", "fullPage": true, "mask": [".card-number"] }
  ],
  "notApplicable": [{ "route": "/admin", "profiles": ["mobile"] }],
  "milestone": { "deviceScaleFactor": 2, "sweep": { "from": 320, "to": 1920, "step": 100, "height": 900 } }
}
```

| Key | Meaning |
| --- | --- |
| `profiles` | Up to 6 breakpoints. Without this key: the ones above, all at DPR 1. A `userAgent` of `device:<name>` takes Playwright's user agent for that device. |
| `readiness` | A selector that must exist before a screenshot. If it never appears, the frame fails with a timeout instead of capturing a half-loaded page. |
| `noise.freezeTime` | Fixes the page clock, so relative times stay the same. Off by default, because it can break apps that poll. |
| `noise.mask`, `screens[].mask` | Selectors painted magenta in every frame and crop. Changes inside a masked area never count as changes. |
| `screens` | Screens always captured, in every update. `selector` must be visible and is also cropped as its own component, even without React. A selector that is missing or hidden is reported as broken, unless that breakpoint is in `notApplicable`. |
| `notApplicable` | A route rule: `/admin` covers `/admin` and everything under it. |
| `milestone` | The sharpness and width sweep used by `rewindry milestone add`. |

The file is saved with each checkpoint. Backfill uses today's copy, so older iterations replay at today's breakpoints, and backfill says so. `rewindry doctor` warns when the file is invalid, or when it and `.rewindry/config.json` both define profiles (the shared file wins).

Per-machine options stay in the `preview` object of `.rewindry/config.json`:

| Option | Default | Meaning |
| --- | --- | --- |
| `widget` | `true` | `false` hides the development timeline widget. Capture and learning keep running. You can also pass `rewindryPreviewPlugin(appId, { widget: false })`. Don't remove the plugin to hide the widget, because removing it stops capture. |
| `route` | `/` | The landing page that always gets history, for example `/?welcome=1`. |
| `profiles` | as above | Used only when `rewindry.capture.json` defines none. Same shape as above. |
| `viteConfig` | `vite.config.*` | Your Vite config when it has another name, such as `vite.demo-site.config.ts`. It is saved with each checkpoint, and backfill serves old iterations with it. Iterations saved before you set it use today's copy, and backfill says so. |
| `viteConfigLoader` | Vite's default | `bundle`, `runner` or `native`, passed to Vite when backfill loads the config. `bundle` writes a temporary file under `node_modules/.vite-temp`. |

**Upgrading.** This release moves the local history database to schema version 4. The upgrade runs once, keeps every existing checkpoint and image, and can't be reversed by an older Rewindry: version 0.1.6 and earlier refuse a version 4 store. Back up `.rewindry/index.sqlite` before trying a source build on a project that an older Rewindry daemon also records. See [failure recovery](DOCS/failure-recovery.md).

**Limits:**
- Component zoom needs a React development build: React 19, or React 18 with the usual JSX dev transform (as `@vitejs/plugin-react` adds). Other apps get screen-level history, plus a component lane for each declared `selector`.
- Screens that only appear on hover, or after typing, are not learned. Declare them if a route alone reaches them.
- Replays use your local dev server and data, so live backend data, sign-in state, time and randomness can make pixels differ from what you saw. `noise` settings reduce this.
- Only Chromium rendering has been tested.

## Named visual captures

Named targets are an optional manual override for screens that the passive history cannot reach. Without them, the legacy per-iteration image is the root page at 1280×800. To capture specific screens or app-provided components at mobile and desktop sizes, add `targets` to the `preview` object in `.rewindry/config.json`:

```json
{
  "preview": {
    "targets": [
      {
        "id": "bingo-home",
        "label": "Bingo home",
        "route": "/",
        "viewports": [
          { "id": "mobile", "label": "Mobile", "width": 390, "height": 844, "isMobile": true, "hasTouch": true },
          { "id": "desktop", "label": "Desktop", "width": 1280, "height": 800 }
        ]
      },
      {
        "id": "bingo-board",
        "label": "Bingo board component",
        "route": "/?screen=board",
        "selector": "[data-rewindry-target=\"bingo-board\"]",
        "viewports": [
          { "id": "mobile", "label": "Mobile", "width": 390, "height": 844, "isMobile": true, "hasTouch": true }
        ]
      }
    ]
  }
}
```

For a named component capture, your app must render that component on a deterministic local route/state and mark one DOM root with a stable CSS selector. Rewindry takes a screenshot of that matching element. Named targets do not use learned clicks or component discovery; those belong to the screen and component history above. The standalone viewer and dev overlay let you choose **Screen/component** and **Viewport** while staying on the same iteration. New targets apply to future captures automatically; older checkpoints keep their saved images until you run an explicit backfill.

### Backfilling older checkpoints

> Not yet in the published npm package. Available from a source build as `node dist/cli.js backfill --run-historical-source`.

`rewindry backfill --run-historical-source` adds missing visuals to checkpoints you already have. For each checkpoint, oldest first, it:

- rebuilds that checkpoint's saved files in a temporary folder under `.rewindry/tmp/` (never in your working copy), then deletes the folder;
- starts that checkpoint's saved Vite config on a private loopback port, reusing your project's currently installed `node_modules`. It never runs `npm install` or package scripts;
- captures every configured `preview.targets` screen and viewport that the checkpoint does not already have;
- replays your learned screens at every breakpoint against that checkpoint's own files, adding per-screen and per-component history for iterations that were never screenshotted.

Add `--last N` to replay only the newest N checkpoints (still oldest first). The command prints the time taken in total and per checkpoint, which is useful for long histories.

The flag is required because the command runs old project code. Without it, nothing is executed or written. Backfill never changes a checkpoint's source, digest, timestamp or Git history, never adds timeline points, and never replaces an existing image: a live `primary.png` stays byte-for-byte, and a replay only becomes `primary.png` when the checkpoint had none. Rerunning skips variants and screen frames that already have an image and retries ones that failed, were unreachable or were skipped.

Replayed images are labelled **Replayed from saved source** in both viewers and on the Screens page. Click paths are learned from today's app, so an old iteration that has no such control is recorded as unreachable for that screen. Rewindry's own widget never mounts in its capture browsers, so it cannot cover a control that a replayed click needs, even when a checkpoint's copy lacks the `preview.widget: false` setting. They are a best-effort re-render, not the original screen: files outside the saved source, dependencies that changed since, environment variables, network data and browser state can all change the pixels. A checkpoint whose saved source no longer builds stays source-only, with the failure reason shown.

## Commands

Run these from the project root:

| Command | Description |
| --- | --- |
| `npx rewindry@latest setup --dry-run` | Preview setup changes without writing files. |
| `npx rewindry@latest setup` | Install or refresh Rewindry for this project. Safe to rerun. |
| `npx rewindry@latest status` | Check source capture, workspace registration, and preview configuration. A source build adds a screen-history line for the last 7 days. |
| `npx rewindry@latest doctor` | Show status plus service and capture diagnostics. |
| `node dist/cli.js milestone add <latest|checkpoint> --name … --verdict …` | Pin an iteration with sharp frames and a width sweep (source build only). |
| `node dist/cli.js milestone list` | List milestones (source build only). |
| `node dist/cli.js export --out <dir> [--since <date>]` | Write a self-checking archive of the screen history for you to copy off the machine (source build only). |
| `node dist/cli.js export --verify <dir>` | Check every image in an archive against its hash. |
| `npx rewindry@latest viewer` | Open saved history in the standalone local viewer. |
| `npx rewindry@latest setup --rebind-moved` | Explicitly register a project after moving its directory. |
| `npx rewindry@latest uninstall` | Remove this project's Rewindry integrations and service registration; keep its history. |

## Compatibility

The current verified setup is macOS arm64 with Node.js 26. The verified preview combination is React 19 with Vite 8.3.4. Other operating systems, Node versions, and framework configurations are not yet verified.

Agent support is edition-specific:

| Agent edition | Current evidence |
| --- | --- |
| Codex CLI 0.144.4 | Real turn lifecycle and edit capture verified. A project-trust approval may be required. |
| Claude Code 2.1.296 | Real turn lifecycle and consecutive edit capture verified. |
| Cursor IDE 3.24.9 | Paired lifecycle hooks verified; edit-to-checkpoint capture is still unverified. |
| Other editions and agents | Local source changes may be grouped by inactivity, but one checkpoint per prompt is not guaranteed. |

See [the compatibility notes](DOCS/compatibility.md) for the evidence and caveats behind these claims.

## Local data and fidelity

Project history is stored locally in `.rewindry/`. Rewindry does not require an account or upload project history to a Rewindry cloud service. The history can contain source code, screenshots and component crops can show app data, and learned screens store the labels and text of controls you clicked. Treat the project history like other private project files.

Screenshots are fresh renders from your local development preview. Environment variables, remote data, browser storage, and an existing tab's runtime state are not reconstructed. If a screenshot cannot be tied to a stable source state, Rewindry keeps the source checkpoint and reports the visual as unavailable rather than inventing a preview.

Agent prompt boundaries are only available for tested editions. For an unverified agent or an edit without a recognised turn boundary, Rewindry can record grouped local edits, but cannot promise one checkpoint per prompt. Changes in remote or unwatched worktrees are not captured until they appear in the monitored project.

## License

MIT. See [LICENSE](LICENSE).
