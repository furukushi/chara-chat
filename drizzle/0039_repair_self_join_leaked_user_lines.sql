DELETE FROM group_messages
WHERE kind = 'narration'
  AND EXISTS (
    SELECT 1 FROM group_messages p
    JOIN groups g ON g.id = p.group_id
    WHERE p.group_id = group_messages.group_id
      AND p.request_id = group_messages.request_id
      AND p.seq < group_messages.seq
      AND p.kind = 'character'
      AND p.character_id IS NULL
      AND g.self_join = 1
      AND g.roleplay_character_id IS NULL
      AND g.self_name <> ''
      AND (p.speaker_name = g.self_name OR p.speaker_name LIKE '%の' || g.self_name)
  );
--> statement-breakpoint
DELETE FROM group_messages
WHERE kind = 'character'
  AND character_id IS NULL
  AND EXISTS (
    SELECT 1 FROM groups g
    WHERE g.id = group_messages.group_id
      AND g.self_join = 1
      AND g.roleplay_character_id IS NULL
      AND g.self_name <> ''
      AND (group_messages.speaker_name = g.self_name
           OR group_messages.speaker_name LIKE '%の' || g.self_name)
  );
--> statement-breakpoint
DELETE FROM group_messages
WHERE kind = 'narration'
  AND (substr(trim(body, ' ' || char(10) || char(13)), 1, 1) = '「'
       OR substr(trim(body, ' ' || char(10) || char(13)), 1, 1) = '『')
  AND substr(trim(body, ' ' || char(10) || char(13)), -1) NOT IN ('」', '』')
  AND EXISTS (
    SELECT 1 FROM groups g
    WHERE g.id = group_messages.group_id
      AND g.self_join = 1
      AND g.roleplay_character_id IS NULL
  );
