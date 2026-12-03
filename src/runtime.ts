import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { captureCheckpoint, type PageCapture, type PreviewRecord } from './capture.ts';
import { WorkspaceObserver } from './observer.ts';
import { WorkspaceStore, type Checkpoint } from './store.ts';
import { TurnManager, type AgentEvent, type Clock } from './turn-manager.ts';
import { captureUiHistory, PreviewUnavailableError, type FrameRenderer, type UiCaptureSummary } from './ui-capture.ts';
import { resolveLivePreview } from './preview-servers.ts';

const STALE_CAPTURE_RUN_MS = 10 * 60_000;
const SOURCE_MOVED = /source moved/i;
// After a mid-edit screenshot failure, wait for the same quiet window as grouped edits, then try again.
const UI_RETRY_LIMIT = 3;

const systemClock: Clock = {
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

type PreviewSettings = {
  url: string; appId: string; route?: string; targets?: unknown; profiles?: unknown; capturePage?: PageCapture;
  // Per-screen history runs for configured projects; an injected preview opts in by supplying a renderer.
  uiRenderer?: FrameRenderer; uiHistory?: boolean;
};

export class RewindryRuntime {
  readonly store: WorkspaceStore;
  readonly turns: TurnManager;
  readonly observer: WorkspaceObserver;
  readonly workspaceId: string;
  observedWrites = 0;
  readonly captureResults = new Map<string, PreviewRecord>();
  readonly uiCaptureResults = new Map<string, UiCaptureSummary | Error>();
  private readonly captureJobs = new Map<string, Promise<PreviewRecord>>();
  private uiQueue: Promise<void> = Promise.resolve();
  private readonly uiRetryTimers = new Map<string, unknown>();
  private readonly uiRetryAttempts = new Map<string, number>();
  // Set by close(): a capture still finishing must not schedule a retry against a store that is going away.
  private closed = false;
  private readonly root: string;
  private readonly previewOverride?: PreviewSettings;
  private readonly clock: Clock;
  private readonly manualQuietMs: number;

  constructor(root: string, options?: {
    clock?: Clock; manualQuietMs?: number; settleMs?: number; staleTurnMs?: number; rescanIntervalMs?: number;
    preview?: PreviewSettings;
  }) {
    const canonicalRoot = realpathSync(root);
    this.root = canonicalRoot;
    this.previewOverride = options?.preview;
    this.clock = options?.clock ?? systemClock;
    this.manualQuietMs = options?.manualQuietMs ?? 15_000;
    this.workspaceId = createHash('sha256').update(canonicalRoot).digest('hex');
    this.store = new WorkspaceStore(canonicalRoot);
    this.store.initialize();
    this.turns = new TurnManager(
      this.workspaceId,
      { snapshot: (kind, key, metadata) => {
        const checkpoint = this.store.snapshot(kind, key, metadata);
        if (checkpoint) this.queueCapture(checkpoint);
        return checkpoint;
      } },
      join(canonicalRoot, '.rewindry', 'journal', 'events.jsonl'),
      this.clock,
      this.manualQuietMs,
      options?.settleMs,
      options?.staleTurnMs,
    );
    this.observer = new WorkspaceObserver(canonicalRoot, () => {
      this.observedWrites++;
      this.turns.onWrite();
    }, { digest: () => this.store.currentDigest(), rescanIntervalMs: options?.rescanIntervalMs });
  }

  async start(): Promise<void> {
    // A run left 'running' by a stopped daemon would otherwise look in progress forever.
    this.store.interruptCaptureRuns(STALE_CAPTURE_RUN_MS);
    if (this.store.list().length === 0) this.store.snapshot('baseline');
    else if (this.store.list().at(-1)?.digest !== this.store.currentDigest()) this.turns.onWrite();
    await this.observer.start();
    // Catch up after a restart when the latest update failed for a transient reason (wrong port, mid-edit).
    const preview = this.currentPreview();
    const latest = this.store.list().at(-1);
    if (preview && latest && !this.hasCapturedScreens(latest.id)) {
      const lastRun = this.store.listCaptureRuns().filter((run) => run.checkpointId === latest.id).at(-1);
      if (lastRun && (lastRun.outcome === 'source_moved' || lastRun.outcome === 'preview_unavailable')) {
        void this.queueUiHistory(latest, preview);
      }
    }
  }

  ingest(event: AgentEvent): boolean {
    return this.turns.ingest(event);
  }

  queueCapture(checkpoint: Checkpoint, retrySourceOnly = false): Promise<PreviewRecord> | null {
    const preview = this.currentPreview();
    if (!preview) return null;
    const pending = this.captureJobs.get(checkpoint.id);
    if (pending) return pending;
    const job = (async () => {
      const live = await this.livePreview(preview);
      const record = await captureCheckpoint(this.root, this.store, checkpoint, {
        previewUrl: live.url,
        appId: live.appId,
        route: live.route,
        targets: live.targets,
        capturePage: live.capturePage,
        retrySourceOnly,
      });
      this.captureResults.set(checkpoint.id, record);
      return record;
    })().finally(() => {
      this.captureJobs.delete(checkpoint.id);
      // Screens start once the thumbnail job settles (never in parallel against one dev server), whatever its outcome:
      // a failed or skipped thumbnail must not skip screen history. The source-only retry already had its screen run.
      if (!retrySourceOnly && (preview.uiRenderer || preview.uiHistory)) void this.queueUiHistory(checkpoint, preview);
    });
    this.captureJobs.set(checkpoint.id, job);
    return job;
  }

  // One background browser at a time: per-screen captures for successive updates run in order.
  private queueUiHistory(checkpoint: Checkpoint, preview: PreviewSettings): Promise<void> {
    const run = this.uiQueue.then(async () => {
      // Pick any live registered preview (multiple Vites are fine); fall back to the queued settings.
      const live = await this.livePreview(preview);
      try {
        this.uiCaptureResults.set(checkpoint.id, await captureUiHistory(this.root, this.store, checkpoint, {
          previewUrl: live.url, appId: live.appId, route: live.route, profiles: live.profiles, renderer: live.uiRenderer,
        }));
        this.clearUiRetry(checkpoint.id);
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        this.uiCaptureResults.set(checkpoint.id, failure);
        console.warn(`Rewindry screen history capture failed: ${failure.message}`);
        if (SOURCE_MOVED.test(failure.message) || failure instanceof PreviewUnavailableError) {
          this.scheduleUiRetry(checkpoint, live);
        }
      }
    });
    this.uiQueue = run;
    return run;
  }

  // Config can point at a dead port while another Vite is up: probe config + every registered preview.
  private async livePreview(preferred: PreviewSettings): Promise<PreviewSettings> {
    if (this.previewOverride) return preferred;
    const resolved = await resolveLivePreview(this.root, preferred.appId);
    if (!resolved) return preferred;
    return { ...preferred, url: resolved.url, appId: resolved.appId };
  }

  private hasCapturedScreens(checkpointId: string): boolean {
    return this.store.listAllScreenFrames().some((frame) => frame.checkpointId === checkpointId && frame.status === 'captured');
  }

  private clearUiRetry(checkpointId: string): void {
    const timer = this.uiRetryTimers.get(checkpointId);
    if (timer !== undefined) this.clock.clearTimeout(timer);
    this.uiRetryTimers.delete(checkpointId);
    this.uiRetryAttempts.delete(checkpointId);
  }

  // If screenshots failed because you were still saving files, try again after the quiet window — no manual capture.
  private scheduleUiRetry(checkpoint: Checkpoint, preview: PreviewSettings): void {
    const attempts = this.uiRetryAttempts.get(checkpoint.id) ?? 0;
    if (this.closed || attempts >= UI_RETRY_LIMIT || this.hasCapturedScreens(checkpoint.id)) return;
    this.clearUiRetry(checkpoint.id);
    this.uiRetryAttempts.set(checkpoint.id, attempts + 1);
    this.uiRetryTimers.set(checkpoint.id, this.clock.setTimeout(() => {
      this.uiRetryTimers.delete(checkpoint.id);
      if (this.closed) return;
      try {
        // Tree moved on to a newer update: that update gets its own capture. Don't chase the old one.
        if (this.store.currentDigest() !== checkpoint.digest || this.hasCapturedScreens(checkpoint.id)) {
          this.uiRetryAttempts.delete(checkpoint.id);
          return;
        }
        const live = this.currentPreview() ?? preview;
        void this.queueUiHistory(checkpoint, live);
      } catch (error) {
        // A timer has no caller to report to; an unhandled throw here would take the daemon down.
        console.warn(`Rewindry screen history retry skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, this.manualQuietMs));
  }

  private currentPreview(): PreviewSettings | undefined {
    if (this.previewOverride) return this.previewOverride;
    const configPath = join(this.root, '.rewindry', 'config.json');
    if (!existsSync(configPath)) return undefined;
    try {
      const configured = JSON.parse(readFileSync(configPath, 'utf8')) as {
        preview?: { url?: unknown; appId?: unknown; route?: unknown; targets?: unknown; profiles?: unknown };
      };
      const preview = configured.preview;
      if (typeof preview?.url !== 'string' || typeof preview.appId !== 'string') return undefined;
      return {
        url: preview.url,
        appId: preview.appId,
        ...(typeof preview.route === 'string' ? { route: preview.route } : {}),
        ...(preview.targets !== undefined ? { targets: preview.targets } : {}),
        ...(preview.profiles !== undefined ? { profiles: preview.profiles } : {}),
        uiHistory: true,
      };
    } catch {
      return undefined;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const clearRetries = () => {
      for (const timer of this.uiRetryTimers.values()) this.clock.clearTimeout(timer);
      this.uiRetryTimers.clear();
    };
    clearRetries();
    await this.observer.close();
    this.turns.close();
    await Promise.allSettled(this.captureJobs.values());
    await this.uiQueue;
    // A capture that was still running may have failed after the first clear; nothing may outlive close().
    clearRetries();
  }

  // Resolves once every per-screen capture queued so far has finished.
  async uiHistoryIdle(): Promise<void> {
    await this.uiQueue;
  }
}
