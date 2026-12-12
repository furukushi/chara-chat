ALTER TABLE `novels` ADD COLUMN `last_read_at` integer;
--> statement-breakpoint
ALTER TABLE `novels` ADD COLUMN `last_read_anchor` text DEFAULT '' NOT NULL;
