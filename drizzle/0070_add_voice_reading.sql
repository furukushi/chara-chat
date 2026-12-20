-- 音声読み上げの導入（配布版では最終形を1本に統合）。
-- 声の登録簿（voices）は種類・性別感・出所を持たず、どの場面で
-- どの声を使うかは別枠の役割（voice_roles: モブ／ナレーター）で
-- 決める。デフォルトの声項目は用意せず、各環境で任意に登録した
-- 声だけを持つ。未設定キャラ用の役割は無く、声が未設定のキャラは
-- 読み上げを生成しない。声の実体ファイルはアプリ外（環境側の
-- 声フォルダ）に置き、voices は登録簿だけを持つ。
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
  file_name TEXT NOT NULL DEFAULT '',
  caption TEXT NOT NULL DEFAULT '',
  seed INTEGER,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE voice_roles (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL DEFAULT 'mob',
  voice_id TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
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
  role_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (group_id, speaker_name)
);
--> statement-breakpoint
CREATE TABLE `voice_samples` (
	`voice_id` text PRIMARY KEY NOT NULL,
	`blob_key` text NOT NULL,
	`voice_file` text DEFAULT '' NOT NULL,
	`mime` text DEFAULT 'audio/mpeg' NOT NULL,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`byte_size` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `voice_speed_samples` (
	`voice_id` text NOT NULL,
	`speed_x100` integer NOT NULL,
	`blob_key` text NOT NULL,
	`voice_file` text DEFAULT '' NOT NULL,
	`seed` integer NOT NULL,
	`mime` text DEFAULT 'audio/mpeg' NOT NULL,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`byte_size` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`voice_id`, `speed_x100`)
);
