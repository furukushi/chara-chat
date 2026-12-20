CREATE TABLE `voice_samples` (
	`voice_id` text PRIMARY KEY NOT NULL,
	`blob_key` text NOT NULL,
	`voice_file` text DEFAULT '' NOT NULL,
	`mime` text DEFAULT 'audio/mpeg' NOT NULL,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`byte_size` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
