import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseCaptureConfig, type CaptureProfile } from '../src/capture-config.ts';
import { captureMilestone, runMilestone, sweepWidths } from '../src/milestone.ts';
import { decodePng, encodePng } from '../src/png.ts';
import { WorkspaceStore } from '../src/store.ts';
import type { FrameRenderer, RenderOptions, RenderResult } from '../src/ui-capture.ts';
import { componentSetHash, type InteractionStep } from '../src/ui-states.ts';

async function previewServer(): Promise<{ url: string; server: Server }> {
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(request.url === '/__rewindry/preview' ? JSON.stringify({ appId: 'ms-test', serverId: 's', generation: 0, readiness: 'idle' }) : '{}');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { url: `http://127.0.0.1:${address.port}/`, server };
}

// Paints a page the size of the viewport at the profile's DPR. `/broken` fails its click path at 400 px; the declared
// sidebar is hidden below 300 px, the way a responsive layout hides it.
function renderer(calls: string[]): FrameRenderer {
  return {
    async render(url: string, profile: CaptureProfile, path: InteractionStep[], options?: RenderOptions): Promise<RenderResult> {
      calls.push(`${new URL(url).pathname}@${profile.id}x${profile.deviceScaleFactor}`);
      if (path.length && profile.width === 400) return { status: 'path_broken', reasonCode: 'click_path_failed', reason: 'Step 1 of 1: no recorded locator matched' };
      if (options?.selector && profile.width < 300) {
        return { status: 'path_broken', reasonCode: 'selector_missing', reason: `Selector ${options.selector} found but hidden at ${profile.label}; declare notApplicable if this is intended` };
      }
      const width = profile.width * profile.deviceScaleFactor;
      const height = profile.height * profile.deviceScaleFactor;
      return { status: 'captured', png: encodePng({ width, height, data: Buffer.alloc(width * height * 4, 200) }), components: [] };
    },
    async close() {},
  };
}

function project(): { root: string; store: WorkspaceStore; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-milestone-'));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'App.tsx'), 'app v1');
  writeFileSync(join(root, 'rewindry.capture.json'), JSON.stringify({
    schemaVersion: 1,
    profiles: [{ id: 'mobile', label: 'Mobile', width: 20, height: 10 }],
    screens: [{ id: 'sidebar', route: '/search', selector: '[data-sidebar]' }],
    milestone: { deviceScaleFactor: 2, sweep: { from: 200, to: 400, step: 100, height: 200 } },
  }));
  const store = new WorkspaceStore(root);
  store.initialize();
  return { root, store, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('the default width sweep is 320 to 1920 px in 100 px steps', () => {
  const widths = sweepWidths(parseCaptureConfig({ schemaVersion: 1 }).milestone.sweep);
  assert.equal(widths.length, 17);
  assert.deepEqual([widths[0], widths[1], widths.at(-1)], [320, 420, 1920]);
  assert.deepEqual(sweepWidths({ from: 200, to: 450, step: 100, height: 10 }), [200, 300, 400]);
});

test('a milestone captures sharp lossless profile frames and a width sweep, recording every width’s outcome', async () => {
  const { root, store, cleanup } = project();
  const preview = await previewServer();
  try {
    const checkpoint = store.snapshot('baseline')!;
    // A learned screen only counts if it has a captured frame at this iteration.
    const learned = store.upsertUiState({ origin: 'learned', route: '/broken', componentSet: componentSetHash(['src/A.tsx#A']),
      path: [{ action: 'click', target: [{ by: 'role', role: 'button', name: 'Open', index: 0 }] }] });
    store.upsertUiState({ origin: 'learned', route: '/never-captured', path: [], componentSet: componentSetHash(['src/B.tsx#B']) });
    store.recordScreenFrame({ checkpointId: checkpoint.id, stateId: learned.id, profileId: 'mobile', profileFingerprint: '0123456789abcdef',
      status: 'captured', captureMode: 'live', imageDigest: store.writeVisual(Buffer.from('frame')) });
    const calls: string[] = [];
    const summary = await captureMilestone(root, store, checkpoint, {
      name: '  Checkout v2  ', verdict: 'approved', note: 'Ship it', previewUrl: preview.url, appId: 'ms-test', renderer: renderer(calls),
    });
    assert.deepEqual([summary.milestone.name, summary.milestone.verdict, summary.milestone.note], ['Checkout v2', 'approved', 'Ship it']);
    assert.deepEqual([summary.screens, summary.captured, summary.pathBroken, summary.notApplicable, summary.failed], [3, 9, 2, 1, 0]);
    assert.equal(calls.some((call) => call.startsWith('/never-captured')), false);
    assert.ok(calls.includes('/@mobilex2'), 'profile frames render at the milestone DPR');
    assert.ok(calls.includes('/@w300x1'), 'the sweep renders at DPR 1');

    const frames = store.listMilestoneFrames(summary.milestone.id);
    assert.equal(frames.length, 12);
    const landing = store.listUiStates().find((state) => state.route === '/' )!;
    const sharp = frames.find((frame) => frame.stateId === landing.id && frame.kind === 'profile')!;
    const image = decodePng(store.readVisual(sharp.imageDigest!));
    assert.deepEqual([image.width, image.height, store.visualFormat(sharp.imageDigest!)], [40, 20, 'png'], 'lossless PNG at width × 2');
    assert.deepEqual(sharp.render, { width: 20, height: 10, dpr: 2, isMobile: false, hasTouch: false, area: 'viewport', platform: `${process.platform}-${process.arch}` });
    // One broken width does not stop the sweep; a declared element hidden at a width is not applicable there.
    const broken = frames.filter((frame) => frame.stateId === learned.id && frame.kind === 'sweep').map((frame) => [frame.label, frame.status]);
    assert.deepEqual(broken, [['200', 'captured'], ['300', 'captured'], ['400', 'path_broken']]);
    const sidebar = store.listUiStates().find((state) => state.declaredId === 'sidebar')!;
    assert.deepEqual(frames.filter((frame) => frame.stateId === sidebar.id && frame.kind === 'sweep').map((frame) => [frame.label, frame.status, frame.reason]),
      [['200', 'not_applicable', 'Hidden at 200 px'], ['300', 'captured', undefined], ['400', 'captured', undefined]]);
    // At a profile, hidden-but-not-declared stays broken (profiles can be declared not applicable; widths can't).
    const sidebarSharp = frames.find((frame) => frame.stateId === sidebar.id && frame.kind === 'profile')!;
    assert.deepEqual([sidebarSharp.status, sidebarSharp.imageDigest], ['path_broken', undefined]);
    assert.match(sidebarSharp.reason!, /found but hidden at Mobile; declare notApplicable/);
    assert.equal(summary.bytes, frames.filter((frame) => frame.imageDigest).reduce((total, frame) => total + store.readVisual(frame.imageDigest!).length, 0));
    assert.deepEqual(store.listCaptureRuns().map((run) => [run.captureMode, run.outcome]), [['milestone', 'completed']]);
  } finally {
    preview.server.close();
    cleanup();
  }
});

test('a milestone over the frame limit, or with the dev server down, saves nothing', async () => {
  const { root, store, cleanup } = project();
  const preview = await previewServer();
  try {
    const checkpoint = store.snapshot('baseline')!;
    const options = { name: 'Too big', verdict: 'explored' as const, previewUrl: preview.url, appId: 'ms-test', renderer: renderer([]) };
    await assert.rejects(captureMilestone(root, store, checkpoint, { ...options, maxFrames: 7 }),
      /This milestone would capture 8 frames \(2 screens × 4\); the limit is 7\. Declare fewer screens, or narrow milestone\.sweep/);
    await assert.rejects(captureMilestone(root, store, checkpoint, { ...options, name: ' ' }), /Invalid milestone/);
    await new Promise<void>((done) => preview.server.close(() => done()));
    await assert.rejects(captureMilestone(root, store, checkpoint, options), /Dev server not reachable/);
    assert.deepEqual(store.listMilestones(), []);
    assert.deepEqual(store.listCaptureRuns().map((run) => run.outcome).sort(), ['error', 'preview_unavailable'], 'a refused name never starts a run');
  } finally {
    preview.server.close();
    cleanup();
  }
});

test('rewindry milestone add renders the working copy live, refuses other iterations without consent, and lists milestones', async () => {
  const { root, store, cleanup } = project();
  const preview = await previewServer();
  try {
    const old = store.snapshot('baseline')!;
    writeFileSync(join(root, 'src', 'App.tsx'), 'app v2');
    const latest = store.snapshot('agent_turn', 'turn-2')!;
    writeFileSync(join(root, '.rewindry', 'config.json'), JSON.stringify({ preview: { url: preview.url, appId: 'ms-test' } }));
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), error: (line: string) => lines.push(`ERR ${line}`) };
    const services = { renderer: renderer([]) };

    for (const args of [['add', 'latest', '--verdict', 'approved'], ['add', 'latest', '--name', 'X', '--verdict', 'maybe'],
      ['add', 'latest', '--name', 'X', '--verdict', 'approved', '--note', 'n'.repeat(2001)]]) {
      assert.equal(await runMilestone(root, args, io, store, services), 1, args.join(' '));
    }
    assert.equal(await runMilestone(root, ['add', 'nope', '--name', 'X', '--verdict', 'approved'], io, store, services), 1);
    assert.equal(await runMilestone(root, ['frobnicate'], io, store, services), 2);

    // An older iteration would run its saved code: refused without the flag, and nothing is written.
    assert.equal(await runMilestone(root, ['add', old.id, '--name', 'First', '--verdict', 'explored'], io, store, services), 1);
    assert.match(lines.at(-1)!, /^ERR Iteration 1 is not the code in your working copy.*Re-run with --run-historical-source/);
    assert.deepEqual([store.listMilestones(), store.listCaptureRuns()], [[], []]);

    assert.equal(await runMilestone(root, ['add', 'latest', '--name', 'Checkout v2', '--verdict', 'approved'], io, store, services), 0);
    assert.match(lines.at(-3)!, /^Milestone "Checkout v2" \(approved\) pinned to iteration 2\.$/);
    assert.match(lines.at(-2)!, /^Frames: 6 captured, 1 not applicable, 1 unreachable, 0 failed, across 2 screens\.$/);
    assert.match(lines.at(-1)!, /^Stored \d+ bytes of lossless PNG\.$/);

    // With consent, an older iteration is replayed from its saved source and labelled as such.
    let replayed = '';
    const historical = async <T,>(_root: string, _store: WorkspaceStore, checkpoint: { id: string; digest: string },
      use: (preview: { previewUrl: string; identityPath: string; appId: string; sourceRoot: string; sourceDigest: () => string }) => Promise<T>) => {
      replayed = checkpoint.id;
      return use({ previewUrl: preview.url, identityPath: '/__rewindry/preview', appId: 'ms-test', sourceRoot: root, sourceDigest: () => checkpoint.digest });
    };
    assert.equal(await runMilestone(root, ['add', old.id, '--name', 'First', '--verdict', 'explored', '--run-historical-source'], io, store, { ...services, historical }), 0);
    assert.equal(replayed, old.id);
    assert.match(lines.at(-3)!, /pinned to iteration 1, replayed from saved source\.$/);
    const first = store.listMilestones().find((milestone) => milestone.name === 'First')!;
    assert.ok(store.listMilestoneFrames(first.id).every((frame) => frame.captureMode === 'replayed'));

    lines.length = 0;
    assert.equal(await runMilestone(root, ['list'], io, store), 0);
    assert.equal(lines.length, 2);
    assert.match(lines[0]!, /approved\s+Checkout v2 · iteration 2 · 6\/8 frames$/);
    assert.match(lines[1]!, /explored\s+First · iteration 1 · 6\/8 frames$/);
    assert.equal(latest.id, store.listMilestones()[0]!.checkpointId);
  } finally {
    preview.server.close();
    cleanup();
  }
});
