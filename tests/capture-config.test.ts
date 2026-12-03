import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { devices } from 'playwright';
import { DEFAULT_PROFILES, parseCaptureConfig, profileFingerprint, resolveCaptureSettings, resolveUserAgent, type CaptureProfile } from '../src/capture-config.ts';
import { captureSettingsWarnings } from '../src/daemon.ts';

const EXAMPLE = {
  schemaVersion: 1,
  profiles: [
    { id: 'mobile', label: 'Mobile', width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true, userAgent: 'device:iPhone 13' },
    { id: 'tablet', label: 'Tablet', width: 768, height: 1024, deviceScaleFactor: 1 },
    { id: 'desktop', label: 'Desktop', width: 1440, height: 900, deviceScaleFactor: 1 },
  ],
  readiness: { selector: '[data-app-ready]', timeoutMs: 5000 },
  noise: { freezeTime: '2026-01-01T09:00:00Z', mask: ['[data-live-clock]'] },
  screens: [
    { id: 'checkout', route: '/checkout' },
    { id: 'filters-sidebar', route: '/search', selector: "[data-archive='filters']", notApplicable: ['mobile'] },
    { id: 'billing', route: '/settings/billing', fullPage: true, mask: ['.card-number'] },
  ],
  notApplicable: [{ route: '/admin', profiles: ['mobile'] }],
  milestone: { deviceScaleFactor: 2, sweep: { from: 320, to: 1920, step: 100, height: 900 } },
};
const clone = () => structuredClone(EXAMPLE) as Record<string, any>;

test('the documented example parses into a frozen config with defaults filled in', () => {
  const config = parseCaptureConfig(EXAMPLE);
  assert.equal(config.profiles!.length, 3);
  assert.deepEqual(config.profiles![1], { id: 'tablet', label: 'Tablet', width: 768, height: 1024, isMobile: false, hasTouch: false, deviceScaleFactor: 1 });
  assert.deepEqual(config.screens[1], { id: 'filters-sidebar', route: '/search', selector: "[data-archive='filters']", notApplicable: ['mobile'], fullPage: false, mask: [] });
  assert.deepEqual(config.readiness, { selector: '[data-app-ready]', timeoutMs: 5000 });
  assert.ok(Object.isFrozen(config) && Object.isFrozen(config.screens[0]) && Object.isFrozen(config.profiles![0]));

  const minimal = parseCaptureConfig({ schemaVersion: 1 });
  assert.equal(minimal.profiles, undefined, 'no profiles means the next source decides');
  assert.deepEqual([minimal.readiness, minimal.noise, minimal.screens, minimal.notApplicable], [{ timeoutMs: 5000 }, { mask: [] }, [], []]);
  assert.deepEqual(minimal.milestone, { deviceScaleFactor: 2, sweep: { from: 320, to: 1920, step: 100, height: 900 } });
  // Without its own profiles, notApplicable is checked against the default profile IDs.
  assert.equal(parseCaptureConfig({ schemaVersion: 1, notApplicable: [{ route: '/admin', profiles: ['tablet'] }] }).notApplicable.length, 1);
});

test('mistakes in rewindry.capture.json are refused with a reason', () => {
  const cases: [string, (config: Record<string, any>) => void, RegExp][] = [
    ['unknown top-level key', (c) => { c.profile = []; }, /Unknown key "profile" in rewindry.capture.json/],
    ['unknown profile key', (c) => { c.profiles[0].dpr = 2; }, /Unknown key "dpr" in profiles\[0\]/],
    ['unknown screen key', (c) => { c.screens[2].fullpage = true; }, /Unknown key "fullpage" in screens\[2\]/],
    ['wrong schema version', (c) => { c.schemaVersion = 2; }, /schemaVersion must be 1/],
    ['duplicate screen id', (c) => { c.screens[1].id = 'checkout'; }, /Duplicate screen id "checkout"/],
    ['bad screen id', (c) => { c.screens[0].id = 'Checkout'; }, /screens\[0\]\.id/],
    ['relative route', (c) => { c.screens[0].route = 'checkout'; }, /screens\[0\]\.route/],
    ['protocol-relative route', (c) => { c.screens[0].route = '//evil.example/'; }, /screens\[0\]\.route/],
    ['unknown profile in a screen', (c) => { c.screens[1].notApplicable = ['watch']; }, /unknown profile "watch"/],
    ['unknown profile in a rule', (c) => { c.notApplicable[0].profiles = ['phone']; }, /unknown profile "phone"/],
    ['too many masks', (c) => { c.screens[2].mask = Array.from({ length: 21 }, (_, i) => `.m${i}`); }, /at most 20 selectors/],
    ['bad freezeTime', (c) => { c.noise.freezeTime = 'next tuesday'; }, /freezeTime must be an ISO date/],
    ['readiness timeout too long', (c) => { c.readiness.timeoutMs = 60_000; }, /readiness.timeoutMs must be a whole number from 500 to 20000/],
    ['non-boolean fullPage', (c) => { c.screens[2].fullPage = 'yes'; }, /fullPage must be true or false/],
    ['bad device user agent', (c) => { c.profiles[0].userAgent = 'device:'; }, /Invalid userAgent for profile mobile/],
    ['sweep over 40 widths', (c) => { c.milestone.sweep.step = 10; }, /more than 40 widths/],
    ['sweep backwards', (c) => { c.milestone.sweep.to = 300; }, /to must not be below from/],
    ['DPR 4', (c) => { c.profiles[2].deviceScaleFactor = 4; }, /Invalid deviceScaleFactor for profile desktop/],
  ];
  for (const [label, mutate, error] of cases) {
    const config = clone();
    mutate(config);
    assert.throws(() => parseCaptureConfig(config), error, label);
  }
  assert.throws(() => parseCaptureConfig([]), /must be a JSON object/);
});

test('the shared file wins over local profiles with a warning, then local profiles, then the defaults', () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-capture-config-'));
  try {
    const local = [{ id: 'wide', width: 1600, height: 1000 }];
    assert.deepEqual(resolveCaptureSettings(root).profiles, DEFAULT_PROFILES.map((profile) => ({ ...profile })));
    assert.equal(resolveCaptureSettings(root).profileSource, 'defaults');
    assert.deepEqual([resolveCaptureSettings(root, local).profileSource, resolveCaptureSettings(root, local).profiles.map((p) => p.id)], ['local_config', ['wide']]);

    writeFileSync(join(root, 'rewindry.capture.json'), JSON.stringify({ schemaVersion: 1, screens: [{ id: 'home', route: '/' }] }));
    const noProfiles = resolveCaptureSettings(root, local);
    assert.deepEqual([noProfiles.profileSource, noProfiles.profiles.map((p) => p.id), noProfiles.config?.screens.length, noProfiles.warnings], ['local_config', ['wide'], 1, []]);

    writeFileSync(join(root, 'rewindry.capture.json'), JSON.stringify(EXAMPLE));
    const shared = resolveCaptureSettings(root, local);
    assert.deepEqual([shared.profileSource, shared.profiles.map((p) => p.id)], ['capture_file', ['mobile', 'tablet', 'desktop']]);
    assert.deepEqual(shared.warnings, ['Both rewindry.capture.json and .rewindry/config.json define profiles; rewindry.capture.json is used']);
    assert.deepEqual(resolveCaptureSettings(root).warnings, []);

    // doctor reads the same precedence from the project's own files.
    mkdirSync(join(root, '.rewindry'));
    writeFileSync(join(root, '.rewindry', 'config.json'), JSON.stringify({ preview: { url: 'http://127.0.0.1:5173/', appId: 'x', profiles: local } }));
    assert.deepEqual(captureSettingsWarnings(root), shared.warnings);
    writeFileSync(join(root, 'rewindry.capture.json'), '{ "schemaVersion": 1, ');
    assert.throws(() => resolveCaptureSettings(root), /rewindry.capture.json is not valid JSON/);
    assert.match(captureSettingsWarnings(root)[0]!, /^Screen capture settings are invalid: rewindry.capture.json is not valid JSON/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('device user agents resolve from Playwright, and literal ones pass through', () => {
  const iphone = resolveUserAgent('device:iPhone 13', devices);
  assert.equal(iphone, devices['iPhone 13']!.userAgent);
  assert.match(iphone!, /iPhone/);
  assert.equal(resolveUserAgent('MyBot/1.0', devices), 'MyBot/1.0');
  assert.equal(resolveUserAgent(undefined, devices), undefined);
  assert.throws(() => resolveUserAgent('device:Nokia 3310', devices), /Unknown Playwright device "Nokia 3310"/);
  assert.throws(() => resolveUserAgent('device:constructor', devices), /Unknown Playwright device/);
});

test('the lane fingerprint changes with anything that changes pixels, and not with the label', () => {
  const desktop: CaptureProfile = { id: 'desktop', label: 'Desktop', width: 1440, height: 900, isMobile: false, hasTouch: false, deviceScaleFactor: 1 };
  const base = profileFingerprint(desktop, 'viewport');
  assert.match(base, /^[a-f0-9]{16}$/);
  assert.equal(profileFingerprint({ ...desktop, label: 'Big screen', id: 'wide' }, 'viewport'), base);
  for (const changed of [{ width: 1280 }, { height: 800 }, { deviceScaleFactor: 2 }, { isMobile: true }, { hasTouch: true }, { userAgent: 'device:iPhone 13' }]) {
    assert.notEqual(profileFingerprint({ ...desktop, ...changed }, 'viewport'), base, JSON.stringify(changed));
  }
  assert.notEqual(profileFingerprint(desktop, 'full_page'), base);
});

test('doctor warns when a declared screen only repeats the landing page', () => {
  const root = mkdtempSync(join(tmpdir(), 'rewindry-capture-duplicate-'));
  try {
    mkdirSync(join(root, '.rewindry'));
    writeFileSync(join(root, 'rewindry.capture.json'), JSON.stringify({ schemaVersion: 1, screens: [
      { id: 'store', route: '/' },
      { id: 'hero', route: '/', selector: '[data-hero]' },
      { id: 'checkout', route: '/checkout' },
    ] }));
    assert.deepEqual(captureSettingsWarnings(root), [
      'Screen "store" in rewindry.capture.json is the landing page (/) with no selector, so it is captured twice every update; remove it or give it a selector',
    ]);
    // A project whose landing page is elsewhere: "/" is then a screen of its own.
    writeFileSync(join(root, '.rewindry', 'config.json'), JSON.stringify({ preview: { url: 'http://127.0.0.1:5173/', appId: 'x', route: '/?welcome=1' } }));
    assert.deepEqual(captureSettingsWarnings(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
