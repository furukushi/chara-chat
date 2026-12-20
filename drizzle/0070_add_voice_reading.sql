ALTER TABLE characters ADD COLUMN voice_mode TEXT NOT NULL DEFAULT 'inherit';
--> statement-breakpoint
ALTER TABLE characters ADD COLUMN voice_profile_json TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE characters ADD COLUMN voice_action_desc TEXT;
--> statement-breakpoint
ALTER TABLE groups ADD COLUMN voice_mode TEXT NOT NULL DEFAULT 'inherit';
--> statement-breakpoint
ALTER TABLE groups ADD COLUMN mob_voice TEXT;
--> statement-breakpoint
ALTER TABLE groups ADD COLUMN narration_voice TEXT;
--> statement-breakpoint
ALTER TABLE groups ADD COLUMN voice_action_desc TEXT;
--> statement-breakpoint
ALTER TABLE groups ADD COLUMN voice_overrides_json TEXT NOT NULL DEFAULT '{}';
--> statement-breakpoint
ALTER TABLE groups ADD COLUMN voice_reading_json TEXT NOT NULL DEFAULT '{}';
--> statement-breakpoint
CREATE TABLE voices (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'generic',
  gender TEXT NOT NULL DEFAULT 'neutral',
  file_name TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  caption TEXT NOT NULL DEFAULT '',
  seed INTEGER,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE voice_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  request_id INTEGER,
  priority TEXT NOT NULL DEFAULT 'manual',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  claim_token TEXT NOT NULL DEFAULT '',
  claimed_at INTEGER,
  body_hash TEXT NOT NULL DEFAULT '',
  voice_id TEXT NOT NULL DEFAULT '',
  speaker_label TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  error_kind TEXT NOT NULL DEFAULT '',
  error_detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
--> statement-breakpoint
CREATE INDEX voice_jobs_status_priority_idx ON voice_jobs (status, priority, id);
--> statement-breakpoint
CREATE INDEX voice_jobs_target_message_idx ON voice_jobs (target_type, target_id, message_id, id);
--> statement-breakpoint
CREATE TABLE voice_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  blob_key TEXT NOT NULL,
  cache_hash TEXT NOT NULL DEFAULT '',
  body_hash TEXT NOT NULL DEFAULT '',
  voice_id TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  byte_size INTEGER NOT NULL DEFAULT 0,
  mime TEXT NOT NULL DEFAULT 'audio/mpeg',
  engine TEXT NOT NULL DEFAULT '',
  engine_version TEXT NOT NULL DEFAULT '',
  emotion_level TEXT NOT NULL DEFAULT 'weak',
  style_label TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX voice_assets_message_idx ON voice_assets (target_type, message_id);
--> statement-breakpoint
CREATE TABLE mob_voice_assignments (
  group_id INTEGER NOT NULL,
  speaker_name TEXT NOT NULL,
  voice_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, speaker_name)
);
