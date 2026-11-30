import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isScreenRoute } from './ui-states.ts';

// `rewindry.capture.json` at the project root is checked into git: it says how the project is captured, so every
// machine (and every teammate) records comparable history. Per-machine values (dev server URL, app ID, widget,
// Vite config) stay in `.rewindry/config.json`.

export const CAPTURE_CONFIG_FILE = 'rewindry.capture.json';

export type CaptureProfile = {
  id: string; label: string; width: number; height: number; isMobile: boolean; hasTouch: boolean; deviceScaleFactor: number;
  // A literal user agent, or `device:<Playwright device name>` resolved by the renderer.
  userAgent?: string;
};
export type CaptureArea = 'viewport' | 'full_page';
export type DeclaredScreen = {
  id: string; route: string; selector?: string; notApplicable: string[]; fullPage: boolean; mask: string[];
};
export type CaptureConfig = {
  schemaVersion: 1;
  profiles?: CaptureProfile[];
  readiness: { selector?: string; timeoutMs: number };
  noise: { freezeTime?: string; mask: string[] };
  screens: DeclaredScreen[];
  notApplicable: { route: string; profiles: string[] }[];
  milestone: { deviceScaleFactor: number; sweep: { from: number; to: number; step: number; height: number } };
};
export type CaptureSettings = {
  profiles: CaptureProfile[];
  config?: CaptureConfig;
  // Where the profiles came from: the shared file, the per-machine `.rewindry/config.json`, or the defaults.
  profileSource: 'capture_file' | 'local_config' | 'defaults';
  warnings: string[];
};

// The guide's breakpoints, all at DPR 1: sharp enough to review, a quarter of the pixels of DPR 2.
// Tablet has no touch flags; a project that wants them sets them in rewindry.capture.json.
export const DEFAULT_PROFILES: readonly CaptureProfile[] = Object.freeze([
  { id: 'mobile', label: 'Mobile', width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 1, userAgent: 'device:iPhone 13' },
  { id: 'tablet', label: 'Tablet', width: 768, height: 1024, isMobile: false, hasTouch: false, deviceScaleFactor: 1 },
  { id: 'desktop', label: 'Desktop', width: 1440, height: 900, isMobile: false, hasTouch: false, deviceScaleFactor: 1 },
].map((profile) => Object.freeze(profile)));

const MAX_PROFILES = 6;
const MAX_SCREENS = 100;
const MAX_MASKS = 20;
const MAX_SWEEP_WIDTHS = 40;
const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const SCREEN_ID = PROFILE_ID;
const DEVICE_UA = /^device:[\w ().+-]{1,64}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// Unknown keys are refused so a typo ("fullpage") fails loudly instead of being ignored.
function onlyKeys(value: Record<string, unknown>, allowed: string[], where: string): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) throw new Error(`Unknown key "${unknown}" in ${where}`);
}

const selector = (value: unknown, where: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > 512) throw new Error(`Invalid selector in ${where}`);
  return value;
};
const selectors = (value: unknown, where: string): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_MASKS) throw new Error(`${where} must list at most ${MAX_MASKS} selectors`);
  return value.map((item) => selector(item, where));
};
const integer = (value: unknown, min: number, max: number, where: string): number => {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new Error(`${where} must be a whole number from ${min} to ${max}`);
  return value as number;
};

export function normalizeProfiles(value: unknown): CaptureProfile[] {
  if (value === undefined) return DEFAULT_PROFILES.map((profile) => ({ ...profile }));
  if (!Array.isArray(value) || !value.length || value.length > MAX_PROFILES) throw new Error(`Preview profiles must be 1 to ${MAX_PROFILES} entries`);
  const ids = new Set<string>();
  return value.map((item, index) => {
    const profile = item as Partial<CaptureProfile> | null;
    if (!profile || typeof profile !== 'object' || typeof profile.id !== 'string' || !PROFILE_ID.test(profile.id) || ids.has(profile.id)) {
      throw new Error(`Invalid preview profile ID at index ${index}`);
    }
    ids.add(profile.id);
    const label = profile.label ?? profile.id;
    if (typeof label !== 'string' || !label || label.length > 64) throw new Error(`Invalid label for profile ${profile.id}`);
    for (const dimension of ['width', 'height'] as const) {
      const size = profile[dimension];
      if (!Number.isSafeInteger(size) || size! < 1 || size! > 4_096) throw new Error(`Invalid ${dimension} for profile ${profile.id}`);
    }
    const deviceScaleFactor = profile.deviceScaleFactor ?? 1;
    if (!Number.isSafeInteger(deviceScaleFactor) || deviceScaleFactor < 1 || deviceScaleFactor > 3) {
      throw new Error(`Invalid deviceScaleFactor for profile ${profile.id}`);
    }
    for (const flag of ['isMobile', 'hasTouch'] as const) {
      if (profile[flag] !== undefined && typeof profile[flag] !== 'boolean') throw new Error(`Invalid ${flag} for profile ${profile.id}`);
    }
    const userAgent = profile.userAgent;
    if (userAgent !== undefined && (typeof userAgent !== 'string' || !userAgent.trim() || userAgent.length > 512 ||
        (userAgent.startsWith('device:') && !DEVICE_UA.test(userAgent)))) {
      throw new Error(`Invalid userAgent for profile ${profile.id}`);
    }
    return {
      id: profile.id, label, width: profile.width!, height: profile.height!,
      isMobile: profile.isMobile === true, hasTouch: profile.hasTouch === true, deviceScaleFactor,
      ...(userAgent !== undefined ? { userAgent } : {}),
    };
  });
}

// `device:<name>` takes the user agent Playwright ships for that device, so no UA string is hard-coded here.
export function resolveUserAgent(value: string | undefined, devices: Record<string, { userAgent?: string }>): string | undefined {
  if (value === undefined || !value.startsWith('device:')) return value;
  const name = value.slice('device:'.length);
  const userAgent = Object.hasOwn(devices, name) ? devices[name]!.userAgent : undefined;
  if (!userAgent) throw new Error(`Unknown Playwright device "${name}" in userAgent`);
  return userAgent;
}

// The settings that change pixels define a lane. Labels don't; the capture area does. The browser version is
// recorded with each frame but left out here: a Playwright upgrade must not start every lane over.
export function profileFingerprint(profile: CaptureProfile, area: CaptureArea): string {
  const canonical = JSON.stringify([profile.width, profile.height, profile.deviceScaleFactor,
    profile.isMobile, profile.hasTouch, profile.userAgent ?? '', area]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

export function parseCaptureConfig(value: unknown): CaptureConfig {
  if (!isRecord(value)) throw new Error('rewindry.capture.json must be a JSON object');
  onlyKeys(value, ['schemaVersion', 'profiles', 'readiness', 'noise', 'screens', 'notApplicable', 'milestone'], 'rewindry.capture.json');
  if (value.schemaVersion !== 1) throw new Error('rewindry.capture.json schemaVersion must be 1');

  let profiles: CaptureProfile[] | undefined;
  if (value.profiles !== undefined) {
    if (Array.isArray(value.profiles)) {
      value.profiles.forEach((item, index) => {
        if (isRecord(item)) onlyKeys(item, ['id', 'label', 'width', 'height', 'deviceScaleFactor', 'isMobile', 'hasTouch', 'userAgent'], `profiles[${index}]`);
      });
    }
    profiles = normalizeProfiles(value.profiles);
  }
  const profileIds = new Set((profiles ?? DEFAULT_PROFILES).map((profile) => profile.id));
  const knownProfiles = (list: unknown, where: string): string[] => {
    if (!Array.isArray(list) || !list.length || list.length > MAX_PROFILES || new Set(list).size !== list.length) {
      throw new Error(`${where} must list 1 to ${MAX_PROFILES} distinct profile IDs`);
    }
    for (const id of list) if (typeof id !== 'string' || !profileIds.has(id)) throw new Error(`${where} names unknown profile "${String(id)}"`);
    return list as string[];
  };

  const readinessInput = value.readiness ?? {};
  if (!isRecord(readinessInput)) throw new Error('readiness must be an object');
  onlyKeys(readinessInput, ['selector', 'timeoutMs'], 'readiness');
  const readiness = {
    ...(readinessInput.selector !== undefined ? { selector: selector(readinessInput.selector, 'readiness') } : {}),
    timeoutMs: readinessInput.timeoutMs === undefined ? 5_000 : integer(readinessInput.timeoutMs, 500, 20_000, 'readiness.timeoutMs'),
  };

  const noiseInput = value.noise ?? {};
  if (!isRecord(noiseInput)) throw new Error('noise must be an object');
  onlyKeys(noiseInput, ['freezeTime', 'mask'], 'noise');
  if (noiseInput.freezeTime !== undefined &&
      (typeof noiseInput.freezeTime !== 'string' || !ISO_TIME.test(noiseInput.freezeTime) || Number.isNaN(Date.parse(noiseInput.freezeTime)))) {
    throw new Error('noise.freezeTime must be an ISO date and time, such as 2026-01-01T09:00:00Z');
  }
  const noise = {
    ...(noiseInput.freezeTime !== undefined ? { freezeTime: noiseInput.freezeTime as string } : {}),
    mask: selectors(noiseInput.mask, 'noise.mask'),
  };

  const screensInput = value.screens ?? [];
  if (!Array.isArray(screensInput) || screensInput.length > MAX_SCREENS) throw new Error(`screens must list at most ${MAX_SCREENS} entries`);
  const screenIds = new Set<string>();
  const screens = screensInput.map((item, index): DeclaredScreen => {
    const where = `screens[${index}]`;
    if (!isRecord(item)) throw new Error(`${where} must be an object`);
    onlyKeys(item, ['id', 'route', 'selector', 'notApplicable', 'fullPage', 'mask'], where);
    if (typeof item.id !== 'string' || !SCREEN_ID.test(item.id)) throw new Error(`${where}.id must be lowercase letters, digits and dashes`);
    if (screenIds.has(item.id)) throw new Error(`Duplicate screen id "${item.id}"`);
    screenIds.add(item.id);
    if (!isScreenRoute(item.route)) throw new Error(`${where}.route must start with a single /`);
    if (item.fullPage !== undefined && typeof item.fullPage !== 'boolean') throw new Error(`${where}.fullPage must be true or false`);
    return {
      id: item.id, route: item.route,
      ...(item.selector !== undefined ? { selector: selector(item.selector, where) } : {}),
      notApplicable: item.notApplicable === undefined ? [] : knownProfiles(item.notApplicable, `${where}.notApplicable`),
      fullPage: item.fullPage === true,
      mask: selectors(item.mask, `${where}.mask`),
    };
  });

  const ruleInput = value.notApplicable ?? [];
  if (!Array.isArray(ruleInput) || ruleInput.length > MAX_SCREENS) throw new Error(`notApplicable must list at most ${MAX_SCREENS} rules`);
  const notApplicable = ruleInput.map((item, index) => {
    const where = `notApplicable[${index}]`;
    if (!isRecord(item)) throw new Error(`${where} must be an object`);
    onlyKeys(item, ['route', 'profiles'], where);
    if (!isScreenRoute(item.route)) throw new Error(`${where}.route must start with a single /`);
    return { route: item.route, profiles: knownProfiles(item.profiles, `${where}.profiles`) };
  });

  const milestoneInput = value.milestone ?? {};
  if (!isRecord(milestoneInput)) throw new Error('milestone must be an object');
  onlyKeys(milestoneInput, ['deviceScaleFactor', 'sweep'], 'milestone');
  const sweepInput = milestoneInput.sweep ?? {};
  if (!isRecord(sweepInput)) throw new Error('milestone.sweep must be an object');
  onlyKeys(sweepInput, ['from', 'to', 'step', 'height'], 'milestone.sweep');
  const sweep = {
    from: sweepInput.from === undefined ? 320 : integer(sweepInput.from, 200, 4_096, 'milestone.sweep.from'),
    to: sweepInput.to === undefined ? 1_920 : integer(sweepInput.to, 200, 4_096, 'milestone.sweep.to'),
    step: sweepInput.step === undefined ? 100 : integer(sweepInput.step, 10, 1_000, 'milestone.sweep.step'),
    height: sweepInput.height === undefined ? 900 : integer(sweepInput.height, 200, 4_096, 'milestone.sweep.height'),
  };
  if (sweep.to < sweep.from) throw new Error('milestone.sweep.to must not be below from');
  if (Math.floor((sweep.to - sweep.from) / sweep.step) + 1 > MAX_SWEEP_WIDTHS) throw new Error(`milestone.sweep covers more than ${MAX_SWEEP_WIDTHS} widths`);
  const milestone = {
    deviceScaleFactor: milestoneInput.deviceScaleFactor === undefined ? 2 : integer(milestoneInput.deviceScaleFactor, 1, 3, 'milestone.deviceScaleFactor'),
    sweep,
  };

  return deepFreeze({ schemaVersion: 1, ...(profiles ? { profiles } : {}), readiness, noise, screens, notApplicable, milestone });
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

// Reads the shared file if there is one. A file that cannot be read or parsed is an error: capturing with
// silently different settings would start new lanes the user never asked for.
export function loadCaptureConfig(root: string): CaptureConfig | undefined {
  const path = join(root, CAPTURE_CONFIG_FILE);
  if (!existsSync(path)) return undefined;
  if (!lstatSync(path).isFile()) throw new Error(`${CAPTURE_CONFIG_FILE} must be a regular file`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`${CAPTURE_CONFIG_FILE} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseCaptureConfig(parsed);
}

// Precedence: the shared file, then `.rewindry/config.json` `preview.profiles` (older projects), then the defaults.
export function resolveCaptureSettings(root: string, localProfiles?: unknown): CaptureSettings {
  const config = loadCaptureConfig(root);
  const warnings: string[] = [];
  if (config?.profiles) {
    if (localProfiles !== undefined) {
      warnings.push(`Both ${CAPTURE_CONFIG_FILE} and .rewindry/config.json define profiles; ${CAPTURE_CONFIG_FILE} is used`);
    }
    return { profiles: config.profiles.map((profile) => ({ ...profile })), config, profileSource: 'capture_file', warnings };
  }
  return {
    profiles: normalizeProfiles(localProfiles),
    ...(config ? { config } : {}),
    profileSource: localProfiles === undefined ? 'defaults' : 'local_config',
    warnings,
  };
}
