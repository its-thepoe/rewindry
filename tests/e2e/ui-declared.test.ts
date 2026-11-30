import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { captureUiHistory } from '../../src/ui-capture.ts';
import { startAttributionApp, written } from './attribution-app.ts';
import { assertColor, decodeVisual, pixel } from './images.ts';

test('a declared element on a page without React gets its own component lane, and every breakpoint gap says why', { timeout: 180_000 }, async () => {
  const app = await startAttributionApp(join(resolve('examples/vite-react'), 'node_modules'), 'ui-declared-e2e', '/');
  try {
    // Saved with the checkpoint, so it is written (and seen by the dev server) before the snapshot.
    await written(app.previewUrl, () => writeFileSync(join(app.root, 'rewindry.capture.json'), JSON.stringify({
      schemaVersion: 1,
      screens: [
        { id: 'filters', route: '/plain.html', selector: "[data-archive='filters']", notApplicable: ['mobile'] },
        { id: 'gone', route: '/plain.html', selector: '[data-missing]', notApplicable: ['mobile', 'tablet'] },
      ],
    })));
    const checkpoint = app.store.snapshot('baseline')!;
    const summary = await captureUiHistory(app.root, app.store, checkpoint, { previewUrl: app.previewUrl, appId: app.appId, route: '/' });
    const filters = app.store.listUiStates().find((state) => state.declaredId === 'filters')!;
    const gone = app.store.listUiStates().find((state) => state.declaredId === 'gone')!;
    const outcome = (stateId: string) => Object.fromEntries(app.store.listScreenFrames(stateId).map((frame) => [frame.profileId, [frame.status, frame.reasonCode, frame.reason]]));

    assert.deepEqual(outcome(filters.id), {
      mobile: ['not_applicable', 'declared_not_applicable', 'Declared not applicable at Mobile'],
      // Hidden where it was not declared not applicable: broken, with a hint for the intended case.
      tablet: ['path_broken', 'selector_missing', "Selector [data-archive='filters'] found but hidden at Tablet; declare notApplicable if this is intended"],
      desktop: ['captured', undefined, undefined],
    });
    assert.deepEqual(outcome(gone.id), {
      mobile: ['not_applicable', 'declared_not_applicable', 'Declared not applicable at Mobile'],
      tablet: ['not_applicable', 'declared_not_applicable', 'Declared not applicable at Tablet'],
      desktop: ['path_broken', 'selector_missing', 'Selector [data-missing] not found'],
    });
    assert.deepEqual([summary.notApplicable, summary.pathBroken], [3, 2], JSON.stringify(summary));

    // The desktop frame is the whole viewport; the declared element is cropped as `declared:filters`.
    const [frame] = app.store.listScreenFrames(filters.id, 'desktop');
    assert.equal((await decodeVisual(app.store.readVisual(frame!.imageDigest!))).width, 1440);
    const [crop] = app.store.listComponentVersions('declared:filters#filters', 'desktop');
    assert.ok(crop, 'the declared element has a component lane without React');
    assert.deepEqual([crop.box.width, crop.box.height], [300, 200]);
    const image = await decodeVisual(app.store.readVisual(crop.cropDigest));
    assert.deepEqual([image.width, image.height], [300, 200]);
    for (const [x, y] of [[3, 3], [296, 196], [150, 100]]) assertColor(pixel(image, x!, y!), [0x2e, 0x7d, 0x32], `crop ${x},${y}`);
  } finally {
    await app.close();
  }
});
