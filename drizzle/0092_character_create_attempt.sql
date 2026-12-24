ALTER TABLE character_create_drafts ADD COLUMN attempt_id TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE character_create_drafts SET attempt_id = lower(hex(randomblob(16)));
