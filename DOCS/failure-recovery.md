# Failure and recovery

Rewindry keeps source history under each project's `.rewindry` directory. Most failures pause new capture; they do not remove completed checkpoints. Do not delete `.rewindry` when diagnosing a problem.

## Check capture health

Run these commands from the project root:

```sh
rewindry status
rewindry doctor
```

`status` reports source-capture state, checkpoint count, source-storage use, workspace registration, and preview configuration. `doctor` also prints the daemon socket, observed writes, and diagnostics. A nonzero exit or `Daemon offline` means new source capture is not active.

## Recover common failures

| Symptom | Meaning | Recovery |
| --- | --- | --- |
| `Daemon offline. Source capture is not active.` | The user service is not answering. | Run `rewindry setup` from the project root, then check `rewindry status` again. Existing `.rewindry` history is preserved. |
| `Workspace needs re-registration.` | The registered project path no longer exists, often after moving the project. | From the moved project, run `rewindry setup --rebind-moved`. This explicitly rebinds the old registration and refreshes reversible integrations. |
| `Workspace is not registered.` | The daemon is running for other roots, but not this project. | Run `rewindry setup` from this project's root. |
| `Source capture: paused, storage limit reached` | The configured source-history budget is exhausted. | Existing checkpoints remain readable. Review `rewindry doctor` and `.rewindry` storage before changing capture limits; Rewindry does not automatically delete history to make room. |
| `Visual capture: unavailable` | Source capture can continue, but no usable preview is registered. | Start the supported local Vite dev command and verify its configured route. Use `rewindry viewer` to inspect saved history without a live preview. |
| `visual unavailable`, `source changed`, or preview-readiness diagnostics | A screenshot could not be tied to a stable preview state. | Keep the source checkpoint; fix the compiler or dev-server issue and make a later edit. Rewindry does not relabel an unverified image as successful. |
| Watcher or malformed-journal diagnostic | A filesystem event was missed or journal data could not be replayed. | Check `rewindry doctor`. Watcher errors trigger a digest rescan. Do not hand-edit journal records; retain the project store and report persistent diagnostics. If a journal path is reported as a symlink, inspect its target before making any filesystem change. |
| Screens page shows "could not be reached" for a screen | A saved click path no longer matches the app, for example after renaming a button. Earlier images are kept. | Open that screen once in a browser with the dev plugin running; the recorder relearns the path and the next update captures it. |
| Screens page is empty or says component zoom needs React | No update has been captured since learning started, or the app is not a React development build. | Keep working; each update captures the landing page and touched screens. Non-React apps get screen-level history, plus a component lane for each `selector` declared in `rewindry.capture.json`. |
| `Unsupported store schema version 3` from an older daemon | A newer Rewindry wrote screen-history tables (schema v3) to this project. | Upgrade the daemon runtime to the same Rewindry build (rerun setup from that build). Do not edit `index.sqlite` by hand. |
| `Unsupported store schema version 4` from an older daemon | A source build with plan 004 upgraded this project's history database to schema v4. Rewindry 0.1.6 and earlier refuse it. | Run setup from the same build so the daemon runtime matches. To go back to 0.1.6 instead, restore the copy of `.rewindry/index.sqlite` you made before upgrading (with the daemon stopped). Do not edit `index.sqlite` by hand. |
| `Screen history: … 2 dev server down` in `status`, or "The latest update wasn't captured" on the Screens page | Updates happened while the dev server was not running. Source checkpoints were still saved; those updates have no screenshots. | Start the dev server. Later updates capture again. To fill the gap, run backfill for those checkpoints. |
| `Warning: the last 3 screen captures did not complete` from `doctor` | Each recent capture ended without screenshots. The same line names how (dev server down, source moved, failed). | For "source moved", let edits settle before the agent's turn ends. For "failed", check the reason with `rewindry viewer` (Show gaps), or in `doctor`'s capture-settings warnings. |
| `Screen capture settings are invalid: rewindry.capture.json …` from `doctor` | The shared capture file has a typo or an unknown key. Captures fail rather than use different settings. | Fix the named key; the message points at it. |
| Frames look different after a Playwright or Chromium upgrade | Rendering changed, not your code. | The Screens page marks the first frame rendered by the new Chromium with a dot. Versions stay in the same lane; compare across the marker with that in mind. |
| Setup reports a permission or LaunchAgent error | macOS refused the user-level background-service operation. | Use the diagnostic to identify the denied operation. Do not assume the service is active; retry `rewindry setup` after correcting the permission. |

## Inspect history when capture is unavailable

Run `rewindry viewer` in the project root and open the local URL it prints. The standalone viewer reads completed history without requiring the dev server. If a checkpoint object is corrupt or missing, the viewer reports it as unavailable; it never substitutes current source bytes for historical content.

Uninstalling the integration also preserves history:

```sh
rewindry uninstall
```

This removes Rewindry's registered integration for the selected workspace, not its `.rewindry` source history.

## Known recovery limits

- Machine sleep/wake and reboot behavior has not been verified on the supported host yet.
- Real OS permission denial and real disk exhaustion have not been induced; current evidence uses deterministic failure injection.
- Claude Code 2.1.296 hooks are enabled after real paired-boundary and edit probes. Cursor IDE 3.24.9 paired lifecycle hooks are verified, but edit-to-checkpoint capture remains unverified; do not treat hook installation as proof that a Cursor edit was captured.
- A moved workspace requires explicit `--rebind-moved`; Rewindry does not guess that two paths are the same project.
