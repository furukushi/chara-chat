UPDATE groups
SET pending_choices = (
  SELECT json_group_array(body)
  FROM (
    SELECT body, seq FROM group_messages
    WHERE group_messages.group_id = groups.id
      AND speaker_name = '選択肢'
      AND seq > COALESCE((SELECT MAX(seq) FROM group_messages WHERE group_id = groups.id AND speaker_name != '選択肢'), 0)
    ORDER BY seq ASC
    LIMIT 2
  )
)
WHERE self_join = 1
  AND roleplay_character_id IS NULL
  AND pending_choices = '[]'
  AND EXISTS (
    SELECT 1 FROM group_messages gm
    WHERE gm.group_id = groups.id
      AND gm.speaker_name = '選択肢'
      AND gm.seq = (SELECT MAX(seq) FROM group_messages WHERE group_id = groups.id)
  );
--> statement-breakpoint
DELETE FROM group_messages WHERE speaker_name = '選択肢';
