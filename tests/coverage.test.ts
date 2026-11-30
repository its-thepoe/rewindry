import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { coverageDays, localDate, screenHistoryLines, screenHistoryStatus } from '../src/coverage.ts';
import { WorkspaceStore, type CaptureRunMode, type CaptureRunOutcome } from '../src/store.ts';

const HOUR = 60 * 60_000;

function seeded(): { root: string; store: WorkspaceStore; checkpoints: string[]; run: (hoursAgo: number, outcome: CaptureRunOutcome, mode?: CaptureRunMode, checkpoint?: string, retired?: number) => void; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-coverage-'));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'app.ts'), 'baseline');
  const store = new WorkspaceStore(root);
  store.initialize();
  const checkpoints = [store.snapshot('baseline')!.id];
  for (const label of ['one', 'two']) {
    writeFileSync(join(root, 'src', 'app.ts'), label);
    checkpoints.push(store.snapshot('agent_turn', label)!.id);
  }
  const run = (hoursAgo: number, outcome: CaptureRunOutcome, mode: CaptureRunMode = 'live', checkpoint = checkpoints[1]!, retired = 0) => {
    const id = store.beginCaptureRun(checkpoint, mode);
    if (outcome !== 'running') store.finishCaptureRun(id, outcome, outcome === 'completed' ? { captured: 1, retired } : {});
    const db = new DatabaseSync(join(root, '.rewindry', 'index.sqlite'));
    try { db.prepare('UPDATE capture_runs SET started_at = ? WHERE id = ?').run(new Date(Date.now() - hoursAgo * HOUR).toISOString(), id); } finally { db.close(); }
  };
  return { root, store, checkpoints, run, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('status summarises the last 7 days of live screen captures and doctor warns about repeated failures', () => {
  const { store, checkpoints, run, cleanup } = seeded();
  try {
    let lines = screenHistoryLines(screenHistoryStatus(store), true);
    assert.equal(lines[0], 'Screen history: last frame none yet · last 7 days: 0 updates, 0 captured');
    assert.deepEqual(lines.slice(1), ['Warning: 2 of 2 updates in the last 24 hours had no screen capture attempt; screen history may not be wired up']);

    run(30, 'completed', 'live', checkpoints[1], 2);
    run(200, 'completed');                  // older than a week: not counted
    run(5, 'completed', 'replayed');        // a backfill replay is not an update
    run(3, 'preview_unavailable', 'live', checkpoints[2]);
    run(2, 'error', 'live', checkpoints[2]);
    run(1, 'source_moved', 'live', checkpoints[2]);
    const status = screenHistoryStatus(store);
    assert.deepEqual(status.week, { updates: 4, completed: 1, previewUnavailable: 1, sourceMoved: 1, error: 1, running: 0 });
    assert.deepEqual(status.recentOutcomes, ['source_moved', 'error', 'preview_unavailable']);
    assert.deepEqual([status.updatesLast24h, status.updatesWithRunLast24h, status.retiredScreens], [2, 1, 2]);

    lines = screenHistoryLines(status, false);
    assert.deepEqual(lines, [
      'Screen history: last frame none yet · last 7 days: 4 updates, 1 captured, 1 dev server down, 1 source moved, 1 failed',
      'Screen history: 2 screens retired after repeated path failures; open them in a browser to relearn',
    ]);
    assert.deepEqual(screenHistoryLines(status, true).slice(2), [
      'Warning: the last 3 screen captures did not complete (source moved, failed, dev server down)',
      'Warning: 1 of 2 updates in the last 24 hours had no screen capture attempt; screen history may not be wired up',
    ]);

    // One completed capture among the last three clears the failure warning.
    run(0, 'completed', 'live', checkpoints[1]);
    assert.equal(screenHistoryLines(screenHistoryStatus(store), true).some((line) => line.includes('did not complete')), false);
  } finally { cleanup(); }
});

test('the last frame time is shown in local time', () => {
  const { store, checkpoints, cleanup } = seeded();
  try {
    const state = store.upsertUiState({ origin: 'configured', route: '/', path: [], componentSet: '0'.repeat(64) });
    store.recordScreenFrame({ checkpointId: checkpoints[1]!, stateId: state.id, profileId: 'mobile', profileFingerprint: 'v3:mobile', status: 'captured',
      captureMode: 'live', imageDigest: store.writeVisual(Buffer.from('frame')) });
    const at = new Date(store.lastRenderedAt()!);
    const minute = `${localDate(at)} ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
    assert.equal(screenHistoryLines(screenHistoryStatus(store), false)[0], `Screen history: last frame ${minute} · last 7 days: 0 updates, 0 captured`);
  } finally { cleanup(); }
});

test('coverage lists every one of the last 14 local days, oldest first, with live outcomes only', () => {
  const { store, run, cleanup } = seeded();
  try {
    const now = new Date();
    run(0, 'completed');
    run(0, 'preview_unavailable');
    run(0, 'running');
    run(0, 'completed', 'replayed');
    run(24 * 20, 'completed');
    const { lastFrameAt, days } = coverageDays(store, 14, now);
    assert.equal(lastFrameAt, undefined);
    assert.equal(days.length, 14);
    assert.equal(days.at(-1)!.date, localDate(now));
    assert.ok(days.every((day, index) => index === 0 || day.date > days[index - 1]!.date));
    assert.deepEqual(days.at(-1), { date: localDate(now), updates: 3, completed: 1, previewUnavailable: 1, sourceMoved: 0, error: 0, running: 1 });
    assert.equal(days.slice(0, -1).reduce((total, day) => total + day.updates, 0), 0);
  } finally { cleanup(); }
});
