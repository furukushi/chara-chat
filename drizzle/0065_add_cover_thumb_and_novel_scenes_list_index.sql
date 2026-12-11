ALTER TABLE novels ADD COLUMN cover_thumb_blob_key text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS novel_scenes_list_agg_idx ON novel_scenes (novel_id, status, length(body));
