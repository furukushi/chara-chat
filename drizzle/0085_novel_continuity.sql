ALTER TABLE novel_scenes ADD COLUMN continuity_json TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE TABLE novel_generation (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  novel_id INTEGER NOT NULL,
  work_id INTEGER,
  request_json TEXT NOT NULL,
  response TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
--> statement-breakpoint
CREATE INDEX novel_generation_work ON novel_generation(novel_id, work_id);
