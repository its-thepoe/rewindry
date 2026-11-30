import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { assertColor, decodeVisual, pixel } from './images.ts';
import { captureUiHistory } from '../../src/ui-capture.ts';
import { startAttributionApp } from './attribution-app.ts';

const ROUTE = '/?long=1&ready=800';
const FOOTER = 'src/attribution/Footer.tsx#Footer';

// Writes go through the dev server's watcher; capturing before it reports them would see the source move mid-run.
async function written(previewUrl: string, write: () => void): Promise<void> {
  const generation = async () => (await (await fetch(new URL('/__rewindry/preview', previewUrl))).json() as { generation: number }).generation;
  const before = await generation();
  write();
  const deadline = Date.now() + 5_000;
  while (await generation() === before && Date.now() < deadline) await new Promise((done) => setTimeout(done, 100));
  await new Promise((done) => setTimeout(done, 300));
}

test('viewport frames wait for readiness, freeze the clock, mask secrets and still crop components far below the fold', { timeout: 180_000 }, async () => {
  const app = await startAttributionApp(join(resolve('examples/vite-react'), 'node_modules'), 'ui-viewport-e2e', ROUTE);
  try {
    const settings = (readiness: Record<string, unknown>) => written(app.previewUrl, () => writeFileSync(join(app.root, 'rewindry.capture.json'), JSON.stringify({
      schemaVersion: 1,
      profiles: [{ id: 'mobile', width: 390, height: 844, isMobile: true, hasTouch: true }],
      readiness, noise: { freezeTime: '2026-01-01T09:00:00Z', mask: ['[data-secret]'] },
    })));
    const options = { previewUrl: app.previewUrl, appId: app.appId, route: ROUTE };
    await settings({ selector: '[data-app-ready]', timeoutMs: 5000 });
    const first = app.store.snapshot('baseline')!;
    const summary = await captureUiHistory(app.root, app.store, first, options);
    assert.deepEqual([summary.captured, summary.failed], [1, 0], JSON.stringify(summary));
    const [landing] = app.store.listUiStates();
    const [frame] = app.store.listScreenFrames(landing!.id, 'mobile');
    const image = await decodeVisual(app.store.readVisual(frame!.imageDigest!));
    assert.equal(image.format, 'webp', 'routine frames are stored as WebP');
    // One viewport, not the 1600 px document.
    assert.deepEqual([image.width, image.height], [390, 844]);
    assert.equal(frame!.render?.area, 'viewport');
    // Readiness: the grey loading cover (gone at 800 ms) is not in the frame.
    assert.ok(Math.abs(pixel(image, 380, 600)[0]! - 0x80) > 40, `the loading cover is gone: ${pixel(image, 380, 600)}`);
    // Mask: the secret box at (20, 300) is painted magenta.
    assertColor(pixel(image, 70, 320), [0xff, 0x00, 0xff], 'masked secret');

    // The footer sits 1540 px down, below the frame, yet its crop is whole and is the footer itself.
    const [footer] = app.store.listComponentVersions(FOOTER, 'mobile');
    assert.ok(footer, 'the footer below the fold has a crop');
    assert.ok(footer.box.y >= 1500, JSON.stringify(footer.box));
    const crop = await decodeVisual(app.store.readVisual(footer.cropDigest));
    assert.ok(Math.abs(crop.width - footer.box.width) <= 1 && Math.abs(crop.height - footer.box.height) <= 1, `${crop.width}×${crop.height} for ${JSON.stringify(footer.box)}`);
    // Points clear of the "Footer" label in the top-left, whose edges lossy WebP softens.
    for (const [x, y] of [[crop.width - 3, 2], [crop.width - 3, crop.height - 3], [Math.floor(crop.width / 2) + 20, crop.height - 6], [3, crop.height - 3]]) {
      assertColor(pixel(crop, x!, y!), [0x1e, 0x88, 0xe5], `footer crop pixel ${x},${y}`);
    }

    // The clock text is the frozen time, so a later update with no visual change is unchanged.
    await written(app.previewUrl, () => writeFileSync(join(app.root, 'src', 'attribution', 'notes.txt'), 'unrelated'));
    const second = app.store.snapshot('unattributed_group')!;
    await captureUiHistory(app.root, app.store, second, options);
    const frames = app.store.listScreenFrames(landing!.id, 'mobile');
    assert.deepEqual(frames.map((item) => [item.status, item.unchangedFrom]), [['captured', undefined], ['unchanged', first.id]]);

    // A readiness marker that never appears fails the frame with a timeout instead of capturing a half-ready page.
    await settings({ selector: '[data-never-ready]', timeoutMs: 1000 });
    const third = app.store.snapshot('unattributed_group')!;
    const timedOut = await captureUiHistory(app.root, app.store, third, options);
    assert.deepEqual([timedOut.captured, timedOut.failed], [0, 1]);
    const failed = app.store.listScreenFrames(landing!.id, 'mobile').at(-1)!;
    assert.deepEqual([failed.checkpointId, failed.status, failed.reasonCode, failed.reason], [third.id, 'failed', 'timeout', 'Readiness marker [data-never-ready] did not appear']);
  } finally {
    await app.close();
  }
});
