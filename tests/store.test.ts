import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { migrateUiHistory } from "../src/migration-003-ui-history.js";
import { migrateCaptureLanes } from "../src/migration-004-capture-lanes.js";
import { WorkspaceStore } from "../src/store.js";

function fixture(): { root: string; store: WorkspaceStore; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "rewindry-store-"));
  const store = new WorkspaceStore(root);
  store.initialize();
  return { root, store, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("creates immutable full-tree checkpoints and deduplicates blobs", () => {
  const { root, store, cleanup } = fixture();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "first");
    writeFileSync(join(root, "index.html"), "<main>one</main>");
    const baseline = store.snapshot("baseline");
    assert.ok(baseline);
    assert.equal(baseline.checkoutId, baseline.id);
    assert.equal(baseline.appId, null);
    assert.ok(baseline.uncapturedInputClasses?.includes("browser and process state"));
    assert.deepEqual(baseline.files.map((file) => file.path), ["index.html", "src/app.ts"]);
    assert.equal(store.readFile(baseline.id, "src/app.ts").toString(), "first");
    assert.equal(store.snapshot("agent_turn", "turn-unchanged"), null);
    writeFileSync(join(root, "src", "app.ts"), "second");
    writeFileSync(join(root, ".rewindry", "config.json"), JSON.stringify({ preview: { appId: "fixture-app" } }));
    const next = store.snapshot("agent_turn", "turn-1");
    assert.ok(next);
    assert.equal(next.checkoutId, baseline.id);
    assert.equal(next.appId, "fixture-app");
    assert.notEqual(next.digest, baseline.digest);
    assert.equal(store.readFile(baseline.id, "src/app.ts").toString(), "first");
    assert.equal(store.readFile(next.id, "src/app.ts").toString(), "second");
    assert.equal(store.snapshot("agent_turn", "turn-1"), null);
    const digest = createHash("sha256").update("<main>one</main>").digest("hex");
    assert.deepEqual(readdirSync(join(root, ".rewindry", "objects", digest.slice(0, 2))), [digest]);
    const restarted = new WorkspaceStore(root);
    restarted.initialize();
    assert.deepEqual(restarted.list().map((item) => item.id), [baseline.id, next.id]);
    assert.equal(restarted.list()[1]?.checkoutId, baseline.id);
    assert.equal(restarted.readFile(baseline.id, "src/app.ts").toString(), "first");
  } finally { cleanup(); }
});

test("linked worktrees keep separate checkout histories and preview app identities", () => {
  const temp = mkdtempSync(join(tmpdir(), "rewindry-worktrees-"));
  const primary = join(temp, "primary");
  const linked = join(temp, "linked");
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    mkdirSync(join(primary, "src"), { recursive: true });
    writeFileSync(join(primary, "src", "app.ts"), "shared baseline");
    git("-C", primary, "init", "-b", "main");
    git("-C", primary, "add", "src/app.ts");
    git("-C", primary, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "baseline");
    git("-C", primary, "worktree", "add", "-b", "linked", linked);
    const first = new WorkspaceStore(primary);
    const second = new WorkspaceStore(linked);
    first.initialize();
    second.initialize();
    writeFileSync(join(primary, ".rewindry", "config.json"), JSON.stringify({ preview: { appId: "app-primary" } }));
    writeFileSync(join(linked, ".rewindry", "config.json"), JSON.stringify({ preview: { appId: "app-linked" } }));
    const firstBaseline = first.snapshot("baseline");
    const secondBaseline = second.snapshot("baseline");
    assert.ok(firstBaseline && secondBaseline);
    assert.notEqual(firstBaseline.checkoutId, secondBaseline.checkoutId);
    assert.equal(firstBaseline.appId, "app-primary");
    assert.equal(secondBaseline.appId, "app-linked");
    writeFileSync(join(linked, "src", "app.ts"), "linked change");
    const linkedChange = second.snapshot("unattributed_group");
    assert.ok(linkedChange);
    assert.equal(linkedChange.checkoutId, secondBaseline.id);
    assert.equal(first.list().length, 1);
    assert.equal(first.readFile(firstBaseline.id, "src/app.ts").toString(), "shared baseline");
    assert.equal(second.readFile(linkedChange.id, "src/app.ts").toString(), "linked change");
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("source policy covers build inputs while excluding generated and private data", () => {
  const { root, store, cleanup } = fixture();
  try {
    for (const directory of ["src", "public", "dist", "node_modules", "assets"]) mkdirSync(join(root, directory));
    writeFileSync(join(root, "src", "main.css"), "body {}");
    writeFileSync(join(root, "public", "logo.svg"), "<svg/>");
    writeFileSync(join(root, "assets", "icon.png"), "png");
    writeFileSync(join(root, "vite.config.ts"), "export default {}");
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, ".env.local"), "TOKEN=private");
    writeFileSync(join(root, "src", "secret.ts"), "private");
    writeFileSync(join(root, "dist", "bundle.js"), "generated");
    writeFileSync(join(root, "node_modules", "pkg.js"), "dependency");
    const checkpoint = store.snapshot("baseline");
    assert.ok(checkpoint);
    assert.deepEqual(checkpoint.files.map((file) => file.path), [
      "assets/icon.png", "package.json", "public/logo.svg", "src/main.css", "vite.config.ts",
    ]);
    const digest = store.currentDigest();
    writeFileSync(join(root, ".env.local"), "TOKEN=changed");
    assert.equal(store.currentDigest(), digest);
    writeFileSync(join(root, "vite.config.ts"), "export default { plugins: [] }");
    assert.notEqual(store.currentDigest(), digest);
  } finally { cleanup(); }
});

test("a Vite config named in preview.viteConfig is saved with checkpoints; unsafe names are refused", () => {
  const { root, store, cleanup } = fixture();
  try {
    writeFileSync(join(root, "vite.demo-site.config.ts"), "export default {}");
    writeFileSync(join(root, "package.json"), "{}");
    assert.deepEqual(store.snapshot("baseline")!.files.map((file) => file.path), ["package.json"]);
    writeFileSync(join(root, ".rewindry", "config.json"), JSON.stringify({ preview: { viteConfig: "vite.demo-site.config.ts" } }));
    const named = new WorkspaceStore(root);
    named.initialize();
    writeFileSync(join(root, "package.json"), "{\"name\":\"demo\"}");
    assert.deepEqual(named.snapshot("unattributed_group")!.files.map((file) => file.path), ["package.json", "vite.demo-site.config.ts"]);
    for (const viteConfig of ["../vite.config.ts", "/etc/vite.config.ts", "./vite.config.ts", "vite.config.json", "a/../b.ts", 7]) {
      writeFileSync(join(root, ".rewindry", "config.json"), JSON.stringify({ preview: { viteConfig } }));
      assert.throws(() => new WorkspaceStore(root).initialize(), /Invalid preview\.viteConfig/, String(viteConfig));
    }
    writeFileSync(join(root, ".rewindry", "config.json"), JSON.stringify({ preview: { viteConfigLoader: "eval" } }));
    assert.throws(() => new WorkspaceStore(root).initialize(), /Invalid preview\.viteConfigLoader/);
  } finally { cleanup(); }
});

test("rejects traversal and ignores symlinks escaping the workspace", () => {
  const { root, store, cleanup } = fixture();
  const outside = mkdtempSync(join(tmpdir(), "rewindry-outside-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "safe.ts"), "safe");
    writeFileSync(join(outside, "private.ts"), "private");
    symlinkSync(join(outside, "private.ts"), join(root, "src", "external.ts"));
    symlinkSync(outside, join(root, "src", "external-dir"));
    const checkpoint = store.snapshot("baseline");
    assert.ok(checkpoint);
    assert.deepEqual(checkpoint.files.map((file) => file.path), ["src/safe.ts"]);
    assert.throws(() => store.readFile(checkpoint.id, "../src/safe.ts"));
    assert.throws(() => store.readFile(checkpoint.id, "/etc/passwd"));
    assert.throws(() => store.readFile(checkpoint.id, "src/external.ts"));
  } finally { cleanup(); rmSync(outside, { recursive: true, force: true }); }
});

test("deletions change the tree and historical bytes remain readable", () => {
  const { root, store, cleanup } = fixture();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "old.ts"), "old");
    const first = store.snapshot("baseline");
    assert.ok(first);
    rmSync(join(root, "src", "old.ts"));
    const second = store.snapshot("unattributed_group");
    assert.ok(second);
    assert.deepEqual(second.files, []);
    assert.equal(store.readFile(first.id, "src/old.ts").toString(), "old");
    assert.throws(() => store.readFile(second.id, "src/old.ts"));
  } finally { cleanup(); }
});

test("a corrupt object never falls back to current workspace content", () => {
  const { root, store, cleanup } = fixture();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "original");
    const checkpoint = store.snapshot("baseline");
    assert.ok(checkpoint);
    const digest = checkpoint.files[0]!.digest;
    writeFileSync(join(root, ".rewindry", "objects", digest.slice(0, 2), digest), "corrupt");
    writeFileSync(join(root, "src", "app.ts"), "current");
    assert.throws(() => store.readFile(checkpoint.id, "src/app.ts"), /corrupt/);
  } finally { cleanup(); }
});

test("oversized eligible source is reported and never silently omitted", () => {
  const { root, store, cleanup } = fixture();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, ".rewindry", "config.json"), JSON.stringify({ capture: { maxFileBytes: 8 } }));
    store.initialize();
    writeFileSync(join(root, "src", "app.ts"), "small");
    const first = store.snapshot("baseline");
    assert.ok(first);
    writeFileSync(join(root, "src", "large.ts"), "more than eight bytes");
    assert.throws(() => store.snapshot("agent_turn", "oversize"), /Eligible source exceeds maxFileBytes.*src\/large\.ts/);
    assert.throws(() => store.currentDigest(), /Eligible source exceeds maxFileBytes/);
    assert.equal(store.list().length, 1);
    assert.equal(store.readFile(first.id, "src/app.ts").toString(), "small");
  } finally { cleanup(); }
});

test("failed publication leaves only complete checkpoints visible and recovers after restart", () => {
  const { root, store, cleanup } = fixture();
  let db: DatabaseSync | undefined;
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "before");
    const baseline = store.snapshot("baseline");
    assert.ok(baseline);
    writeFileSync(join(root, "src", "app.ts"), "after");

    db = new DatabaseSync(join(root, ".rewindry", "index.sqlite"));
    db.exec("CREATE TRIGGER fail_checkpoint_publish BEFORE INSERT ON checkpoints BEGIN SELECT RAISE(ABORT, 'injected publication failure'); END;");
    assert.throws(() => store.snapshot("agent_turn", "interrupted"), /injected publication failure/);
    assert.deepEqual(store.list().map((item) => item.id), [baseline.id]);
    assert.equal(store.readFile(baseline.id, "src/app.ts").toString(), "before");

    db.exec("DROP TRIGGER fail_checkpoint_publish;");
    db.close();
    db = undefined;
    const restarted = new WorkspaceStore(root);
    restarted.initialize();
    assert.deepEqual(restarted.list().map((item) => item.id), [baseline.id]);
    const recovered = restarted.snapshot("agent_turn", "interrupted");
    assert.ok(recovered);
    assert.equal(restarted.readFile(recovered.id, "src/app.ts").toString(), "after");
  } finally {
    db?.close();
    cleanup();
  }
});

test("source budget pauses new checkpoints without deleting older history", () => {
  const { root, store, cleanup } = fixture();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, ".rewindry", "config.json"), JSON.stringify({ capture: { maxSourceBytes: 10 } }));
    store.initialize();
    writeFileSync(join(root, "src", "app.ts"), "before");
    const baseline = store.snapshot("baseline");
    assert.ok(baseline);
    assert.equal(store.sourceStorageBytes(), 6);
    assert.equal(store.sourceBudgetBytes(), 10);
    writeFileSync(join(root, "src", "app.ts"), "after!");
    assert.throws(() => store.snapshot("agent_turn", "over-budget"), /Source storage budget exceeded.*capture paused/);
    assert.deepEqual(store.list().map((item) => item.id), [baseline.id]);
    assert.equal(store.sourceStorageBytes(), 6);
    assert.equal(store.readFile(baseline.id, "src/app.ts").toString(), "before");

    writeFileSync(join(root, "src", "app.ts"), "before");
    assert.equal(store.snapshot("agent_turn", "unchanged"), null);
  } finally { cleanup(); }
});

test("version 2 migration backfills the path index from existing manifests", () => {
  const { root, store, cleanup } = fixture();
  let db: DatabaseSync | undefined;
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "one");
    const first = store.snapshot("baseline");
    assert.ok(first);
    writeFileSync(join(root, "src", "app.ts"), "two");
    writeFileSync(join(root, "src", "other.ts"), "new");
    const second = store.snapshot("agent_turn", "turn-1");
    assert.ok(second);

    db = new DatabaseSync(join(root, ".rewindry", "index.sqlite"));
    // A real version 1 store predates the path index, the version 3 UI history tables and the version 4 additions.
    db.exec("DROP TABLE milestone_frames; DROP TABLE milestones; DROP TABLE capture_runs; DROP TABLE checkpoint_files; DROP TABLE component_versions; DROP TABLE screen_frames; DROP TABLE ui_states; PRAGMA user_version = 1;");
    db.close();
    db = undefined;
    const migrated = new WorkspaceStore(root);
    migrated.initialize();
    assert.deepEqual(migrated.listPathHistory("src/app.ts"), [first.id, second.id]);
    assert.deepEqual(migrated.listPathHistory("src/other.ts"), [second.id]);
    assert.equal(migrated.readFile(first.id, "src/app.ts").toString(), "one");
    assert.equal(migrated.readFile(second.id, "src/app.ts").toString(), "two");
    assert.throws(() => migrated.listPathHistory("../outside"), /Invalid checkpoint path/);
    migrated.initialize();
    assert.deepEqual(migrated.listPathHistory("src/app.ts"), [first.id, second.id]);
    assert.deepEqual(schemaOf(root), { version: 4, tables: UI_TABLES });
  } finally {
    db?.close();
    cleanup();
  }
});

test("overlap provenance survives restart on a grouped checkpoint", () => {
  const { root, store, cleanup } = fixture();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "one");
    store.snapshot("baseline");
    writeFileSync(join(root, "src", "app.ts"), "mixed");
    const checkpoint = store.snapshot("unattributed_group", undefined, { overlap: true });
    assert.ok(checkpoint);
    assert.equal(checkpoint.overlap, true);
    const restarted = new WorkspaceStore(root);
    restarted.initialize();
    assert.equal(restarted.list().at(-1)?.overlap, true);
    assert.equal(restarted.readFile(checkpoint.id, "src/app.ts").toString(), "mixed");
    assert.throws(() => store.snapshot("agent_turn", "invalid", { overlap: true }), /Overlap requires/);
  } finally { cleanup(); }
});

test("process death after writing objects but before publication keeps history complete", () => {
  const { root, store, cleanup } = fixture();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "before");
    const baseline = store.snapshot("baseline");
    assert.ok(baseline);
    writeFileSync(join(root, "src", "app.ts"), "after");
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { DatabaseSync } from 'node:sqlite';
      import { WorkspaceStore } from './src/store.ts';
      const store = new WorkspaceStore(process.argv[1]);
      store.initialize();
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function (sql) {
        if (sql === 'BEGIN IMMEDIATE') process.kill(process.pid, 'SIGKILL');
        return exec.call(this, sql);
      };
      store.snapshot('agent_turn', 'after-kill');
    `, root], { cwd: resolve('.'), encoding: 'utf8', timeout: 10_000 });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    const restarted = new WorkspaceStore(root);
    restarted.initialize();
    assert.deepEqual(restarted.list().map((item) => item.id), [baseline.id]);
    assert.equal(restarted.readFile(baseline.id, "src/app.ts").toString(), "before");
    const recovered = restarted.snapshot("agent_turn", "after-kill");
    assert.ok(recovered);
    assert.equal(restarted.readFile(recovered.id, "src/app.ts").toString(), "after");
  } finally { cleanup(); }
});

const UI_TABLES = ["capture_runs", "component_versions", "milestone_frames", "milestones", "screen_frames", "ui_states"];
const schemaOf = (root: string) => {
  const db = new DatabaseSync(join(root, ".rewindry", "index.sqlite"));
  try {
    const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('ui_states', 'screen_frames', 'component_versions', 'capture_runs', 'milestones', 'milestone_frames') ORDER BY name")
      .all() as { name: string }[]).map((row) => row.name);
    return { version, tables };
  } finally { db.close(); }
};
const downgradeToV2 = (root: string, extraSql = "") => {
  const db = new DatabaseSync(join(root, ".rewindry", "index.sqlite"));
  db.exec(`DROP TABLE milestone_frames; DROP TABLE milestones; DROP TABLE capture_runs; DROP TABLE component_versions; DROP TABLE screen_frames; DROP TABLE ui_states; ${extraSql} PRAGMA user_version = 2;`);
  db.close();
};
const hex = (value: string) => createHash("sha256").update(value).digest("hex");

test("fresh stores start at schema version 4 with UI history, capture run and milestone tables", () => {
  const { root, cleanup } = fixture();
  try {
    assert.deepEqual(schemaOf(root), { version: 4, tables: UI_TABLES });
  } finally { cleanup(); }
});

test("version 3 and 4 migrations upgrade a version 2 store without touching history and rerun as a no-op", () => {
  const { root, store, cleanup } = fixture();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "one");
    const first = store.snapshot("baseline");
    writeFileSync(join(root, "src", "app.ts"), "two");
    const second = store.snapshot("agent_turn", "turn-1");
    assert.ok(first && second);
    const before = store.list();
    downgradeToV2(root);
    assert.deepEqual(schemaOf(root), { version: 2, tables: [] });

    const migrated = new WorkspaceStore(root);
    migrated.initialize();
    assert.deepEqual(schemaOf(root), { version: 4, tables: UI_TABLES });
    assert.deepEqual(migrated.list(), before);
    assert.deepEqual(migrated.listPathHistory("src/app.ts"), [first.id, second.id]);
    assert.equal(migrated.readFile(first.id, "src/app.ts").toString(), "one");

    const state = migrated.upsertUiState({ origin: "learned", route: "/", path: [], componentSet: hex("home") });
    migrated.initialize();
    assert.deepEqual(schemaOf(root), { version: 4, tables: UI_TABLES });
    assert.deepEqual(migrated.listUiStates(), [state]);
  } finally { cleanup(); }
});

test("a failed version 3 migration rolls back to an intact version 2 store", () => {
  const { root, store, cleanup } = fixture();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "one");
    const baseline = store.snapshot("baseline");
    assert.ok(baseline);
    // A same-named leftover table makes the migration fail after its first statements ran.
    downgradeToV2(root, "CREATE TABLE component_versions (unexpected TEXT);");

    assert.throws(() => new WorkspaceStore(root).initialize(), /already exists/);
    const db = new DatabaseSync(join(root, ".rewindry", "index.sqlite"));
    try {
      assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 2);
      assert.deepEqual((db.prepare("SELECT name FROM sqlite_master WHERE name IN ('ui_states', 'screen_frames', 'ui_states_last_seen')").all()), []);
      assert.deepEqual(db.prepare("PRAGMA table_info(component_versions)").all().map((column) => (column as { name: string }).name), ["unexpected"]);
      db.exec("DROP TABLE component_versions;");
    } finally { db.close(); }

    const recovered = new WorkspaceStore(root);
    recovered.initialize();
    assert.deepEqual(schemaOf(root), { version: 4, tables: UI_TABLES });
    assert.equal(recovered.readFile(baseline.id, "src/app.ts").toString(), "one");
  } finally { cleanup(); }
});

test("stores newer than version 4 are refused", () => {
  const { root, cleanup } = fixture();
  try {
    const db = new DatabaseSync(join(root, ".rewindry", "index.sqlite"));
    db.exec("PRAGMA user_version = 5;");
    db.close();
    assert.throws(() => new WorkspaceStore(root).initialize(), /Unsupported store schema version 5/);
  } finally { cleanup(); }
});

test("UI states merge by route and visible components, and frames record component versions", () => {
  const { root, store, cleanup } = fixture();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "one");
    const first = store.snapshot("baseline");
    writeFileSync(join(root, "src", "app.ts"), "two");
    const second = store.snapshot("unattributed_group");
    assert.ok(first && second);

    const dialogSet = hex("App|Board|ItemDialog");
    const long = [{ click: "Close welcome" }, { click: "Item 2" }, { click: "Item 3" }];
    const state = store.upsertUiState({ origin: "learned", route: "/", path: long, componentSet: dialogSet, modules: ["src/ItemDialog.tsx"] });
    assert.equal(store.upsertUiState({ origin: "learned", route: "/", path: [...long, { key: "Escape" }], componentSet: dialogSet }).path.length, 3);
    assert.equal(store.upsertUiState({ origin: "learned", route: "/", path: long.slice(1), componentSet: dialogSet }).path.length, 2);
    store.markUiStatePathBroken(state.id);
    assert.equal(store.listUiStates()[0]!.status, "path_broken");
    const repaired = store.upsertUiState({ origin: "learned", route: "/", path: [...long, { key: "Escape" }], componentSet: dialogSet });
    assert.deepEqual([repaired.id, repaired.status, repaired.path.length], [state.id, "active", 4]);
    assert.equal(store.listUiStates().length, 1);

    const image = Buffer.from("png-bytes");
    const crop = Buffer.from("crop-bytes");
    const imageDigest = store.writeVisual(image);
    const cropDigest = store.writeVisual(crop);
    assert.deepEqual(store.readVisual(imageDigest), image);
    const box = { x: 40, y: 120, width: 240, height: 100 };
    store.recordScreenFrame({
      checkpointId: first.id, stateId: state.id, profileId: "mobile", profileFingerprint: "v3:mobile", status: "captured", captureMode: "live", imageDigest,
      components: [{ componentKey: "src/ItemDialog.tsx#ItemDialog", occurrence: 0, cropDigest, box }],
    });
    store.recordScreenFrame({
      checkpointId: second.id, stateId: state.id, profileId: "mobile", profileFingerprint: "v3:mobile", status: "unchanged", captureMode: "live", imageDigest,
      unchangedFrom: first.id,
      components: [{ componentKey: "src/ItemDialog.tsx#ItemDialog", occurrence: 0, cropDigest, unchangedFrom: first.id, box }],
    });
    store.recordScreenFrame({ checkpointId: second.id, stateId: state.id, profileId: "desktop", profileFingerprint: "v3:desktop", status: "path_broken", captureMode: "live", reason: "Item 2 not found" });

    assert.deepEqual(store.listScreenFrames(state.id, "mobile").map((frame) => [frame.checkpointId, frame.status, frame.unchangedFrom]),
      [[first.id, "captured", undefined], [second.id, "unchanged", first.id]]);
    assert.equal(store.listScreenFrames(state.id).length, 3);
    assert.deepEqual(store.listComponentVersions("src/ItemDialog.tsx#ItemDialog", "mobile").map((version) => [version.checkpointId, version.box]),
      [[first.id, box], [second.id, box]]);
    assert.deepEqual(store.listComponentVersions("src/ItemDialog.tsx#ItemDialog", "desktop"), []);

    // Frames with an image are final; an unreachable frame is retried and replaced by a later run.
    assert.equal(store.hasRenderedScreenFrame(second.id, state.id, "mobile"), true);
    assert.equal(store.hasRenderedScreenFrame(second.id, state.id, "desktop"), false);
    assert.throws(() => store.recordScreenFrame({ checkpointId: second.id, stateId: state.id, profileId: "mobile", profileFingerprint: "v3:mobile", status: "failed", captureMode: "live" }), /UNIQUE constraint/);
    store.recordScreenFrame({ checkpointId: second.id, stateId: state.id, profileId: "desktop", profileFingerprint: "v3:desktop", status: "failed", captureMode: "replayed", reason: "Timeout" });
    store.recordScreenFrame({ checkpointId: second.id, stateId: state.id, profileId: "desktop", profileFingerprint: "v3:desktop", status: "captured", captureMode: "replayed", imageDigest });
    assert.deepEqual(store.listScreenFrames(state.id, "desktop").map((frame) => [frame.checkpointId, frame.status, frame.captureMode]),
      [[second.id, "captured", "replayed"]]);
    assert.equal(store.hasRenderedScreenFrame(second.id, state.id, "desktop"), true);

    // Constraints: a frame is unique per checkpoint/state/profile, statuses must agree with digests, references must exist.
    const frame = { checkpointId: first.id, stateId: state.id, profileId: "tablet", profileFingerprint: "v3:tablet", captureMode: "live" as const };
    assert.throws(() => store.recordScreenFrame({ ...frame, status: "captured" }), /CHECK constraint/);
    assert.throws(() => store.recordScreenFrame({ ...frame, status: "unchanged", imageDigest }), /CHECK constraint/);
    assert.throws(() => store.recordScreenFrame({ ...frame, stateId: "missing", status: "skipped" }), /FOREIGN KEY/);
    assert.throws(() => store.recordScreenFrame({ ...frame, profileId: "Mobile!", status: "skipped" }), /Invalid screen frame/);
    assert.throws(() => store.recordScreenFrame({ ...frame, status: "failed", components: [{ componentKey: "a#B", occurrence: 0, cropDigest, box }] }), /captured frame/);
    assert.throws(() => store.recordScreenFrame({ ...frame, status: "captured", imageDigest, components: [{ componentKey: "a#B", occurrence: 0, cropDigest, box: { ...box, width: 0 } }] }), /Invalid component version/);
    assert.throws(() => store.recordScreenFrame({ ...frame, status: "captured", imageDigest, components: [
      { componentKey: "a#B", occurrence: 0, cropDigest, box }, { componentKey: "a#B", occurrence: 0, cropDigest, box },
    ] }), /UNIQUE constraint/);
    assert.equal(store.listScreenFrames(state.id, "tablet").length, 0, "a failed frame write leaves no partial rows");

    assert.throws(() => store.upsertUiState({ origin: "learned", route: "relative", path: [], componentSet: dialogSet }), /route/);
    assert.throws(() => store.upsertUiState({ origin: "learned", route: "/", path: [], componentSet: "short" }), /component set/);
    assert.throws(() => store.upsertUiState({ origin: "learned", route: "/", path: [], componentSet: dialogSet, modules: ["../escape"] }), /modules/);
    assert.throws(() => store.upsertUiState({ origin: "learned", route: "/", path: ["x".repeat(70_000)], componentSet: dialogSet }), /path/);

    writeFileSync(join(root, ".rewindry", "visuals", `${cropDigest}.png`), "tampered");
    assert.throws(() => store.readVisual(cropDigest), /Visual corrupt/);
    assert.throws(() => store.readVisual("../index"), /Invalid visual digest/);
  } finally { cleanup(); }
});

test("the UI state cap evicts the least recently seen state without history and never deletes history", () => {
  const { root, store, cleanup } = fixture();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "one");
    const checkpoint = store.snapshot("baseline");
    assert.ok(checkpoint);
    const learn = (name: string) => store.upsertUiState({ origin: "learned", route: "/", path: [], componentSet: hex(name), components: [`src/${name}.tsx#${name}`] }, { maxStates: 2 });
    const kept = learn("A");
    store.recordScreenFrame({ checkpointId: checkpoint.id, stateId: kept.id, profileId: "mobile", profileFingerprint: "v3:mobile", status: "skipped", captureMode: "live" });
    learn("B");
    learn("C");
    assert.deepEqual(store.listUiStates().map((state) => state.components[0]).sort(), ["src/A.tsx#A", "src/C.tsx#C"]);
    store.recordScreenFrame({ checkpointId: checkpoint.id, stateId: store.listUiStates().find((state) => state.components[0] === "src/C.tsx#C")!.id, profileId: "mobile", profileFingerprint: "v3:mobile", status: "skipped", captureMode: "live" });
    assert.throws(() => learn("D"), /UI state limit reached/);
    assert.equal(store.listUiStates().length, 2);
    assert.equal(learn("A").id, kept.id, "an existing state still merges at the cap");
  } finally { cleanup(); }
});

test("manifest paths are recorded relative to the store, so a copied project reads old and new checkpoints", () => {
  const { root, store, cleanup } = fixture();
  const copy = mkdtempSync(join(tmpdir(), "rewindry-store-copy-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "one");
    const legacy = store.snapshot("baseline")!;
    writeFileSync(join(root, "src", "app.ts"), "two");
    const current = store.snapshot("agent_turn", "turn-2")!;
    let db = new DatabaseSync(join(root, ".rewindry", "index.sqlite"));
    assert.deepEqual(db.prepare("SELECT manifest_path AS path FROM checkpoints ORDER BY rowid").all().map((row) => (row as { path: string }).path),
      [`manifests/${legacy.id}.json`, `manifests/${current.id}.json`]);
    // Checkpoints written by earlier versions recorded the absolute path in the original project.
    db.prepare("UPDATE checkpoints SET manifest_path = ? WHERE id = ?").run(join(root, ".rewindry", "manifests", `${legacy.id}.json`), legacy.id);
    db.close();

    cpSync(root, copy, { recursive: true });
    const copied = new WorkspaceStore(copy);
    copied.initialize();
    assert.equal(copied.readFile(legacy.id, "src/app.ts").toString(), "one");
    assert.equal(copied.readFile(current.id, "src/app.ts").toString(), "two");

    // Any other recorded path is refused.
    db = new DatabaseSync(join(copy, ".rewindry", "index.sqlite"));
    db.prepare("UPDATE checkpoints SET manifest_path = ? WHERE id = ?").run(`manifests/${current.id}.json/../${legacy.id}.json`, current.id);
    db.close();
    assert.throws(() => copied.readFile(current.id, "src/app.ts"), /Manifest unavailable/);
  } finally {
    cleanup();
    rmSync(copy, { recursive: true, force: true });
  }
});

// A genuine version 3 store: the real v3 migration run on a version 2 store, then v3-shaped rows written directly.
const V3_FRAME_STATUSES = ["captured", "unchanged", "path_broken", "skipped", "failed"];
function v3Store(): { root: string; ids: [string, string]; states: [string, string]; digests: [string, string]; cleanup: () => void } {
  const { root, store, cleanup } = fixture();
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "app.ts"), "one");
  const first = store.snapshot("baseline");
  writeFileSync(join(root, "src", "app.ts"), "two");
  const second = store.snapshot("agent_turn", "turn-1");
  assert.ok(first && second);
  const digests: [string, string] = [store.writeVisual(Buffer.from("frame")), store.writeVisual(Buffer.from("crop"))];
  downgradeToV2(root);
  const db = new DatabaseSync(join(root, ".rewindry", "index.sqlite"));
  try {
    migrateUiHistory(db);
    const now = new Date().toISOString();
    const states: [string, string] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const state = db.prepare(`INSERT INTO ui_states (id, origin, route, path_json, component_set, components_json, modules_json, status, first_seen_at, last_seen_at)
      VALUES (?, 'learned', '/', '[]', ?, '[]', '[]', 'active', ?, ?)`);
    state.run(states[0], hex("A"), now, now);
    state.run(states[1], hex("B"), now, now);
    const frame = db.prepare(`INSERT INTO screen_frames (checkpoint_id, state_id, profile_id, status, image_digest, unchanged_from, capture_mode, reason, captured_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    frame.run(first.id, states[0], "mobile", "captured", digests[0], null, "live", null, now);
    frame.run(second.id, states[0], "mobile", "unchanged", digests[0], first.id, "live", null, now);
    frame.run(second.id, states[0], "desktop", "path_broken", null, null, "live", "Step 2 of 2: no recorded locator matched", now);
    frame.run(first.id, states[0], "desktop", "failed", null, null, "replayed", "Timeout", now);
    frame.run(first.id, states[1], "mobile", "skipped", null, null, "live", "Over the 24-frame budget for one update", now);
    const version = db.prepare(`INSERT INTO component_versions (checkpoint_id, state_id, profile_id, component_key, occurrence, crop_digest, unchanged_from, box_json)
      VALUES (?, ?, 'mobile', 'src/App.tsx#App', 0, ?, ?, '{"x":0,"y":0,"width":10,"height":10}')`);
    version.run(first.id, states[0], digests[1], null);
    version.run(second.id, states[0], digests[1], first.id);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 3);
    return { root, ids: [first.id, second.id], states, digests, cleanup };
  } finally { db.close(); }
}
const dumpStore = (root: string) => {
  const db = new DatabaseSync(join(root, ".rewindry", "index.sqlite"));
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
    return Object.fromEntries(tables.map((name) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
  } finally { db.close(); }
};
const columnsOf = (db: DatabaseSync, table: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name);

test("version 4 migration keeps every version 3 row, puts old frames in their own lane and reruns as a no-op", () => {
  const { root, ids: [first, second], states: [stateA, stateB], digests: [frameDigest, cropDigest], cleanup } = v3Store();
  try {
    const before = dumpStore(root);
    const store = new WorkspaceStore(root);
    store.initialize();
    assert.deepEqual(schemaOf(root), { version: 4, tables: UI_TABLES });
    const after = dumpStore(root);
    for (const table of ["checkpoints", "checkpoint_files"]) assert.deepEqual(after[table], before[table], `${table} unchanged`);
    assert.deepEqual(store.listPathHistory("src/app.ts"), [first, second]);
    assert.equal(store.readFile(first, "src/app.ts").toString(), "one");

    const db = new DatabaseSync(join(root, ".rewindry", "index.sqlite"));
    try {
      assert.equal((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE name = 'screen_frames_new'").all(), []);
      const frames = db.prepare(`SELECT checkpoint_id, state_id, profile_id, status, image_digest, image_format, pixel_digest, unchanged_from,
        capture_mode, reason, reason_code, profile_fingerprint, render_json FROM screen_frames ORDER BY rowid`).all() as Record<string, string | null>[];
      const old = before.screen_frames as Record<string, string | null>[];
      assert.equal(frames.length, old.length);
      assert.deepEqual(frames.map((row) => row.status).sort(), [...V3_FRAME_STATUSES].sort());
      for (const [index, row] of frames.entries()) {
        const was = old[index]!;
        for (const column of ["checkpoint_id", "state_id", "profile_id", "status", "image_digest", "unchanged_from", "capture_mode", "reason"]) {
          assert.equal(row[column], was[column], `${column} kept`);
        }
        assert.equal(row.profile_fingerprint, `v3:${row.profile_id}`);
        assert.equal(row.image_format, row.image_digest ? "png" : null);
        assert.equal(row.pixel_digest, null);
        assert.equal(row.render_json, "{}");
        assert.equal(row.reason_code, { path_broken: "click_path_failed", skipped: "over_budget", failed: "other" }[row.status!] ?? null);
      }
      const versions = db.prepare("SELECT * FROM component_versions ORDER BY rowid").all() as Record<string, unknown>[];
      assert.equal(versions.length, (before.component_versions as unknown[]).length);
      assert.ok(versions.every((row) => row.image_format === "png" && row.pixel_digest === null));
      assert.deepEqual(db.prepare("SELECT id, declared_id FROM ui_states ORDER BY id").all().map((row) => ({ ...row })),
        [{ id: stateA, declared_id: null }, { id: stateB, declared_id: null }]);
      // The rebuilt table is still the parent of component_versions: a crop without its frame is refused.
      assert.throws(() => db.prepare(`INSERT INTO component_versions (checkpoint_id, state_id, profile_id, component_key, occurrence, crop_digest, box_json)
        VALUES (?, ?, 'tablet', 'src/App.tsx#App', 0, ?, '{}')`).run(first, stateA, cropDigest), /FOREIGN KEY/);
    } finally { db.close(); }

    // Old frames read back through the store, and a new frame in the legacy lane deduplicates against them.
    const mobile = store.listScreenFrames(stateA, "mobile");
    assert.deepEqual(mobile.map((frame) => [frame.status, frame.profileFingerprint, frame.imageFormat]),
      [["captured", "v3:mobile", "png"], ["unchanged", "v3:mobile", "png"]]);
    assert.equal(store.listScreenFrames(stateA, "desktop").find((frame) => frame.status === "path_broken")?.reasonCode, "click_path_failed");
    assert.equal(store.previousFrameImage(second, stateA, "mobile", "v3:mobile")?.imageDigest, frameDigest);
    assert.equal(store.listComponentVersions("src/App.tsx#App", "mobile").every((version) => version.profileFingerprint === "v3:mobile"), true);
    assert.equal(store.visualReferenced(frameDigest), true);

    const migrated = dumpStore(root);
    store.initialize();
    new WorkspaceStore(root).initialize();
    assert.deepEqual(dumpStore(root), migrated, "reopening a version 4 store changes nothing");
  } finally { cleanup(); }
});

test("a failed version 4 migration rolls back to an intact version 3 store and restores foreign keys", () => {
  const { root, ids: [first], cleanup } = v3Store();
  try {
    const before = dumpStore(root);
    const index = join(root, ".rewindry", "index.sqlite");
    // A same-named leftover table makes the migration fail after it has already rebuilt screen_frames.
    let db = new DatabaseSync(index);
    db.exec("CREATE TABLE capture_runs (unexpected TEXT);");
    try {
      assert.throws(() => migrateCaptureLanes(db), /already exists/);
      assert.equal((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys, 1);
      assert.equal(db.isTransaction, false);
    } finally { db.close(); }
    assert.throws(() => new WorkspaceStore(root).initialize(), /already exists/);

    db = new DatabaseSync(index);
    try {
      assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 3);
      assert.deepEqual(columnsOf(db, "screen_frames"),
        ["checkpoint_id", "state_id", "profile_id", "status", "image_digest", "unchanged_from", "capture_mode", "reason", "captured_at"]);
      assert.equal(columnsOf(db, "component_versions").includes("pixel_digest"), false);
      assert.equal(columnsOf(db, "ui_states").includes("declared_id"), false);
      assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('screen_frames_new', 'milestones', 'milestone_frames', 'ui_states_declared')").all(), []);
      db.exec("DROP TABLE capture_runs;");
    } finally { db.close(); }
    assert.deepEqual(dumpStore(root), before, "every version 3 row survives the failed attempt");

    const recovered = new WorkspaceStore(root);
    recovered.initialize();
    assert.deepEqual(schemaOf(root), { version: 4, tables: UI_TABLES });
    assert.equal(recovered.readFile(first, "src/app.ts").toString(), "one");
    assert.equal(recovered.listScreenFrames((before.screen_frames as { state_id: string }[])[0]!.state_id).length, 4);
  } finally { cleanup(); }
});

test("version 4 frames validate lanes, formats, reason codes and not-applicable frames", () => {
  const { root, store, cleanup } = fixture();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "one");
    const checkpoint = store.snapshot("baseline");
    assert.ok(checkpoint);
    const state = store.upsertUiState({ origin: "learned", route: "/", path: [], componentSet: hex("home") });
    const imageDigest = store.writeVisual(Buffer.from("png-bytes"));
    const frame = { checkpointId: checkpoint.id, stateId: state.id, profileId: "mobile", profileFingerprint: "0123456789abcdef", captureMode: "live" as const };

    assert.throws(() => store.recordScreenFrame({ ...frame, status: "not_applicable", imageDigest }), /CHECK constraint/);
    assert.throws(() => store.recordScreenFrame({ ...frame, status: "failed", imageFormat: "png" }), /CHECK constraint/);
    assert.throws(() => store.recordScreenFrame({ ...frame, profileFingerprint: "v3:Mobile", status: "skipped" }), /Invalid screen frame/);
    assert.throws(() => store.recordScreenFrame({ ...frame, profileFingerprint: "0123456789ABCDEF", status: "skipped" }), /Invalid screen frame/);
    assert.throws(() => store.recordScreenFrame({ ...frame, profileFingerprint: undefined as unknown as string, status: "skipped" }), /Invalid screen frame/);
    assert.throws(() => store.recordScreenFrame({ ...frame, status: "failed", reasonCode: "flaky" as never }), /Invalid screen frame/);
    assert.throws(() => store.recordScreenFrame({ ...frame, status: "captured", imageDigest, imageFormat: "gif" as never }), /Invalid screen frame/);
    assert.throws(() => store.recordScreenFrame({ ...frame, status: "captured", imageDigest, pixelDigest: "short" }), /Invalid screen frame/);
    assert.throws(() => store.recordScreenFrame({ ...frame, status: "failed", render: { width: -1 } }), /Invalid render info/);
    assert.throws(() => store.recordScreenFrame({ ...frame, status: "failed", render: { cookie: "x" } as never }), /Invalid render info/);
    const db = new DatabaseSync(join(root, ".rewindry", "index.sqlite"));
    try {
      assert.throws(() => db.prepare(`INSERT INTO screen_frames (checkpoint_id, state_id, profile_id, status, image_digest, capture_mode, profile_fingerprint, captured_at)
        VALUES (?, ?, 'tablet', 'captured', ?, 'live', 'v3:tablet', '')`).run(checkpoint.id, state.id, imageDigest), /CHECK constraint/, "an image needs a format");
      assert.throws(() => db.prepare(`INSERT INTO screen_frames (checkpoint_id, state_id, profile_id, status, capture_mode, reason_code, profile_fingerprint, captured_at)
        VALUES (?, ?, 'tablet', 'failed', 'live', 'flaky', 'v3:tablet', '')`).run(checkpoint.id, state.id), /CHECK constraint/);
    } finally { db.close(); }
    assert.equal(store.listScreenFrames(state.id).length, 0, "refused frames leave no rows");

    store.recordScreenFrame({ ...frame, status: "not_applicable", reasonCode: "declared_not_applicable", reason: "Desktop-only screen" });
    const pixelDigest = hex("pixels");
    const render = { width: 1440, height: 900, dpr: 1, isMobile: false, hasTouch: false, area: "viewport" as const, browser: "chromium", platform: "darwin" };
    store.recordScreenFrame({ ...frame, profileId: "desktop", status: "captured", imageDigest, imageFormat: "webp", pixelDigest, render,
      components: [{ componentKey: "src/App.tsx#App", occurrence: 0, cropDigest: imageDigest, box: { x: 0, y: 0, width: 10, height: 10 }, pixelDigest, imageFormat: "webp" }] });
    assert.deepEqual(store.listScreenFrames(state.id).map((item) => [item.profileId, item.status, item.reasonCode, item.imageFormat, item.pixelDigest, item.render]),
      [["desktop", "captured", undefined, "webp", pixelDigest, render], ["mobile", "not_applicable", "declared_not_applicable", undefined, undefined, {}]]);
    assert.deepEqual(store.listComponentVersions("src/App.tsx#App").map((item) => [item.imageFormat, item.pixelDigest, item.profileFingerprint]),
      [["webp", pixelDigest, "0123456789abcdef"]]);
    assert.equal(store.hasRenderedScreenFrame(checkpoint.id, state.id, "mobile"), false, "a not-applicable frame has no image");
  } finally { cleanup(); }
});

test("history and dedup never cross profile lanes", () => {
  const { root, store, cleanup } = fixture();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "one");
    const first = store.snapshot("baseline");
    writeFileSync(join(root, "src", "app.ts"), "two");
    const second = store.snapshot("agent_turn", "turn-1");
    assert.ok(first && second);
    const state = store.upsertUiState({ origin: "learned", route: "/", path: [], componentSet: hex("home") });
    const imageDigest = store.writeVisual(Buffer.from("same pixels"));
    const box = { x: 0, y: 0, width: 10, height: 10 };
    const components = [{ componentKey: "src/App.tsx#App", occurrence: 0, cropDigest: imageDigest, box }];
    const legacy = "v3:desktop";
    const current = "fedcba9876543210";
    store.recordScreenFrame({ checkpointId: first.id, stateId: state.id, profileId: "desktop", profileFingerprint: legacy, status: "captured",
      captureMode: "live", imageDigest, components });

    // The same profile id with new settings is a new lane: nothing before it to compare with.
    assert.equal(store.previousFrameImage(second.id, state.id, "desktop", current), undefined);
    assert.equal(store.previousComponentCrops(second.id, state.id, "desktop", current).size, 0);
    assert.equal(store.previousFrameImage(second.id, state.id, "desktop", legacy)?.checkpointId, first.id);
    assert.equal(store.previousComponentCrops(second.id, state.id, "desktop", legacy).size, 1);

    // Identical bytes in the new lane stay a captured first frame, even after relinking either lane.
    store.recordScreenFrame({ checkpointId: second.id, stateId: state.id, profileId: "desktop", profileFingerprint: current, status: "captured",
      captureMode: "live", imageDigest, components });
    assert.equal(store.relinkScreenHistory(state.id, "desktop", current), 0);
    assert.equal(store.relinkScreenHistory(state.id, "desktop", legacy), 0);
    assert.deepEqual(store.listScreenFrames(state.id, "desktop").map((frame) => [frame.profileFingerprint, frame.status, frame.unchangedFrom]),
      [[legacy, "captured", undefined], [current, "captured", undefined]]);
    assert.deepEqual(store.listComponentVersions("src/App.tsx#App").map((version) => version.unchangedFrom), [undefined, undefined]);
  } finally { cleanup(); }
});

test("capture runs record every attempt once, and milestones keep their frames", () => {
  const { root, store, cleanup } = fixture();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "one");
    const checkpoint = store.snapshot("baseline");
    assert.ok(checkpoint);
    const startedBefore = new Date(Date.now() - 1000).toISOString();
    const live = store.beginCaptureRun(checkpoint.id, "live");
    const offline = store.beginCaptureRun(checkpoint.id, "replayed");
    assert.deepEqual(store.listCaptureRuns().map((run) => [run.id, run.outcome]), [[offline, "running"], [live, "running"]]);
    store.finishCaptureRun(live, "completed", { captured: 2, unchanged: 1, notApplicable: 1 });
    store.finishCaptureRun(offline, "preview_unavailable", {}, "No dev server answered on the registered port");
    assert.throws(() => store.finishCaptureRun(live, "error"), /not running/);
    assert.throws(() => store.finishCaptureRun(live, "running" as never), /Invalid capture run result/);
    assert.throws(() => store.finishCaptureRun(offline, "completed", { captured: -1 }), /Invalid capture run result/);
    assert.throws(() => store.finishCaptureRun(offline, "completed", { surprise: 1 } as never), /Invalid capture run result/);
    assert.throws(() => store.beginCaptureRun("not-a-checkpoint", "live"), /Invalid capture run/);
    const runs = store.listCaptureRuns({ since: startedBefore });
    assert.deepEqual(runs.find((run) => run.id === live)?.counts, { captured: 2, unchanged: 1, notApplicable: 1 });
    assert.equal(runs.find((run) => run.id === offline)?.reason, "No dev server answered on the registered port");
    assert.ok(runs.every((run) => run.finishedAt));
    assert.deepEqual(store.listCaptureRuns({ since: new Date(Date.now() + 60_000).toISOString() }), []);
    assert.throws(() => store.listCaptureRuns({ since: "yesterday" }), /Invalid capture run filter/);

    const state = store.upsertUiState({ origin: "learned", route: "/", path: [], componentSet: hex("home") });
    const milestone = store.addMilestone({ checkpointId: checkpoint.id, name: "  Hero v2  ", note: "Tighter grid", verdict: "approved" });
    assert.equal(milestone.name, "Hero v2");
    assert.throws(() => store.addMilestone({ checkpointId: checkpoint.id, name: " ", verdict: "approved" }), /Invalid milestone/);
    assert.throws(() => store.addMilestone({ checkpointId: checkpoint.id, name: "x", verdict: "maybe" as never }), /Invalid milestone/);
    assert.throws(() => store.addMilestone({ checkpointId: "00000000-0000-4000-8000-000000000000", name: "x", verdict: "explored" }), /FOREIGN KEY/);
    assert.deepEqual(store.listMilestones(), [milestone]);

    const imageDigest = store.writeVisual(Buffer.from("milestone"));
    const render = { width: 1100, height: 900, dpr: 2, area: "viewport" as const };
    const base = { milestoneId: milestone.id, stateId: state.id, captureMode: "live" as const, render };
    store.recordMilestoneFrame({ ...base, kind: "sweep", label: "1100", status: "failed", reason: "Timeout" });
    store.recordMilestoneFrame({ ...base, kind: "sweep", label: "1100", status: "captured", imageDigest });
    store.recordMilestoneFrame({ ...base, kind: "sweep", label: "390", status: "captured", imageDigest });
    store.recordMilestoneFrame({ ...base, kind: "profile", label: "desktop", status: "not_applicable" });
    assert.throws(() => store.recordMilestoneFrame({ ...base, kind: "sweep", label: "1100", status: "failed" }), /UNIQUE constraint/, "a captured milestone frame is final");
    assert.throws(() => store.recordMilestoneFrame({ ...base, kind: "sweep", label: "wide", status: "failed" }), /Invalid milestone frame/);
    assert.throws(() => store.recordMilestoneFrame({ ...base, kind: "profile", label: "desktop", status: "captured" }), /CHECK constraint/);
    assert.deepEqual(store.listMilestoneFrames(milestone.id).map((frame) => [frame.kind, frame.label, frame.status]),
      [["profile", "desktop", "not_applicable"], ["sweep", "390", "captured"], ["sweep", "1100", "captured"]]);
    assert.equal(store.visualReferenced(imageDigest), true, "milestone images are servable");
  } finally { cleanup(); }
});

test("runs left running by a stopped process become interrupted errors; recent ones are left alone", () => {
  const { root, store, cleanup } = fixture();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "one");
    const checkpoint = store.snapshot("baseline");
    assert.ok(checkpoint);
    const old = store.beginCaptureRun(checkpoint.id, "live");
    const done = store.beginCaptureRun(checkpoint.id, "live");
    store.finishCaptureRun(done, "completed", { captured: 1 });
    const db = new DatabaseSync(join(root, ".rewindry", "index.sqlite"));
    try {
      db.prepare("UPDATE capture_runs SET started_at = ? WHERE id IN (?, ?)").run(new Date(Date.now() - 11 * 60_000).toISOString(), old, done);
    } finally { db.close(); }
    const recent = store.beginCaptureRun(checkpoint.id, "live");
    assert.equal(store.interruptCaptureRuns(10 * 60_000), 1);
    const byId = new Map(store.listCaptureRuns().map((run) => [run.id, run]));
    assert.deepEqual([byId.get(old)!.outcome, byId.get(old)!.reason], ["error", "Interrupted (daemon stopped)"]);
    assert.ok(byId.get(old)!.finishedAt);
    assert.equal(byId.get(done)!.outcome, "completed");
    assert.equal(byId.get(recent)!.outcome, "running");
    assert.equal(store.interruptCaptureRuns(10 * 60_000), 0, "a second sweep changes nothing");
    assert.throws(() => store.interruptCaptureRuns(-1), /Invalid capture run age/);
  } finally { cleanup(); }
});
