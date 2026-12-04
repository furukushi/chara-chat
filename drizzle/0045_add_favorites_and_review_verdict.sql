ALTER TABLE `characters` ADD COLUMN `is_favorite` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `groups` ADD COLUMN `is_favorite` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `reviews` ADD COLUMN `verdict` text DEFAULT '' NOT NULL;
