import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { chromium } from 'playwright';
import { ViewerServer } from '../../src/api.ts';
import { encodePng } from '../../src/png.ts';
import { WorkspaceStore, type RenderInfo } from '../../src/store.ts';

const DAY = 24 * 60 * 60_000;
const LANE = 'aaaaaaaaaaaaaaaa';

function picture(color: [number, number, number], square?: [number, number, number]): Buffer {
  const width = 40;
  const height = 30;
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const inSquare = square && x >= 10 && x < 20 && y >= 10 && y < 20;
    data.set([...(inSquare ? square! : color), 255], (y * width + x) * 4);
  }
  return encodePng({ width, height, data });
}

// Six iterations spread over ten days, one screen at desktop (and once at mobile): an old-settings lane, a lane
// change, a renderer upgrade inside the new lane, a broken update, a declared mobile gap, and capture runs.
function seed(root: string): { store: WorkspaceStore; ids: string[]; stateId: string } {
  mkdirSync(join(root, 'src'));
  const store = new WorkspaceStore(root);
  store.initialize();
  const ids: string[] = [];
  for (let index = 1; index <= 6; index++) {
    writeFileSync(join(root, 'src', 'app.ts'), `v${index}`);
    ids.push(store.snapshot(index === 1 ? 'baseline' : 'agent_turn', index === 1 ? undefined : `turn-${index}`)!.id);
  }
  const ago = [9, 6, 4, 2, 1, 0].map((days) => new Date(Date.now() - days * DAY - 60_000).toISOString());
  const db = new DatabaseSync(join(root, '.rewindry', 'index.sqlite'));
  try {
    ids.forEach((id, index) => {
      db.prepare('UPDATE checkpoints SET created_at = ? WHERE id = ?').run(ago[index]!, id);
      const path = join(root, '.rewindry', 'manifests', `${id}.json`);
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), createdAt: ago[index] }));
    });
  } finally { db.close(); }

  const stateId = store.upsertUiState({ origin: 'configured', route: '/', path: [], componentSet: createHash('sha256').update('landing').digest('hex') }).id;
  const render = (browser: string): RenderInfo => ({ width: 1440, height: 900, dpr: 1, isMobile: false, hasTouch: false, area: 'viewport', browser, platform: 'darwin-arm64' });
  const frame = (index: number, profileId: string, lane: string, image?: Buffer, extra: Record<string, unknown> = {}) => store.recordScreenFrame({
    checkpointId: ids[index - 1]!, stateId, profileId, profileFingerprint: lane, captureMode: 'live',
    ...(image ? { status: 'captured', imageDigest: store.writeVisual(image) } : {}), ...extra,
  } as Parameters<WorkspaceStore['recordScreenFrame']>[0]);
  frame(1, 'desktop', 'v3:desktop', picture([220, 60, 60]));
  frame(1, 'mobile', 'v3:mobile', picture([60, 60, 220]));
  frame(2, 'desktop', 'v3:desktop', picture([60, 180, 90]));
  frame(3, 'desktop', LANE, picture([40, 90, 220]), { render: render('chromium 155.0.1') });
  frame(4, 'desktop', LANE, picture([250, 210, 60]), { render: render('chromium 156.0.8078.4') });
  frame(5, 'desktop', LANE, undefined, { status: 'path_broken', reasonCode: 'click_path_failed', reason: 'Step 1 of 1: no recorded locator matched', render: render('chromium 156.0.8078.4') });
  frame(5, 'mobile', LANE.replace(/a/g, 'b'), undefined, { status: 'not_applicable', reasonCode: 'declared_not_applicable', reason: 'Declared not applicable at Mobile' });
  frame(6, 'desktop', LANE, picture([250, 210, 60], [20, 20, 20]), { render: render('chromium 156.0.8078.4') });

  const retiring = store.beginCaptureRun(ids[5]!, 'live');
  store.finishCaptureRun(retiring, 'completed', { captured: 1, retired: 1 });
  const down = store.beginCaptureRun(ids[5]!, 'live');
  store.finishCaptureRun(down, 'preview_unavailable', {}, 'Dev server not reachable at http://127.0.0.1:5173');
  return { store, ids, stateId };
}

test('the history viewer groups versions by day, marks lane changes and gaps, shows coverage, and compares in four ways', { timeout: 180_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-history-viewer-'));
  const { store } = seed(root);
  const viewer = new ViewerServer(root, store);
  const browser = await chromium.launch({ headless: true });
  try {
    const unlock = await viewer.start();
    const base = new URL(unlock).origin;
    for (const { viewport, reducedMotion } of [
      { viewport: { width: 1280, height: 900 }, reducedMotion: 'no-preference' as const },
      { viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' as const },
    ]) {
      const page = await browser.newPage({ viewport, reducedMotion });
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(unlock);
      await page.goto(`${base}/history`);
      await page.getByLabel('Breakpoint').selectOption('desktop');
      const cards = page.locator('.filmstrip .frame');
      await page.waitForFunction(() => document.querySelectorAll('.filmstrip .frame').length === 5);
      assert.deepEqual(await cards.locator('span').allTextContents(), ['Iteration 1', 'Iteration 2', 'Iteration 3', 'Iteration 4', 'Iteration 6']);
      assert.match(await page.locator('#filmstrip-summary').textContent() ?? '', /5 versions · 1 could not be reached/);

      // Gaps in capture are said plainly above the stage.
      assert.equal(await page.locator('#run-note').textContent(), 'The latest update wasn’t captured: the dev server wasn’t running.');
      assert.equal(await page.locator('#retired-note').textContent(),
        '1 screen is no longer replayed because its click path kept failing. Open it in a browser to relearn it.');
      // Coverage: fourteen labelled day cells and one line, shown because an update was not captured.
      const cells = page.locator('.coverage-cell');
      assert.equal(await cells.count(), 14);
      assert.match(await cells.last().getAttribute('aria-label') ?? '', /: 2 updates, 1 captured, 1 dev server down$/);
      assert.equal(await page.locator('#coverage-text').textContent(), 'Dev server was down for 1 update this week');

      // Day groups, newest labelled Today; more than three days, so "Jump to date" is offered.
      const days = await page.locator('.day-label').allTextContents();
      assert.equal(days.length, 5, 'iteration 5 (yesterday) is a gap, hidden until gaps are shown');
      assert.equal(days.at(-1), 'Today');
      assert.ok(!days.includes('Yesterday'));
      await page.getByLabel('Jump to date').waitFor();
      const option = page.getByLabel('Jump to date').locator('option').nth(2);
      await page.getByLabel('Jump to date').selectOption(await option.getAttribute('value') ?? '');
      assert.equal(await cards.nth(1).getAttribute('aria-pressed'), 'true', 'jumping selects that day’s first version');

      // One divider where the capture settings changed; a dot where the renderer was upgraded inside a lane.
      assert.deepEqual(await page.locator('.lane-divider').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label'))),
        ['Capture settings changed: Earlier settings → 1440×900']);
      assert.deepEqual(await page.locator('.browser-dot').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('title'))),
        ['Rendered with Chromium 156 (was 155)']);

      // Show gaps: a broken update is a red-edged tile with its reason; gaps cannot be compared.
      await page.getByLabel('Show gaps').check();
      const broken = page.locator('.gap-tile[data-status="path_broken"]');
      await broken.waitFor();
      assert.match(await broken.textContent() ?? '', /Click path failed.*Step 1 of 1: no recorded locator matched/);
      assert.equal(await broken.evaluate((node) => getComputedStyle(node).borderLeftWidth), '3px');
      assert.equal(await page.locator('.gap-tile + .compare-toggle').first().isDisabled(), true);
      assert.deepEqual((await page.locator('.day-label').allTextContents()).slice(-2), ['Yesterday', 'Today'], 'the gap brings its own day');
      await page.getByLabel('Breakpoint').selectOption('mobile');
      const intended = page.locator('.gap-tile[data-status="not_applicable"]');
      await intended.waitFor();
      assert.match(await intended.textContent() ?? '', /Not shown at Mobile.*Declared in rewindry.capture.json/);
      assert.match(await intended.evaluate((node) => getComputedStyle(node).backgroundImage), /repeating-linear-gradient/);
      assert.equal(await intended.evaluate((node) => getComputedStyle(node).borderLeftWidth), '1px', 'an intended gap has no red edge');
      await page.getByLabel('Show gaps').uncheck();
      await page.getByLabel('Breakpoint').selectOption('desktop');
      await page.waitForFunction(() => document.querySelectorAll('.filmstrip .frame').length === 5);

      // Two versions in one lane: four compare modes.
      // The newest version (iteration 6) is already selected; adding iteration 4 makes a pair.
      assert.equal(await cards.last().getAttribute('aria-pressed'), 'true');
      await page.getByRole('button', { name: 'Compare iteration 4, Desktop' }).click();
      const modes = page.locator('#compare-modes .segment:not([hidden])');
      await page.locator('#compare-bar').waitFor();
      assert.deepEqual(await modes.allTextContents(), ['Side by side', 'Swipe', 'Onion skin', 'Difference']);
      assert.equal(await page.locator('.stage-items figure').count(), 2);
      assert.equal(await page.locator('#compare-note').isHidden(), true);

      await page.getByRole('button', { name: 'Swipe' }).click();
      const swipe = page.getByLabel('Swipe position');
      await swipe.focus();
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.locator('.compare-stack').evaluate((node) => (node as HTMLElement).style.getPropertyValue('--split')), '51%');
      await page.keyboard.press('Shift+ArrowRight');
      assert.equal(await page.locator('.compare-stack').evaluate((node) => (node as HTMLElement).style.getPropertyValue('--split')), '61%');
      assert.equal(await swipe.getAttribute('aria-valuetext'), '61% older version');
      assert.deepEqual(await page.locator('.stack-label').allTextContents(), ['Iteration 4', 'Iteration 6']);
      const shots = process.env.REWINDRY_E2E_SCREENSHOTS;
      if (shots) await page.screenshot({ path: join(shots, `history-swipe-${viewport.width}.png`), fullPage: true });

      await page.getByRole('button', { name: 'Onion skin' }).click();
      const mix = page.getByLabel('Onion skin mix');
      await mix.focus();
      await page.keyboard.press('Shift+ArrowLeft');
      assert.equal(await page.locator('.compare-stack').evaluate((node) => (node as HTMLElement).style.getPropertyValue('--mix')), '0.4');

      await page.getByRole('button', { name: 'Difference' }).click();
      const status = page.locator('.diff-status');
      await page.waitForFunction(() => /of pixels changed/.test(document.querySelector('.diff-status')?.textContent ?? ''));
      // The 10×10 square on a 40×30 picture: 100 of 1200 pixels.
      assert.equal(await status.textContent(), '8.3% of pixels changed');
      if (shots) await page.screenshot({ path: join(shots, `history-diff-${viewport.width}.png`), fullPage: true });
      // Identical pictures, through the same pure function the stage uses.
      assert.deepEqual(await page.evaluate(() => {
        const same = new ImageData(new Uint8ClampedArray(4 * 6).fill(200), 3, 2);
        const result = (globalThis as unknown as { rewindryHistory: { diffImageData: (a: ImageData, b: ImageData) => { ratio: number }; formatShare: (ratio: number) => string } })
          .rewindryHistory;
        const ratio = result.diffImageData(same, same).ratio;
        return [ratio, `${result.formatShare(ratio)} of pixels changed`];
      }), [0, '0% of pixels changed']);

      // Versions from different lanes: side by side only, and the note says why.
      await page.locator('.frame', { hasText: 'Iteration 2' }).click();
      await page.getByRole('button', { name: 'Compare iteration 6, Desktop' }).click();
      await page.locator('#compare-note').waitFor();
      assert.equal(await page.locator('#compare-modes').isHidden(), true, 'no one-option control');
      assert.equal(await page.locator('#compare-note').textContent(), 'Different capture settings: shown side by side only');
      assert.equal(await page.locator('.stage-items figure').count(), 2);
      if (shots) {
        await page.screenshot({ path: join(shots, `history-lanes-${viewport.width}.png`), fullPage: true });
        // The filmstrip itself, scrolled into view (its cards skip rendering while far off screen).
        await page.locator('.filmstrip-region').screenshot({ path: join(shots, `history-filmstrip-${viewport.width}.png`) });
      }

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.equal(overflow, 0, `no horizontal page scroll at ${viewport.width}px`);
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
    await viewer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('an empty history explains how the first versions arrive', { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-history-empty-'));
  const store = new WorkspaceStore(root);
  store.initialize();
  const viewer = new ViewerServer(root, store);
  const browser = await chromium.launch({ headless: true });
  try {
    const unlock = await viewer.start();
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(unlock);
    await page.goto(`${new URL(unlock).origin}/history`);
    await page.locator('#stage-empty').waitFor();
    assert.equal(await page.locator('#stage-empty p').textContent(),
      'No screens yet. Make a change with your agent while the dev server runs, and the first versions appear here.');
    assert.equal(await page.locator('#compare-bar').isHidden(), true);
    assert.equal(await page.locator('#coverage').isHidden(), true);
  } finally {
    await browser.close();
    await viewer.close();
    rmSync(root, { recursive: true, force: true });
  }
});
