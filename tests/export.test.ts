import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exportArchive, removeArchiveViewer, runExport, verifyArchive, writeArchiveViewer } from '../src/export.ts';
import { encodePng } from '../src/png.ts';
import { WorkspaceStore } from '../src/store.ts';

const SOURCE_MARKER = 'SOURCE-CONTENT-MARKER-7f3a9c';
const AUTH_MARKER = 'AUTH-STATE-MARKER-41be02';
const picture = (shade: number) => encodePng({ width: 6, height: 4, data: Buffer.alloc(6 * 4 * 4, shade) });

function seeded(): { root: string; out: string; store: WorkspaceStore; ids: string[]; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), 'rewindry-export-'));
  const root = join(base, 'project');
  const out = join(base, 'archive');
  mkdirSync(join(root, 'src'), { recursive: true });
  const store = new WorkspaceStore(root);
  store.initialize();
  // Things that must never reach an archive: source contents and saved sign-in state.
  mkdirSync(join(root, '.rewindry', 'auth'), { recursive: true });
  writeFileSync(join(root, '.rewindry', 'auth', 'state.json'), AUTH_MARKER);
  const ids: string[] = [];
  for (let index = 1; index <= 3; index++) {
    writeFileSync(join(root, 'src', 'app.ts'), `export const v = ${index}; // ${SOURCE_MARKER}`);
    ids.push(store.snapshot(index === 1 ? 'baseline' : 'agent_turn', index === 1 ? undefined : `turn-${index}`)!.id);
  }
  const state = store.upsertUiState({ origin: 'configured', route: '/', path: [], componentSet: createHash('sha256').update('landing').digest('hex') });
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from('frame-two')]);
  const render = { width: 390, height: 844, dpr: 1, area: 'viewport' as const };
  const box = { x: 0, y: 0, width: 6, height: 4 };
  store.recordScreenFrame({ checkpointId: ids[0]!, stateId: state.id, profileId: 'mobile', profileFingerprint: '0123456789abcdef', status: 'captured',
    captureMode: 'live', imageDigest: store.writeVisual(picture(10)), render, components: [{ componentKey: 'src/App.tsx#App', occurrence: 0, cropDigest: store.writeVisual(picture(20)), box }] });
  store.recordScreenFrame({ checkpointId: ids[1]!, stateId: state.id, profileId: 'mobile', profileFingerprint: '0123456789abcdef', status: 'captured',
    captureMode: 'live', imageDigest: store.writeVisual(webp, 'webp'), imageFormat: 'webp', render });
  store.recordScreenFrame({ checkpointId: ids[2]!, stateId: state.id, profileId: 'mobile', profileFingerprint: '0123456789abcdef', status: 'path_broken',
    captureMode: 'live', reasonCode: 'click_path_failed', reason: 'Step 1 of 1: no recorded locator matched', render });
  const milestone = store.addMilestone({ checkpointId: ids[0]!, name: 'First', verdict: 'approved' });
  store.recordMilestoneFrame({ milestoneId: milestone.id, stateId: state.id, kind: 'sweep', label: '600', status: 'captured',
    imageDigest: store.writeVisual(picture(30)), captureMode: 'live', render: { width: 600, height: 900, dpr: 1 } });
  return { root, out, store, ids, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

const files = (directory: string): string[] => readdirSync(directory, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));

test('an export is a complete, self-checking folder of images and metadata, never source or sign-in state', () => {
  const { root, out, store, ids, cleanup } = seeded();
  try {
    const summary = exportArchive(root, store, out);
    assert.deepEqual([summary.checkpoints, summary.blobsWritten, summary.manifestsWritten, summary.milestones], [3, 4, 3, 1]);
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'rewindry-archive.json'), 'utf8')).archiveVersion, 1);
    const index = JSON.parse(readFileSync(join(out, 'index.json'), 'utf8'));
    assert.deepEqual(index.manifests.map((entry: { id: string; iteration: number }) => [entry.id, entry.iteration]), ids.map((id, i) => [id, i + 1]));
    assert.equal(index.states[0].label, '/');

    // Each manifest carries the frame's lane, render settings, outcome and image reference; changed paths, not contents.
    const second = JSON.parse(readFileSync(join(out, 'manifests', `${ids[1]}.json`), 'utf8'));
    assert.deepEqual(second.changedPaths, ['src/app.ts']);
    assert.deepEqual(Object.keys(second.frames[0]).sort(),
      ['blobDigest', 'bytes', 'captureMode', 'capturedAt', 'components', 'format', 'profileFingerprint', 'profileId', 'render', 'stateId', 'status']);
    assert.equal(second.frames[0].format, 'webp');
    const third = JSON.parse(readFileSync(join(out, 'manifests', `${ids[2]}.json`), 'utf8'));
    assert.deepEqual([third.frames[0].status, third.frames[0].reasonCode, third.frames[0].blobDigest], ['path_broken', 'click_path_failed', undefined]);
    const first = JSON.parse(readFileSync(join(out, 'manifests', `${ids[0]}.json`), 'utf8'));
    assert.equal(first.frames[0].components[0].componentKey, 'src/App.tsx#App');

    // Every referenced image is there and named by its own hash.
    assert.deepEqual(verifyArchive(out), { manifests: 3, blobsChecked: 4, missing: [], corrupt: [] });
    for (const path of files(join(out, 'blobs'))) {
      assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), path.split('/').at(-1)!.split('.')[0]);
    }
    // Nothing from source files or sign-in state anywhere in the archive.
    for (const path of files(out)) {
      const text = readFileSync(path).toString('latin1');
      assert.equal(text.includes(SOURCE_MARKER), false, path);
      assert.equal(text.includes(AUTH_MARKER), false, path);
    }
    assert.match(readFileSync(join(out, 'viewer', 'index.html'), 'utf8'), /<script src="data.js"><\/script>/);
  } finally { cleanup(); }
});

test('re-running an export is create-only, --since adds without shrinking the index, and the folder must sit outside the source tree', async () => {
  const { root, out, store, ids, cleanup } = seeded();
  try {
    exportArchive(root, store, out);
    const blobTimes = new Map(files(join(out, 'blobs')).map((path) => [path, statSync(path).mtimeMs]));
    const manifestTimes = new Map(files(join(out, 'manifests')).map((path) => [path, statSync(path).mtimeMs]));
    const again = exportArchive(root, store, out);
    assert.deepEqual([again.blobsWritten, again.blobsKept, again.manifestsWritten, again.bytesWritten], [0, 4, 0, 0]);
    for (const [path, time] of [...blobTimes, ...manifestTimes]) assert.equal(statSync(path).mtimeMs, time, `${path} was rewritten`);

    const later = join(out, '..', 'later');
    const since = store.list()[1]!.createdAt;
    const partial = exportArchive(root, store, later, { since });
    assert.equal(partial.checkpoints, 2);
    assert.deepEqual(readdirSync(join(later, 'manifests')).sort(), [`${ids[1]}.json`, `${ids[2]}.json`].sort());
    assert.equal(exportArchive(root, store, out, { since }).checkpoints, 2);
    assert.equal(JSON.parse(readFileSync(join(out, 'index.json'), 'utf8')).manifests.length, 3, 'an incremental export keeps earlier manifests listed');

    assert.throws(() => exportArchive(root, store, join(root, 'src', 'archive')), /outside the project/);
    assert.throws(() => exportArchive(root, store, join(root, '..')), /cannot contain the project/);
    assert.equal(exportArchive(root, store, join(root, '.rewindry', 'exports', 'a')).checkpoints, 3, 'under .rewindry/ is never captured, so it is allowed');
    assert.throws(() => exportArchive(root, store, out, { since: 'last week' }), /--since needs a date/);
  } finally { cleanup(); }
});

test('only index.json and viewer/data.js change as history grows, so an --immutable copy of everything else never conflicts', () => {
  const { root, out, store, cleanup } = seeded();
  try {
    const snapshotOf = () => new Map(files(out).map((path) => [path.slice(out.length + 1), createHash('sha256').update(readFileSync(path)).digest('hex')]));
    exportArchive(root, store, out);
    const first = snapshotOf();
    assert.ok(first.has('rewindry-archive.json'));

    // Same history, any time later: byte-identical, including the marker (its exportedAt is not refreshed).
    exportArchive(root, store, out);
    assert.deepEqual(snapshotOf(), first);

    // New history: earlier files are untouched; only the two rebuilt files differ and new files appear.
    writeFileSync(join(root, 'src', 'app.ts'), 'export const v = 4;');
    store.snapshot('agent_turn', 'turn-4');
    exportArchive(root, store, out);
    const grown = snapshotOf();
    const changed = [...first].filter(([path, digest]) => grown.get(path) !== digest).map(([path]) => path).sort();
    assert.deepEqual(changed, ['index.json', 'viewer/data.js']);
    assert.ok(grown.size > first.size, 'the new update adds its manifest');

    // A damaged marker is replaced; a current one is never rewritten.
    writeFileSync(join(out, 'rewindry-archive.json'), 'not json');
    exportArchive(root, store, out);
    assert.equal(JSON.parse(readFileSync(join(out, 'rewindry-archive.json'), 'utf8')).archiveVersion, 1);
  } finally { cleanup(); }
});

test('--verify is the restore drill: it passes from the archive alone and names missing or corrupt images', async () => {
  const { root, out, store, cleanup } = seeded();
  try {
    exportArchive(root, store, out);
    // Lose the local images entirely; the archive and its viewer stand on their own.
    rmSync(join(root, '.rewindry', 'visuals'), { recursive: true, force: true });
    removeArchiveViewer(out);
    writeArchiveViewer(out);
    const data = readFileSync(join(out, 'viewer', 'data.js'), 'utf8');
    assert.match(data, /^window\.REWINDRY_ARCHIVE = /);
    assert.equal(JSON.parse(data.slice('window.REWINDRY_ARCHIVE = '.length, -2)).manifests.length, 3);

    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), error: (line: string) => lines.push(`ERR ${line}`) };
    assert.equal(await runExport(root, ['--verify', out], io), 0);
    assert.deepEqual(lines, ['Checked 3 manifests and 4 images.', 'Every referenced image is present and matches its hash.']);

    const [one, two] = files(join(out, 'blobs')).sort();
    writeFileSync(one!, 'tampered');
    rmSync(two!);
    lines.length = 0;
    assert.equal(await runExport(root, ['--verify', out], io), 1);
    assert.ok(lines.some((line) => line.startsWith('ERR Corrupt: blobs/sha256/')));
    assert.ok(lines.some((line) => line.startsWith('ERR Missing: blobs/sha256/')));
    assert.equal(lines.at(-1), 'ERR Archive check failed: 1 missing, 1 corrupt.');
    assert.equal(await runExport(root, ['--verify', join(out, 'nope')], io), 1);
    assert.equal(await runExport(root, [], io), 2);
  } finally { cleanup(); }
});
