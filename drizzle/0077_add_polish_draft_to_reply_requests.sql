ALTER TABLE reply_requests ADD COLUMN polish_draft TEXT;
--> statement-breakpoint
ALTER TABLE reply_requests ADD COLUMN polish_title TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE reply_requests ADD COLUMN polish_skipped INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE reply_requests ADD COLUMN polish_skip_reason TEXT NOT NULL DEFAULT '';
