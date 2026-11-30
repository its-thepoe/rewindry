import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { identity, localPreview, previewUsage } from './capture.ts';
import { collectComponentMap, type ComponentInstance } from './component-map.ts';
import { ENCODE_WEBP_SCRIPT, WEBP_QUALITY, pixelDigest, smallerEncoding, type ImageFormat } from './image-codec.ts';
import { cropImage, decodePng, encodePng } from './png.ts';
import { profileFingerprint, resolveCaptureSettings, resolveUserAgent, type CaptureArea, type CaptureConfig, type CaptureProfile, type DeclaredScreen } from './capture-config.ts';
import { type Checkpoint, type ReasonCode, type RenderInfo, type ComponentVersionInput, type UiState, type WorkspaceStore } from './store.ts';
import { LANDING_SET, projectRelativeKey, replayStart, type InteractionStep, type Locator } from './ui-states.ts';

// Profiles, their defaults and the lane fingerprint live in capture-config.ts; re-exported for older imports.
export { DEFAULT_PROFILES, normalizeProfiles, profileFingerprint, type CaptureProfile } from './capture-config.ts';
export const MAX_FRAMES_PER_CHECKPOINT = 36;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_VISUAL_BYTES = 256 * 1024 * 1024;
const MAX_COMPONENTS_PER_FRAME = 400;
const MAX_SCROLL_SHOTS = 8;

// `offsetY` is how far the document was scrolled (CSS px) when the shot was taken. Component boxes are in
// document coordinates, so a crop from a document-scrolled shot subtracts it. Inner-container shots keep it 0.
export type RenderShot = { png: Buffer; components: ComponentInstance[]; offsetY?: number };
// How one screen is rendered: viewport or full-page frame, masked selectors, a readiness marker, a frozen clock.
// A declared screen may name a `selector` that must be visible; it is cropped as the component `declared:<id>#<id>`.
export type RenderOptions = {
  fullPage: boolean; mask: string[]; readiness: { selector?: string; timeoutMs: number }; freezeTime?: string;
  selector?: string; declaredId?: string;
};
export const DEFAULT_RENDER_OPTIONS: RenderOptions = Object.freeze({ fullPage: false, mask: [], readiness: { timeoutMs: 5_000 } });
// `png` is the frame. When the page scrolls inside an inner container rather than the document,
// `shots` holds further viewport screenshots at later scroll positions, used only for crops.
export type RenderResult =
  | { status: 'captured'; png: Buffer; components: ComponentInstance[]; shots?: RenderShot[] }
  | { status: 'path_broken' | 'failed'; reason: string; reasonCode?: ReasonCode };
export type FrameRenderer = {
  // Encodes PNGs as WebP in the capture browser, in order. Optional: without it, or if it fails, PNG is stored.
  encodeWebp?(pngs: Buffer[], quality: number): Promise<Buffer[]>;
  render(url: string, profile: CaptureProfile, path: InteractionStep[], options?: RenderOptions): Promise<RenderResult>;
  close(): Promise<void>;
  // Recorded with each frame (not part of the lane), so a renderer upgrade can be pointed out later.
  browserVersion?: string;
};
export type UiCaptureOptions = {
  previewUrl: string; appId: string; route?: string; profiles?: unknown; renderer?: FrameRenderer; maxFrames?: number;
  // Backfill renders a checkpoint's saved files on an isolated server: its identity endpoint,
  // its temporary tree's digest, and frames labelled as replayed rather than live.
  identityPath?: string; sourceDigest?: () => string; captureMode?: 'live' | 'replayed';
  // The directory the preview serves; React 18 file paths are made relative to it (backfill's temporary copy).
  sourceRoot?: string;
};
export type UiCaptureSummary = {
  states: number; captured: number; unchanged: number; pathBroken: number; failed: number; skipped: number;
  // Frames not rendered because the screen was declared not applicable at that breakpoint.
  notApplicable: number;
  // Learned screens left out because their path failed three live updates in a row. Counted, never rendered.
  retired: number;
};

// The dev server could not be asked who it is, or another app answered. The run is recorded as
// `preview_unavailable` rather than as a capture error.
export class PreviewUnavailableError extends Error {}
const SOURCE_MOVED = /^Source moved (?:before|during) capture$/;

// Render settings for one screen: the project-wide noise and readiness settings, plus a declared screen's own
// full-page choice and extra masks. Masked areas are painted over, so changes inside them never show as changes.
export function renderOptionsFor(config?: CaptureConfig, screen?: DeclaredScreen): RenderOptions {
  return {
    fullPage: screen?.fullPage === true,
    mask: [...new Set([...(config?.noise.mask ?? []), ...(screen?.mask ?? [])])],
    readiness: { ...(config?.readiness.selector ? { selector: config.readiness.selector } : {}), timeoutMs: config?.readiness.timeoutMs ?? 5_000 },
    ...(config?.noise.freezeTime ? { freezeTime: config.noise.freezeTime } : {}),
    ...(screen ? { declaredId: screen.id } : {}),
    ...(screen?.selector ? { selector: screen.selector } : {}),
  };
}

// A route rule covers its own path and everything under it; the query string and hash don't matter.
export function routeCovers(ruleRoute: string, stateRoute: string): boolean {
  const path = stateRoute.split(/[?#]/)[0]!;
  const rule = ruleRoute.length > 1 ? ruleRoute.replace(/\/+$/, '') : ruleRoute;
  return path === rule || (rule !== '/' && path.startsWith(`${rule}/`));
}

// Whether a profile was declared not applicable for a screen: by the declared screen itself or by a route rule.
export function declaredNotApplicable(config: CaptureConfig | undefined, screen: DeclaredScreen | undefined, state: UiState, profileId: string): boolean {
  return (screen?.notApplicable.includes(profileId) ?? false) ||
    (config?.notApplicable ?? []).some((rule) => rule.profiles.includes(profileId) && routeCovers(rule.route, state.route));
}

// Files whose bytes differ from the previous checkpoint, including additions and deletions.
export function changedFiles(store: WorkspaceStore, checkpoint: Checkpoint): Set<string> {
  const checkpoints = store.list();
  const index = checkpoints.findIndex((item) => item.id === checkpoint.id);
  const previous = index > 0 ? new Map(checkpoints[index - 1]!.files.map((file) => [file.path, file.digest])) : new Map<string, string>();
  const changed = new Set<string>();
  for (const file of checkpoint.files) {
    if (previous.get(file.path) !== file.digest) changed.add(file.path);
    previous.delete(file.path);
  }
  for (const path of previous.keys()) changed.add(path);
  return changed;
}

const componentFile = (key: string) => key.slice(0, key.lastIndexOf('#'));

// States that render a changed file come first; the landing page is always included. When a
// change touches no known state (a global stylesheet, say), the most recently used states stand in.
// Order within the budget: states that render a changed component, then states that only load a
// changed module, each least recently rendered first, so states skipped by one update lead the next.
// Pinned states (screens declared in rewindry.capture.json) are always selected right after the landing page,
// and take the frame budget first.
export function selectStates(states: UiState[], changed: Set<string>, landingId: string, maxStates: number,
  lastRendered: Map<string, string> = new Map(), pinnedIds: ReadonlySet<string> = new Set()): { selected: UiState[]; skipped: UiState[] } {
  const pinned = states.filter((state) => pinnedIds.has(state.id) && state.id !== landingId);
  const rest = states.filter((state) => !pinnedIds.has(state.id));
  const rendersChange = (state: UiState) => state.components.some((key) => changed.has(componentFile(key)));
  const loadsChange = (state: UiState) => state.modules.some((path) => changed.has(path));
  const matched = rest.filter((state) => state.id !== landingId && (rendersChange(state) || loadsChange(state)));
  const priority = (state: UiState) => rendersChange(state) ? 0 : 1;
  const rendered = (state: UiState) => lastRendered.get(state.id) ?? '';
  matched.sort((a, b) => priority(a) - priority(b) || rendered(a).localeCompare(rendered(b)));
  const landing = states.find((state) => state.id === landingId);
  const ordered = matched.length ? matched : rest.filter((state) => state.id !== landingId);
  const candidates = [...(landing ? [landing] : []), ...pinned, ...ordered];
  const over = candidates.slice(maxStates);
  return {
    selected: candidates.slice(0, maxStates),
    // Only states this change actually touched (and declared screens, which always are) are reported as skipped;
    // untouched ones simply wait.
    skipped: matched.length ? over : over.filter((state) => pinnedIds.has(state.id)),
  };
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// For each component instance, the first screenshot that shows all of it; otherwise the one
// showing the most of it. Instances keep the frame's order, then any seen only after scrolling.
// Boxes are document coordinates; a shot taken with the document scrolled shows them `offsetY` higher.
export function pickCropSources(shots: { image: { width: number; height: number }; components: ComponentInstance[]; offsetY?: number }[], scale: number): (ComponentInstance & { shot: number })[] {
  const visible = (box: ComponentInstance['box'], image: { width: number; height: number }, offsetY: number) => {
    const top = box.y - offsetY;
    const width = Math.min(image.width, (box.x + box.width) * scale) - Math.max(0, box.x * scale);
    const height = Math.min(image.height, (top + box.height) * scale) - Math.max(0, top * scale);
    return width > 0 && height > 0 ? width * height : 0;
  };
  const chosen = new Map<string, ComponentInstance & { shot: number; whole: boolean; area: number }>();
  shots.forEach((shot, index) => {
    for (const instance of shot.components) {
      const id = `${instance.key}@${instance.occurrence}`;
      const area = visible(instance.box, shot.image, shot.offsetY ?? 0);
      const whole = area > 0 && area >= instance.box.width * instance.box.height * scale * scale - 1;
      const current = chosen.get(id);
      if (!current || (!current.whole && (whole || area > current.area))) chosen.set(id, { ...instance, shot: index, whole, area });
    }
  });
  return [...chosen.values()].filter((item) => item.area > 0).map(({ whole: _whole, area: _area, ...item }) => item);
}

export function sameOrigin(route: string, base: URL): URL | undefined {
  try {
    const url = localPreview(new URL(route, base).toString());
    return url.origin === base.origin ? url : undefined;
  } catch { return undefined; }
}

// Every attempt leaves a capture_runs row with its outcome, so an update without screens always has a reason.
// The row is opened before anything else can fail and is finished before an error propagates.
export async function captureUiHistory(root: string, store: WorkspaceStore, checkpoint: Checkpoint, options: UiCaptureOptions): Promise<UiCaptureSummary> {
  const runId = store.beginCaptureRun(checkpoint.id, options.captureMode ?? 'live');
  try {
    const summary = await renderUiHistory(root, store, checkpoint, options);
    store.finishCaptureRun(runId, 'completed', {
      captured: summary.captured, unchanged: summary.unchanged, broken: summary.pathBroken,
      failed: summary.failed, skipped: summary.skipped, notApplicable: summary.notApplicable, retired: summary.retired,
    });
    return summary;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const outcome = error instanceof PreviewUnavailableError ? 'preview_unavailable' : SOURCE_MOVED.test(reason) ? 'source_moved' : 'error';
    // Recording the outcome must never hide the error that caused it.
    try { store.finishCaptureRun(runId, outcome, {}, reason); } catch { /* the original error is more useful */ }
    throw error;
  }
}

async function renderUiHistory(root: string, store: WorkspaceStore, checkpoint: Checkpoint, options: UiCaptureOptions): Promise<UiCaptureSummary> {
  const summary: UiCaptureSummary = { states: 0, captured: 0, unchanged: 0, pathBroken: 0, failed: 0, skipped: 0, notApplicable: 0, retired: 0 };
  const base = localPreview(options.previewUrl);
  // Today's rewindry.capture.json, also for backfill: old code replayed at today's breakpoints stays comparable.
  const settings = resolveCaptureSettings(root, options.profiles);
  const profiles = settings.profiles;
  const config = settings.config;
  const route = options.route ?? '/';
  if (!route.startsWith('/')) throw new Error('Preview route must start with /');
  const maxStates = Math.max(1, Math.floor((options.maxFrames ?? MAX_FRAMES_PER_CHECKPOINT) / profiles.length));

  // The landing page always has history, even if no browser has ever opened the app.
  if (!store.listUiStates().some((state) => state.route === route && state.componentSet === LANDING_SET)) {
    store.upsertUiState({ origin: 'configured', route, path: [], componentSet: LANDING_SET });
  }
  // Declared screens are seeded from today's file and always captured. One removed from the file keeps its history
  // but is no longer captured.
  const declared = new Map((config?.screens ?? []).map((screen) => [store.upsertDeclaredScreen(screen.id, screen.route).id, screen]));
  // Screens whose path kept failing are left out until a browser visit relearns them; the landing page and
  // declared screens always stay.
  const retired = store.retiredStateIds();
  const all = store.listUiStates();
  const states = all.filter((state) => (state.declaredId === undefined || declared.has(state.id)) &&
    (!retired.has(state.id) || state.componentSet === LANDING_SET || declared.has(state.id)));
  summary.retired = all.filter((state) => state.declaredId === undefined && state.componentSet !== LANDING_SET && retired.has(state.id)).length;
  const landing = states.find((state) => state.route === route && state.componentSet === LANDING_SET)!;
  const { selected, skipped } = selectStates(states, changedFiles(store, checkpoint), landing.id, maxStates, store.lastRenderedTimes(), new Set(declared.keys()));
  const optionsOf = (state: UiState) => renderOptionsFor(config, declared.get(state.id));
  const notApplicable = (state: UiState, profile: CaptureProfile) => declaredNotApplicable(config, declared.get(state.id), state, profile.id);
  summary.states = selected.length;

  const sourceDigest = options.sourceDigest ?? (() => store.currentDigest());
  const captureMode = options.captureMode ?? 'live';
  const before = await identity(base, options.identityPath).catch(() => {
    throw new PreviewUnavailableError(`Dev server not reachable at ${base.origin}`);
  });
  if (before.appId !== options.appId) throw new PreviewUnavailableError('Preview app identity mismatch');
  if (sourceDigest() !== checkpoint.digest) throw new Error('Source moved before capture');

  const renders: { state: UiState; profile: CaptureProfile; result: RenderResult | { status: 'not_applicable' } }[] = [];
  const renderer = options.renderer ?? await createFrameRenderer();
  // Frames are the viewport unless a declared screen asks for the full page. The area is part of the lane, so
  // full-page frames and viewport frames are never compared as iterations of each other.
  const areaOf = (state: UiState): CaptureArea => optionsOf(state).fullPage ? 'full_page' : 'viewport';
  const laneOf = (profile: CaptureProfile, state: UiState) => profileFingerprint(profile, areaOf(state));
  const renderInfo = (profile: CaptureProfile, area: CaptureArea): RenderInfo => ({
    width: profile.width, height: profile.height, dpr: profile.deviceScaleFactor, isMobile: profile.isMobile, hasTouch: profile.hasTouch, area,
    ...(renderer.browserVersion ? { browser: renderer.browserVersion } : {}), platform: `${process.platform}-${process.arch}`,
  });
  const brokenStates = new Set<string>();
  try {
    for (const state of selected) {
      // A stored route that leaves the preview origin fails only its own frames, not the whole checkpoint.
      const start = replayStart(state.route, state.path);
      const url = sameOrigin(start.route, base);
      for (const profile of profiles) {
        if (store.hasRenderedScreenFrame(checkpoint.id, state.id, profile.id)) continue;
        // An intentional gap is recorded as such and never rendered.
        if (notApplicable(state, profile)) {
          renders.push({ state, profile, result: { status: 'not_applicable' } });
          continue;
        }
        renders.push({ state, profile, result: url
          ? await renderer.render(url.toString(), profile, start.steps, optionsOf(state))
          : { status: 'failed', reasonCode: 'route_error', reason: 'Screen route is not on the preview origin' } });
      }
    }

    // Nothing is published if the source or the dev server moved underneath the renders.
    const after = await identity(base, options.identityPath).catch(() => {
      throw new PreviewUnavailableError(`Dev server stopped answering at ${base.origin} during capture`);
    });
    if (after.serverId !== before.serverId || after.generation !== before.generation || sourceDigest() !== checkpoint.digest) {
      throw new Error('Source moved during capture');
    }

    const previews = join(root, '.rewindry', 'previews');
    const sourceRoot = realpathSync(options.sourceRoot ?? root);
    const relativeComponents = (components: ComponentInstance[]) => components.flatMap((instance) => {
      const key = projectRelativeKey(instance.key, sourceRoot);
      return key ? [{ ...instance, key, file: key.slice(0, key.lastIndexOf('#')) }] : [];
    });
    let usedBytes = store.visualStorageBytes() + (existsSync(previews) ? previewUsage(previews) : 0);
    for (const { state, profile, result } of renders) {
      const lane = laneOf(profile, state);
      const frame = { checkpointId: checkpoint.id, stateId: state.id, profileId: profile.id, profileFingerprint: lane, captureMode, render: renderInfo(profile, areaOf(state)) };
      if (result.status === 'not_applicable') {
        store.recordScreenFrame({ ...frame, status: 'not_applicable', reasonCode: 'declared_not_applicable', reason: `Declared not applicable at ${profile.label}` });
        summary.notApplicable++;
        continue;
      }
      if (result.status !== 'captured') {
        store.recordScreenFrame({ ...frame, status: result.status, reason: result.reason,
          reasonCode: result.reasonCode ?? (result.status === 'path_broken' ? 'click_path_failed' : 'other') });
        if (result.status === 'path_broken') brokenStates.add(state.id);
        summary[result.status === 'path_broken' ? 'pathBroken' : 'failed']++;
        continue;
      }
      try {
        const scale = profile.deviceScaleFactor;
        const shots = [{ png: result.png, components: result.components, offsetY: 0 }, ...(result.shots ?? []).slice(0, MAX_SCROLL_SHOTS)]
          .map((shot) => ({ image: decodePng(shot.png), components: relativeComponents(shot.components), offsetY: shot.offsetY ?? 0 }));
        // Unchanged means the same pixels in the same lane, whatever format either image was stored in.
        const framePixels = pixelDigest(shots[0]!.image);
        const previous = store.previousFrameImage(checkpoint.id, state.id, profile.id, lane);
        const unchanged = previous !== undefined && previous.pixelDigest === framePixels;
        // Only changed images are encoded and written; each entry fills in its digest once stored.
        const pending: { png: Buffer; frame: boolean; stored?: { digest: string; format: ImageFormat } }[] = [];
        const framePending: (typeof pending)[number] | undefined = unchanged ? undefined : { png: result.png, frame: true };
        if (framePending) pending.push(framePending);

        const previousCrops = store.previousComponentCrops(checkpoint.id, state.id, profile.id, lane);
        const crops: { component: Omit<ComponentVersionInput, 'cropDigest'> & { cropDigest?: string }; pending?: (typeof pending)[number] }[] = [];
        for (const instance of pickCropSources(shots, scale).slice(0, MAX_COMPONENTS_PER_FRAME)) {
          const source = shots[instance.shot]!;
          const crop = cropImage(source.image, {
            x: instance.box.x * scale, y: (instance.box.y - source.offsetY) * scale, width: instance.box.width * scale, height: instance.box.height * scale,
          });
          if (!crop) continue;
          const cropPixels = pixelDigest(crop);
          const prior = previousCrops.get(`${instance.key}@${instance.occurrence}`);
          const component = { componentKey: instance.key, occurrence: instance.occurrence, box: instance.box, pixelDigest: cropPixels };
          if (prior && prior.pixelDigest === cropPixels) {
            crops.push({ component: { ...component, cropDigest: prior.cropDigest, imageFormat: prior.imageFormat, unchangedFrom: prior.unchangedFrom ?? prior.checkpointId } });
          } else {
            const entry = { png: encodePng(crop), frame: false };
            pending.push(entry);
            crops.push({ component, pending: entry });
          }
        }

        // One batched encode per frame. A failed encode stores PNG: encoding never fails a frame.
        const webps = pending.length && renderer.encodeWebp
          ? await renderer.encodeWebp(pending.map((entry) => entry.png), WEBP_QUALITY).catch(() => undefined) : undefined;
        const encoded = pending.map((entry, index) => ({ entry, ...smallerEncoding(entry.png, webps?.[index]) }));
        if (framePending && encoded.find((item) => item.entry === framePending)!.bytes.length > MAX_IMAGE_BYTES) throw new Error('Screen image exceeds 4 MiB');
        const newBytes = encoded.reduce((total, item) => total + item.bytes.length, 0);
        if (usedBytes + newBytes > MAX_VISUAL_BYTES) throw new Error('Visual storage budget exceeded (256 MiB)');
        for (const item of encoded) item.entry.stored = { digest: store.writeVisual(item.bytes, item.format), format: item.format };
        usedBytes += newBytes;

        const components: ComponentVersionInput[] = crops.map(({ component, pending: entry }) => entry
          ? { ...component, cropDigest: entry.stored!.digest, imageFormat: entry.stored!.format }
          : component as ComponentVersionInput);
        store.recordScreenFrame({
          ...frame, status: unchanged ? 'unchanged' : 'captured', pixelDigest: framePixels, components,
          ...(unchanged
            ? { imageDigest: previous!.imageDigest, imageFormat: previous!.imageFormat, unchangedFrom: previous!.unchangedFrom ?? previous!.checkpointId }
            : { imageDigest: framePending!.stored!.digest, imageFormat: framePending!.stored!.format }),
        });
        // A state's component list describes the app as it is now; old replays must not rewrite it.
        if (captureMode === 'live') store.updateUiStateComponents(state.id, [...new Set(shots[0]!.components.map((item) => item.key))].sort());
        summary[unchanged ? 'unchanged' : 'captured']++;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        store.recordScreenFrame({ ...frame, status: 'failed', reason, reasonCode: /storage budget/.test(reason) ? 'storage_full' : 'other' });
        summary.failed++;
      }
    }
  } finally {
    // The browser stays open until frames are recorded: it also encodes them.
    if (!options.renderer) await renderer.close();
  }
  // Checkpoints are not always rendered in order (backfill runs after live capture), so each rendered series is
  // relinked: an image identical to the one before it in checkpoint order counts as unchanged.
  for (const key of new Set(renders.filter((item) => item.result.status !== 'not_applicable')
    .map((item) => `${item.state.id}\n${item.profile.id}\n${laneOf(item.profile, item.state)}`))) {
    const [stateId, profileId, lane] = key.split('\n') as [string, string, string];
    store.relinkScreenHistory(stateId, profileId, lane);
  }
  // A state is broken only if no profile could follow its path; a working profile keeps it active.
  // Status reflects the current app too, so only live captures mark paths broken or repaired.
  for (const state of captureMode === 'live' ? selected : []) {
    // A not-applicable frame is neither a success nor a failure of the path.
    const followed = renders.some((item) => item.state.id === state.id && !['path_broken', 'not_applicable'].includes(item.result.status));
    if (brokenStates.has(state.id) && !followed) store.markUiStatePathBroken(state.id);
    else if (followed && state.status === 'path_broken') store.setUiStateStatus(state.id, 'active');
  }
  for (const state of skipped) {
    for (const profile of profiles) {
      if (store.hasRenderedScreenFrame(checkpoint.id, state.id, profile.id)) continue;
      const frame = { checkpointId: checkpoint.id, stateId: state.id, profileId: profile.id, profileFingerprint: laneOf(profile, state),
        render: renderInfo(profile, areaOf(state)), captureMode };
      // A gap that was declared stays a declared gap, even when the update ran out of budget.
      if (notApplicable(state, profile)) {
        store.recordScreenFrame({ ...frame, status: 'not_applicable', reasonCode: 'declared_not_applicable', reason: `Declared not applicable at ${profile.label}` });
        summary.notApplicable++;
        continue;
      }
      store.recordScreenFrame({
        ...frame, status: 'skipped', reasonCode: 'over_budget',
        reason: `Over the ${options.maxFrames ?? MAX_FRAMES_PER_CHECKPOINT}-frame budget for one update`,
      });
      summary.skipped++;
    }
  }
  return summary;
}

const SETTLE_SCRIPT = `new Promise((resolve) => {
  let quiet;
  const finish = () => { observer.disconnect(); clearTimeout(quiet); clearTimeout(limit); requestAnimationFrame(() => requestAnimationFrame(resolve)); };
  const observer = new MutationObserver(() => { clearTimeout(quiet); quiet = setTimeout(finish, 300); });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  quiet = setTimeout(finish, 300);
  const limit = setTimeout(finish, 2000);
})`;

// A widget served by an older plugin still mounts in capture pages; it must not take replayed clicks or appear in frames.
const HIDE_WIDGET_SCRIPT = `(() => {
  for (const item of document.querySelectorAll('#rewindry-overlay-root')) item.style.setProperty('display', 'none', 'important');
})()`;

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout: 3_000 }).catch(() => {});
  // Web fonts swapping in after the screenshot would change pixels with no code change.
  await page.evaluate('document.fonts ? document.fonts.ready.then(() => undefined) : undefined');
  await page.evaluate(SETTLE_SCRIPT);
}

function locatorFor(page: Page, candidate: Locator) {
  if (candidate.by === 'testid') return page.getByTestId(candidate.value);
  if (candidate.by === 'role') return page.getByRole(candidate.role as Parameters<Page['getByRole']>[0], { name: candidate.name, exact: true });
  return page.locator(`css=${candidate.value}`);
}

// Tries each recorded locator in turn; a candidate that is missing, ambiguous or not actionable falls through.
async function perform(page: Page, step: InteractionStep): Promise<boolean> {
  if (step.action === 'key') {
    await page.keyboard.press(step.key);
    return true;
  }
  for (const candidate of step.target) {
    const locator = locatorFor(page, candidate);
    const count = await locator.count();
    if (!count) continue;
    const target = count === 1 ? locator.first() : count > candidate.index ? locator.nth(candidate.index) : null;
    if (!target) continue;
    try {
      if (step.action === 'select') await target.selectOption({ index: step.option.index }, { timeout: 2_000 });
      else await target.click({ timeout: 2_000 });
      return true;
    } catch { /* Try the next locator. */ }
  }
  return false;
}

// Extra shots exist only so components below the frame can still be cropped whole: the document is scrolled a
// viewport at a time, or, for app shells that fix the page height, the largest inner scroller is. Picks what to scroll for extra crop shots. A full-page frame already shows the whole document, so only an
// inner container that scrolls further is worth it. A viewport frame also scrolls the document itself when the
// document hides more than any inner container.
const FIND_SCROLLER_SCRIPT = (fullPage: boolean) => `(() => {
  const root = document.scrollingElement;
  const pageHidden = root ? root.scrollHeight - window.innerHeight : 0;
  let best = null;
  let bestArea = 0;
  for (const element of document.querySelectorAll('*')) {
    if (element === root || element.scrollHeight <= element.clientHeight + 1) continue;
    if (!/(auto|scroll|overlay)/.test(getComputedStyle(element).overflowY)) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width * rect.height > bestArea) { best = element; bestArea = rect.width * rect.height; }
  }
  const innerHidden = best ? best.scrollHeight - best.clientHeight : 0;
  if (!${fullPage} && pageHidden > 1 && pageHidden >= innerHidden) {
    return { kind: 'document', scrollHeight: root.scrollHeight, clientHeight: window.innerHeight };
  }
  if (!best || innerHidden <= pageHidden) return null;
  globalThis.__rewindryScroller = best;
  return { kind: 'element', scrollHeight: best.scrollHeight, clientHeight: best.clientHeight };
})()`;

type ShotSettings = { mask: string[] };
const screenshot = (page: Page, settings: ShotSettings, fullPage = false) => page.screenshot({
  type: 'png', fullPage, animations: 'disabled', caret: 'hide',
  // Magenta makes a masked area obvious to whoever reviews the frame.
  mask: settings.mask.map((selector) => page.locator(selector)), maskColor: '#FF00FF',
});

async function scrollShots(page: Page, settings: ShotSettings & { fullPage: boolean }, extra: ComponentInstance[] = []): Promise<RenderShot[]> {
  const scroller = await page.evaluate(FIND_SCROLLER_SCRIPT(settings.fullPage)) as { kind: 'document' | 'element'; scrollHeight: number; clientHeight: number } | null;
  if (!scroller) return [];
  const step = Math.max(1, Math.floor(scroller.clientHeight * 0.9));
  const end = scroller.scrollHeight - scroller.clientHeight;
  const shots: RenderShot[] = [];
  const scrollTo = (top: number) => page.evaluate(scroller.kind === 'document'
    ? `window.scrollTo(0, ${top})` : `globalThis.__rewindryScroller.scrollTop = ${top}`);
  for (let top = step; shots.length < MAX_SCROLL_SHOTS; top += step) {
    await scrollTo(Math.min(top, end));
    await page.evaluate(SETTLE_SCRIPT);
    // The browser may clamp the scroll; the real position decides where boxes land in the shot.
    const offsetY = scroller.kind === 'document' ? await page.evaluate('window.scrollY') as number : 0;
    const map = await collectComponentMap(page).catch(() => ({ components: [] as ComponentInstance[] }));
    shots.push({ png: await screenshot(page, settings), components: [...map.components, ...extra], offsetY });
    if (top >= end) break;
  }
  await scrollTo(0);
  return shots;
}

export async function createFrameRenderer(): Promise<FrameRenderer> {
  const { chromium, devices } = await import('playwright');
  const browser: Browser = await chromium.launch({ headless: true });
  // One long-lived blank page encodes every image, so no page is opened per image.
  let encoder: Promise<Page> | undefined;
  return {
    browserVersion: `chromium ${browser.version()}`,
    async encodeWebp(pngs, quality) {
      encoder ??= browser.newPage().then(async (page) => { await page.goto('about:blank'); return page; });
      const page = await encoder;
      const out = await page.evaluate(`(${ENCODE_WEBP_SCRIPT})(${JSON.stringify({ pngs: pngs.map((png) => png.toString('base64')), quality })})`) as string[];
      if (!Array.isArray(out) || out.length !== pngs.length) throw new Error('WebP encoding returned the wrong number of images');
      return out.map((text) => Buffer.from(text, 'base64'));
    },
    async render(url, profile, path, options = DEFAULT_RENDER_OPTIONS) {
      let userAgent: string | undefined;
      try {
        userAgent = resolveUserAgent(profile.userAgent, devices);
      } catch (error) {
        return { status: 'failed', reason: error instanceof Error ? error.message : String(error) };
      }
      const context = await browser.newContext({
        viewport: { width: profile.width, height: profile.height }, deviceScaleFactor: profile.deviceScaleFactor,
        isMobile: profile.isMobile, hasTouch: profile.hasTouch, serviceWorkers: 'block', ...(userAgent ? { userAgent } : {}),
      });
      try {
        await context.addInitScript('globalThis.__rewindryCapture = true;');
        await context.route('**/*', (route) => {
          try {
            localPreview(route.request().url());
            void route.continue();
          } catch {
            void route.abort();
          }
        });
        const page = await context.newPage();
        // Off by default: a frozen clock keeps "5 minutes ago" text stable, but can break apps that poll.
        if (options.freezeTime) await page.clock.setFixedTime(new Date(options.freezeTime));
        const errors: string[] = [];
        page.on('pageerror', (error) => errors.push(error.message));
        const response = await page.goto(url, { waitUntil: 'networkidle', timeout: 10_000 });
        if (!response?.ok()) return { status: 'failed', reasonCode: 'route_error', reason: `Preview page HTTP ${response?.status() ?? 'unknown'}` };
        await settle(page);
        // A half-ready frame would show as a change that no code made, so a missing marker fails the frame.
        if (options.readiness.selector) {
          const ready = await page.waitForSelector(options.readiness.selector, { state: 'attached', timeout: options.readiness.timeoutMs })
            .then(() => true, () => false);
          if (!ready) return { status: 'failed', reasonCode: 'timeout', reason: `Readiness marker ${options.readiness.selector.slice(0, 200)} did not appear` };
          await settle(page);
        }
        await page.evaluate(HIDE_WIDGET_SCRIPT);
        for (const [index, step] of path.entries()) {
          if (!await perform(page, step)) return { status: 'path_broken', reasonCode: 'click_path_failed', reason: `Step ${index + 1} of ${path.length}: no recorded locator matched` };
          await settle(page);
        }
        if (errors.length) return { status: 'failed', reasonCode: 'page_error', reason: `Preview page error: ${errors[0]!.slice(0, 400)}` };
        if (await page.locator('vite-error-overlay').count()) return { status: 'failed', reasonCode: 'compiler_error', reason: 'Vite compiler error overlay is visible' };
        await page.evaluate(HIDE_WIDGET_SCRIPT);
        // A declared element that is missing or hidden where it was not declared not applicable is a broken frame,
        // never a silent blank: the reason says which, and how to mark an intended gap.
        const target = options.selector ? page.locator(options.selector).first() : undefined;
        if (target && options.selector) {
          const shown = options.selector.slice(0, 200);
          if (!await target.count()) return { status: 'path_broken', reasonCode: 'selector_missing', reason: `Selector ${shown} not found` };
          if (!await target.isVisible()) {
            return { status: 'path_broken', reasonCode: 'selector_missing', reason: `Selector ${shown} found but hidden at ${profile.label}; declare notApplicable if this is intended` };
          }
        }
        await page.evaluate('window.scrollTo(0, 0)');
        await settle(page);
        // Document coordinates at scroll 0 line up with the frame, viewport-sized or full-page.
        const map = await collectComponentMap(page).catch(() => ({ components: [] as ComponentInstance[] }));
        // The declared element is cropped like a component, so it has a component lane even without React.
        const box = target ? await target.boundingBox() : null;
        const scroll = await page.evaluate('[window.scrollX, window.scrollY]') as [number, number];
        const extra: ComponentInstance[] = box && box.width > 0 && box.height > 0 && options.declaredId ? [{
          key: `declared:${options.declaredId}#${options.declaredId}`, file: `declared:${options.declaredId}`, component: options.declaredId, occurrence: 0,
          box: { x: box.x + scroll[0], y: box.y + scroll[1], width: box.width, height: box.height },
        }] : [];
        const png = await screenshot(page, options, options.fullPage);
        return { status: 'captured', png, components: [...map.components, ...extra], shots: await scrollShots(page, options, extra) };
      } catch (error) {
        const timedOut = error instanceof Error && error.name === 'TimeoutError';
        return { status: 'failed', reasonCode: timedOut ? 'timeout' : 'other', reason: error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400) };
      } finally {
        await context.close();
      }
    },
    async close() {
      await browser.close();
    },
  };
}
