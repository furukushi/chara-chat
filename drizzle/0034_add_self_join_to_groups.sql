ALTER TABLE `groups` ADD COLUMN `self_join` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `groups` ADD COLUMN `self_name` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `groups` ADD COLUMN `self_continuation` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `groups` ADD COLUMN `pending_choices` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `group_messages` ADD COLUMN `ai_authored` integer DEFAULT 0 NOT NULL;
