ALTER TABLE `messages` ADD COLUMN `is_loud` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `group_messages` ADD COLUMN `is_loud` integer DEFAULT 0 NOT NULL;
