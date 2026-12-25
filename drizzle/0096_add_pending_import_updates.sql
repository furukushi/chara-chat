CREATE TABLE pending_import_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id INTEGER NOT NULL UNIQUE,
  source_profile_id TEXT,
  source_updated_at TEXT,
  profile_json TEXT NOT NULL,
  diff_json TEXT NOT NULL DEFAULT '[]',
  image_url TEXT NOT NULL DEFAULT '',
  image_base64 TEXT NOT NULL DEFAULT '',
  image_blob_key TEXT,
  image_sha256 TEXT,
  batch_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE image_fetch_failures ADD COLUMN image_replace_approved INTEGER NOT NULL DEFAULT 0;
