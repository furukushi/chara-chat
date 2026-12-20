ALTER TABLE voice_roles ADD COLUMN style TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE voice_roles ADD COLUMN speed_x100 INTEGER NOT NULL DEFAULT 130;
--> statement-breakpoint
ALTER TABLE voice_roles ADD COLUMN emotion TEXT NOT NULL DEFAULT 'inherit';
