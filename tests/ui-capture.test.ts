import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, ftruncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cropImage, decodePng, encodePng, type RgbaImage } from '../src/png.ts';
import { WorkspaceStore, type UiState } from '../src/store.ts';
import { parseCaptureConfig, profileFingerprint } from '../src/capture-config.ts';
import { pixelDigest } from '../src/image-codec.ts';
import { DEFAULT_RENDER_OPTIONS, PreviewUnavailableError, captureUiHistory, changedFiles, renderOptionsFor, routeCovers, type RenderOptions, normalizeProfiles, pickCropSources, selectStates, type CaptureProfile, type FrameRenderer, type RenderResult } from '../src/ui-capture.ts';
import { LANDING_SET, componentSetHash, type InteractionStep } from '../src/ui-states.ts';

function solid(width: number, height: number, paint: (x: number, y: number) => [number, number, number]): RgbaImage {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const [r, g, b] = paint(x, y);
    data.set([r, g, b, 255], (y * width + x) * 4);
  }
  return { width, height, data };
}

test('PNG encode, decode and crop round-trip deterministically', () => {
  const image = solid(6, 4, (x, y) => [x * 40, y * 60, 7]);
  const bytes = encodePng(image);
  assert.deepEqual(encodePng(decodePng(bytes)), bytes);
  assert.deepEqual(decodePng(bytes).data, image.data);
  const crop = cropImage(image, { x: 4.5, y: -2, width: 10, height: 3 })!;
  assert.deepEqual([crop.width, crop.height], [2, 1]);
  assert.deepEqual([...crop.data.subarray(0, 4)], [160, 0, 7, 255]);
  assert.equal(cropImage(image, { x: 10, y: 0, width: 5, height: 5 }), null);
  assert.throws(() => decodePng(Buffer.from('not a png')), /Not a PNG/);
});

test('profiles default to mobile, tablet and desktop and reject invalid configuration', () => {
  assert.deepEqual(normalizeProfiles(undefined).map((profile) => [profile.id, profile.width, profile.deviceScaleFactor]),
    [['mobile', 390, 1], ['tablet', 768, 1], ['desktop', 1440, 1]]);
  assert.deepEqual(normalizeProfiles(undefined).map((profile) => [profile.height, profile.isMobile, profile.hasTouch, profile.userAgent]),
    [[844, true, true, 'device:iPhone 13'], [1024, false, false, undefined], [900, false, false, undefined]]);
  assert.deepEqual(normalizeProfiles([{ id: 'watch', width: 200, height: 240 }])[0], {
    id: 'watch', label: 'watch', width: 200, height: 240, isMobile: false, hasTouch: false, deviceScaleFactor: 1,
  });
  for (const value of [[], [{ id: 'A', width: 1, height: 1 }], [{ id: 'a', width: 0, height: 1 }], [{ id: 'a', width: 1, height: 1, deviceScaleFactor: 4 }],
    [{ id: 'a', width: 1, height: 1 }, { id: 'a', width: 1, height: 1 }], Array.from({ length: 7 }, (_, i) => ({ id: `p${i}`, width: 1, height: 1 }))]) {
    assert.throws(() => normalizeProfiles(value), /profile/i, JSON.stringify(value));
  }
});

const state = (id: string, components: string[], modules: string[] = [], lastSeenAt = id): UiState => ({
  id, origin: 'learned', route: '/', path: [], componentSet: id, components, modules, status: 'active', firstSeenAt: lastSeenAt, lastSeenAt,
});

test('state selection puts the landing page first, then states rendering changed files, within budget', () => {
  const landing = state('landing', ['src/App.tsx#App']);
  const dialog = state('dialog', ['src/App.tsx#App', 'src/ItemDialog.tsx#ItemDialog']);
  const sheet = state('sheet', ['src/Sheet.tsx#Sheet'], ['src/sheet.css']);
  const profile = state('profile', ['src/Profile.tsx#Profile']);
  const all = [profile, sheet, dialog, landing];
  assert.deepEqual(selectStates(all, new Set(['src/ItemDialog.tsx']), 'landing', 12).selected.map((item) => item.id), ['landing', 'dialog']);
  assert.deepEqual(selectStates(all, new Set(['src/sheet.css']), 'landing', 12).selected.map((item) => item.id), ['landing', 'sheet']);
  // A change no state renders falls back to the most recently used states.
  assert.deepEqual(selectStates(all, new Set(['src/global.css']), 'landing', 3), { selected: [landing, profile, sheet], skipped: [] });
  const tight = selectStates(all, new Set(['src/App.tsx', 'src/Sheet.tsx']), 'landing', 2);
  assert.deepEqual(tight.selected.map((item) => item.id), ['landing', 'sheet']);
  assert.deepEqual(tight.skipped.map((item) => item.id), ['dialog']);
  // A file every state loads ranks the states that actually render it first...
  const cash = state('cash', ['src/App.tsx#App', 'src/CashOut.tsx#CashOut'], ['src/CashOut.tsx']);
  const loads = [state('a', ['src/A.tsx#A'], ['src/CashOut.tsx']), state('b', ['src/B.tsx#B'], ['src/CashOut.tsx']), cash];
  assert.deepEqual(selectStates([landing, ...loads], new Set(['src/CashOut.tsx']), 'landing', 2).selected.map((item) => item.id), ['landing', 'cash']);
  // ...and states skipped last time (rendered longest ago, or never) lead the next update.
  const lastRendered = new Map([['a', '2026-10-27T10:00:00Z'], ['b', '2026-10-27T09:00:00Z']]);
  assert.deepEqual(selectStates([landing, ...loads], new Set(['src/App.tsx']), 'landing', 2, lastRendered).selected.map((item) => item.id), ['landing', 'cash']);
  assert.deepEqual(selectStates([landing, ...loads], new Set(['src/A.tsx', 'src/B.tsx']), 'landing', 2, lastRendered).selected.map((item) => item.id), ['landing', 'b']);
});

async function previewServer(): Promise<{ url: string; server: Server; identity: { appId: string; serverId: string; generation: number; readiness: string } }> {
  const identity = { appId: 'ui-test', serverId: 'server-1', generation: 0, readiness: 'idle' };
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(request.url === '/__rewindry/preview' ? JSON.stringify(identity) : '{}');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { url: `http://127.0.0.1:${address.port}/`, server, identity };
}

type Scene = { color: [number, number, number]; dialogColor?: [number, number, number]; broken?: boolean };

// Renders 20×10 CSS-pixel pages; the dialog state adds a 4×4 component at (2,2).
function fakeRenderer(scene: () => Scene, calls: string[]): FrameRenderer {
  return {
    async render(url: string, profile: CaptureProfile, path: InteractionStep[]): Promise<RenderResult> {
      calls.push(`${new URL(url).pathname}${path.length ? '+dialog' : ''}@${profile.id}`);
      const current = scene();
      if (path.length && current.broken) return { status: 'path_broken', reason: 'Step 1 of 1: no recorded locator matched' };
      const scale = profile.deviceScaleFactor;
      const dialog = path.length > 0;
      const png = encodePng(solid(20 * scale, 10 * scale, (x, y) =>
        dialog && x >= 2 * scale && x < 6 * scale && y >= 2 * scale && y < 6 * scale ? current.dialogColor ?? [0, 0, 0] : current.color));
      const components = [{ key: 'src/App.tsx#App', file: 'src/App.tsx', component: 'App', occurrence: 0, box: { x: 0, y: 0, width: 20, height: 10 } }];
      if (dialog) components.push({ key: 'src/ItemDialog.tsx#ItemDialog', file: 'src/ItemDialog.tsx', component: 'ItemDialog', occurrence: 0, box: { x: 2, y: 2, width: 4, height: 4 } });
      return { status: 'captured', png, components };
    },
    async close() {},
  };
}

test('per-screen capture keeps only real visual changes for screens and components', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-ui-capture-'));
  const preview = await previewServer();
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v1');
    writeFileSync(join(root, 'src', 'ItemDialog.tsx'), 'dialog v1');
    const store = new WorkspaceStore(root);
    store.initialize();
    const dialogPath = [{ action: 'click', target: [{ by: 'role', role: 'button', name: 'Item 2', index: 0 }] }];
    const dialogState = store.upsertUiState({ origin: 'learned', route: '/', path: dialogPath, componentSet: componentSetHash(['src/App.tsx#App', 'src/ItemDialog.tsx#ItemDialog']),
      components: ['src/App.tsx#App', 'src/ItemDialog.tsx#ItemDialog'] });
    let scene: Scene = { color: [255, 255, 255], dialogColor: [200, 0, 0] };
    const calls: string[] = [];
    const options = { previewUrl: preview.url, appId: 'ui-test', profiles: [{ id: 'mobile', width: 20, height: 10, deviceScaleFactor: 2 }, { id: 'desktop', width: 20, height: 10 }], renderer: fakeRenderer(() => scene, calls) };

    const first = store.snapshot('baseline')!;
    assert.deepEqual(await captureUiHistory(root, store, first, options), { states: 2, captured: 4, unchanged: 0, pathBroken: 0, failed: 0, skipped: 0, notApplicable: 0, retired: 0 });
    const landing = store.listUiStates().find((item) => item.componentSet === LANDING_SET)!;
    assert.equal(landing.origin, 'configured', 'the landing page gets history without any browser visit');
    assert.deepEqual(landing.components, ['src/App.tsx#App']);
    assert.deepEqual(calls, ['/@mobile', '/@desktop', '/+dialog@mobile', '/+dialog@desktop']);

    // Dialog copy changes its pixels; the landing page and App's own crop are not affected by the dialog file.
    writeFileSync(join(root, 'src', 'ItemDialog.tsx'), 'dialog v2');
    scene = { color: [255, 255, 255], dialogColor: [0, 0, 200] };
    const second = store.snapshot('unattributed_group')!;
    assert.deepEqual([...changedFiles(store, second)], ['src/ItemDialog.tsx']);
    assert.deepEqual(await captureUiHistory(root, store, second, options), { states: 2, captured: 2, unchanged: 2, pathBroken: 0, failed: 0, skipped: 0, notApplicable: 0, retired: 0 });

    // A comment-only change re-renders identically: frames and crops point back to the earlier versions.
    writeFileSync(join(root, 'src', 'ItemDialog.tsx'), 'dialog v2 // comment');
    const third = store.snapshot('unattributed_group')!;
    await captureUiHistory(root, store, third, options);
    const dialogFrames = store.listScreenFrames(dialogState.id, 'mobile');
    assert.deepEqual(dialogFrames.map((frame) => [frame.checkpointId, frame.status, frame.unchangedFrom]),
      [[first.id, 'captured', undefined], [second.id, 'captured', undefined], [third.id, 'unchanged', second.id]]);
    const dialogVersions = store.listComponentVersions('src/ItemDialog.tsx#ItemDialog', 'mobile');
    assert.deepEqual(dialogVersions.map((version) => version.unchangedFrom), [undefined, undefined, second.id]);
    assert.notEqual(dialogVersions[0]!.cropDigest, dialogVersions[1]!.cropDigest);
    const crop = decodePng(store.readVisual(dialogVersions[1]!.cropDigest));
    assert.deepEqual([crop.width, crop.height, ...crop.data.subarray(0, 4)], [8, 8, 0, 0, 200, 255], 'crops use device pixels');
    const app = store.listComponentVersions('src/App.tsx#App', 'desktop').filter((version) => version.stateId === landing.id);
    assert.deepEqual(app.map((version) => version.unchangedFrom), [undefined, first.id, first.id]);

    // Rerunning the same checkpoint is a no-op.
    const before = calls.length;
    assert.equal((await captureUiHistory(root, store, third, options)).captured, 0);
    assert.equal(calls.length, before);

    // A path that no longer works is recorded and the last good images stay.
    writeFileSync(join(root, 'src', 'ItemDialog.tsx'), 'dialog v3');
    scene = { ...scene, broken: true };
    const fourth = store.snapshot('unattributed_group')!;
    assert.equal((await captureUiHistory(root, store, fourth, options)).pathBroken, 2);
    assert.equal(store.listUiStates().find((item) => item.id === dialogState.id)!.status, 'path_broken');
    assert.equal(store.listScreenFrames(dialogState.id, 'mobile').filter((frame) => frame.status === 'captured').length, 2);
    // ...and the next working replay repairs it.
    writeFileSync(join(root, 'src', 'ItemDialog.tsx'), 'dialog v4');
    scene = { color: [255, 255, 255], dialogColor: [0, 0, 200] };
    await captureUiHistory(root, store, store.snapshot('unattributed_group')!, options);
    assert.equal(store.listUiStates().find((item) => item.id === dialogState.id)!.status, 'active');

    // Over budget: touched states that do not fit are recorded as skipped, not silently dropped.
    writeFileSync(join(root, 'src', 'ItemDialog.tsx'), 'dialog v5');
    const budget = await captureUiHistory(root, store, store.snapshot('unattributed_group')!, { ...options, maxFrames: 2 });
    assert.deepEqual([budget.states, budget.skipped], [1, 2]);

    // Replayed mode (backfill) labels frames and checks the given source tree, but never rewrites the
    // state's current component list or path status from old code.
    const statesBefore = store.listUiStates();
    writeFileSync(join(root, 'src', 'ItemDialog.tsx'), 'dialog v5b');
    const replayedCheckpoint = store.snapshot('unattributed_group')!;
    writeFileSync(join(root, 'src', 'ItemDialog.tsx'), 'working tree moved on');
    scene = { ...scene, broken: true };
    const replayed = await captureUiHistory(root, store, replayedCheckpoint, { ...options, captureMode: 'replayed', sourceDigest: () => replayedCheckpoint.digest });
    assert.equal(replayed.pathBroken, 2);
    assert.deepEqual(store.listScreenFrames(landing.id).filter((frame) => frame.checkpointId === replayedCheckpoint.id).map((frame) => frame.captureMode), ['replayed', 'replayed']);
    assert.ok(store.listComponentVersions('src/App.tsx#App').filter((version) => version.checkpointId === replayedCheckpoint.id).every((version) => version.captureMode === 'replayed'));
    assert.deepEqual(store.listUiStates().map((item) => [item.id, item.status, item.components]), statesBefore.map((item) => [item.id, item.status, item.components]));
    writeFileSync(join(root, 'src', 'ItemDialog.tsx'), 'dialog v5b');
    scene = { ...scene, broken: false };

    // A later run retries only the frames that have no image, and replaces them in place.
    const retried = await captureUiHistory(root, store, replayedCheckpoint, { ...options, captureMode: 'replayed', sourceDigest: () => replayedCheckpoint.digest });
    assert.deepEqual([retried.pathBroken, retried.captured + retried.unchanged], [0, 2]);
    const retriedFrames = store.listScreenFrames(dialogState.id).filter((frame) => frame.checkpointId === replayedCheckpoint.id);
    assert.equal(retriedFrames.length, 2);
    assert.ok(retriedFrames.every((frame) => frame.imageDigest && frame.captureMode === 'replayed'));
    assert.equal((await captureUiHistory(root, store, replayedCheckpoint, { ...options, captureMode: 'replayed', sourceDigest: () => replayedCheckpoint.digest })).captured, 0);

    // If the source changes while rendering, nothing from that run is published.
    writeFileSync(join(root, 'src', 'ItemDialog.tsx'), 'dialog v6');
    const raced = store.snapshot('unattributed_group')!;
    const racing: FrameRenderer = {
      render: async (...args) => { writeFileSync(join(root, 'src', 'App.tsx'), 'moved'); return fakeRenderer(() => scene, []).render(...args); },
      close: async () => {},
    };
    await assert.rejects(captureUiHistory(root, store, raced, { ...options, renderer: racing }), /Source moved during capture/);
    assert.equal(store.listScreenFrames(landing.id).some((frame) => frame.checkpointId === raced.id), false);
    // ...but the attempt is on record, with its reason.
    const racedRun = store.listCaptureRuns().find((run) => run.checkpointId === raced.id)!;
    assert.deepEqual([racedRun.outcome, racedRun.reason, racedRun.captureMode], ['source_moved', 'Source moved during capture', 'live']);
    // Every run in this test finished; replays are labelled as such.
    const runs = store.listCaptureRuns();
    assert.ok(runs.every((run) => run.outcome !== 'running' && run.finishedAt));
    assert.equal(runs.filter((run) => run.captureMode === 'replayed').length, 3);
    assert.deepEqual(runs.find((run) => run.checkpointId === first.id)!.counts,
      { captured: 4, unchanged: 0, broken: 0, failed: 0, skipped: 0, notApplicable: 0, retired: 0 });
  } finally {
    preview.server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a stored route that would leave the preview origin fails only its own frames, and carried paths start from their first URL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-ui-route-'));
  const preview = await previewServer();
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v1');
    const store = new WorkspaceStore(root);
    store.initialize();
    // Learned before routes were checked: a typed `//wallet` URL resolves to the host `wallet`.
    const stray = store.upsertUiState({ origin: 'learned', route: '//wallet', path: [], componentSet: componentSetHash(['src/App.tsx#App', 'src/App.tsx#Wallet']),
      components: ['src/App.tsx#App', 'src/App.tsx#Wallet'] });
    const calls: string[] = [];
    const result = await captureUiHistory(root, store, store.snapshot('baseline')!, { previewUrl: preview.url, appId: 'ui-test',
      profiles: [{ id: 'mobile', width: 20, height: 10 }], renderer: fakeRenderer(() => ({ color: [255, 255, 255] }), calls) });
    assert.deepEqual([result.captured, result.failed], [1, 1]);
    assert.deepEqual(calls, ['/@mobile'], 'the stray route is never rendered');
    assert.deepEqual(store.listScreenFrames(stray.id).map((frame) => [frame.status, frame.reason]), [['failed', 'Screen route is not on the preview origin']]);

    // A carried path loads the URL where its steps began, then performs only the clicks; its start URL is origin-checked too.
    const dialogStep = { action: 'click', target: [{ by: 'role', role: 'button', name: 'Item 2', index: 0 }] };
    store.upsertUiState({ origin: 'learned', route: '/board', path: [{ action: 'load', route: '/welcome' }, dialogStep],
      componentSet: componentSetHash(['src/App.tsx#App', 'src/App.tsx#Dialog']), components: ['src/App.tsx#App', 'src/App.tsx#Dialog'] });
    const away = store.upsertUiState({ origin: 'learned', route: '/board', path: [{ action: 'load', route: '//elsewhere/' }, dialogStep],
      componentSet: componentSetHash(['src/App.tsx#App', 'src/App.tsx#Other']), components: ['src/App.tsx#App', 'src/App.tsx#Other'] });
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v2');
    calls.length = 0;
    const actions: string[][] = [];
    const inner = fakeRenderer(() => ({ color: [255, 255, 255] }), calls);
    const recording: FrameRenderer = { render: (url, profile, path) => { actions.push(path.map((item) => item.action)); return inner.render(url, profile, path); }, close: async () => {} };
    await captureUiHistory(root, store, store.snapshot('unattributed_group')!, { previewUrl: preview.url, appId: 'ui-test',
      profiles: [{ id: 'mobile', width: 20, height: 10 }], renderer: recording });
    assert.ok(calls.includes('/welcome+dialog@mobile'), JSON.stringify(calls));
    assert.ok(actions.every((list) => !list.includes('load')), JSON.stringify(actions));
    assert.ok(!calls.some((call) => call.startsWith('/board')), JSON.stringify(calls));
    assert.equal(store.listScreenFrames(away.id).at(-1)!.status, 'failed');
  } finally {
    preview.server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a screen whose path failed in three live updates in a row is retired until a browser visit relearns it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-ui-retire-'));
  const preview = await previewServer();
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v1');
    writeFileSync(join(root, 'src', 'ItemDialog.tsx'), 'dialog v1');
    const store = new WorkspaceStore(root);
    store.initialize();
    const set = componentSetHash(['src/App.tsx#App', 'src/ItemDialog.tsx#ItemDialog']);
    const learn = (name: string) => store.upsertUiState({ origin: 'learned', route: '/', componentSet: set, components: ['src/App.tsx#App', 'src/ItemDialog.tsx#ItemDialog'],
      path: [{ action: 'click', target: [{ by: 'role', role: 'button', name, index: 0 }] }] });
    const dialog = learn('Item 2');
    let scene: Scene = { color: [255, 255, 255], dialogColor: [200, 0, 0], broken: true };
    const calls: string[] = [];
    const options = { previewUrl: preview.url, appId: 'ui-test', profiles: [{ id: 'mobile', width: 20, height: 10 }], renderer: fakeRenderer(() => scene, calls) };
    const update = async (label: string) => {
      writeFileSync(join(root, 'src', 'ItemDialog.tsx'), label);
      calls.length = 0;
      return captureUiHistory(root, store, store.snapshot('unattributed_group')!, options);
    };
    for (const label of ['dialog v2', 'dialog v3', 'dialog v4']) {
      assert.equal((await update(label)).pathBroken, 1, label);
      assert.ok(calls.includes('/+dialog@mobile'), label);
    }
    assert.deepEqual([...store.retiredStateIds()], [dialog.id]);
    // Retired: not rendered, not skipped, and the landing page still is.
    const retired = await update('dialog v5');
    assert.deepEqual([retired.pathBroken, retired.skipped, retired.retired], [0, 0, 1]);
    assert.deepEqual(calls, ['/@mobile']);
    // Counted on the run so the gap is visible, but no frame row is written for the retired screen.
    const retiredCheckpoint = store.list().at(-1)!.id;
    assert.equal(store.listCaptureRuns()[0]!.counts.retired, 1);
    assert.equal(store.listScreenFrames(dialog.id).some((frame) => frame.checkpointId === retiredCheckpoint), false);
    assert.equal(store.listUiStates().find((state) => state.id === dialog.id)!.status, 'path_broken');

    // Visiting the screen again relearns a working path; it is captured on the next update.
    scene = { ...scene, broken: false };
    assert.equal(learn('Item 2 (new)').status, 'active');
    assert.equal(store.retiredStateIds().size, 0);
    await update('dialog v6');
    assert.ok(calls.includes('/+dialog@mobile'));
    assert.equal(store.listScreenFrames(dialog.id, 'mobile').at(-1)!.status, 'captured');
  } finally {
    preview.server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('identical images rendered out of checkpoint order are relinked, so backfill never adds duplicate versions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-ui-relink-'));
  const preview = await previewServer();
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v1');
    writeFileSync(join(root, 'src', 'ItemDialog.tsx'), 'dialog v1');
    const store = new WorkspaceStore(root);
    store.initialize();
    const dialog = store.upsertUiState({ origin: 'learned', route: '/', componentSet: componentSetHash(['src/App.tsx#App', 'src/ItemDialog.tsx#ItemDialog']),
      components: ['src/App.tsx#App', 'src/ItemDialog.tsx#ItemDialog'], path: [{ action: 'click', target: [{ by: 'role', role: 'button', name: 'Item 2', index: 0 }] }] });
    let scene: Scene = { color: [255, 255, 255], dialogColor: [200, 0, 0] };
    const options = { previewUrl: preview.url, appId: 'ui-test', profiles: [{ id: 'mobile', width: 20, height: 10 }], renderer: fakeRenderer(() => scene, []) };
    const checkpoints = ['dialog v2', 'dialog v3', 'dialog v4', 'dialog v5'].map((label) => {
      writeFileSync(join(root, 'src', 'ItemDialog.tsx'), label);
      return store.snapshot('unattributed_group')!;
    });
    // Live capture saw only the newest; backfill then renders the older ones, oldest first.
    // The second-oldest looked different, so the newest really changed from it, then back.
    const replay = (checkpoint: typeof checkpoints[number]) => captureUiHistory(root, store, checkpoint,
      { ...options, captureMode: 'replayed', sourceDigest: () => checkpoint.digest });
    await captureUiHistory(root, store, checkpoints[3]!, options);
    await replay(checkpoints[0]!);
    scene = { color: [255, 255, 255], dialogColor: [0, 0, 200] };
    await replay(checkpoints[1]!);
    scene = { color: [255, 255, 255], dialogColor: [200, 0, 0] };
    await replay(checkpoints[2]!);
    const ids = checkpoints.map((checkpoint) => checkpoint.id);
    assert.deepEqual(store.listScreenFrames(dialog.id, 'mobile').map((frame) => [ids.indexOf(frame.checkpointId), frame.status, frame.unchangedFrom ? ids.indexOf(frame.unchangedFrom) : null]),
      [[0, 'captured', null], [1, 'captured', null], [2, 'captured', null], [3, 'unchanged', 2]]);
    assert.deepEqual(store.listComponentVersions('src/ItemDialog.tsx#ItemDialog', 'mobile').map((version) => version.unchangedFrom ? ids.indexOf(version.unchangedFrom) : null),
      [null, null, null, 2]);
    assert.deepEqual(store.listComponentVersions('src/App.tsx#App', 'mobile').filter((version) => version.stateId === dialog.id)
      .map((version) => version.unchangedFrom ? ids.indexOf(version.unchangedFrom) : null), [null, null, null, 2], 'App\'s crop includes the dialog');
    assert.equal(store.relinkScreenHistory(dialog.id, 'mobile', 'v3:mobile'), 0, 'relinking again changes nothing');
  } finally {
    preview.server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

const instance = (key: string, x: number, y: number, width: number, height: number, occurrence = 0) =>
  ({ key, file: key.split('#')[0]!, component: key.split('#')[1]!, occurrence, box: { x, y, width, height } });

test('crops come from the first screenshot that shows the whole component, else the one showing most of it', () => {
  const image = { width: 100, height: 100 };
  const picked = pickCropSources([
    { image, components: [instance('a#Top', 0, 0, 50, 50), instance('a#Below', 0, 150, 50, 50), instance('a#Tall', 0, 60, 50, 200)] },
    { image, components: [instance('a#Top', 0, -90, 50, 50), instance('a#Below', 0, 60, 50, 30), instance('a#Tall', 0, -30, 50, 200), instance('a#Late', 0, 10, 20, 20)] },
  ], 1);
  assert.deepEqual(picked.map((item) => [item.key, item.shot, item.box.y]), [
    ['a#Top', 0, 0], ['a#Below', 1, 60], ['a#Tall', 1, -30], ['a#Late', 1, 10],
  ]);
  assert.deepEqual(pickCropSources([{ image, components: [instance('a#Gone', 0, 200, 10, 10)] }], 1), [], 'never visible: no crop');
  assert.equal(pickCropSources([{ image, components: [instance('a#Hi', 10, 10, 30, 30)] }], 2)[0]!.shot, 0, 'device pixels are used for visibility');
});

test('inner-scroller shots and React 18 absolute paths feed crops with project-relative keys', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-ui-scroll-'));
  const preview = await previewServer();
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'Board.tsx'), 'board');
    const store = new WorkspaceStore(root);
    store.initialize();
    const checkpoint = store.snapshot('baseline')!;
    const absolute = (file: string) => join(realpathSync(root), file);
    // The frame is the viewport (10 px tall); the board sits 30 px down an inner scroller and only shows in the second shot.
    const renderer: FrameRenderer = {
      async render() {
        const frame = encodePng(solid(20, 10, () => [255, 255, 255]));
        const scrolled = encodePng(solid(20, 10, (x, y) => (y >= 2 && y < 8 && x < 10 ? [0, 120, 0] : [255, 255, 255])));
        return {
          status: 'captured', png: frame,
          components: [instance(`${absolute('src/App.tsx')}#App`, 0, 0, 20, 10), instance(`${absolute('src/Board.tsx')}#Board`, 0, 30, 10, 6), instance('/outside/Lib.tsx#Lib', 0, 0, 5, 5)],
          shots: [{ png: scrolled, components: [instance(`${absolute('src/App.tsx')}#App`, 0, -28, 20, 10), instance(`${absolute('src/Board.tsx')}#Board`, 0, 2, 10, 6)] }],
        };
      },
      async close() {},
    };
    const summary = await captureUiHistory(root, store, checkpoint, { previewUrl: preview.url, appId: 'ui-test', profiles: [{ id: 'mobile', width: 20, height: 10 }], renderer });
    assert.equal(summary.captured, 1);
    const landing = store.listUiStates()[0]!;
    assert.deepEqual(landing.components, ['src/App.tsx#App', 'src/Board.tsx#Board'], 'outside-project components are dropped');
    const board = store.listComponentVersions('src/Board.tsx#Board');
    assert.equal(board.length, 1);
    assert.deepEqual(board[0]!.box, { x: 0, y: 2, width: 10, height: 6 }, 'box is recorded in the shot it was cropped from');
    const crop = decodePng(store.readVisual(board[0]!.cropDigest));
    assert.deepEqual([crop.width, crop.height, ...crop.data.subarray(0, 3)], [10, 6, 0, 120, 0]);
  } finally {
    preview.server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a dev server that is down or serving another app leaves a preview-unavailable run and no frames', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-ui-down-'));
  const preview = await previewServer();
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v1');
    const store = new WorkspaceStore(root);
    store.initialize();
    const checkpoint = store.snapshot('baseline')!;
    const calls: string[] = [];
    const renderer = fakeRenderer(() => ({ color: [255, 255, 255] }), calls);
    const profiles = [{ id: 'mobile', width: 20, height: 10 }];

    // Another app on the configured port.
    await assert.rejects(captureUiHistory(root, store, checkpoint, { previewUrl: preview.url, appId: 'someone-else', profiles, renderer }),
      (error: unknown) => error instanceof PreviewUnavailableError && /identity mismatch/.test(error.message));
    // Nothing listening any more.
    await new Promise<void>((done) => preview.server.close(() => done()));
    await assert.rejects(captureUiHistory(root, store, checkpoint, { previewUrl: preview.url, appId: 'ui-test', profiles, renderer }),
      (error: unknown) => error instanceof PreviewUnavailableError && error.message === `Dev server not reachable at ${new URL(preview.url).origin}`);

    assert.deepEqual(calls, []);
    assert.deepEqual(store.listUiStates().flatMap((state) => store.listScreenFrames(state.id)), []);
    assert.deepEqual(store.listCaptureRuns().map((run) => [run.checkpointId, run.outcome, run.counts]),
      [[checkpoint.id, 'preview_unavailable', {}], [checkpoint.id, 'preview_unavailable', {}]]);
  } finally {
    preview.server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('changing a profile setting starts a new lane: identical pixels are a new capture, not unchanged', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-ui-lanes-'));
  const preview = await previewServer();
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v1');
    const store = new WorkspaceStore(root);
    store.initialize();
    const calls: string[] = [];
    // The fake page is the same 20x10 image at any viewport, so only the lane can tell the runs apart.
    const renderer = { ...fakeRenderer(() => ({ color: [255, 255, 255] }), calls), browserVersion: 'chromium 999.0' };
    // The file is part of each snapshot, so it is written before the checkpoint it applies to.
    const settings = (width: number) => writeFileSync(join(root, 'rewindry.capture.json'), JSON.stringify({ schemaVersion: 1, profiles: [{ id: 'desktop', width, height: 10 }] }));
    const capture = (checkpoint: { id: string }) => {
      return captureUiHistory(root, store, store.list().find((item) => item.id === checkpoint.id)!,
        // The shared file wins over these local profiles.
        { previewUrl: preview.url, appId: 'ui-test', profiles: [{ id: 'desktop', width: 99, height: 99 }], renderer });
    };
    settings(20);
    const first = store.snapshot('baseline')!;
    assert.equal((await capture(first)).captured, 1);
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v2');
    settings(24);
    const second = store.snapshot('unattributed_group')!;
    assert.deepEqual(second.files.map((file) => file.path).sort(), ['rewindry.capture.json', 'src/App.tsx'], 'the capture file is saved with each checkpoint');
    assert.match(store.readFile(second.id, 'rewindry.capture.json').toString(), /"width":24/);
    const summary = await capture(second);
    assert.deepEqual([summary.captured, summary.unchanged], [1, 0]);

    const landing = store.listUiStates()[0]!;
    const frames = store.listScreenFrames(landing.id, 'desktop');
    const lane = (width: number) => profileFingerprint({ id: 'desktop', label: 'desktop', width, height: 10, isMobile: false, hasTouch: false, deviceScaleFactor: 1 }, 'viewport');
    assert.deepEqual(frames.map((frame) => [frame.status, frame.profileFingerprint]), [['captured', lane(20)], ['captured', lane(24)]]);
    assert.deepEqual(frames[1]!.render, { width: 24, height: 10, dpr: 1, isMobile: false, hasTouch: false, area: 'viewport', browser: 'chromium 999.0',
      platform: `${process.platform}-${process.arch}` });

    // Back to the first settings: that lane continues, and the identical image is unchanged from its own lane's frame.
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v3');
    settings(20);
    const third = store.snapshot('unattributed_group')!;
    assert.deepEqual([(await capture(third)).unchanged], [1]);
    assert.deepEqual(store.listScreenFrames(landing.id, 'desktop').at(-1)!.unchangedFrom, first.id);

    // A broken shared file fails the run with its reason instead of falling back to other settings.
    writeFileSync(join(root, 'rewindry.capture.json'), JSON.stringify({ schemaVersion: 1, profiles: [{ id: 'desktop', width: 20, height: 10, dpi: 2 }] }));
    const fourth = store.snapshot('unattributed_group')!;
    await assert.rejects(captureUiHistory(root, store, fourth, { previewUrl: preview.url, appId: 'ui-test', renderer }), /Unknown key "dpi"/);
    assert.deepEqual(store.listCaptureRuns()[0]!.outcome, 'error');
  } finally {
    preview.server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('render options combine project noise and readiness with a declared screen', () => {
  assert.deepEqual(renderOptionsFor(), { fullPage: false, mask: [], readiness: { timeoutMs: 5000 } });
  assert.deepEqual(renderOptionsFor(), { ...DEFAULT_RENDER_OPTIONS, readiness: { ...DEFAULT_RENDER_OPTIONS.readiness } });
  const config = parseCaptureConfig({
    schemaVersion: 1, readiness: { selector: '[data-app-ready]', timeoutMs: 8000 },
    noise: { freezeTime: '2026-01-01T09:00:00Z', mask: ['[data-live-clock]', '.avatar'] },
    screens: [{ id: 'billing', route: '/settings/billing', fullPage: true, mask: ['.card-number', '.avatar'] }],
  });
  assert.deepEqual(renderOptionsFor(config), {
    fullPage: false, mask: ['[data-live-clock]', '.avatar'], readiness: { selector: '[data-app-ready]', timeoutMs: 8000 }, freezeTime: '2026-01-01T09:00:00Z',
  });
  assert.deepEqual(renderOptionsFor(config, config.screens[0]), {
    fullPage: true, mask: ['[data-live-clock]', '.avatar', '.card-number'], readiness: { selector: '[data-app-ready]', timeoutMs: 8000 }, freezeTime: '2026-01-01T09:00:00Z',
    declaredId: 'billing',
  });
});

test('a component below the viewport is cropped from the document-scrolled shot, shifted by its scroll offset', async () => {
  // Boxes are document coordinates: the component is at y=15..19 on a 10 px tall viewport. The second shot was taken
  // with the document scrolled to 12, so the component is at rows 3..6 of that image.
  const shots = [
    { image: { width: 20, height: 10 }, components: [{ key: 'a#Below', file: 'a', component: 'Below', occurrence: 0, box: { x: 2, y: 15, width: 4, height: 4 } }], offsetY: 0 },
    { image: { width: 20, height: 10 }, components: [{ key: 'a#Below', file: 'a', component: 'Below', occurrence: 0, box: { x: 2, y: 15, width: 4, height: 4 } }], offsetY: 12 },
  ];
  assert.deepEqual(pickCropSources(shots, 1).map((item) => item.shot), [1]);
  assert.deepEqual(pickCropSources(shots, 2).map((item) => [item.shot, item.box.y]), [[1, 15]], 'the stored box stays in document coordinates');
  // Half visible at offset 8 (rows 7..9), wholly visible at offset 12: the whole one wins.
  assert.deepEqual(pickCropSources([{ ...shots[1]!, offsetY: 8 }, shots[1]!], 1).map((item) => item.shot), [1]);

  const root = mkdtempSync(join(tmpdir(), 'rewindry-ui-offset-'));
  const preview = await previewServer();
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v1');
    const store = new WorkspaceStore(root);
    store.initialize();
    const received: (RenderOptions | undefined)[] = [];
    const below = { key: 'src/App.tsx#Below', file: 'src/App.tsx', component: 'Below', occurrence: 0, box: { x: 2, y: 15, width: 4, height: 4 } };
    const renderer: FrameRenderer = {
      async render(_url, _profile, _path, options) {
        received.push(options);
        const frame = encodePng(solid(20, 10, () => [255, 255, 255]));
        // Rows 3..6, columns 2..5 of the scrolled shot are red: exactly the component.
        const scrolled = encodePng(solid(20, 10, (x, y) => x >= 2 && x < 6 && y >= 3 && y < 7 ? [255, 0, 0] : [0, 0, 255]));
        return { status: 'captured', png: frame, components: [below], shots: [{ png: scrolled, components: [below], offsetY: 12 }] };
      },
      async close() {},
    };
    const checkpoint = store.snapshot('baseline')!;
    await captureUiHistory(root, store, checkpoint, { previewUrl: preview.url, appId: 'ui-test', profiles: [{ id: 'mobile', width: 20, height: 10 }], renderer });
    const [version] = store.listComponentVersions('src/App.tsx#Below');
    const crop = decodePng(store.readVisual(version!.cropDigest));
    assert.deepEqual([crop.width, crop.height], [4, 4]);
    assert.ok([...Array(16).keys()].every((index) => [...crop.data.subarray(index * 4, index * 4 + 3)].join() === '255,0,0'), 'the crop is the red component only');
    assert.deepEqual(received, [{ fullPage: false, mask: [], readiness: { timeoutMs: 5000 } }], 'learned screens get the project-wide render options');
    assert.equal(store.listScreenFrames(store.listUiStates()[0]!.id)[0]!.render?.area, 'viewport');
  } finally {
    preview.server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// A stand-in for Chromium's encoder: a valid WebP signature around a short summary of the PNG, always smaller.
const fakeWebp = (png: Buffer) => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from(createHash('sha256').update(png).digest('hex').slice(0, 16))]);

test('changed images are stored as WebP, identical pixels write nothing new, and a failed encode falls back to PNG', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-ui-webp-'));
  const preview = await previewServer();
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v1');
    const store = new WorkspaceStore(root);
    store.initialize();
    let scene: Scene = { color: [255, 255, 255] };
    const encoded: number[] = [];
    let failEncode = false;
    const renderer: FrameRenderer = {
      ...fakeRenderer(() => scene, []),
      async encodeWebp(pngs) {
        if (failEncode) throw new Error('WebP encoding unavailable');
        encoded.push(pngs.length);
        return pngs.map(fakeWebp);
      },
    };
    const options = { previewUrl: preview.url, appId: 'ui-test', profiles: [{ id: 'mobile', width: 20, height: 10 }], renderer };
    const files = () => readdirSync(join(root, '.rewindry', 'visuals')).sort();
    const first = store.snapshot('baseline')!;
    await captureUiHistory(root, store, first, options);
    const landing = store.listUiStates()[0]!;
    const [frame] = store.listScreenFrames(landing.id);
    assert.deepEqual([frame!.status, frame!.imageFormat], ['captured', 'webp']);
    assert.equal(frame!.pixelDigest, pixelDigest(solid(20, 10, () => [255, 255, 255])));
    assert.deepEqual(encoded, [2], 'the frame and its one crop are encoded in one batch');
    assert.ok(files().every((name) => name.endsWith('.webp')));
    const [crop] = store.listComponentVersions('src/App.tsx#App');
    assert.deepEqual([crop!.imageFormat, store.visualFormat(crop!.cropDigest)], ['webp', 'webp']);

    // Same pixels again: unchanged, pointing at the earlier WebP, with nothing encoded or written.
    const before = files();
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v2');
    await captureUiHistory(root, store, store.snapshot('unattributed_group')!, options);
    const second = store.listScreenFrames(landing.id).at(-1)!;
    assert.deepEqual([second.status, second.unchangedFrom, second.imageDigest, second.imageFormat], ['unchanged', first.id, frame!.imageDigest, 'webp']);
    assert.deepEqual(store.listComponentVersions('src/App.tsx#App').at(-1)!.unchangedFrom, first.id);
    assert.deepEqual(encoded, [2]);
    assert.deepEqual(files(), before);

    // A broken encoder never fails a frame: the PNG is stored instead.
    failEncode = true;
    scene = { color: [0, 128, 0] };
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v3');
    const summary = await captureUiHistory(root, store, store.snapshot('unattributed_group')!, options);
    assert.deepEqual([summary.captured, summary.failed], [1, 0]);
    const fallback = store.listScreenFrames(landing.id).at(-1)!;
    assert.deepEqual([fallback.status, fallback.imageFormat, store.visualFormat(fallback.imageDigest!)], ['captured', 'png', 'png']);
    assert.equal(pixelDigest(decodePng(store.readVisual(fallback.imageDigest!))), fallback.pixelDigest);
  } finally {
    preview.server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('old PNG frames without a pixel digest get one, so identical new pixels are unchanged; other lanes are left alone', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-ui-v3-png-'));
  const preview = await previewServer();
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v1');
    const store = new WorkspaceStore(root);
    store.initialize();
    const profile = { id: 'mobile', label: 'mobile', width: 20, height: 10, isMobile: false, hasTouch: false, deviceScaleFactor: 1 };
    const lane = profileFingerprint(profile, 'viewport');
    const white = encodePng(solid(20, 10, () => [255, 255, 255]));
    const old = store.snapshot('baseline')!;
    const landing = store.upsertUiState({ origin: 'configured', route: '/', path: [], componentSet: LANDING_SET });
    // Written the way schema v3 wrote frames: a PNG blob and no pixel digest.
    const oldDigest = store.writeVisual(white);
    store.recordScreenFrame({ checkpointId: old.id, stateId: landing.id, profileId: 'mobile', profileFingerprint: lane, status: 'captured', captureMode: 'live', imageDigest: oldDigest });
    const otherLane = store.upsertUiState({ origin: 'learned', route: '/other', path: [], componentSet: componentSetHash(['src/Other.tsx#Other']) });
    store.recordScreenFrame({ checkpointId: old.id, stateId: otherLane.id, profileId: 'mobile', profileFingerprint: 'v3:mobile', status: 'captured', captureMode: 'live', imageDigest: oldDigest });

    writeFileSync(join(root, 'src', 'App.tsx'), 'app v2');
    const next = store.snapshot('unattributed_group')!;
    const renderer = { ...fakeRenderer(() => ({ color: [255, 255, 255] }), []), encodeWebp: async (pngs: Buffer[]) => pngs.map(fakeWebp) };
    await captureUiHistory(root, store, next, { previewUrl: preview.url, appId: 'ui-test', profiles: [profile], renderer, maxFrames: 1 });
    const frames = store.listScreenFrames(landing.id);
    assert.deepEqual(frames.map((frame) => [frame.status, frame.imageFormat, frame.unchangedFrom]), [['captured', 'png', undefined], ['unchanged', 'png', old.id]]);
    assert.equal(frames[0]!.pixelDigest, pixelDigest(solid(20, 10, () => [255, 255, 255])), 'the old row was filled in');
    assert.equal(store.listScreenFrames(otherLane.id)[0]!.pixelDigest, undefined, 'a frame in another lane is not touched');
    assert.equal(store.ensurePixelDigests(landing.id, 'mobile', lane), 0, 'filling is done once');
  } finally {
    preview.server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the 256 MiB visual budget counts the encoded bytes that are actually stored', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-ui-budget-'));
  const preview = await previewServer();
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v1');
    const store = new WorkspaceStore(root);
    store.initialize();
    const frame = encodePng(solid(20, 10, () => [10, 20, 30]));
    const crop = encodePng(solid(20, 10, () => [10, 20, 30]));
    const stored = fakeWebp(frame).length + fakeWebp(crop).length;
    // Leave room for the two WebPs but not for the two PNGs.
    mkdirSync(join(root, '.rewindry', 'visuals'), { recursive: true });
    const filler = openSync(join(root, '.rewindry', 'visuals', `${'f'.repeat(64)}.webp`), 'w');
    ftruncateSync(filler, 256 * 1024 * 1024 - stored);
    closeSync(filler);
    const renderer = (encode: boolean): FrameRenderer => ({
      ...fakeRenderer(() => ({ color: [10, 20, 30] }), []), ...(encode ? { encodeWebp: async (pngs: Buffer[]) => pngs.map(fakeWebp) } : {}),
    });
    const options = { previewUrl: preview.url, appId: 'ui-test', profiles: [{ id: 'mobile', width: 20, height: 10 }] };
    assert.ok(frame.length + crop.length > stored);

    const withoutWebp = await captureUiHistory(root, store, store.snapshot('baseline')!, { ...options, renderer: renderer(false) });
    assert.deepEqual([withoutWebp.captured, withoutWebp.failed], [0, 1], 'the PNGs do not fit');
    const failed = store.listScreenFrames(store.listUiStates()[0]!.id)[0]!;
    assert.deepEqual([failed.reasonCode, failed.reason], ['storage_full', 'Visual storage budget exceeded (256 MiB)']);
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v2');
    const withWebp = await captureUiHistory(root, store, store.snapshot('unattributed_group')!, { ...options, renderer: renderer(true) });
    assert.deepEqual([withWebp.captured, withWebp.failed], [1, 0], 'the smaller WebPs do');
  } finally {
    preview.server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('route rules cover a path and everything under it, ignoring the query string', () => {
  assert.equal(routeCovers('/admin', '/admin'), true);
  assert.equal(routeCovers('/admin', '/admin/users?tab=2'), true);
  assert.equal(routeCovers('/admin/', '/admin/users'), true);
  assert.equal(routeCovers('/admin', '/administrator'), false);
  assert.equal(routeCovers('/admin', '/?next=/admin'), false);
  assert.equal(routeCovers('/', '/'), true);
  assert.equal(routeCovers('/', '/settings'), false, 'a rule for / covers only the home page');
});

test('declared screens are always captured, and declared gaps are not applicable instead of broken', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-ui-declared-'));
  const preview = await previewServer();
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v1');
    writeFileSync(join(root, 'rewindry.capture.json'), JSON.stringify({
      schemaVersion: 1,
      profiles: [{ id: 'mobile', label: 'Mobile', width: 20, height: 10 }, { id: 'desktop', label: 'Desktop', width: 20, height: 10 }],
      screens: [{ id: 'filters-sidebar', route: '/search', selector: "[data-archive='filters']", notApplicable: ['mobile'] }],
      notApplicable: [{ route: '/admin', profiles: ['mobile'] }],
    }));
    const store = new WorkspaceStore(root);
    store.initialize();
    const admin = store.upsertUiState({ origin: 'learned', route: '/admin/users', path: [], componentSet: componentSetHash(['src/Admin.tsx#Admin']), components: ['src/Admin.tsx#Admin'] });
    const calls: { route: string; profile: string; options?: RenderOptions }[] = [];
    const renderer: FrameRenderer = {
      async render(url, profile, path, options) {
        calls.push({ route: new URL(url).pathname, profile: profile.id, options });
        return fakeRenderer(() => ({ color: [255, 255, 255] }), []).render(url, profile, path, options);
      },
      async close() {},
    };
    const options = { previewUrl: preview.url, appId: 'ui-test', renderer };
    const first = store.snapshot('baseline')!;
    const summary = await captureUiHistory(root, store, first, options);
    const declared = store.listUiStates().find((state) => state.declaredId === 'filters-sidebar')!;
    assert.deepEqual([declared.origin, declared.route, declared.path], ['configured', '/search', []]);
    // Mobile is never rendered for the desktop-only screen or for /admin/*; desktop is.
    assert.deepEqual(calls.filter((call) => call.route !== '/').map((call) => `${call.route}@${call.profile}`).sort(), ['/admin/users@desktop', '/search@desktop']);
    assert.deepEqual(calls.find((call) => call.route === '/search')!.options, {
      fullPage: false, mask: [], readiness: { timeoutMs: 5000 }, declaredId: 'filters-sidebar', selector: "[data-archive='filters']",
    });
    assert.deepEqual([summary.captured, summary.notApplicable, summary.pathBroken], [4, 2, 0], 'landing ×2, the declared screen and /admin at desktop');
    for (const state of [declared, admin]) {
      assert.deepEqual(store.listScreenFrames(state.id).map((frame) => [frame.profileId, frame.status, frame.reasonCode, frame.reason, frame.imageDigest]),
        [['desktop', 'captured', undefined, undefined, store.listScreenFrames(state.id, 'desktop')[0]!.imageDigest],
          ['mobile', 'not_applicable', 'declared_not_applicable', 'Declared not applicable at Mobile', undefined]]);
    }
    assert.equal(store.listCaptureRuns()[0]!.counts.notApplicable, 2);

    // Declared screens are captured on every update, even one that touches nothing they render, and come first:
    // this edit changes App, which /admin renders (the fake page reports App everywhere), and /admin then does not fit.
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v2');
    calls.length = 0;
    await captureUiHistory(root, store, store.snapshot('unattributed_group')!, { ...options, maxFrames: 4 });
    assert.deepEqual(calls.map((call) => `${call.route}@${call.profile}`), ['/@mobile', '/@desktop', '/search@desktop'], 'landing, then the declared screen, within budget');
    // With a budget for two screens, the learned /admin screen is skipped: at desktop as skipped, at mobile still as not applicable.
    const third = store.list().at(-1)!;
    assert.deepEqual(store.listScreenFrames(admin.id).filter((frame) => frame.checkpointId === third.id).map((frame) => [frame.profileId, frame.status]),
      [['desktop', 'skipped'], ['mobile', 'not_applicable']]);

    // A screen removed from the file keeps its history but is no longer captured; its route can change while declared.
    writeFileSync(join(root, 'rewindry.capture.json'), JSON.stringify({
      schemaVersion: 1, profiles: [{ id: 'mobile', width: 20, height: 10 }, { id: 'desktop', width: 20, height: 10 }],
      screens: [{ id: 'checkout', route: '/checkout/' }],
    }));
    calls.length = 0;
    await captureUiHistory(root, store, store.snapshot('unattributed_group')!, options);
    assert.equal(calls.some((call) => call.route === '/search'), false);
    assert.equal(store.listScreenFrames(declared.id).length, 4, 'its history stays');
    assert.equal(store.upsertDeclaredScreen('checkout', '/checkout/v2').id, store.listUiStates().find((state) => state.declaredId === 'checkout')!.id);
  } finally {
    preview.server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a gap is never filled with an older image, and not-applicable frames never count toward retirement', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-ui-gaps-'));
  const preview = await previewServer();
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v1');
    writeFileSync(join(root, 'rewindry.capture.json'), JSON.stringify({
      schemaVersion: 1, profiles: [{ id: 'mobile', width: 20, height: 10 }, { id: 'desktop', width: 20, height: 10 }],
      notApplicable: [{ route: '/reports', profiles: ['mobile'] }, { route: '/wide', profiles: ['mobile'] }],
    }));
    const store = new WorkspaceStore(root);
    store.initialize();
    const path = [{ action: 'click', target: [{ by: 'role', role: 'button', name: 'Open', index: 0 }] }];
    // Desktop-only screens: one whose path works, one whose path breaks after the first update.
    const working = store.upsertUiState({ origin: 'learned', route: '/wide', path, componentSet: componentSetHash(['src/App.tsx#Wide']), components: ['src/App.tsx#Wide'] });
    const breaking = store.upsertUiState({ origin: 'learned', route: '/reports', path, componentSet: componentSetHash(['src/App.tsx#Reports']), components: ['src/App.tsx#Reports'] });
    let broken = false;
    const renderer: FrameRenderer = {
      async render(url, profile, steps, options) {
        if (broken && new URL(url).pathname === '/reports') return { status: 'path_broken', reasonCode: 'click_path_failed', reason: 'Step 1 of 1: no recorded locator matched' };
        return fakeRenderer(() => ({ color: [255, 255, 255] }), []).render(url, profile, steps, options);
      },
      async close() {},
    };
    const update = async (label: string) => {
      writeFileSync(join(root, 'src', 'App.tsx'), label);
      return captureUiHistory(root, store, store.snapshot('unattributed_group')!, { previewUrl: preview.url, appId: 'ui-test', renderer });
    };
    await update('app v2');
    broken = true;
    for (const label of ['app v3', 'app v4', 'app v5']) await update(label);

    // The broken frames have no image; the last good one is only history, at its own iteration.
    const reports = store.listScreenFrames(breaking.id, 'desktop');
    assert.deepEqual(reports.map((frame) => [frame.status, frame.imageDigest !== undefined, frame.unchangedFrom]),
      [['captured', true, undefined], ['path_broken', false, undefined], ['path_broken', false, undefined], ['path_broken', false, undefined]]);
    assert.ok(reports.slice(1).every((frame) => frame.reasonCode === 'click_path_failed'));
    // Mobile was not applicable throughout: that neither kept /reports alive nor made /wide look broken.
    const retired = store.retiredStateIds();
    assert.equal(retired.has(breaking.id), true, 'every attempted breakpoint failed three times');
    assert.equal(retired.has(working.id), false);
    assert.equal(store.listUiStates().find((state) => state.id === working.id)!.status, 'active');
    assert.ok(store.listScreenFrames(working.id, 'mobile').every((frame) => frame.status === 'not_applicable'));
  } finally {
    preview.server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
