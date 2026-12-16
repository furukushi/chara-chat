ALTER TABLE `characters` ADD COLUMN `web_search_enabled` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `groups` ADD COLUMN `web_search_enabled` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `schedules` ADD COLUMN `web_search_enabled` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `regenerations` ADD COLUMN `web_search` integer DEFAULT 0 NOT NULL;
