CREATE TABLE `novel_work_reviews` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`novel_id` integer NOT NULL,
	`verdict` text NOT NULL,
	`feedback` text DEFAULT '' NOT NULL,
	`character_id` integer,
	`character_name` text DEFAULT '' NOT NULL,
	`linked_review_id` integer,
	`created_at` integer NOT NULL
);
