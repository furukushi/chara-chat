ALTER TABLE voices ADD COLUMN comma_pause_ms INTEGER NOT NULL DEFAULT 500;
--> statement-breakpoint
ALTER TABLE voices ADD COLUMN period_pause_ms INTEGER NOT NULL DEFAULT 500;
--> statement-breakpoint
UPDATE voices SET comma_pause_ms = COALESCE((SELECT CASE WHEN value <> '' AND value NOT GLOB '*[^0-9-]*' THEN MIN(2000, MAX(0, CAST(value AS INTEGER))) END FROM meta WHERE key = 'voice_comma_pause_ms'), 500);
--> statement-breakpoint
UPDATE voices SET period_pause_ms = COALESCE((SELECT CASE WHEN value <> '' AND value NOT GLOB '*[^0-9-]*' THEN MIN(2000, MAX(0, CAST(value AS INTEGER))) END FROM meta WHERE key = 'voice_period_pause_ms'), 500);
--> statement-breakpoint
DELETE FROM meta WHERE key IN ('voice_comma_pause_ms', 'voice_period_pause_ms');
