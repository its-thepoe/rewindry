import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, isAbsolute, join, matchesGlob, relative, sep } from "node:path";
import { migrateCheckpointFiles } from "./migration-002-checkpoint-files.ts";
import { migrateUiHistory } from "./migration-003-ui-history.ts";
import { migrateCaptureLanes } from "./migration-004-capture-lanes.ts";
import { pixelDigest } from "./image-codec.ts";
import { decodePng } from "./png.ts";

export type CheckpointKind = "baseline" | "agent_turn" | "unattributed_group";
export type CheckpointFile = { path: string; digest: string; size: number };
export type Checkpoint = {
  id: string;
  kind: CheckpointKind;
  createdAt: string;
  digest: string;
  files: CheckpointFile[];
  turnKey?: string;
  overlap?: boolean;
  checkoutId?: string;
  appId?: string | null;
  uncapturedInputClasses?: string[];
};

export type UiStateOrigin = "learned" | "configured";
export type UiState = {
  id: string;
  origin: UiStateOrigin;
  route: string;
  path: unknown[];
  componentSet: string;
  components: string[];
  modules: string[];
  status: "active" | "path_broken";
  firstSeenAt: string;
  lastSeenAt: string;
  // Set for screens declared in rewindry.capture.json `screens[]`.
  declaredId?: string;
};
export type UiStateInput = {
  origin: UiStateOrigin; route: string; path: unknown[]; componentSet: string; components?: string[]; modules?: string[];
};
export type FrameStatus = "captured" | "unchanged" | "path_broken" | "skipped" | "failed" | "not_applicable";
export type ImageFormat = "png" | "webp";
export const REASON_CODES = [
  "selector_missing", "click_path_failed", "route_error", "timeout", "page_error", "compiler_error",
  "over_budget", "storage_full", "declared_not_applicable", "other",
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];
// What produced a frame. Stored as JSON beside the frame so a viewer can show it and a later lane change
// can be explained; the profile fingerprint, not this object, decides which frames are comparable.
export type RenderInfo = {
  width?: number; height?: number; dpr?: number; isMobile?: boolean; hasTouch?: boolean;
  area?: "viewport" | "full_page" | "element"; browser?: string; platform?: string;
};
export type VisualBox = { x: number; y: number; width: number; height: number };
export type ComponentVersionInput = {
  componentKey: string; occurrence: number; cropDigest: string; unchangedFrom?: string; box: VisualBox;
  pixelDigest?: string; imageFormat?: ImageFormat;
};
export type ScreenFrameInput = {
  checkpointId: string; stateId: string; profileId: string; status: FrameStatus; captureMode: "live" | "replayed";
  // The lane this frame belongs to; see legacyProfileFingerprint. History and dedup never cross lanes.
  profileFingerprint: string;
  imageDigest?: string; unchangedFrom?: string; reason?: string; components?: ComponentVersionInput[];
  // `imageFormat` defaults to "png" when an image is given: every image written before WebP support is a PNG.
  pixelDigest?: string; imageFormat?: ImageFormat; reasonCode?: ReasonCode; render?: RenderInfo;
};
export type ScreenFrame = Omit<ScreenFrameInput, "components"> & { capturedAt: string };
export type ComponentVersion = ComponentVersionInput & {
  checkpointId: string; stateId: string; profileId: string; profileFingerprint: string; captureMode: "live" | "replayed";
  // The render settings of the frame the crop was cut from.
  render?: RenderInfo;
};
export type CaptureRunMode = "live" | "replayed" | "milestone";
export type CaptureRunOutcome = "running" | "completed" | "preview_unavailable" | "source_moved" | "error";
export const CAPTURE_RUN_COUNTS = ["captured", "unchanged", "broken", "notApplicable", "skipped", "failed", "retired"] as const;
export type CaptureRunCounts = Partial<Record<(typeof CAPTURE_RUN_COUNTS)[number], number>>;
export type CaptureRun = {
  id: string; checkpointId: string; captureMode: CaptureRunMode; startedAt: string; finishedAt?: string;
  outcome: CaptureRunOutcome; reason?: string; counts: CaptureRunCounts;
};
export const MILESTONE_VERDICTS = ["explored", "rejected", "approved", "shipped"] as const;
export type MilestoneVerdict = (typeof MILESTONE_VERDICTS)[number];
export type Milestone = { id: string; checkpointId: string; name: string; note?: string; verdict: MilestoneVerdict; createdAt: string };
export type MilestoneFrameInput = {
  milestoneId: string; stateId: string; kind: "profile" | "sweep"; label: string;
  status: "captured" | "path_broken" | "failed" | "not_applicable"; captureMode: "live" | "replayed";
  imageDigest?: string; render: RenderInfo; reason?: string;
};
export type MilestoneFrame = MilestoneFrameInput;

// A milestone's name is 1 to 120 characters and its note at most 2,000, both trimmed; the verdict is one of four.
// Checked before any capture starts, so a bad name never costs a capture run.
export function checkMilestoneInput(input: { checkpointId: string; name: unknown; note?: unknown; verdict: unknown }): { name: string; note?: string } {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const note = typeof input.note === "string" && input.note.trim() ? input.note.trim() : undefined;
  if (!CHECKPOINT_ID.test(input.checkpointId) || name.length < 1 || name.length > 120 ||
      (input.note !== undefined && typeof input.note !== "string") || (note?.length ?? 0) > 2000 ||
      !MILESTONE_VERDICTS.includes(input.verdict as MilestoneVerdict)) throw new Error("Invalid milestone");
  return { name, ...(note ? { note } : {}) };
}

// Frames written before schema v4, and frames from profiles whose settings have not changed since, share the
// lane `v3:<profile id>`. New profile settings get a hashed fingerprint (Phase 3 of plan 004).
export function legacyProfileFingerprint(profileId: string): string {
  return `v3:${profileId}`;
}

type Manifest = Checkpoint & { schemaVersion: 1; includePolicyVersion: 1 };
type CapturedFile = CheckpointFile & { bytes: Buffer };

const DEFAULT_INCLUDE = [
  "src/**", "public/**", "app/**", "pages/**", "components/**", "styles/**",
  "assets/**", "lib/**", "client/**", "index.html", "package.json", "*lock*",
  "vite.config.*", "postcss.config.*", "tailwind.config.*", "tsconfig*.json",
  "jsconfig*.json", "*.config.css", "*.css",
  // Records which capture settings each checkpoint was made with (backfill still uses today's file).
  "rewindry.capture.json",
];
// `preview.viteConfig` names a project's Vite config when it is not `vite.config.*`, such as
// `vite.demo-site.config.ts`. It must be a plain project-relative script path.
const VITE_CONFIG_PATH = /^(?![./])(?!.*\.\.)[\w.-]+(?:\/[\w.-]+)*\.(?:[cm]?[jt]s)$/;
export const VITE_CONFIG_LOADERS = ["bundle", "runner", "native"] as const;
export type ViteConfigChoice = { file?: string; loader?: (typeof VITE_CONFIG_LOADERS)[number] };

export function namedViteConfig(preview: { viteConfig?: unknown; viteConfigLoader?: unknown } | undefined): ViteConfigChoice {
  const choice: ViteConfigChoice = {};
  if (preview?.viteConfig !== undefined) {
    if (typeof preview.viteConfig !== "string" || preview.viteConfig.length > 200 || !VITE_CONFIG_PATH.test(preview.viteConfig)) {
      throw new Error("Invalid preview.viteConfig: use a project-relative .ts or .js path");
    }
    choice.file = preview.viteConfig;
  }
  if (preview?.viteConfigLoader !== undefined) {
    if (!VITE_CONFIG_LOADERS.includes(preview.viteConfigLoader as never)) {
      throw new Error(`Invalid preview.viteConfigLoader: use ${VITE_CONFIG_LOADERS.join(", ")}`);
    }
    choice.loader = preview.viteConfigLoader as ViteConfigChoice["loader"];
  }
  return choice;
}

const DEFAULT_EXCLUDE = [".rewindry/**", ".git/**", "node_modules/**", "dist/**", "build/**", "coverage/**"];
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_SOURCE_BYTES = 512 * 1024 * 1024;
const HEX_SHA256 = /^[a-f0-9]{64}$/;
const CHECKPOINT_ID = /^[a-f0-9-]{36}$/;
const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const FRAME_STATUSES = ["captured", "unchanged", "path_broken", "skipped", "failed", "not_applicable"];
const PROFILE_FINGERPRINT = /^(?:v3:[a-z0-9][a-z0-9-]{0,47}|[a-f0-9]{16})$/;
const IMAGE_FORMATS = ["png", "webp"];
const MAX_RENDER_JSON = 2048;
const SWEEP_WIDTH = /^[1-9][0-9]{1,4}$/;
const MAX_STATE_PATH_BYTES = 64 * 1024;
const MAX_STATE_MODULES = 2_000;
const UNCAPTURED_INPUT_CLASSES = [
  "private or excluded files", "installed dependencies and build output",
  "browser and process state", "remote services",
];

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function syncDirectory(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function atomicWrite(path: string, bytes: Buffer | string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, bytes, { flag: "wx" });
    const fd = openSync(temp, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path);
    syncDirectory(dirname(path));
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function isPrivatePath(path: string): boolean {
  return path.split("/").some((part) =>
    part === ".env" || part.startsWith(".env.") ||
    /(?:secret|credential|private[-_]?key)/i.test(part) ||
    /\.(?:pem|p12|pfx|key)$/i.test(part),
  );
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export class WorkspaceStore {
  private readonly root: string;
  private readonly storage: string;
  private db?: DatabaseSync;
  private include = DEFAULT_INCLUDE;
  private exclude = DEFAULT_EXCLUDE;
  private maxFileBytes = MAX_FILE_BYTES;
  // Patterns are fixed after construction; compiling every glob for every path on each scan dominated rescans.
  private readonly eligibility = new Map<string, boolean>();
  private maxSourceBytes = MAX_SOURCE_BYTES;

  constructor(root: string) {
    this.root = realpathSync(root);
    this.storage = join(this.root, ".rewindry");
  }

  initialize(): void {
    if (existsSync(this.storage) && lstatSync(this.storage).isSymbolicLink()) {
      throw new Error("Storage directory cannot be a symlink");
    }
    mkdirSync(this.storage, { recursive: true });
    for (const name of ["objects", "manifests"]) {
      const path = join(this.storage, name);
      if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
        throw new Error(`Storage ${name} cannot be a symlink`);
      }
      mkdirSync(path, { recursive: true });
    }
    const configPath = join(this.storage, "config.json");
    if (existsSync(configPath)) {
      if (!lstatSync(configPath).isFile()) throw new Error("Invalid store config");
      const config = JSON.parse(readFileSync(configPath, "utf8")) as {
        capture?: { include?: unknown; exclude?: unknown; maxFileBytes?: unknown; maxSourceBytes?: unknown };
        preview?: { viteConfig?: unknown; viteConfigLoader?: unknown };
      };
      const capture = config.capture;
      if (capture?.include !== undefined) this.include = this.readPatterns(capture.include);
      // A named Vite config is saved with each checkpoint so backfill can serve old source with it.
      const viteConfig = namedViteConfig(config.preview).file;
      if (viteConfig && !this.include.includes(viteConfig)) this.include = [...this.include, viteConfig];
      if (capture?.exclude !== undefined) this.exclude = [...DEFAULT_EXCLUDE, ...this.readPatterns(capture.exclude)];
      if (capture?.maxFileBytes !== undefined) {
        if (!Number.isSafeInteger(capture.maxFileBytes) || (capture.maxFileBytes as number) < 1) {
          throw new Error("Invalid maxFileBytes");
        }
        this.maxFileBytes = capture.maxFileBytes as number;
      }
      if (capture?.maxSourceBytes !== undefined) {
        if (!Number.isSafeInteger(capture.maxSourceBytes) || (capture.maxSourceBytes as number) < 1) {
          throw new Error("Invalid maxSourceBytes");
        }
        this.maxSourceBytes = capture.maxSourceBytes as number;
      }
    }
    this.db?.close();
    const indexPath = join(this.storage, "index.sqlite");
    if (existsSync(indexPath) && lstatSync(indexPath).isSymbolicLink()) {
      throw new Error("Store index cannot be a symlink");
    }
    const db = new DatabaseSync(indexPath);
    // The Vite plugin and the daemon can both write; wait briefly for the other's lock instead of failing.
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    const version = db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (version.user_version > 4) {
      db.close();
      throw new Error(`Unsupported store schema version ${version.user_version}`);
    }
    if (version.user_version === 0) db.exec(`
      BEGIN;
      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        created_at TEXT NOT NULL,
        digest TEXT NOT NULL,
        turn_key TEXT,
        manifest_path TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS checkpoints_created_at ON checkpoints(created_at, id);
      CREATE UNIQUE INDEX IF NOT EXISTS checkpoints_turn_key ON checkpoints(turn_key) WHERE turn_key IS NOT NULL;
      PRAGMA user_version = 1;
      COMMIT;
    `);
    this.db = db;
    try {
      if (version.user_version < 2) migrateCheckpointFiles(db, (id) =>
        this.readManifestAt(join(this.storage, "manifests", `${id}.json`), id).files);
      if (version.user_version < 3) migrateUiHistory(db);
      if (version.user_version < 4) migrateCaptureLanes(db);
    } catch (error) {
      this.db = undefined;
      db.close();
      throw error;
    }
  }

  snapshot(kind: CheckpointKind, turnKey?: string, metadata?: { overlap?: boolean }): Checkpoint | null {
    const db = this.database();
    if (!(["baseline", "agent_turn", "unattributed_group"] as string[]).includes(kind)) {
      throw new Error("Invalid checkpoint kind");
    }
    if (turnKey !== undefined && (!turnKey || kind !== "agent_turn")) {
      throw new Error("turnKey requires an agent turn");
    }
    if (metadata?.overlap && kind !== "unattributed_group") throw new Error("Overlap requires a grouped checkpoint");
    if (turnKey && db.prepare("SELECT id FROM checkpoints WHERE turn_key = ?").get(turnKey)) return null;

    let files = this.scan();
    // A write during enumeration must not publish a mixed tree.
    for (let attempt = 0; attempt < 3; attempt++) {
      const next = this.scan();
      if (this.treeDigest(files) === this.treeDigest(next)) break;
      if (attempt === 2) throw new Error("Source changed while creating checkpoint");
      files = next;
    }
    const digest = this.treeDigest(files);
    const latest = db.prepare("SELECT digest FROM checkpoints ORDER BY created_at DESC, rowid DESC LIMIT 1").get() as
      | { digest: string } | undefined;
    if (latest?.digest === digest) return null;

    const newObjects = new Map(files.map((file) => [file.digest, file.size]));
    for (const objectDigest of newObjects.keys()) {
      if (existsSync(this.objectPath(objectDigest))) newObjects.delete(objectDigest);
    }
    const neededBytes = [...newObjects.values()].reduce((total, size) => total + size, 0);
    if (this.sourceStorageBytes() + neededBytes > this.maxSourceBytes) {
      throw new Error(`Source storage budget exceeded (${this.maxSourceBytes} bytes); capture paused`);
    }
    for (const file of files) this.writeObject(file);
    const id = randomUUID();
    const checkout = db.prepare("SELECT id FROM checkpoints ORDER BY created_at, rowid LIMIT 1").get() as
      | { id: string } | undefined;
    const checkpoint: Checkpoint = {
      id, kind, createdAt: new Date().toISOString(), digest,
      files: files.map(({ path, digest: blobDigest, size }) => ({ path, digest: blobDigest, size })),
      checkoutId: checkout?.id ?? id,
      appId: this.configuredAppId(),
      uncapturedInputClasses: [...UNCAPTURED_INPUT_CLASSES],
      ...(turnKey ? { turnKey } : {}),
      ...(metadata?.overlap ? { overlap: true } : {}),
    };
    const manifest: Manifest = { schemaVersion: 1, includePolicyVersion: 1, ...checkpoint };
    const manifestPath = join(this.storage, "manifests", `${checkpoint.id}.json`);
    atomicWrite(manifestPath, JSON.stringify(manifest));
    this.verifyManifest(manifest);
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("INSERT INTO checkpoints (id, kind, created_at, digest, turn_key, manifest_path) VALUES (?, ?, ?, ?, ?, ?)")
        .run(checkpoint.id, kind, checkpoint.createdAt, digest, turnKey ?? null, `manifests/${checkpoint.id}.json`);
      const insertFile = db.prepare("INSERT INTO checkpoint_files (checkpoint_id, path, digest, size) VALUES (?, ?, ?, ?)");
      for (const file of checkpoint.files) insertFile.run(checkpoint.id, file.path, file.digest, file.size);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return checkpoint;
  }

  list(): Checkpoint[] {
    const rows = this.database().prepare("SELECT id FROM checkpoints ORDER BY created_at, rowid").all() as { id: string }[];
    return rows.map(({ id }) => this.getManifest(id));
  }

  readFile(id: string, relativePath: string): Buffer {
    if (!CHECKPOINT_ID.test(id) || !this.validRelativePath(relativePath)) throw new Error("Invalid checkpoint path");
    const indexed = this.database().prepare("SELECT digest, size FROM checkpoint_files WHERE checkpoint_id = ? AND path = ?")
      .get(id, relativePath) as { digest: string; size: number } | undefined;
    if (!indexed) throw new Error("File not present in checkpoint");
    const manifest = this.getManifest(id);
    const file = manifest.files.find((entry) => entry.path === relativePath);
    if (!file || file.digest !== indexed.digest || file.size !== indexed.size) throw new Error("Checkpoint path index corrupt");
    return this.readObject(file);
  }

  listPathHistory(relativePath: string): string[] {
    if (!this.validRelativePath(relativePath)) throw new Error("Invalid checkpoint path");
    return (this.database().prepare(`
      SELECT checkpoint_id FROM checkpoint_files
      JOIN checkpoints ON checkpoints.id = checkpoint_files.checkpoint_id
      WHERE path = ? ORDER BY checkpoints.created_at, checkpoints.rowid
    `).all(relativePath) as { checkpoint_id: string }[]).map((row) => row.checkpoint_id);
  }

  rebaseManifestPaths(previousRoot: string): number {
    const db = this.database();
    const rows = db.prepare("SELECT id, manifest_path FROM checkpoints").all() as
      { id: string; manifest_path: string }[];
    const updates: { id: string; path: string }[] = [];
    for (const row of rows) {
      const previous = join(previousRoot, ".rewindry", "manifests", `${row.id}.json`);
      const current = join(this.storage, "manifests", `${row.id}.json`);
      const relativePath = `manifests/${row.id}.json`;
      if (row.manifest_path !== previous && row.manifest_path !== current && row.manifest_path !== relativePath) {
        throw new Error("Checkpoint manifest path cannot be rebased");
      }
      this.verifyManifest(this.readManifestAt(current, row.id));
      if (row.manifest_path !== relativePath) updates.push({ id: row.id, path: relativePath });
    }
    if (!updates.length) return 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      const update = db.prepare("UPDATE checkpoints SET manifest_path = ? WHERE id = ?");
      for (const row of updates) update.run(row.path, row.id);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return updates.length;
  }

  currentDigest(): string {
    this.database();
    return this.treeDigest(this.scan());
  }

  sourceStorageBytes(): number {
    this.database();
    const objects = join(this.storage, "objects");
    let bytes = 0;
    for (const prefix of readdirSync(objects, { withFileTypes: true })) {
      if (prefix.isSymbolicLink()) throw new Error("Object directory is a symlink");
      if (!prefix.isDirectory() || !/^[a-f0-9]{2}$/.test(prefix.name)) continue;
      const directory = join(objects, prefix.name);
      if (lstatSync(directory).isSymbolicLink()) throw new Error("Object directory is a symlink");
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!HEX_SHA256.test(entry.name)) continue;
        const path = join(directory, entry.name);
        const stat = lstatSync(path);
        if (!stat.isFile()) throw new Error("Invalid source object");
        bytes += stat.size;
      }
    }
    return bytes;
  }

  sourceBudgetBytes(): number {
    return this.maxSourceBytes;
  }

  upsertUiState(input: UiStateInput, options?: { maxStates?: number }): UiState {
    const db = this.database();
    if (!["learned", "configured"].includes(input.origin)) throw new Error("Invalid UI state origin");
    if (typeof input.route !== "string" || !input.route.startsWith("/") || input.route.length > 2_048) {
      throw new Error("Invalid UI state route");
    }
    if (!HEX_SHA256.test(input.componentSet)) throw new Error("Invalid UI state component set");
    const pathJson = JSON.stringify(input.path);
    if (!Array.isArray(input.path) || Buffer.byteLength(pathJson) > MAX_STATE_PATH_BYTES) throw new Error("Invalid UI state path");
    const modules = input.modules ?? [];
    if (!Array.isArray(modules) || modules.length > MAX_STATE_MODULES ||
        !modules.every((module) => typeof module === "string" && this.validRelativePath(module))) {
      throw new Error("Invalid UI state modules");
    }
    const components = input.components ?? [];
    if (!Array.isArray(components) || components.length > MAX_STATE_MODULES ||
        !components.every((key) => typeof key === "string" && key.length > 0 && key.length <= 512)) {
      throw new Error("Invalid UI state components");
    }
    const now = new Date().toISOString();
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = db.prepare("SELECT id, path_json, status FROM ui_states WHERE route = ? AND component_set = ?")
        .get(input.route, input.componentSet) as { id: string; path_json: string; status: string } | undefined;
      if (existing) {
        // Keep the shortest working path; any working path repairs a broken one.
        const replacePath = existing.status === "path_broken" ||
          input.path.length < (JSON.parse(existing.path_json) as unknown[]).length;
        db.prepare(`UPDATE ui_states SET path_json = ?, components_json = ?, modules_json = ?, status = 'active', last_seen_at = ? WHERE id = ?`)
          .run(replacePath ? pathJson : existing.path_json, JSON.stringify(components), JSON.stringify(modules), now, existing.id);
      } else {
        const maxStates = options?.maxStates;
        if (maxStates !== undefined) {
          const { count } = db.prepare("SELECT COUNT(*) AS count FROM ui_states").get() as { count: number };
          if (count >= maxStates) {
            // Evict the least recently seen learned state that has no history; never delete captured history.
            const victim = db.prepare(`SELECT id FROM ui_states WHERE origin = 'learned'
              AND NOT EXISTS (SELECT 1 FROM screen_frames WHERE screen_frames.state_id = ui_states.id)
              ORDER BY last_seen_at, id LIMIT 1`).get() as { id: string } | undefined;
            if (!victim) throw new Error("UI state limit reached");
            db.prepare("DELETE FROM ui_states WHERE id = ?").run(victim.id);
          }
        }
        db.prepare(`INSERT INTO ui_states (id, origin, route, path_json, component_set, components_json, modules_json, status, first_seen_at, last_seen_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`)
          .run(randomUUID(), input.origin, input.route, pathJson, input.componentSet, JSON.stringify(components), JSON.stringify(modules), now, now);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return this.listUiStates().find((state) => state.route === input.route && state.componentSet === input.componentSet)!;
  }

  listUiStates(): UiState[] {
    const rows = this.database().prepare("SELECT * FROM ui_states ORDER BY last_seen_at DESC, id").all() as Record<string, string>[];
    return rows.map((row) => ({
      id: row.id!, origin: row.origin as UiStateOrigin, route: row.route!,
      path: JSON.parse(row.path_json!) as unknown[], componentSet: row.component_set!,
      components: JSON.parse(row.components_json!) as string[],
      modules: JSON.parse(row.modules_json!) as string[], status: row.status as UiState["status"],
      firstSeenAt: row.first_seen_at!, lastSeenAt: row.last_seen_at!,
      ...(row.declared_id ? { declaredId: row.declared_id } : {}),
    }));
  }

  // A screen declared in rewindry.capture.json is identified by its id, not by what it renders: it keeps one
  // history even when its route changes. Its component set is derived from the id so it never merges with a
  // learned state. A screen later removed from the file keeps its row and history; it is simply not captured.
  upsertDeclaredScreen(declaredId: string, route: string): UiState {
    if (!PROFILE_ID.test(declaredId)) throw new Error("Invalid declared screen id");
    if (typeof route !== "string" || !route.startsWith("/") || route.startsWith("//") || route.length > 2_048) throw new Error("Invalid UI state route");
    const db = this.database();
    const now = new Date().toISOString();
    const existing = db.prepare("SELECT id FROM ui_states WHERE declared_id = ?").get(declaredId) as { id: string } | undefined;
    if (existing) {
      db.prepare("UPDATE ui_states SET route = ?, last_seen_at = ? WHERE id = ?").run(route, now, existing.id);
    } else {
      db.prepare(`INSERT INTO ui_states (id, origin, route, path_json, component_set, components_json, modules_json, status, first_seen_at, last_seen_at, declared_id)
        VALUES (?, 'configured', ?, '[]', ?, '[]', '[]', 'active', ?, ?, ?)`)
        .run(randomUUID(), route, sha256(`declared:${declaredId}`), now, now, declaredId);
    }
    return this.listUiStates().find((state) => state.declaredId === declaredId)!;
  }

  markUiStatePathBroken(id: string): void {
    this.setUiStateStatus(id, "path_broken");
  }

  setUiStateStatus(id: string, status: UiState["status"]): void {
    if (status !== "active" && status !== "path_broken") throw new Error("Invalid UI state status");
    const result = this.database().prepare("UPDATE ui_states SET status = ? WHERE id = ?").run(status, id);
    if (!result.changes) throw new Error("UI state not found");
  }

  // What a replay actually rendered; identity (route + component set) is unchanged.
  updateUiStateComponents(id: string, components: string[]): void {
    if (!Array.isArray(components) || components.length > MAX_STATE_MODULES ||
        !components.every((key) => typeof key === "string" && key.length > 0 && key.length <= 512)) {
      throw new Error("Invalid UI state components");
    }
    const result = this.database().prepare("UPDATE ui_states SET components_json = ? WHERE id = ?").run(JSON.stringify(components), id);
    if (!result.changes) throw new Error("UI state not found");
  }

  // When each state last produced an image (new or unchanged), for fair selection under the frame budget.
  lastRenderedTimes(): Map<string, string> {
    const rows = this.database().prepare("SELECT state_id, max(captured_at) AS at FROM screen_frames WHERE status IN ('captured', 'unchanged') GROUP BY state_id")
      .all() as { state_id: string; at: string }[];
    return new Map(rows.map((row) => [row.state_id, row.at]));
  }

  // Learned screens retired from capture: still marked broken, and their path failed at every breakpoint in each of the
  // last `attempts` live updates that tried them. Visiting the screen again relearns its path and makes it active.
  retiredStateIds(attempts = 3): Set<string> {
    const rows = this.database().prepare(`
      SELECT ui_states.id AS stateId, MAX(screen_frames.status IN ('captured', 'unchanged')) AS rendered
      FROM ui_states
        JOIN screen_frames ON screen_frames.state_id = ui_states.id
        JOIN checkpoints ON checkpoints.id = screen_frames.checkpoint_id
      WHERE ui_states.status = 'path_broken' AND screen_frames.capture_mode = 'live'
        AND screen_frames.status IN ('captured', 'unchanged', 'path_broken')
      GROUP BY ui_states.id, checkpoints.rowid
      ORDER BY ui_states.id, checkpoints.rowid DESC`).all() as { stateId: string; rendered: number }[];
    const recent = new Map<string, number[]>();
    for (const row of rows) {
      const list = recent.get(row.stateId) ?? [];
      if (list.length < attempts) list.push(row.rendered);
      recent.set(row.stateId, list);
    }
    return new Set([...recent].filter(([, list]) => list.length === attempts && list.every((rendered) => !rendered)).map(([id]) => id));
  }

  // A frame with an image (captured or unchanged) is final; unreachable, failed and skipped frames are retried by a later run.
  hasRenderedScreenFrame(checkpointId: string, stateId: string, profileId: string): boolean {
    return !!this.database().prepare(`SELECT 1 FROM screen_frames WHERE checkpoint_id = ? AND state_id = ? AND profile_id = ?
      AND status IN ('captured', 'unchanged')`).get(checkpointId, stateId, profileId);
  }

  // Dedup at write time compares with the nearest earlier image, so a checkpoint written after a later one (backfill)
  // leaves identical later images marked as changes. This walks one screen at one breakpoint in checkpoint order and
  // marks every image identical to the one before it as unchanged from the first of that run; it never alters images.
  // Only one lane (profile fingerprint) is walked: frames from other profile settings are not iterations of it.
  relinkScreenHistory(stateId: string, profileId: string, profileFingerprint: string): number {
    const db = this.database();
    // Old PNG rows get their pixel digest first, outside the write transaction below (decoding can be slow).
    this.ensurePixelDigests(stateId, profileId, profileFingerprint);
    let updated = 0;
    const relink = <T extends { checkpointId: string; digest: string; unchangedFrom: string | null }>(rows: T[], write: (row: T, from: string | null) => void, series: (row: T) => string) => {
      const runs = new Map<string, { digest: string; start: string }>();
      for (const row of rows) {
        const key = series(row);
        const previous = runs.get(key);
        const from = previous && previous.digest === row.digest ? previous.start : null;
        if (!from) runs.set(key, { digest: row.digest, start: row.checkpointId });
        if (from !== row.unchangedFrom) {
          write(row, from);
          updated++;
        }
      }
    };
    db.exec("BEGIN IMMEDIATE");
    try {
      const frames = db.prepare(`
        SELECT screen_frames.checkpoint_id AS checkpointId, coalesce(pixel_digest, 'blob:' || image_digest) AS digest, unchanged_from AS unchangedFrom FROM screen_frames
        JOIN checkpoints ON checkpoints.id = screen_frames.checkpoint_id
        WHERE state_id = ? AND profile_id = ? AND profile_fingerprint = ? AND image_digest IS NOT NULL ORDER BY checkpoints.rowid`)
        .all(stateId, profileId, profileFingerprint) as { checkpointId: string; digest: string; unchangedFrom: string | null }[];
      const frameUpdate = db.prepare("UPDATE screen_frames SET status = ?, unchanged_from = ? WHERE checkpoint_id = ? AND state_id = ? AND profile_id = ?");
      relink(frames, (row, from) => frameUpdate.run(from ? "unchanged" : "captured", from, row.checkpointId, stateId, profileId), () => "frame");
      const versions = db.prepare(`
        SELECT component_versions.checkpoint_id AS checkpointId, component_key AS componentKey, occurrence,
          coalesce(component_versions.pixel_digest, 'blob:' || crop_digest) AS digest,
          component_versions.unchanged_from AS unchangedFrom FROM component_versions
        JOIN checkpoints ON checkpoints.id = component_versions.checkpoint_id
        JOIN screen_frames ON screen_frames.checkpoint_id = component_versions.checkpoint_id
          AND screen_frames.state_id = component_versions.state_id AND screen_frames.profile_id = component_versions.profile_id
        WHERE component_versions.state_id = ? AND component_versions.profile_id = ? AND screen_frames.profile_fingerprint = ?
        ORDER BY checkpoints.rowid`)
        .all(stateId, profileId, profileFingerprint) as { checkpointId: string; componentKey: string; occurrence: number; digest: string; unchangedFrom: string | null }[];
      const versionUpdate = db.prepare(`UPDATE component_versions SET unchanged_from = ?
        WHERE checkpoint_id = ? AND state_id = ? AND profile_id = ? AND component_key = ? AND occurrence = ?`);
      relink(versions, (row, from) => versionUpdate.run(from, row.checkpointId, stateId, profileId, row.componentKey, row.occurrence),
        (row) => `${row.componentKey}#${row.occurrence}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return updated;
  }

  // The latest frame with an image in the same lane from a checkpoint before the given one, for deduplication.
  previousFrameImage(checkpointId: string, stateId: string, profileId: string, profileFingerprint: string):
    { checkpointId: string; imageDigest: string; imageFormat: ImageFormat; pixelDigest?: string; unchangedFrom?: string } | undefined {
    this.ensurePixelDigests(stateId, profileId, profileFingerprint);
    const row = this.database().prepare(`
      SELECT screen_frames.checkpoint_id, image_digest, image_format, pixel_digest, unchanged_from FROM screen_frames
      JOIN checkpoints ON checkpoints.id = screen_frames.checkpoint_id
      WHERE state_id = ? AND profile_id = ? AND profile_fingerprint = ? AND image_digest IS NOT NULL
        AND checkpoints.rowid < (SELECT rowid FROM checkpoints WHERE id = ?)
      ORDER BY checkpoints.rowid DESC LIMIT 1
    `).get(stateId, profileId, profileFingerprint, checkpointId) as
      { checkpoint_id: string; image_digest: string; image_format: ImageFormat; pixel_digest: string | null; unchanged_from: string | null } | undefined;
    return row ? {
      checkpointId: row.checkpoint_id, imageDigest: row.image_digest, imageFormat: row.image_format,
      ...(row.pixel_digest ? { pixelDigest: row.pixel_digest } : {}),
      ...(row.unchanged_from ? { unchangedFrom: row.unchanged_from } : {}),
    } : undefined;
  }

  // The latest version of each component instance in a state/profile lane before the given checkpoint.
  previousComponentCrops(checkpointId: string, stateId: string, profileId: string, profileFingerprint: string):
    Map<string, { checkpointId: string; cropDigest: string; imageFormat: ImageFormat; pixelDigest?: string; unchangedFrom?: string }> {
    this.ensurePixelDigests(stateId, profileId, profileFingerprint);
    const rows = this.database().prepare(`
      SELECT component_versions.checkpoint_id, component_key, occurrence, crop_digest, component_versions.image_format,
        component_versions.pixel_digest, component_versions.unchanged_from FROM component_versions
      JOIN checkpoints ON checkpoints.id = component_versions.checkpoint_id
      JOIN screen_frames ON screen_frames.checkpoint_id = component_versions.checkpoint_id
        AND screen_frames.state_id = component_versions.state_id AND screen_frames.profile_id = component_versions.profile_id
      WHERE component_versions.state_id = ? AND component_versions.profile_id = ? AND screen_frames.profile_fingerprint = ?
        AND checkpoints.rowid < (SELECT rowid FROM checkpoints WHERE id = ?)
      ORDER BY checkpoints.rowid
    `).all(stateId, profileId, profileFingerprint, checkpointId) as {
      checkpoint_id: string; component_key: string; occurrence: number; crop_digest: string; image_format: ImageFormat;
      pixel_digest: string | null; unchanged_from: string | null;
    }[];
    const latest = new Map<string, { checkpointId: string; cropDigest: string; imageFormat: ImageFormat; pixelDigest?: string; unchangedFrom?: string }>();
    for (const row of rows) {
      latest.set(`${row.component_key}@${row.occurrence}`, {
        checkpointId: row.checkpoint_id, cropDigest: row.crop_digest, imageFormat: row.image_format,
        ...(row.pixel_digest ? { pixelDigest: row.pixel_digest } : {}),
        ...(row.unchanged_from ? { unchangedFrom: row.unchanged_from } : {}),
      });
    }
    return latest;
  }

  // Frames and crops written before pixel digests (schema v3) have only a PNG blob digest. This decodes each such
  // PNG once and stores its pixel digest, so new captures dedup against old ones by pixels. Reads that write are
  // kept here. Each update is a single statement (no long transaction against the Vite plugin's writes). An image
  // that cannot be decoded keeps a null digest and is compared by its blob digest instead.
  ensurePixelDigests(stateId: string, profileId: string, profileFingerprint: string): number {
    const db = this.database();
    const frames = db.prepare(`SELECT checkpoint_id, image_digest FROM screen_frames WHERE state_id = ? AND profile_id = ?
      AND profile_fingerprint = ? AND image_digest IS NOT NULL AND pixel_digest IS NULL`).all(stateId, profileId, profileFingerprint) as
      { checkpoint_id: string; image_digest: string }[];
    const crops = db.prepare(`SELECT component_versions.checkpoint_id, component_key, occurrence, crop_digest FROM component_versions
      JOIN screen_frames ON screen_frames.checkpoint_id = component_versions.checkpoint_id
        AND screen_frames.state_id = component_versions.state_id AND screen_frames.profile_id = component_versions.profile_id
      WHERE component_versions.state_id = ? AND component_versions.profile_id = ? AND screen_frames.profile_fingerprint = ?
        AND component_versions.pixel_digest IS NULL`).all(stateId, profileId, profileFingerprint) as
      { checkpoint_id: string; component_key: string; occurrence: number; crop_digest: string }[];
    if (!frames.length && !crops.length) return 0;
    const decoded = new Map<string, string | null>();
    const digestOf = (blob: string) => {
      if (!decoded.has(blob)) {
        try { decoded.set(blob, pixelDigest(decodePng(this.readVisual(blob)))); } catch { decoded.set(blob, null); }
      }
      return decoded.get(blob)!;
    };
    let filled = 0;
    const frameUpdate = db.prepare(`UPDATE screen_frames SET pixel_digest = ? WHERE checkpoint_id = ? AND state_id = ? AND profile_id = ? AND pixel_digest IS NULL`);
    for (const row of frames) {
      const digest = digestOf(row.image_digest);
      if (digest) filled += Number(frameUpdate.run(digest, row.checkpoint_id, stateId, profileId).changes);
    }
    const cropUpdate = db.prepare(`UPDATE component_versions SET pixel_digest = ? WHERE checkpoint_id = ? AND state_id = ? AND profile_id = ?
      AND component_key = ? AND occurrence = ? AND pixel_digest IS NULL`);
    for (const row of crops) {
      const digest = digestOf(row.crop_digest);
      if (digest) filled += Number(cropUpdate.run(digest, row.checkpoint_id, stateId, profileId, row.component_key, row.occurrence).changes);
    }
    return filled;
  }

  // Aggregates for the history browser: what has history, and how many real (changed) versions.
  historySummary(): {
    states: { stateId: string; frames: number; changed: number }[];
    components: { componentKey: string; versions: number; changed: number; states: number; lastChangedRow: number }[];
    profiles: string[];
  } {
    const db = this.database();
    // `changed` counts iterations with a real change, not rows: breakpoints, screens and repeated copies of a
    // component would otherwise each add to it.
    const states = db.prepare(`SELECT state_id AS stateId, COUNT(*) AS frames,
        COUNT(DISTINCT CASE WHEN status = 'captured' THEN checkpoint_id END) AS changed
      FROM screen_frames GROUP BY state_id`).all() as { stateId: string; frames: number; changed: number }[];
    const components = db.prepare(`
      SELECT component_key AS componentKey, COUNT(*) AS versions,
        COUNT(DISTINCT CASE WHEN unchanged_from IS NULL THEN checkpoint_id END) AS changed,
        COUNT(DISTINCT state_id) AS states, MAX(CASE WHEN unchanged_from IS NULL THEN checkpoints.rowid END) AS lastChangedRow
      FROM component_versions JOIN checkpoints ON checkpoints.id = component_versions.checkpoint_id
      GROUP BY component_key ORDER BY lastChangedRow DESC, component_key
    `).all() as { componentKey: string; versions: number; changed: number; states: number; lastChangedRow: number }[];
    const profiles = (db.prepare("SELECT DISTINCT profile_id FROM screen_frames ORDER BY profile_id").all() as { profile_id: string }[])
      .map((row) => row.profile_id);
    return { states, components, profiles };
  }

  // Only images that a recorded frame or component version points at are ever served.
  visualReferenced(digest: string): boolean {
    if (!HEX_SHA256.test(digest)) return false;
    const db = this.database();
    return !!db.prepare("SELECT 1 FROM screen_frames WHERE image_digest = ? LIMIT 1").get(digest) ||
      !!db.prepare("SELECT 1 FROM component_versions WHERE crop_digest = ? LIMIT 1").get(digest) ||
      !!db.prepare("SELECT 1 FROM milestone_frames WHERE image_digest = ? LIMIT 1").get(digest);
  }

  visualStorageBytes(): number {
    const directory = join(this.storage, "visuals");
    if (!existsSync(directory)) return 0;
    if (lstatSync(directory).isSymbolicLink()) throw new Error("Visual directory is a symlink");
    let bytes = 0;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isFile() && /^[a-f0-9]{64}\.(?:png|webp)$/.test(entry.name)) bytes += lstatSync(join(directory, entry.name)).size;
    }
    return bytes;
  }

  recordScreenFrame(input: ScreenFrameInput): void {
    const db = this.database();
    if (!CHECKPOINT_ID.test(input.checkpointId) || !PROFILE_ID.test(input.profileId) ||
        !FRAME_STATUSES.includes(input.status) || !["live", "replayed"].includes(input.captureMode) ||
        typeof input.profileFingerprint !== "string" || !PROFILE_FINGERPRINT.test(input.profileFingerprint) ||
        (input.imageDigest !== undefined && !HEX_SHA256.test(input.imageDigest)) ||
        (input.pixelDigest !== undefined && !HEX_SHA256.test(input.pixelDigest)) ||
        (input.imageFormat !== undefined && !IMAGE_FORMATS.includes(input.imageFormat)) ||
        (input.reasonCode !== undefined && !REASON_CODES.includes(input.reasonCode)) ||
        (input.unchangedFrom !== undefined && !CHECKPOINT_ID.test(input.unchangedFrom))) {
      throw new Error("Invalid screen frame");
    }
    const renderJson = this.renderJson(input.render ?? {});
    const imageFormat = input.imageDigest === undefined ? input.imageFormat : input.imageFormat ?? "png";
    const components = input.components ?? [];
    if (components.length && !["captured", "unchanged"].includes(input.status)) throw new Error("Components need a captured frame");
    for (const component of components) {
      const box = component.box;
      if (typeof component.componentKey !== "string" || !component.componentKey || component.componentKey.length > 512 ||
          !Number.isSafeInteger(component.occurrence) || component.occurrence < 0 || !HEX_SHA256.test(component.cropDigest) ||
          (component.unchangedFrom !== undefined && !CHECKPOINT_ID.test(component.unchangedFrom)) ||
          (component.pixelDigest !== undefined && !HEX_SHA256.test(component.pixelDigest)) ||
          (component.imageFormat !== undefined && !IMAGE_FORMATS.includes(component.imageFormat)) ||
          ![box?.x, box?.y, box?.width, box?.height].every((value) => Number.isFinite(value)) || box.width <= 0 || box.height <= 0) {
        throw new Error("Invalid component version");
      }
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      // A retry replaces an earlier frame without an image; a rendered frame is never replaced.
      db.prepare(`DELETE FROM screen_frames WHERE checkpoint_id = ? AND state_id = ? AND profile_id = ?
        AND status NOT IN ('captured', 'unchanged')`).run(input.checkpointId, input.stateId, input.profileId);
      db.prepare(`INSERT INTO screen_frames (checkpoint_id, state_id, profile_id, status, image_digest, pixel_digest, image_format,
          unchanged_from, capture_mode, reason, reason_code, profile_fingerprint, render_json, captured_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.checkpointId, input.stateId, input.profileId, input.status,
        input.imageDigest ?? null, input.pixelDigest ?? null, imageFormat ?? null, input.unchangedFrom ?? null, input.captureMode,
        input.reason?.slice(0, 512) ?? null, input.reasonCode ?? null, input.profileFingerprint, renderJson, new Date().toISOString());
      const insert = db.prepare(`INSERT INTO component_versions
        (checkpoint_id, state_id, profile_id, component_key, occurrence, crop_digest, unchanged_from, box_json, pixel_digest, image_format)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const component of components) {
        const { x, y, width, height } = component.box;
        insert.run(input.checkpointId, input.stateId, input.profileId, component.componentKey, component.occurrence,
          component.cropDigest, component.unchangedFrom ?? null, JSON.stringify({ x, y, width, height }),
          component.pixelDigest ?? null, component.imageFormat ?? "png");
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  listScreenFrames(stateId: string, profileId?: string): ScreenFrame[] {
    return this.screenFrames(stateId, profileId ?? null);
  }

  // Every frame of every screen, in checkpoint order (for the archive export).
  listAllScreenFrames(): ScreenFrame[] {
    return this.screenFrames(null, null);
  }

  private screenFrames(stateId: string | null, profileId: string | null): ScreenFrame[] {
    const rows = this.database().prepare(`
      SELECT screen_frames.* FROM screen_frames JOIN checkpoints ON checkpoints.id = screen_frames.checkpoint_id
      WHERE (? IS NULL OR state_id = ?) AND (? IS NULL OR profile_id = ?)
      ORDER BY checkpoints.created_at, checkpoints.rowid, state_id, profile_id
    `).all(stateId, stateId, profileId, profileId) as Record<string, string | null>[];
    return rows.map((row) => ({
      checkpointId: row.checkpoint_id!, stateId: row.state_id!, profileId: row.profile_id!, status: row.status as FrameStatus,
      captureMode: row.capture_mode as ScreenFrame["captureMode"], capturedAt: row.captured_at!,
      profileFingerprint: row.profile_fingerprint!, render: JSON.parse(row.render_json!) as RenderInfo,
      ...(row.image_digest ? { imageDigest: row.image_digest, imageFormat: row.image_format as ImageFormat } : {}),
      ...(row.pixel_digest ? { pixelDigest: row.pixel_digest } : {}),
      ...(row.unchanged_from ? { unchangedFrom: row.unchanged_from } : {}),
      ...(row.reason ? { reason: row.reason } : {}),
      ...(row.reason_code ? { reasonCode: row.reason_code as ReasonCode } : {}),
    }));
  }

  listComponentVersions(componentKey: string, profileId?: string): ComponentVersion[] {
    return this.componentVersions(componentKey, profileId ?? null);
  }

  // Every component crop, in checkpoint order (for the archive export).
  listAllComponentVersions(): ComponentVersion[] {
    return this.componentVersions(null, null);
  }

  private componentVersions(componentKey: string | null, profileId: string | null): ComponentVersion[] {
    const rows = this.database().prepare(`
      SELECT component_versions.*, screen_frames.capture_mode, screen_frames.profile_fingerprint, screen_frames.render_json FROM component_versions
      JOIN checkpoints ON checkpoints.id = component_versions.checkpoint_id
      JOIN screen_frames USING (checkpoint_id, state_id, profile_id)
      WHERE (? IS NULL OR component_key = ?) AND (? IS NULL OR component_versions.profile_id = ?)
      ORDER BY checkpoints.created_at, checkpoints.rowid, component_versions.state_id, component_versions.profile_id, component_key, occurrence
    `).all(componentKey, componentKey, profileId, profileId) as Record<string, string | number | null>[];
    return rows.map((row) => ({
      checkpointId: row.checkpoint_id as string, stateId: row.state_id as string, profileId: row.profile_id as string,
      componentKey: row.component_key as string, occurrence: row.occurrence as number, cropDigest: row.crop_digest as string,
      box: JSON.parse(row.box_json as string) as VisualBox, captureMode: row.capture_mode as ComponentVersion["captureMode"],
      profileFingerprint: row.profile_fingerprint as string, imageFormat: row.image_format as ImageFormat,
      render: JSON.parse(row.render_json as string) as RenderInfo,
      ...(row.pixel_digest ? { pixelDigest: row.pixel_digest as string } : {}),
      ...(row.unchanged_from ? { unchangedFrom: row.unchanged_from as string } : {}),
    }));
  }

  // A capture run is one attempt to capture screens for one checkpoint, recorded even when it captures nothing,
  // so a gap in history is visible and explained instead of silent.
  beginCaptureRun(checkpointId: string, captureMode: CaptureRunMode): string {
    if (!CHECKPOINT_ID.test(checkpointId) || !["live", "replayed", "milestone"].includes(captureMode)) throw new Error("Invalid capture run");
    const id = randomUUID();
    this.database().prepare(`INSERT INTO capture_runs (id, checkpoint_id, capture_mode, started_at, outcome)
      VALUES (?, ?, ?, ?, 'running')`).run(id, checkpointId, captureMode, new Date().toISOString());
    return id;
  }

  finishCaptureRun(id: string, outcome: Exclude<CaptureRunOutcome, "running">, counts: CaptureRunCounts = {}, reason?: string): void {
    if (!CHECKPOINT_ID.test(id) || !["completed", "preview_unavailable", "source_moved", "error"].includes(outcome) ||
        typeof counts !== "object" || counts === null ||
        !Object.entries(counts).every(([key, value]) => (CAPTURE_RUN_COUNTS as readonly string[]).includes(key) &&
          Number.isSafeInteger(value) && (value as number) >= 0)) {
      throw new Error("Invalid capture run result");
    }
    // A run finishes once; finishing it again would rewrite what the user was told about that update.
    const result = this.database().prepare(`UPDATE capture_runs SET outcome = ?, finished_at = ?, counts_json = ?, reason = ?
      WHERE id = ? AND outcome = 'running'`).run(outcome, new Date().toISOString(), JSON.stringify(counts), reason?.slice(0, 512) ?? null, id);
    if (result.changes !== 1) throw new Error("Capture run is not running");
  }

  // Runs still 'running' after `olderThanMs` belong to a process that stopped mid-run; they become errors.
  interruptCaptureRuns(olderThanMs: number, now = Date.now()): number {
    if (!Number.isSafeInteger(olderThanMs) || olderThanMs < 0) throw new Error("Invalid capture run age");
    const cutoff = new Date(now - olderThanMs).toISOString();
    return Number(this.database().prepare(`UPDATE capture_runs SET outcome = 'error', finished_at = ?, reason = 'Interrupted (daemon stopped)'
      WHERE outcome = 'running' AND started_at < ?`).run(new Date(now).toISOString(), cutoff).changes);
  }

  // When the newest screen frame with an image was written, for coverage reports.
  lastRenderedAt(): string | undefined {
    const row = this.database().prepare("SELECT max(captured_at) AS at FROM screen_frames WHERE status IN ('captured', 'unchanged')")
      .get() as { at: string | null };
    return row.at ?? undefined;
  }

  // Newest first. `since` is an ISO timestamp; runs started at or after it are returned.
  listCaptureRuns(options: { since?: string; limit?: number } = {}): CaptureRun[] {
    const limit = options.limit ?? 200;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000 ||
        (options.since !== undefined && Number.isNaN(Date.parse(options.since)))) throw new Error("Invalid capture run filter");
    const rows = this.database().prepare(`SELECT * FROM capture_runs WHERE (? IS NULL OR started_at >= ?)
      ORDER BY started_at DESC, rowid DESC LIMIT ?`).all(options.since ?? null, options.since ?? null, limit) as Record<string, string | null>[];
    return rows.map((row) => ({
      id: row.id!, checkpointId: row.checkpoint_id!, captureMode: row.capture_mode as CaptureRunMode, startedAt: row.started_at!,
      outcome: row.outcome as CaptureRunOutcome, counts: JSON.parse(row.counts_json!) as CaptureRunCounts,
      ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
      ...(row.reason ? { reason: row.reason } : {}),
    }));
  }

  addMilestone(input: { checkpointId: string; name: string; note?: string; verdict: MilestoneVerdict }): Milestone {
    const { name, note } = checkMilestoneInput(input);
    const milestone: Milestone = {
      id: randomUUID(), checkpointId: input.checkpointId, name, verdict: input.verdict, createdAt: new Date().toISOString(),
      ...(note ? { note } : {}),
    };
    this.database().prepare("INSERT INTO milestones (id, checkpoint_id, name, note, verdict, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(milestone.id, milestone.checkpointId, milestone.name, note ?? null, milestone.verdict, milestone.createdAt);
    return milestone;
  }

  listMilestones(): Milestone[] {
    const rows = this.database().prepare("SELECT * FROM milestones ORDER BY created_at, rowid").all() as Record<string, string | null>[];
    return rows.map((row) => ({
      id: row.id!, checkpointId: row.checkpoint_id!, name: row.name!, verdict: row.verdict as MilestoneVerdict, createdAt: row.created_at!,
      ...(row.note ? { note: row.note } : {}),
    }));
  }

  recordMilestoneFrame(input: MilestoneFrameInput): void {
    if (!CHECKPOINT_ID.test(input.milestoneId) || !["profile", "sweep"].includes(input.kind) ||
        !(input.kind === "profile" ? PROFILE_ID : SWEEP_WIDTH).test(input.label) ||
        !["captured", "path_broken", "failed", "not_applicable"].includes(input.status) ||
        !["live", "replayed"].includes(input.captureMode) ||
        (input.imageDigest !== undefined && !HEX_SHA256.test(input.imageDigest))) {
      throw new Error("Invalid milestone frame");
    }
    const renderJson = this.renderJson(input.render);
    const db = this.database();
    db.exec("BEGIN IMMEDIATE");
    try {
      // As with screen frames, a retry replaces a frame without an image; a captured milestone frame is final.
      db.prepare(`DELETE FROM milestone_frames WHERE milestone_id = ? AND state_id = ? AND kind = ? AND label = ? AND status != 'captured'`)
        .run(input.milestoneId, input.stateId, input.kind, input.label);
      db.prepare(`INSERT INTO milestone_frames (milestone_id, state_id, kind, label, status, image_digest, capture_mode, render_json, reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.milestoneId, input.stateId, input.kind, input.label, input.status,
        input.imageDigest ?? null, input.captureMode, renderJson, input.reason?.slice(0, 512) ?? null);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  listMilestoneFrames(milestoneId: string): MilestoneFrame[] {
    const rows = this.database().prepare(`SELECT * FROM milestone_frames WHERE milestone_id = ?
      ORDER BY state_id, kind, CASE kind WHEN 'sweep' THEN CAST(label AS INTEGER) END, label`).all(milestoneId) as Record<string, string | null>[];
    return rows.map((row) => ({
      milestoneId: row.milestone_id!, stateId: row.state_id!, kind: row.kind as MilestoneFrame["kind"], label: row.label!,
      status: row.status as MilestoneFrame["status"], captureMode: row.capture_mode as MilestoneFrame["captureMode"],
      render: JSON.parse(row.render_json!) as RenderInfo,
      ...(row.image_digest ? { imageDigest: row.image_digest } : {}),
      ...(row.reason ? { reason: row.reason } : {}),
    }));
  }

  // Render metadata is shown to the user, so it is kept to a small plain object of known fields.
  private renderJson(render: RenderInfo): string {
    if (typeof render !== "object" || render === null || Array.isArray(render)) throw new Error("Invalid render info");
    const numbers = ["width", "height", "dpr"] as const;
    const flags = ["isMobile", "hasTouch"] as const;
    const texts = ["browser", "platform"] as const;
    const known = new Set<string>([...numbers, ...flags, ...texts, "area"]);
    if (Object.keys(render).some((key) => !known.has(key)) ||
        numbers.some((key) => render[key] !== undefined && !(Number.isFinite(render[key]) && (render[key] as number) > 0)) ||
        flags.some((key) => render[key] !== undefined && typeof render[key] !== "boolean") ||
        texts.some((key) => render[key] !== undefined && (typeof render[key] !== "string" || (render[key] as string).length > 200)) ||
        (render.area !== undefined && !["viewport", "full_page", "element"].includes(render.area))) {
      throw new Error("Invalid render info");
    }
    const json = JSON.stringify(render);
    if (Buffer.byteLength(json) > MAX_RENDER_JSON) throw new Error("Invalid render info");
    return json;
  }

  // Files are content-addressed by their bytes and named for their format: `<sha256>.png` or `<sha256>.webp`.
  writeVisual(bytes: Buffer, format: ImageFormat = "png"): string {
    if (!IMAGE_FORMATS.includes(format)) throw new Error("Invalid visual format");
    const digest = sha256(bytes);
    const path = this.visualPath(digest, format);
    if (!existsSync(path)) atomicWrite(path, bytes);
    this.readVisual(digest);
    return digest;
  }

  readVisual(digest: string): Buffer {
    const format = this.visualFormat(digest);
    if (!format) throw new Error("Visual unavailable");
    const bytes = readFileSync(this.visualPath(digest, format));
    if (sha256(bytes) !== digest) throw new Error("Visual corrupt");
    return bytes;
  }

  // Which file holds this digest. WebP is checked first; images written before WebP support are PNG.
  visualFormat(digest: string): ImageFormat | undefined {
    for (const format of ["webp", "png"] as const) {
      const path = this.visualPath(digest, format);
      if (existsSync(path) && lstatSync(path).isFile()) return format;
    }
    return undefined;
  }

  private visualPath(digest: string, format: ImageFormat): string {
    this.database();
    if (!HEX_SHA256.test(digest)) throw new Error("Invalid visual digest");
    const directory = join(this.storage, "visuals");
    if (existsSync(directory) && lstatSync(directory).isSymbolicLink()) throw new Error("Visual directory is a symlink");
    return join(directory, `${digest}.${format}`);
  }

  private database(): DatabaseSync {
    if (!this.db) throw new Error("Store is not initialized");
    return this.db;
  }

  private readPatterns(value: unknown): string[] {
    if (!Array.isArray(value) || !value.every((item) =>
      typeof item === "string" && item.length > 0 && !item.startsWith("/") && !item.includes("..") && !item.includes("\\"))) {
      throw new Error("Invalid capture patterns");
    }
    return value;
  }

  private validRelativePath(path: string): boolean {
    return !!path && !isAbsolute(path) && !path.includes("\\") &&
      path.split("/").every((part) => part && part !== "." && part !== "..");
  }

  private eligible(path: string): boolean {
    const known = this.eligibility.get(path);
    if (known !== undefined) return known;
    const eligible = !isPrivatePath(path) && !this.exclude.some((pattern) => matchesGlob(path, pattern)) &&
      this.include.some((pattern) => matchesGlob(path, pattern));
    if (this.eligibility.size >= 200_000) this.eligibility.clear();
    this.eligibility.set(path, eligible);
    return eligible;
  }

  private scan(): CapturedFile[] {
    const files: CapturedFile[] = [];
    const visit = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const absolute = join(directory, entry.name);
        const path = relative(this.root, absolute).split(sep).join("/");
        if (entry.isSymbolicLink()) continue;
        if (!isInside(this.root, absolute) || isPrivatePath(path)) continue;
        if (entry.isDirectory()) {
          if ([".rewindry", ".git", "node_modules", "dist", "build", "coverage"].includes(entry.name)) continue;
          if (!lstatSync(absolute).isDirectory() || !isInside(this.root, realpathSync(absolute))) continue;
          visit(absolute);
        } else if (entry.isFile() && this.eligible(path)) {
          const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
          let bytes: Buffer;
          try {
            const stat = fstatSync(fd);
            if (!stat.isFile()) continue;
            if (stat.size > this.maxFileBytes) {
              throw new Error(`Eligible source exceeds maxFileBytes (${this.maxFileBytes}): ${path}`);
            }
            bytes = readFileSync(fd);
          } finally { closeSync(fd); }
          if (bytes.length > this.maxFileBytes) {
            throw new Error(`Eligible source exceeds maxFileBytes (${this.maxFileBytes}): ${path}`);
          }
          files.push({ path, digest: sha256(bytes), size: bytes.length, bytes });
        }
      }
    };
    visit(this.root);
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return files;
  }

  private treeDigest(files: CheckpointFile[]): string {
    return sha256(JSON.stringify(files.map(({ path, digest, size }) => [path, digest, size])));
  }

  private objectPath(digest: string): string {
    if (!HEX_SHA256.test(digest)) throw new Error("Invalid object digest");
    return join(this.storage, "objects", digest.slice(0, 2), digest);
  }

  private writeObject(file: CapturedFile): void {
    const path = this.objectPath(file.digest);
    if (existsSync(path)) {
      this.readObject(file);
      return;
    }
    const parent = dirname(path);
    if (existsSync(parent) && lstatSync(parent).isSymbolicLink()) throw new Error("Object directory is a symlink");
    atomicWrite(path, file.bytes);
    this.readObject(file);
  }

  private readObject(file: CheckpointFile): Buffer {
    const path = this.objectPath(file.digest);
    if (!lstatSync(path).isFile()) throw new Error("Object unavailable");
    const bytes = readFileSync(path);
    if (bytes.length !== file.size || sha256(bytes) !== file.digest) throw new Error("Object corrupt");
    return bytes;
  }

  private getManifest(id: string): Manifest {
    if (!CHECKPOINT_ID.test(id)) throw new Error("Invalid checkpoint ID");
    const row = this.database().prepare("SELECT manifest_path FROM checkpoints WHERE id = ?").get(id) as
      | { manifest_path: string } | undefined;
    if (!row) throw new Error("Checkpoint not found");
    if (!this.manifestPathMatches(row.manifest_path, id)) throw new Error("Manifest unavailable");
    return this.readManifestAt(join(this.storage, "manifests", `${id}.json`), id);
  }

  // The manifest is always read from this store's own manifests folder. The recorded path is relative
  // (`manifests/<id>.json`); older checkpoints recorded an absolute path, accepted wherever the project
  // now lives so a copied or moved store keeps working.
  private manifestPathMatches(recorded: string, id: string): boolean {
    if (recorded === `manifests/${id}.json`) return true;
    return isAbsolute(recorded) && recorded.endsWith(`${sep}.rewindry${sep}manifests${sep}${id}.json`);
  }

  private readManifestAt(path: string, id: string): Manifest {
    if (!existsSync(path) || !lstatSync(path).isFile()) throw new Error("Manifest unavailable");
    const manifest = JSON.parse(readFileSync(path, "utf8")) as Manifest;
    if (manifest.id !== id || manifest.schemaVersion !== 1 || manifest.includePolicyVersion !== 1 ||
        (manifest.overlap !== undefined && (manifest.overlap !== true || manifest.kind !== "unattributed_group")) ||
        (manifest.checkoutId !== undefined && !CHECKPOINT_ID.test(manifest.checkoutId)) ||
        (manifest.appId !== undefined && manifest.appId !== null &&
          (typeof manifest.appId !== "string" || !manifest.appId)) ||
        (manifest.uncapturedInputClasses !== undefined &&
          (!Array.isArray(manifest.uncapturedInputClasses) ||
            !manifest.uncapturedInputClasses.every((value) => typeof value === "string" && !!value))) ||
        !Array.isArray(manifest.files) || !manifest.files.every((file) =>
          this.validRelativePath(file.path) && HEX_SHA256.test(file.digest) &&
          Number.isSafeInteger(file.size) && file.size >= 0) ||
        manifest.digest !== this.treeDigest(manifest.files)) {
      throw new Error("Manifest corrupt");
    }
    return manifest;
  }

  private verifyManifest(manifest: Manifest): void {
    for (const file of manifest.files) this.readObject(file);
  }

  private configuredAppId(): string | null {
    const path = join(this.storage, "config.json");
    if (!existsSync(path)) return null;
    const config = JSON.parse(readFileSync(path, "utf8")) as { preview?: { appId?: unknown } };
    return typeof config.preview?.appId === "string" && config.preview.appId
      ? config.preview.appId : null;
  }
}
