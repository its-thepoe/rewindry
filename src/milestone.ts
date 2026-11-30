import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { withHistoricalPreview, type HistoricalPreview } from './backfill.ts';
import { identity, localPreview, previewUsage } from './capture.ts';
import { parseCaptureConfig, resolveCaptureSettings, type CaptureConfig, type CaptureProfile } from './capture-config.ts';
import {
  checkMilestoneInput, MILESTONE_VERDICTS, type Checkpoint, type Milestone, type MilestoneFrameInput, type MilestoneVerdict,
  type RenderInfo, type WorkspaceStore,
} from './store.ts';
import {
  createFrameRenderer, declaredNotApplicable, MAX_VISUAL_BYTES, PreviewUnavailableError, renderOptionsFor, sameOrigin,
  type FrameRenderer, type RenderResult,
} from './ui-capture.ts';
import { LANDING_SET, replayStart } from './ui-states.ts';

// A milestone pins one iteration as showcase evidence: every screen at each profile at the milestone DPR (2 by
// default), plus a width sweep at DPR 1 that catches layouts breaking between breakpoints. All frames are lossless
// PNG. It writes only to .rewindry/ (store rows and images), never to source: review stays read-only.

export const MAX_MILESTONE_FRAMES = 400;

export type MilestoneCaptureOptions = {
  name: string; verdict: MilestoneVerdict; note?: string;
  previewUrl: string; appId: string; route?: string; profiles?: unknown; renderer?: FrameRenderer; maxFrames?: number;
  // Set for a historical checkpoint replayed from its saved source (see withHistoricalPreview).
  identityPath?: string; sourceDigest?: () => string; captureMode?: 'live' | 'replayed'; sourceRoot?: string;
};
export type MilestoneSummary = {
  milestone: Milestone; screens: number; captured: number; pathBroken: number; failed: number; notApplicable: number; bytes: number;
};

export function sweepWidths(sweep: CaptureConfig['milestone']['sweep']): number[] {
  const widths: number[] = [];
  for (let width = sweep.from; width <= sweep.to; width += sweep.step) widths.push(width);
  return widths;
}

const DEFAULT_MILESTONE = parseCaptureConfig({ schemaVersion: 1 }).milestone;

type Planned = Omit<MilestoneFrameInput, 'milestoneId' | 'imageDigest'> & { png?: Buffer };

export async function captureMilestone(root: string, store: WorkspaceStore, checkpoint: Checkpoint, options: MilestoneCaptureOptions): Promise<MilestoneSummary> {
  // A bad name or verdict is refused before anything runs or is recorded.
  const input = checkMilestoneInput({ checkpointId: checkpoint.id, name: options.name, note: options.note, verdict: options.verdict });
  const captureMode = options.captureMode ?? 'live';
  const runId = store.beginCaptureRun(checkpoint.id, 'milestone');
  try {
    const summary = await renderMilestone(root, store, checkpoint, options, input, captureMode);
    store.finishCaptureRun(runId, 'completed', {
      captured: summary.captured, broken: summary.pathBroken, failed: summary.failed, notApplicable: summary.notApplicable,
    });
    return summary;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const outcome = error instanceof PreviewUnavailableError ? 'preview_unavailable' : /^Source moved/.test(reason) ? 'source_moved' : 'error';
    try { store.finishCaptureRun(runId, outcome, {}, reason); } catch { /* the original error is more useful */ }
    throw error;
  }
}

async function renderMilestone(root: string, store: WorkspaceStore, checkpoint: Checkpoint, options: MilestoneCaptureOptions,
  input: { name: string; note?: string }, captureMode: 'live' | 'replayed'): Promise<MilestoneSummary> {
  const base = localPreview(options.previewUrl);
  const settings = resolveCaptureSettings(root, options.profiles);
  const config = settings.config;
  const milestone = config?.milestone ?? DEFAULT_MILESTONE;
  const route = options.route ?? '/';
  if (!route.startsWith('/')) throw new Error('Preview route must start with /');

  // The landing page, every declared screen, and learned screens that have a captured frame at this iteration.
  if (!store.listUiStates().some((state) => state.route === route && state.componentSet === LANDING_SET)) {
    store.upsertUiState({ origin: 'configured', route, path: [], componentSet: LANDING_SET });
  }
  const declared = new Map((config?.screens ?? []).map((screen) => [store.upsertDeclaredScreen(screen.id, screen.route).id, screen]));
  const states = store.listUiStates().filter((state) =>
    (state.route === route && state.componentSet === LANDING_SET) || declared.has(state.id) ||
    (state.declaredId === undefined && store.listScreenFrames(state.id).some((frame) => frame.checkpointId === checkpoint.id && frame.imageDigest)));

  const profiles: CaptureProfile[] = settings.profiles.map((profile) => ({ ...profile, deviceScaleFactor: milestone.deviceScaleFactor }));
  const widths = sweepWidths(milestone.sweep);
  const total = states.length * (profiles.length + widths.length);
  const limit = options.maxFrames ?? MAX_MILESTONE_FRAMES;
  if (total > limit) {
    throw new Error(`This milestone would capture ${total} frames (${states.length} screens × ${profiles.length + widths.length}); the limit is ${limit}. ` +
      'Declare fewer screens, or narrow milestone.sweep in rewindry.capture.json.');
  }

  const sourceDigest = options.sourceDigest ?? (() => store.currentDigest());
  const before = await identity(base, options.identityPath).catch(() => {
    throw new PreviewUnavailableError(`Dev server not reachable at ${base.origin}`);
  });
  if (before.appId !== options.appId) throw new PreviewUnavailableError('Preview app identity mismatch');
  if (sourceDigest() !== checkpoint.digest) throw new Error('Source moved before capture');

  const renderer = options.renderer ?? await createFrameRenderer();
  const platform = `${process.platform}-${process.arch}`;
  const renderInfo = (profile: CaptureProfile, fullPage: boolean): RenderInfo => ({
    width: profile.width, height: profile.height, dpr: profile.deviceScaleFactor, isMobile: profile.isMobile, hasTouch: profile.hasTouch,
    area: fullPage ? 'full_page' : 'viewport', ...(renderer.browserVersion ? { browser: renderer.browserVersion } : {}), platform,
  });
  const planned: Planned[] = [];
  try {
    for (const state of states) {
      const screen = declared.get(state.id);
      const renderOptions = renderOptionsFor(config, screen);
      const start = replayStart(state.route, state.path);
      const url = sameOrigin(start.route, base);
      const render = (profile: CaptureProfile): Promise<RenderResult> => url
        ? renderer.render(url.toString(), profile, start.steps, renderOptions)
        : Promise.resolve({ status: 'failed', reasonCode: 'route_error', reason: 'Screen route is not on the preview origin' });
      const record = (kind: 'profile' | 'sweep', label: string, profile: CaptureProfile, result: RenderResult | { status: 'not_applicable'; reason: string }) => {
        const common = { stateId: state.id, kind, label, captureMode, render: renderInfo(profile, renderOptions.fullPage) };
        if (result.status === 'captured') planned.push({ ...common, status: 'captured', png: result.png });
        else planned.push({ ...common, status: result.status, reason: result.reason });
      };
      for (const profile of profiles) {
        if (declaredNotApplicable(config, screen, state, profile.id)) {
          record('profile', profile.id, profile, { status: 'not_applicable', reason: `Declared not applicable at ${profile.label}` });
          continue;
        }
        record('profile', profile.id, profile, await render(profile));
      }
      // The sweep has no profile IDs, so not-applicable rules can't name its widths. A declared element hidden at a
      // width is how a layout says "not here", so that is recorded as not applicable, not as broken.
      for (const width of widths) {
        const profile: CaptureProfile = { id: `w${width}`, label: `${width} px`, width, height: milestone.sweep.height, isMobile: false, hasTouch: false, deviceScaleFactor: 1 };
        const result = await render(profile);
        const hidden = result.status === 'path_broken' && result.reasonCode === 'selector_missing' && /found but hidden/.test(result.reason);
        record('sweep', String(width), profile, hidden ? { status: 'not_applicable', reason: `Hidden at ${width} px` } : result);
      }
    }
  } finally {
    if (!options.renderer) await renderer.close();
  }

  // Nothing is written if the source or the dev server moved underneath the renders.
  const after = await identity(base, options.identityPath).catch(() => {
    throw new PreviewUnavailableError(`Dev server stopped answering at ${base.origin} during capture`);
  });
  if (after.serverId !== before.serverId || after.generation !== before.generation || sourceDigest() !== checkpoint.digest) {
    throw new Error('Source moved during capture');
  }
  const bytes = planned.reduce((sum, frame) => sum + (frame.png?.length ?? 0), 0);
  const previews = join(root, '.rewindry', 'previews');
  const used = store.visualStorageBytes() + (existsSync(previews) ? previewUsage(previews) : 0);
  if (used + bytes > MAX_VISUAL_BYTES) throw new Error(`Visual storage budget exceeded (256 MiB): this milestone needs ${bytes} more bytes`);

  const saved = store.addMilestone({ checkpointId: checkpoint.id, name: input.name, verdict: options.verdict, ...(input.note ? { note: input.note } : {}) });
  const counts = { captured: 0, pathBroken: 0, failed: 0, notApplicable: 0 };
  for (const { png, ...frame } of planned) {
    // Lossless PNG straight from the browser: milestone frames are the sharp record, never re-encoded.
    const imageDigest = png ? store.writeVisual(png, 'png') : undefined;
    store.recordMilestoneFrame({ ...frame, milestoneId: saved.id, ...(imageDigest ? { imageDigest } : {}) });
    counts[frame.status === 'captured' ? 'captured' : frame.status === 'path_broken' ? 'pathBroken' : frame.status === 'failed' ? 'failed' : 'notApplicable']++;
  }
  return { milestone: saved, screens: states.length, ...counts, bytes };
}

export type MilestoneIo = { out: (line: string) => void; error: (line: string) => void };
export type MilestoneServices = {
  renderer?: FrameRenderer;
  historical?: <T>(root: string, store: WorkspaceStore, checkpoint: Checkpoint, use: (preview: HistoricalPreview) => Promise<T>) => Promise<T>;
};

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function previewConfig(root: string): { url?: unknown; appId?: unknown; route?: unknown; profiles?: unknown } {
  const path = join(root, '.rewindry', 'config.json');
  if (!existsSync(path)) return {};
  return (JSON.parse(readFileSync(path, 'utf8')) as { preview?: Record<string, unknown> }).preview ?? {};
}

// `rewindry milestone add <checkpoint-id|latest> --name "…" --verdict approved [--note "…"] [--run-historical-source]`
// and `rewindry milestone list`.
export async function runMilestone(root: string, args: string[], io: MilestoneIo, store: WorkspaceStore, services: MilestoneServices = {}): Promise<number> {
  const [action, target] = args;
  const iterations = new Map(store.list().map((checkpoint, index) => [checkpoint.id, index + 1]));
  if (action === 'list') {
    const milestones = store.listMilestones();
    if (!milestones.length) io.out('No milestones yet. Pin one with: rewindry milestone add latest --name "…" --verdict approved');
    for (const milestone of milestones) {
      const frames = store.listMilestoneFrames(milestone.id);
      const captured = frames.filter((frame) => frame.status === 'captured').length;
      io.out(`${milestone.createdAt.slice(0, 16).replace('T', ' ')}  ${milestone.verdict.padEnd(8)}  ${milestone.name} · iteration ${iterations.get(milestone.checkpointId) ?? '?'} · ${captured}/${frames.length} frames`);
    }
    return 0;
  }
  if (action !== 'add' || !target || target.startsWith('--')) {
    io.error('Usage: rewindry milestone add <checkpoint-id|latest> --name "Checkout v2" --verdict explored|rejected|approved|shipped [--note "…"] [--run-historical-source]');
    io.error('       rewindry milestone list');
    return 2;
  }
  const checkpoints = store.list();
  const checkpoint = target === 'latest' ? checkpoints.at(-1) : checkpoints.find((item) => item.id === target);
  if (!checkpoint) {
    io.error(target === 'latest' ? 'No checkpoints yet.' : `Checkpoint not found: ${target}`);
    return 1;
  }
  const name = option(args, '--name');
  const verdict = option(args, '--verdict');
  const note = option(args, '--note');
  try {
    checkMilestoneInput({ checkpointId: checkpoint.id, name, note, verdict });
  } catch {
    io.error(`A milestone needs --name (1 to 120 characters) and --verdict ${MILESTONE_VERDICTS.join('|')}; --note is at most 2,000 characters.`);
    return 1;
  }
  const common = { name: name!, verdict: verdict as MilestoneVerdict, ...(note ? { note } : {}), ...(services.renderer ? { renderer: services.renderer } : {}) };
  const config = previewConfig(realpathSync(root));
  const route = typeof config.route === 'string' ? config.route : undefined;
  // The working copy is this checkpoint: render it live against the running dev server.
  const live = checkpoint.digest === store.currentDigest();
  try {
    let summary: MilestoneSummary;
    if (live) {
      if (typeof config.url !== 'string' || typeof config.appId !== 'string') {
        io.error('No dev server is configured for this project (.rewindry/config.json preview.url). Run setup, then start the dev server.');
        return 1;
      }
      summary = await captureMilestone(root, store, checkpoint, { ...common, previewUrl: config.url, appId: config.appId, route, profiles: config.profiles });
    } else {
      if (!args.includes('--run-historical-source')) {
        io.error(`Iteration ${iterations.get(checkpoint.id)} is not the code in your working copy, so it would be replayed from its saved source. ` +
          'That runs the checkpoint’s saved Vite config and application code in a temporary, loopback-only copy with your current node_modules (nothing is installed). ' +
          'Re-run with --run-historical-source to allow it.');
        return 1;
      }
      const historical = services.historical ?? withHistoricalPreview;
      summary = await historical(root, store, checkpoint, (preview) => captureMilestone(root, store, checkpoint, {
        ...common, previewUrl: preview.previewUrl, appId: preview.appId, route, profiles: config.profiles,
        identityPath: preview.identityPath, sourceDigest: preview.sourceDigest, sourceRoot: preview.sourceRoot, captureMode: 'replayed',
      }));
    }
    io.out(`Milestone "${summary.milestone.name}" (${summary.milestone.verdict}) pinned to iteration ${iterations.get(checkpoint.id)}${live ? '' : ', replayed from saved source'}.`);
    io.out(`Frames: ${summary.captured} captured, ${summary.notApplicable} not applicable, ${summary.pathBroken} unreachable, ${summary.failed} failed, across ${summary.screens} screens.`);
    io.out(`Stored ${summary.bytes} bytes of lossless PNG.`);
    return 0;
  } catch (error) {
    io.error(`Milestone not saved: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

