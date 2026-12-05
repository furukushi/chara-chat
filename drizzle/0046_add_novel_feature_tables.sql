CREATE TABLE `novels` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`title_edited` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'planning' NOT NULL,
	`paused_from` text DEFAULT '' NOT NULL,
	`length_tier` text DEFAULT 'short' NOT NULL,
	`target_chars` integer,
	`theme` text DEFAULT '' NOT NULL,
	`seed` text DEFAULT '' NOT NULL,
	`style_preset` text DEFAULT 'objective' NOT NULL,
	`viewpoint_name` text DEFAULT '' NOT NULL,
	`viewpoint_person` text DEFAULT 'third' NOT NULL,
	`skip_review` integer DEFAULT 0 NOT NULL,
	`ever_confirmed` integer DEFAULT 0 NOT NULL,
	`auto_confirm_disabled` integer DEFAULT 0 NOT NULL,
	`engine` text DEFAULT '' NOT NULL,
	`model` text DEFAULT '' NOT NULL,
	`interval_kind` text DEFAULT 'immediate' NOT NULL,
	`interval_minutes` integer,
	`weekly_weekdays` text DEFAULT '[]' NOT NULL,
	`weekly_time` text DEFAULT '' NOT NULL,
	`next_run_at` integer,
	`current_plan_id` integer,
	`confirmed_plan_id` integer,
	`material_text` text DEFAULT '' NOT NULL,
	`material_memo_version` integer DEFAULT 0 NOT NULL,
	`polish_stage` text DEFAULT '' NOT NULL,
	`polish_data` text DEFAULT '{}' NOT NULL,
	`fail_stage` text DEFAULT '' NOT NULL,
	`fail_target` text DEFAULT '' NOT NULL,
	`fail_reason` text DEFAULT '' NOT NULL,
	`fail_detail` text DEFAULT '' NOT NULL,
	`needs_attention` integer DEFAULT 0 NOT NULL,
	`is_favorite` integer DEFAULT 0 NOT NULL,
	`last_viewed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`finished_at` integer
);
--> statement-breakpoint
CREATE TABLE `novel_main_characters` (
	`novel_id` integer NOT NULL,
	`character_id` integer NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`novel_id`, `character_id`)
);
--> statement-breakpoint
CREATE TABLE `novel_plans` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`novel_id` integer NOT NULL,
	`version` integer NOT NULL,
	`title_draft` text DEFAULT '' NOT NULL,
	`synopsis` text DEFAULT '' NOT NULL,
	`ending` text DEFAULT '' NOT NULL,
	`chapters_json` text DEFAULT '[]' NOT NULL,
	`scenes_json` text DEFAULT '[]' NOT NULL,
	`viewpoint_name` text DEFAULT '' NOT NULL,
	`viewpoint_person` text DEFAULT 'third' NOT NULL,
	`missing_info_json` text DEFAULT '[]' NOT NULL,
	`memo_version_applied` integer DEFAULT 0 NOT NULL,
	`prompt_text` text DEFAULT '' NOT NULL,
	`raw_response` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `novel_plan_characters` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`plan_id` integer NOT NULL,
	`kind` text NOT NULL,
	`character_id` integer,
	`name` text NOT NULL,
	`role` text DEFAULT '' NOT NULL,
	`reason` text DEFAULT '' NOT NULL,
	`profile` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `novel_plan_reviews` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`novel_id` integer NOT NULL,
	`kind` text DEFAULT 'review' NOT NULL,
	`from_version` integer NOT NULL,
	`to_version` integer,
	`feedback` text DEFAULT '' NOT NULL,
	`intent` text DEFAULT '' NOT NULL,
	`diff_json` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `novel_chapters` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`novel_id` integer NOT NULL,
	`plan_id` integer NOT NULL,
	`chapter_no` integer NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`design` text DEFAULT '' NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `novel_scenes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`novel_id` integer NOT NULL,
	`plan_id` integer NOT NULL,
	`scene_no` integer NOT NULL,
	`chapter_id` integer,
	`design_json` text DEFAULT '{}' NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`memo_version` integer DEFAULT 0 NOT NULL,
	`style_preset` text DEFAULT '' NOT NULL,
	`prompt_text` text DEFAULT '' NOT NULL,
	`raw_response` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`generated_at` integer
);
--> statement-breakpoint
CREATE TABLE `novel_memos` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`novel_id` integer NOT NULL,
	`version` integer NOT NULL,
	`items_json` text DEFAULT '[]' NOT NULL,
	`change_kind` text DEFAULT 'plan' NOT NULL,
	`intent` text DEFAULT '' NOT NULL,
	`diff_summary` text DEFAULT '' NOT NULL,
	`prompt_text` text DEFAULT '' NOT NULL,
	`raw_response` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `novel_polish_records` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`novel_id` integer NOT NULL,
	`stage` text NOT NULL,
	`scene_id` integer,
	`intent` text DEFAULT '' NOT NULL,
	`detail` text DEFAULT '' NOT NULL,
	`before_body` text DEFAULT '' NOT NULL,
	`prompt_text` text DEFAULT '' NOT NULL,
	`raw_response` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `novel_discards` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`novel_id` integer NOT NULL,
	`kind` text NOT NULL,
	`discarded_json` text DEFAULT '' NOT NULL,
	`scene_count` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `novel_snapshots` (
	`novel_id` integer PRIMARY KEY NOT NULL,
	`settings_json` text DEFAULT '[]' NOT NULL,
	`engine` text DEFAULT 'muse' NOT NULL,
	`model` text DEFAULT 'sonnet' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `novel_work_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`novel_id` integer NOT NULL,
	`kind` text NOT NULL,
	`payload_json` text DEFAULT '{}' NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`fail_reason` text DEFAULT '' NOT NULL,
	`fail_detail` text DEFAULT '' NOT NULL,
	`kick_count` integer DEFAULT 0 NOT NULL,
	`last_kick_at` integer,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer
);
