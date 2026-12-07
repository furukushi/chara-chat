ALTER TABLE `groups` ADD COLUMN `tone_level` integer DEFAULT 3 NOT NULL;
--> statement-breakpoint
ALTER TABLE `group_members` ADD COLUMN `tone_override` integer;
--> statement-breakpoint
ALTER TABLE `schedules` ADD COLUMN `tone_level` integer DEFAULT 3 NOT NULL;
