ALTER TABLE `novel_plans` ADD COLUMN `reasoning` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `novel_plans` ADD COLUMN `disclosures_json` text DEFAULT '[]' NOT NULL;
