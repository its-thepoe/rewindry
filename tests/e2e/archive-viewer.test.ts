import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { exportArchive, verifyArchive } from '../../src/export.ts';
import { encodePng } from '../../src/png.ts';
import { WorkspaceStore } from '../../src/store.ts';

const picture = (rgb: [number, number, number]) => {
  const data = Buffer.alloc(40 * 30 * 4);
  for (let index = 0; index < 40 * 30; index++) data.set([...rgb, 255], index * 4);
  return encodePng({ width: 40, height: 30, data });
};

test('the exported archive opens offline from file:// with a filmstrip and a swipe, after the local history is gone', { timeout: 60_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'rewindry-archive-viewer-'));
  const root = join(base, 'project');
  const out = join(base, 'archive');
  mkdirSync(join(root, 'src'), { recursive: true });
  const store = new WorkspaceStore(root);
  store.initialize();
  const state = store.upsertUiState({ origin: 'configured', route: '/', path: [], componentSet: createHash('sha256').update('landing').digest('hex') });
  const colours: [number, number, number][] = [[220, 60, 60], [60, 160, 90], [40, 90, 220]];
  for (const [index, colour] of colours.entries()) {
    writeFileSync(join(root, 'src', 'app.ts'), `v${index}`);
    const checkpoint = store.snapshot(index === 0 ? 'baseline' : 'agent_turn', index === 0 ? undefined : `turn-${index}`)!;
    store.recordScreenFrame({ checkpointId: checkpoint.id, stateId: state.id, profileId: 'desktop', profileFingerprint: '0123456789abcdef',
      status: 'captured', captureMode: 'live', imageDigest: store.writeVisual(picture(colour)) });
  }
  exportArchive(root, store, out);
  // The durability drill: the project's own history is gone; only the archive remains.
  rmSync(root, { recursive: true, force: true });
  assert.deepEqual(verifyArchive(out).missing, []);

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(pathToFileURL(join(out, 'viewer', 'index.html')).href);
    const cards = page.locator('.filmstrip .card');
    await page.waitForFunction(() => document.querySelectorAll('.filmstrip .card').length === 3);
    assert.deepEqual(await cards.locator('span').allTextContents(), ['Iteration 1', 'Iteration 2', 'Iteration 3']);
    assert.equal(await page.getByLabel('Screen').inputValue(), state.id);
    // Images load from the archive's own blobs folder.
    const width = await page.locator('.stage img').evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth
      ? image.naturalWidth : new Promise<number>((done) => { image.onload = () => done(image.naturalWidth); }));
    assert.equal(width, 40);
    await cards.first().click({ modifiers: ['Shift'] });
    assert.equal(await page.locator('.stage .stack img').count(), 2, 'Shift-click picks a second version to swipe against');
    await page.getByLabel('Swipe position').fill('30');
    assert.equal(await page.locator('.stage .stack').evaluate((node) => (node as HTMLElement).style.getPropertyValue('--split')), '30%');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    rmSync(base, { recursive: true, force: true });
  }
});
