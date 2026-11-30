import type { CaptureRun, CaptureRunOutcome, WorkspaceStore } from './store.ts';

// Screen-history coverage: how many updates got a screen capture attempt and how each ended. Built only from
// live capture runs (backfill replays are not updates) so a gap in history always comes with a reason.

const DAY_MS = 24 * 60 * 60_000;

export type CoverageDay = {
  date: string; updates: number; completed: number; previewUnavailable: number; sourceMoved: number; error: number; running: number;
};
export type ScreenHistoryStatus = {
  lastFrameAt?: string;
  week: Omit<CoverageDay, 'date'>;
  // Outcomes of the newest live runs, newest first (at most 3).
  recentOutcomes: CaptureRunOutcome[];
  // Agent or grouped updates in the last 24 hours, and how many of them have any live capture run.
  updatesLast24h: number;
  updatesWithRunLast24h: number;
  // Learned screens the newest completed run left out after repeated path failures.
  retiredScreens: number;
};

const emptyCounts = (): Omit<CoverageDay, 'date'> => ({ updates: 0, completed: 0, previewUnavailable: 0, sourceMoved: 0, error: 0, running: 0 });

function count(target: Omit<CoverageDay, 'date'>, run: CaptureRun): void {
  target.updates++;
  if (run.outcome === 'completed') target.completed++;
  else if (run.outcome === 'preview_unavailable') target.previewUnavailable++;
  else if (run.outcome === 'source_moved') target.sourceMoved++;
  else if (run.outcome === 'error') target.error++;
  else target.running++;
}

// Local calendar date, matching what the user sees in their own clock.
export function localDate(at: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

function liveRuns(store: WorkspaceStore, since: Date): CaptureRun[] {
  return store.listCaptureRuns({ since: since.toISOString(), limit: 10_000 }).filter((run) => run.captureMode === 'live');
}

// One entry per local day, oldest first, ending today; days without runs are present with zero counts.
export function coverageDays(store: WorkspaceStore, days = 14, now = new Date()): { lastFrameAt?: string; days: CoverageDay[] } {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  const byDate = new Map<string, CoverageDay>();
  for (let index = 0; index < days; index++) {
    const day = new Date(start);
    day.setDate(start.getDate() + index);
    const date = localDate(day);
    byDate.set(date, { date, ...emptyCounts() });
  }
  for (const run of liveRuns(store, start)) {
    const entry = byDate.get(localDate(new Date(run.startedAt)));
    if (entry) count(entry, run);
  }
  const lastFrameAt = store.lastRenderedAt();
  return { ...(lastFrameAt ? { lastFrameAt } : {}), days: [...byDate.values()] };
}

export function screenHistoryStatus(store: WorkspaceStore, now = new Date()): ScreenHistoryStatus {
  const week = emptyCounts();
  for (const run of liveRuns(store, new Date(now.getTime() - 7 * DAY_MS))) count(week, run);
  const latest = store.listCaptureRuns({ limit: 50 }).filter((run) => run.captureMode === 'live');
  const dayAgo = new Date(now.getTime() - DAY_MS).toISOString();
  const recentUpdates = store.list().filter((checkpoint) => checkpoint.kind !== 'baseline' && checkpoint.createdAt >= dayAgo);
  const withRun = new Set(liveRuns(store, new Date(now.getTime() - DAY_MS)).map((run) => run.checkpointId));
  const lastFrameAt = store.lastRenderedAt();
  return {
    ...(lastFrameAt ? { lastFrameAt } : {}),
    week,
    recentOutcomes: latest.slice(0, 3).map((run) => run.outcome),
    updatesLast24h: recentUpdates.length,
    updatesWithRunLast24h: recentUpdates.filter((checkpoint) => withRun.has(checkpoint.id)).length,
    retiredScreens: latest.find((run) => run.outcome === 'completed')?.counts.retired ?? 0,
  };
}

function localMinute(iso: string): string {
  const at = new Date(iso);
  return `${localDate(at)} ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

const OUTCOME_WORDS: Record<CaptureRunOutcome, string> = {
  completed: 'captured', preview_unavailable: 'dev server down', source_moved: 'source moved', error: 'failed', running: 'running',
};

// The `status` line, plus `doctor` warnings when capture is failing or not wired up at all.
export function screenHistoryLines(status: ScreenHistoryStatus, doctor: boolean): string[] {
  const { week } = status;
  const extras = ([['previewUnavailable', 'dev server down'], ['sourceMoved', 'source moved'], ['error', 'failed'], ['running', 'running']] as const)
    .filter(([key]) => week[key] > 0).map(([key, words]) => `${week[key]} ${words}`);
  const lines = [`Screen history: last frame ${status.lastFrameAt ? localMinute(status.lastFrameAt) : 'none yet'} · last 7 days: ` +
    `${week.updates} update${week.updates === 1 ? '' : 's'}, ${week.completed} captured${extras.map((item) => `, ${item}`).join('')}`];
  if (status.retiredScreens > 0) {
    lines.push(`Screen history: ${status.retiredScreens} screen${status.retiredScreens === 1 ? '' : 's'} retired after repeated path failures; open ${status.retiredScreens === 1 ? 'it' : 'them'} in a browser to relearn`);
  }
  if (doctor) {
    if (status.recentOutcomes.length === 3 && status.recentOutcomes.every((outcome) => outcome !== 'completed')) {
      lines.push(`Warning: the last 3 screen captures did not complete (${status.recentOutcomes.map((outcome) => OUTCOME_WORDS[outcome]).join(', ')})`);
    }
    const missing = status.updatesLast24h - status.updatesWithRunLast24h;
    if (missing > 0) {
      lines.push(`Warning: ${missing} of ${status.updatesLast24h} update${status.updatesLast24h === 1 ? '' : 's'} in the last 24 hours had no screen capture attempt; screen history may not be wired up`);
    }
  }
  return lines;
}
