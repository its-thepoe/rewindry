import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stateLabel } from './api.ts';
import type { ImageFormat } from './image-codec.ts';
import type { Checkpoint, WorkspaceStore } from './store.ts';
import { changedFiles } from './ui-capture.ts';

// `rewindry export` writes a plain-file archive of the visual history to a local folder: content-addressed images,
// one JSON manifest per checkpoint, milestones, and an offline viewer. Rewindry itself never uploads; the user
// copies the folder to storage they own (images with `rclone copy --immutable`, the small index files without it:
// `index.json` and `viewer/data.js` are rebuilt as history grows). Images and metadata only: changed
// paths are listed, never source contents, and nothing from sign-in state is ever read.

export const ARCHIVE_VERSION = 1;
const DIGEST = /^[a-f0-9]{64}$/;

export type ExportIo = { out: (line: string) => void; error: (line: string) => void };
export type ExportSummary = { checkpoints: number; blobsWritten: number; blobsKept: number; manifestsWritten: number; milestones: number; bytesWritten: number };

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
};

// Temporary name, then rename: a copy tool never sees half a file.
function writeAtomic(path: string, bytes: Buffer | string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  writeFileSync(temp, bytes, { flag: 'wx' });
  renameSync(temp, path);
}

// Writes only when the content differs, so re-running without new history leaves files (and copy tools) alone.
function writeIfChanged(path: string, text: string): boolean {
  if (existsSync(path) && readFileSync(path, 'utf8') === text) return false;
  writeAtomic(path, text);
  return true;
}

// `rewindry-archive.json` is written once and never touched again, so a copy tool run with `--immutable` never sees
// it change. `exportedAt` and `rewindryVersion` therefore describe the export that first created the folder.
// Only `index.json` and `viewer/data.js` (and the manifests of newly exported updates) change as history grows.
function writeArchiveMarker(target: string, workspace: string | null): void {
  const path = join(target, 'rewindry-archive.json');
  if (existsSync(path)) {
    try {
      if ((JSON.parse(readFileSync(path, 'utf8')) as { archiveVersion?: unknown }).archiveVersion === ARCHIVE_VERSION) return;
    } catch { /* unreadable marker: replace it below */ }
  }
  writeAtomic(path, `${JSON.stringify({ archiveVersion: ARCHIVE_VERSION, workspace, exportedAt: new Date().toISOString(), rewindryVersion: rewindryVersion() }, null, 2)}\n`);
}

function rewindryVersion(): string {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? 'unknown';
  } catch { return 'unknown'; }
}

// The archive must not land in the project's source tree, where checkpoints would pick it up. Under `.rewindry/`
// is allowed (it is never captured); anywhere outside the project is fine.
export function checkExportDirectory(root: string, out: string): string {
  const project = realpathSync(root);
  const target = resolve(out);
  mkdirSync(target, { recursive: true });
  const real = realpathSync(target);
  if (lstatSync(real).isFile()) throw new Error(`${out} is a file`);
  if (inside(project, real) && !inside(join(project, '.rewindry'), real)) {
    throw new Error('Choose an export folder outside the project (or under .rewindry/), so the archive never becomes part of your checkpoints.');
  }
  if (inside(real, project)) throw new Error('The export folder cannot contain the project itself.');
  return real;
}

export function exportArchive(root: string, store: WorkspaceStore, out: string, options: { since?: string } = {}): ExportSummary {
  if (options.since !== undefined && Number.isNaN(Date.parse(options.since))) throw new Error('--since needs a date, such as 2026-11-01');
  const target = checkExportDirectory(root, out);
  const summary: ExportSummary = { checkpoints: 0, blobsWritten: 0, blobsKept: 0, manifestsWritten: 0, milestones: 0, bytesWritten: 0 };
  const all = store.list();
  const iterations = new Map(all.map((checkpoint, index) => [checkpoint.id, index + 1]));
  const since = options.since ? new Date(options.since).toISOString() : undefined;
  const checkpoints = all.filter((checkpoint) => !since || checkpoint.createdAt >= since);
  const included = new Set(checkpoints.map((checkpoint) => checkpoint.id));
  const states = store.listUiStates();
  const frames = store.listAllScreenFrames().filter((frame) => included.has(frame.checkpointId));
  const versions = store.listAllComponentVersions().filter((version) => included.has(version.checkpointId));

  // Blobs: content-addressed and create-only. A blob already present with the right bytes is never rewritten.
  const blobs = new Map<string, { format: ImageFormat; bytes: number }>();
  const blob = (digest: string): { blobDigest: string; format: ImageFormat; bytes: number } => {
    let known = blobs.get(digest);
    if (!known) {
      const format = store.visualFormat(digest) ?? 'png';
      const path = join(target, 'blobs', 'sha256', `${digest}.${format}`);
      const existing = existsSync(path) ? readFileSync(path) : undefined;
      if (existing && sha256(existing) === digest) {
        summary.blobsKept++;
        known = { format, bytes: existing.length };
      } else {
        const bytes = store.readVisual(digest);
        writeAtomic(path, bytes);
        summary.blobsWritten++;
        summary.bytesWritten += bytes.length;
        known = { format, bytes: bytes.length };
      }
      blobs.set(digest, known);
    }
    return { blobDigest: digest, ...known };
  };

  const byCheckpoint = new Map<string, typeof frames>();
  for (const frame of frames) byCheckpoint.set(frame.checkpointId, [...(byCheckpoint.get(frame.checkpointId) ?? []), frame]);
  const cropsByFrame = new Map<string, typeof versions>();
  for (const version of versions) {
    const key = `${version.checkpointId}\n${version.stateId}\n${version.profileId}`;
    cropsByFrame.set(key, [...(cropsByFrame.get(key) ?? []), version]);
  }
  const manifestFor = (checkpoint: Checkpoint) => ({
    archiveVersion: ARCHIVE_VERSION,
    checkpointId: checkpoint.id, iteration: iterations.get(checkpoint.id), kind: checkpoint.kind, createdAt: checkpoint.createdAt,
    sourceDigest: checkpoint.digest,
    // Paths only; file contents never leave .rewindry/.
    changedPaths: [...changedFiles(store, checkpoint)].sort(),
    frames: (byCheckpoint.get(checkpoint.id) ?? []).map((frame) => ({
      stateId: frame.stateId, profileId: frame.profileId, profileFingerprint: frame.profileFingerprint, render: frame.render ?? {},
      status: frame.status, captureMode: frame.captureMode, capturedAt: frame.capturedAt,
      ...(frame.reasonCode ? { reasonCode: frame.reasonCode } : {}), ...(frame.reason ? { reason: frame.reason } : {}),
      ...(frame.unchangedFrom ? { unchangedFrom: frame.unchangedFrom } : {}),
      ...(frame.pixelDigest ? { pixelDigest: frame.pixelDigest } : {}),
      ...(frame.imageDigest ? blob(frame.imageDigest) : {}),
      components: (cropsByFrame.get(`${frame.checkpointId}\n${frame.stateId}\n${frame.profileId}`) ?? []).map((version) => ({
        componentKey: version.componentKey, occurrence: version.occurrence, box: version.box,
        ...(version.unchangedFrom ? { unchangedFrom: version.unchangedFrom } : {}),
        ...(version.pixelDigest ? { pixelDigest: version.pixelDigest } : {}),
        ...blob(version.cropDigest),
      })),
    })),
  });
  for (const checkpoint of checkpoints) {
    summary.checkpoints++;
    if (writeIfChanged(join(target, 'manifests', `${checkpoint.id}.json`), `${JSON.stringify(manifestFor(checkpoint), null, 2)}\n`)) summary.manifestsWritten++;
  }

  const milestones = store.listMilestones().filter((milestone) => included.has(milestone.checkpointId));
  for (const milestone of milestones) {
    summary.milestones++;
    const body = {
      archiveVersion: ARCHIVE_VERSION, ...milestone, iteration: iterations.get(milestone.checkpointId),
      frames: store.listMilestoneFrames(milestone.id).map(({ imageDigest, ...frame }) => ({ ...frame, ...(imageDigest ? blob(imageDigest) : {}) })),
    };
    writeIfChanged(join(target, 'milestones', `${milestone.id}.json`), `${JSON.stringify(body, null, 2)}\n`);
  }

  // The index lists every manifest in the folder, including ones from earlier exports, so `--since` never shrinks it.
  const manifestIds = existsSync(join(target, 'manifests'))
    ? readdirSync(join(target, 'manifests')).filter((name) => /^[a-f0-9-]{36}\.json$/.test(name)).map((name) => name.slice(0, -5)) : [];
  const index = {
    archiveVersion: ARCHIVE_VERSION,
    states: states.map((state) => ({ id: state.id, route: state.route, label: stateLabel(state.route, state.path), ...(state.declaredId ? { declaredId: state.declaredId } : {}) })),
    manifests: all.filter((checkpoint) => manifestIds.includes(checkpoint.id))
      .map((checkpoint) => ({ id: checkpoint.id, iteration: iterations.get(checkpoint.id), createdAt: checkpoint.createdAt, kind: checkpoint.kind })),
    milestones: existsSync(join(target, 'milestones'))
      ? readdirSync(join(target, 'milestones')).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)).sort() : [],
  };
  writeIfChanged(join(target, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
  writeArchiveMarker(target, all.at(-1)?.checkoutId ?? null);
  writeArchiveViewer(target);
  return summary;
}

// The offline viewer reads `viewer/data.js` (browsers refuse fetch() on file:// pages), rebuilt from the manifests
// on disk, so it works from the archive alone, even after the local .rewindry/ is gone.
export function writeArchiveViewer(target: string): void {
  const index = JSON.parse(readFileSync(join(target, 'index.json'), 'utf8')) as { states: unknown[]; manifests: { id: string }[]; milestones: string[] };
  const manifests = index.manifests.map((entry) => JSON.parse(readFileSync(join(target, 'manifests', `${entry.id}.json`), 'utf8')) as unknown);
  const milestones = index.milestones.flatMap((id) => {
    const path = join(target, 'milestones', `${id}.json`);
    return existsSync(path) ? [JSON.parse(readFileSync(path, 'utf8')) as unknown] : [];
  });
  writeIfChanged(join(target, 'viewer', 'data.js'), `window.REWINDRY_ARCHIVE = ${JSON.stringify({ states: index.states, manifests, milestones })};\n`);
  writeIfChanged(join(target, 'viewer', 'index.html'), ARCHIVE_VIEWER_HTML);
}

export type VerifyResult = { manifests: number; blobsChecked: number; missing: string[]; corrupt: string[] };

// The restore drill: every blob any manifest or milestone references must exist and hash to its name.
export function verifyArchive(directory: string): VerifyResult {
  const target = resolve(directory);
  const indexPath = join(target, 'index.json');
  if (!existsSync(indexPath)) throw new Error(`${directory} is not a Rewindry archive (no index.json)`);
  const index = JSON.parse(readFileSync(indexPath, 'utf8')) as { manifests: { id: string }[]; milestones: string[] };
  const result: VerifyResult = { manifests: 0, blobsChecked: 0, missing: [], corrupt: [] };
  const checked = new Set<string>();
  const check = (digest: unknown, format: unknown) => {
    if (typeof digest !== 'string' || !DIGEST.test(digest) || (format !== 'png' && format !== 'webp')) {
      result.corrupt.push(`invalid reference ${String(digest)}`);
      return;
    }
    if (checked.has(digest)) return;
    checked.add(digest);
    result.blobsChecked++;
    const path = join(target, 'blobs', 'sha256', `${digest}.${format}`);
    if (!existsSync(path) || !statSync(path).isFile()) result.missing.push(`blobs/sha256/${digest}.${format}`);
    else if (sha256(readFileSync(path)) !== digest) result.corrupt.push(`blobs/sha256/${digest}.${format}`);
  };
  for (const entry of index.manifests) {
    const path = join(target, 'manifests', `${entry.id}.json`);
    if (!existsSync(path)) {
      result.missing.push(`manifests/${entry.id}.json`);
      continue;
    }
    result.manifests++;
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as { frames: { blobDigest?: string; format?: string; components: { blobDigest: string; format: string }[] }[] };
    for (const frame of manifest.frames) {
      if (frame.blobDigest) check(frame.blobDigest, frame.format);
      for (const component of frame.components) check(component.blobDigest, component.format);
    }
  }
  for (const id of index.milestones) {
    const path = join(target, 'milestones', `${id}.json`);
    if (!existsSync(path)) {
      result.missing.push(`milestones/${id}.json`);
      continue;
    }
    const milestone = JSON.parse(readFileSync(path, 'utf8')) as { frames: { blobDigest?: string; format?: string }[] };
    for (const frame of milestone.frames) if (frame.blobDigest) check(frame.blobDigest, frame.format);
  }
  return result;
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

// The store is needed only to write an archive; `--verify` reads the archive alone.
export async function runExport(root: string, args: string[], io: ExportIo, store?: WorkspaceStore): Promise<number> {
  const verify = option(args, '--verify');
  if (args.includes('--verify')) {
    if (!verify || verify.startsWith('--')) {
      io.error('Usage: rewindry export --verify <dir>');
      return 2;
    }
    try {
      const result = verifyArchive(verify);
      io.out(`Checked ${result.manifests} manifests and ${result.blobsChecked} images.`);
      for (const path of result.missing) io.error(`Missing: ${path}`);
      for (const path of result.corrupt) io.error(`Corrupt: ${path}`);
      if (result.missing.length || result.corrupt.length) {
        io.error(`Archive check failed: ${result.missing.length} missing, ${result.corrupt.length} corrupt.`);
        return 1;
      }
      io.out('Every referenced image is present and matches its hash.');
      return 0;
    } catch (error) {
      io.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  const out = option(args, '--out');
  if (!out || out.startsWith('--')) {
    io.error('Usage: rewindry export --out <dir> [--since <date>]');
    io.error('       rewindry export --verify <dir>');
    return 2;
  }
  try {
    const since = option(args, '--since');
    if (!store) throw new Error('No project store to export');
    const summary = exportArchive(root, store, out, since ? { since } : {});
    io.out(`Exported ${summary.checkpoints} checkpoints and ${summary.milestones} milestones to ${resolve(out)}.`);
    io.out(`Images: ${summary.blobsWritten} written (${summary.bytesWritten} bytes), ${summary.blobsKept} already there. Manifests: ${summary.manifestsWritten} written.`);
    io.out(`Open ${join(resolve(out), 'viewer', 'index.html')} to browse it offline. Rewindry does not upload anything: copy this folder to storage you own,`);
    io.out('Copy images with --immutable (they never change), then the small index and manifests without it, for example:');
    io.out('  rclone copy --immutable <dir> r2:my-bucket/<project> --include "/blobs/**"');
    io.out('  rclone copy <dir> r2:my-bucket/<project> --exclude "/blobs/**"');
    io.out('Keep the bucket private; screenshots can show personal data.');
    return 0;
  } catch (error) {
    io.error(`Export failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

// A single static page: per screen and breakpoint, a filmstrip of changed versions and an A/B swipe.
const ARCHIVE_VIEWER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Rewindry archive</title>
<style>
  :root { font-family: ui-sans-serif, -apple-system, "Segoe UI", sans-serif; color: #18252b; background: #f5f7f6; }
  body { margin: 0; }
  main { display: grid; gap: 14px; padding: 20px 16px 32px; max-width: 1280px; margin: 0 auto; }
  h1 { margin: 0; font-size: 18px; }
  .controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; }
  label { display: grid; gap: 4px; font-size: 11px; font-weight: 650; color: #50686c; flex: 1 1 180px; max-width: 360px; }
  select { min-height: 40px; border: 1px solid #bccdca; border-radius: 4px; background: #fff; font: inherit; font-size: 13px; padding: 6px 8px; }
  .stage { position: relative; display: grid; place-items: center; min-height: 260px; padding: 12px; border-radius: 6px; background: #131c21; color: #d7e0df; overflow: hidden; }
  .stack { position: relative; display: grid; max-width: 100%; }
  .stack img { grid-area: 1 / 1; max-width: 100%; max-height: 62vh; object-fit: contain; background: #fff; }
  .stack .top { width: 100%; height: 100%; clip-path: inset(0 calc(100% - var(--split, 50%)) 0 0); }
  .swipe { width: 100%; }
  .filmstrip { display: flex; gap: 10px; overflow-x: auto; margin: 0; padding: 2px 2px 8px; list-style: none; }
  .filmstrip li { flex: 0 0 150px; }
  .card { display: grid; gap: 4px; width: 100%; padding: 6px; border: 1px solid #ccd8d5; border-radius: 6px; background: #fff; font: inherit; text-align: left; cursor: pointer; }
  .card img { width: 100%; height: 86px; object-fit: contain; background: #eef2f1; }
  .card span { font-size: 12px; font-weight: 680; }
  .card small { color: #5c6c70; font-size: 11px; }
  .card[aria-pressed="true"] { border-color: #17191a; box-shadow: 0 0 0 1px #17191a; }
  .card.is-b { border-color: #0d9186; box-shadow: 0 0 0 1px #0d9186; }
  .note { margin: 0; color: #3d5257; font-size: 12px; }
  button:focus-visible, select:focus-visible, input:focus-visible { outline: 2px solid #0d9186; outline-offset: 2px; }
</style>
</head>
<body>
<main>
  <h1>Rewindry archive</h1>
  <p class="note">Offline copy of this project's screen history. Click a version to show it; Shift-click a second one to swipe between them.</p>
  <div class="controls">
    <label>Screen <select id="state"></select></label>
    <label>Breakpoint <select id="profile"></select></label>
  </div>
  <section class="stage" id="stage" aria-live="polite">No versions.</section>
  <input class="swipe" id="swipe" type="range" min="0" max="100" value="50" aria-label="Swipe position" hidden>
  <ol class="filmstrip" id="filmstrip" aria-label="Versions, oldest first"></ol>
</main>
<script src="data.js"></script>
<script>
(() => {
  const data = window.REWINDRY_ARCHIVE || { states: [], manifests: [] };
  const $ = (id) => document.getElementById(id);
  const url = (item) => '../blobs/sha256/' + item.blobDigest + '.' + item.format;
  const frames = data.manifests.flatMap((manifest) => manifest.frames
    .filter((frame) => frame.blobDigest && frame.status === 'captured')
    .map((frame) => ({ ...frame, iteration: manifest.iteration, createdAt: manifest.createdAt })));
  const states = data.states.filter((state) => frames.some((frame) => frame.stateId === state.id));
  let a = null, b = null;
  const fill = (select, options) => { select.replaceChildren(...options.map(([value, text]) => Object.assign(document.createElement('option'), { value, textContent: text }))); };
  fill($('state'), states.map((state) => [state.id, state.label]));
  const series = () => frames.filter((frame) => frame.stateId === $('state').value && frame.profileId === $('profile').value);
  const profiles = () => {
    const ids = [...new Set(frames.filter((frame) => frame.stateId === $('state').value).map((frame) => frame.profileId))];
    fill($('profile'), ids.map((id) => [id, id.charAt(0).toUpperCase() + id.slice(1)]));
  };
  const render = () => {
    const list = series();
    if (!list.includes(a)) a = list.at(-1) || null;
    if (!list.includes(b)) b = null;
    $('filmstrip').replaceChildren(...list.map((frame) => {
      const item = document.createElement('li');
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'card' + (frame === b ? ' is-b' : '');
      card.setAttribute('aria-pressed', String(frame === a));
      const image = Object.assign(document.createElement('img'), { src: url(frame), alt: '', loading: 'lazy' });
      const title = Object.assign(document.createElement('span'), { textContent: 'Iteration ' + frame.iteration });
      const meta = Object.assign(document.createElement('small'), { textContent: new Date(frame.createdAt).toLocaleString() + (frame.captureMode === 'replayed' ? ' · Replayed' : '') });
      card.append(image, title, meta);
      card.addEventListener('click', (event) => { if (event.shiftKey && frame !== a) b = frame; else { a = frame; b = null; } render(); });
      item.append(card);
      return item;
    }));
    const stage = $('stage');
    $('swipe').hidden = !(a && b);
    if (!a) { stage.textContent = 'No versions.'; return; }
    const stack = document.createElement('div');
    stack.className = 'stack';
    const base = Object.assign(document.createElement('img'), { src: url(b || a), alt: 'Iteration ' + (b || a).iteration });
    stack.append(base);
    if (b) {
      const top = Object.assign(document.createElement('img'), { src: url(a), alt: 'Iteration ' + a.iteration, className: 'top' });
      stack.style.setProperty('--split', $('swipe').value + '%');
      stack.append(top);
    }
    stage.replaceChildren(stack);
  };
  $('swipe').addEventListener('input', () => { const stack = document.querySelector('.stack'); if (stack) stack.style.setProperty('--split', $('swipe').value + '%'); });
  $('state').addEventListener('change', () => { profiles(); render(); });
  $('profile').addEventListener('change', render);
  profiles();
  render();
})();
</script>
</body>
</html>
`;

// Exposed for tests: removes everything the viewer derives, as a restore drill would start from.
export function removeArchiveViewer(target: string): void {
  rmSync(join(target, 'viewer'), { recursive: true, force: true });
}
