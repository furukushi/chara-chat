CREATE TABLE context_snapshots (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  request_id integer NOT NULL,
  target_kind text NOT NULL,
  target_id integer NOT NULL,
  snapshot_json text NOT NULL DEFAULT '',
  snapshot_hash text NOT NULL DEFAULT '',
  created_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX context_snapshots_request_id_unique ON context_snapshots (request_id);
--> statement-breakpoint
CREATE TABLE regenerations (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  request_id integer NOT NULL,
  target_kind text NOT NULL,
  target_id integer NOT NULL,
  session_id text NOT NULL DEFAULT '',
  seq_no integer NOT NULL DEFAULT 0,
  engine text NOT NULL DEFAULT '',
  model text NOT NULL DEFAULT '',
  model_label text NOT NULL DEFAULT '',
  non_isolated integer NOT NULL DEFAULT 0,
  settings_json text NOT NULL DEFAULT '[]',
  settings_hash text NOT NULL DEFAULT '',
  context_snapshot_id integer,
  context_hash text NOT NULL DEFAULT '',
  context_source text NOT NULL DEFAULT '',
  prompt_text text NOT NULL DEFAULT '',
  system_prompt text NOT NULL DEFAULT '',
  user_prompt text NOT NULL DEFAULT '',
  raw_response text NOT NULL DEFAULT '',
  parsed_json text NOT NULL DEFAULT '[]',
  choices_json text NOT NULL DEFAULT '[]',
  status text NOT NULL DEFAULT 'pending',
  error text NOT NULL DEFAULT '',
  gen_params text NOT NULL DEFAULT '',
  template_hash text NOT NULL DEFAULT '',
  adopted integer NOT NULL DEFAULT 0,
  adopted_at integer,
  orphaned integer NOT NULL DEFAULT 0,
  started_at integer,
  finished_at integer,
  created_at integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE discard_records (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  target_kind text NOT NULL,
  target_id integer NOT NULL,
  request_id integer NOT NULL,
  regeneration_id integer NOT NULL,
  discarded_json text NOT NULL DEFAULT '',
  message_count integer NOT NULL DEFAULT 0,
  batch_count integer NOT NULL DEFAULT 0,
  created_at integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE reviews ADD COLUMN orphaned integer NOT NULL DEFAULT 0;
