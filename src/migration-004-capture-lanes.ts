import { DatabaseSync } from 'node:sqlite';

// v4: capture lanes (a profile fingerprint and render metadata on every frame), format-independent pixel
// digests, `not_applicable` frames with reason codes, visible capture runs, and milestones.
//
// screen_frames is rebuilt because SQLite cannot change a CHECK constraint in place. This follows SQLite's
// documented procedure ("Making Other Kinds Of Table Schema Changes"): foreign keys are switched off outside
// the transaction (the pragma is ignored inside one), the new table replaces the old one under its name so
// component_versions' reference to screen_frames resolves to it, and a foreign key check runs before commit.
//
// Plain CREATE (not IF NOT EXISTS), as in migration 003: the user_version gate makes reruns no-ops, and an
// unexpected same-named object must abort the whole migration rather than be adopted.
//
// v3 frames get the fingerprint `v3:<profile id>`. Nobody recorded which exact settings produced them, so they
// form their own legacy lane and are never deduplicated or compared against frames from new profile settings.
export function migrateCaptureLanes(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE screen_frames_new (
          checkpoint_id TEXT NOT NULL REFERENCES checkpoints(id),
          state_id TEXT NOT NULL REFERENCES ui_states(id),
          profile_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('captured', 'unchanged', 'path_broken', 'skipped', 'failed', 'not_applicable')),
          image_digest TEXT,
          pixel_digest TEXT,
          image_format TEXT CHECK (image_format IN ('png', 'webp')),
          unchanged_from TEXT REFERENCES checkpoints(id),
          capture_mode TEXT NOT NULL CHECK (capture_mode IN ('live', 'replayed')),
          reason TEXT,
          reason_code TEXT CHECK (reason_code IN ('selector_missing', 'click_path_failed', 'route_error', 'timeout',
            'page_error', 'compiler_error', 'over_budget', 'storage_full', 'declared_not_applicable', 'other')),
          profile_fingerprint TEXT NOT NULL,
          render_json TEXT NOT NULL DEFAULT '{}',
          captured_at TEXT NOT NULL,
          PRIMARY KEY (checkpoint_id, state_id, profile_id),
          CHECK ((status IN ('captured', 'unchanged')) = (image_digest IS NOT NULL)),
          CHECK ((status = 'unchanged') = (unchanged_from IS NOT NULL)),
          CHECK ((image_digest IS NULL) = (image_format IS NULL))
        );
        INSERT INTO screen_frames_new (checkpoint_id, state_id, profile_id, status, image_digest, pixel_digest, image_format,
          unchanged_from, capture_mode, reason, reason_code, profile_fingerprint, render_json, captured_at)
        SELECT checkpoint_id, state_id, profile_id, status, image_digest, NULL,
          CASE WHEN image_digest IS NULL THEN NULL ELSE 'png' END,
          unchanged_from, capture_mode, reason,
          CASE status WHEN 'path_broken' THEN 'click_path_failed' WHEN 'skipped' THEN 'over_budget'
            WHEN 'failed' THEN 'other' ELSE NULL END,
          'v3:' || profile_id, '{}', captured_at
        FROM screen_frames;
        DROP TABLE screen_frames;
        ALTER TABLE screen_frames_new RENAME TO screen_frames;
        CREATE INDEX screen_frames_history ON screen_frames(state_id, profile_id, profile_fingerprint, checkpoint_id);
        CREATE INDEX screen_frames_image ON screen_frames(image_digest);
        CREATE INDEX screen_frames_pixels ON screen_frames(pixel_digest);

        ALTER TABLE component_versions ADD COLUMN pixel_digest TEXT;
        ALTER TABLE component_versions ADD COLUMN image_format TEXT NOT NULL DEFAULT 'png' CHECK (image_format IN ('png', 'webp'));

        ALTER TABLE ui_states ADD COLUMN declared_id TEXT;
        CREATE UNIQUE INDEX ui_states_declared ON ui_states(declared_id) WHERE declared_id IS NOT NULL;

        CREATE TABLE capture_runs (
          id TEXT PRIMARY KEY,
          checkpoint_id TEXT NOT NULL REFERENCES checkpoints(id),
          capture_mode TEXT NOT NULL CHECK (capture_mode IN ('live', 'replayed', 'milestone')),
          started_at TEXT NOT NULL,
          finished_at TEXT,
          outcome TEXT NOT NULL CHECK (outcome IN ('running', 'completed', 'preview_unavailable', 'source_moved', 'error')),
          reason TEXT,
          counts_json TEXT NOT NULL DEFAULT '{}',
          CHECK ((outcome = 'running') = (finished_at IS NULL))
        );
        CREATE INDEX capture_runs_recent ON capture_runs(started_at, id);
        CREATE INDEX capture_runs_checkpoint ON capture_runs(checkpoint_id);

        CREATE TABLE milestones (
          id TEXT PRIMARY KEY,
          checkpoint_id TEXT NOT NULL REFERENCES checkpoints(id),
          name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
          note TEXT CHECK (note IS NULL OR length(note) <= 2000),
          verdict TEXT NOT NULL CHECK (verdict IN ('explored', 'rejected', 'approved', 'shipped')),
          created_at TEXT NOT NULL
        );
        CREATE INDEX milestones_checkpoint ON milestones(checkpoint_id);
        CREATE TABLE milestone_frames (
          milestone_id TEXT NOT NULL REFERENCES milestones(id),
          state_id TEXT NOT NULL REFERENCES ui_states(id),
          kind TEXT NOT NULL CHECK (kind IN ('profile', 'sweep')),
          label TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('captured', 'path_broken', 'failed', 'not_applicable')),
          image_digest TEXT,
          capture_mode TEXT NOT NULL CHECK (capture_mode IN ('live', 'replayed')),
          render_json TEXT NOT NULL,
          reason TEXT,
          PRIMARY KEY (milestone_id, state_id, kind, label),
          CHECK ((status = 'captured') = (image_digest IS NOT NULL))
        );
        CREATE INDEX milestone_frames_image ON milestone_frames(image_digest);
      `);
      const violations = db.prepare('PRAGMA foreign_key_check').all();
      if (violations.length) throw new Error(`Migration 004 foreign key check failed (${violations.length} rows)`);
      db.exec('PRAGMA user_version = 4; COMMIT');
    } catch (error) {
      // Some errors (a full disk, for one) already rolled the transaction back; a second ROLLBACK would hide them.
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}
