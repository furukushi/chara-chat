UPDATE groups SET allow_guests = 0 WHERE allow_guests != 0;
--> statement-breakpoint
UPDATE schedules SET allow_guests = 0 WHERE allow_guests != 0;
