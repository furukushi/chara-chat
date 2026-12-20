CREATE TABLE `voice_speed_samples` (
	`voice_id` text NOT NULL,
	`speed_x100` integer NOT NULL,
	`blob_key` text NOT NULL,
	`voice_file` text DEFAULT '' NOT NULL,
	`seed` integer NOT NULL,
	`mime` text DEFAULT 'audio/mpeg' NOT NULL,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`byte_size` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`voice_id`, `speed_x100`)
);
