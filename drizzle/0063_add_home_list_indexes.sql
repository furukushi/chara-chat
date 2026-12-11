CREATE INDEX IF NOT EXISTS messages_character_seq_idx ON messages (character_id, seq);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS group_messages_group_seq_idx ON group_messages (group_id, seq);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS reply_requests_target_idx ON reply_requests (target_kind, target_id, id);
