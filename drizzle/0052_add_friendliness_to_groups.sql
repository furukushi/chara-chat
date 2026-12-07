ALTER TABLE `groups` ADD COLUMN `friendliness_level` integer DEFAULT 3 NOT NULL;
--> statement-breakpoint
ALTER TABLE `group_members` ADD COLUMN `friendliness_override` integer;
