import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { ViewerServer } from '../../src/api.ts';
import { captureMilestone } from '../../src/milestone.ts';
import { decodePng } from '../../src/png.ts';
import { captureUiHistory } from '../../src/ui-capture.ts';
import { startAttributionApp, written } from './attribution-app.ts';

const naturalWidth = (image: HTMLImageElement) => image.complete && image.naturalWidth
  ? image.naturalWidth : new Promise<number>((done) => { image.onload = () => done(image.naturalWidth); });

test('a milestone pins sharp frames and a 17-width sweep that the viewer shows as a contact sheet', { timeout: 300_000 }, async () => {
  const app = await startAttributionApp(join(resolve('examples/vite-react'), 'node_modules'), 'ui-milestone-e2e', '/');
  try {
    const options = { previewUrl: app.previewUrl, appId: app.appId, route: '/' };
    const first = app.store.snapshot('baseline')!;
    assert.equal((await captureUiHistory(app.root, app.store, first, options)).captured, 3);
    const summary = await captureMilestone(app.root, app.store, first, { ...options, name: 'Board v1', verdict: 'approved', note: 'First full board' });
    assert.deepEqual([summary.screens, summary.captured, summary.failed, summary.pathBroken], [1, 20, 0, 0]);
    const frames = app.store.listMilestoneFrames(summary.milestone.id);
    const sharp = frames.find((frame) => frame.kind === 'profile' && frame.label === 'mobile')!;
    assert.equal(decodePng(app.store.readVisual(sharp.imageDigest!)).width, 780, 'sharp mobile frame is 390 CSS px at 2×, lossless PNG');
    assert.deepEqual(frames.filter((frame) => frame.kind === 'sweep').map((frame) => frame.label), Array.from({ length: 17 }, (_, index) => String(320 + index * 100)));

    // A later, unpinned version, so "Milestones only" has something to filter out.
    const main = join(app.root, 'src', 'attribution', 'main.tsx');
    await written(app.previewUrl, () => writeFileSync(main, readFileSync(main, 'utf8').replace('<h1>Board</h1>', '<h1>Board two</h1>')));
    const second = app.store.snapshot('unattributed_group')!;
    assert.equal((await captureUiHistory(app.root, app.store, second, options)).captured, 3);

    const viewer = new ViewerServer(app.root, app.store);
    const browser = await chromium.launch({ headless: true });
    try {
      const unlock = await viewer.start();
      for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
        const page = await browser.newPage({ viewport });
        await page.goto(unlock);
        await page.goto(`${new URL(unlock).origin}/history`);
        await page.getByRole('button', { name: 'Screen', exact: true }).click();
        await page.getByLabel('Breakpoint').selectOption('mobile');
        const cards = page.locator('.filmstrip .frame');
        await page.waitForFunction(() => document.querySelectorAll('.filmstrip .frame').length === 2);
        // The pinned iteration carries a star and a worded verdict.
        const pinned = page.locator('.frame.is-milestone');
        assert.equal(await pinned.count(), 1);
        assert.equal((await pinned.locator('.milestone-line').textContent())?.trim(), 'Milestone: Board v1 Approved');
        await page.getByLabel('Milestones only').check();
        await page.waitForFunction(() => document.querySelectorAll('.filmstrip .frame').length === 1);
        assert.match(await cards.first().locator('span').textContent() ?? '', /^Iteration 1$/);
        assert.equal(await page.locator('#filmstrip-summary').textContent(), '2 versions · showing 1 milestone');

        await page.locator('#milestone-bar').waitFor();
        assert.match(await page.locator('#milestone-title').textContent() ?? '', /Milestone: Board v1 Approved\s*First full board/);
        await page.getByRole('button', { name: 'Sharp (2×)' }).click();
        assert.equal(await page.locator('.stage-items img').evaluate(naturalWidth), 780);

        await page.getByRole('button', { name: 'Width sweep' }).click();
        const sheet = page.locator('.contact-sheet .sweep-cell');
        await page.waitForFunction(() => document.querySelectorAll('.contact-sheet .sweep-cell').length === 17);
        const labels = await sheet.locator('span').allTextContents();
        assert.deepEqual([labels[0], labels[7], labels.at(-1)], ['320 px', '1020 px', '1920 px']);
        const shots = process.env.REWINDRY_E2E_SCREENSHOTS;
        if (shots) await page.screenshot({ path: join(shots, `milestone-sweep-${viewport.width}.png`), fullPage: true });
        // Keyboard: each width is a button; Enter opens it full size, and "All widths" goes back.
        await sheet.nth(7).focus();
        await page.keyboard.press('Enter');
        await page.getByRole('button', { name: '← All widths' }).waitFor();
        assert.equal(await page.locator('.stage-items img').evaluate(naturalWidth), 1020);
        assert.equal(await page.locator('.stage-items figcaption strong').textContent(), '1020 px');
        await page.getByRole('button', { name: '← All widths' }).click();
        await page.waitForFunction(() => document.querySelectorAll('.contact-sheet .sweep-cell').length === 17);

        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert.equal(overflow, 0, `no horizontal page scroll at ${viewport.width}px`);
        await page.close();
      }
    } finally {
      await browser.close();
      await viewer.close();
    }
  } finally {
    await app.close();
  }
});
