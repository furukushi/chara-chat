UPDATE group_messages
SET kind = 'narration', character_id = NULL, speaker_name = ''
WHERE kind = 'character' AND speaker_name = 'ナレーション'
  AND group_id IN (SELECT id FROM groups WHERE allow_narration = 1);
--> statement-breakpoint
UPDATE groups
SET pending_choices = COALESCE((
  SELECT '["' || replace(
      replace(substr(gm.body, 2, length(gm.body) - 2), '」' || char(10) || '「', char(10)),
      char(10), '","') || '"]'
  FROM group_messages gm
  WHERE gm.group_id = groups.id
    AND gm.kind = 'narration'
    AND gm.seq = (SELECT MAX(seq) FROM group_messages WHERE group_id = groups.id)
    AND substr(gm.body, 1, 1) = '「'
    AND substr(gm.body, -1) = '」'
    AND (length(gm.body) - length(replace(gm.body, char(10), ''))) <= 1
    AND instr(replace(substr(gm.body, 2, length(gm.body) - 2), '」' || char(10) || '「', char(10)), '「') = 0
    AND instr(replace(substr(gm.body, 2, length(gm.body) - 2), '」' || char(10) || '「', char(10)), '」') = 0
    AND instr(gm.body, '"') = 0
    AND length(replace(substr(gm.body, 2, length(gm.body) - 2), '」' || char(10) || '「', char(10))) > 0
    AND substr(replace(substr(gm.body, 2, length(gm.body) - 2), '」' || char(10) || '「', char(10)), 1, 1) <> char(10)
    AND substr(replace(substr(gm.body, 2, length(gm.body) - 2), '」' || char(10) || '「', char(10)), -1) <> char(10)
), groups.pending_choices)
WHERE groups.self_join = 1
  AND groups.roleplay_character_id IS NULL
  AND groups.pending_choices = '[]'
  AND EXISTS (
    SELECT 1 FROM group_messages gm
    WHERE gm.group_id = groups.id
      AND gm.kind = 'narration'
      AND gm.seq = (SELECT MAX(seq) FROM group_messages WHERE group_id = groups.id)
      AND substr(gm.body, 1, 1) = '「'
      AND substr(gm.body, -1) = '」'
      AND (length(gm.body) - length(replace(gm.body, char(10), ''))) <= 1
      AND instr(replace(substr(gm.body, 2, length(gm.body) - 2), '」' || char(10) || '「', char(10)), '「') = 0
      AND instr(replace(substr(gm.body, 2, length(gm.body) - 2), '」' || char(10) || '「', char(10)), '」') = 0
      AND instr(gm.body, '"') = 0
      AND length(replace(substr(gm.body, 2, length(gm.body) - 2), '」' || char(10) || '「', char(10))) > 0
      AND substr(replace(substr(gm.body, 2, length(gm.body) - 2), '」' || char(10) || '「', char(10)), 1, 1) <> char(10)
      AND substr(replace(substr(gm.body, 2, length(gm.body) - 2), '」' || char(10) || '「', char(10)), -1) <> char(10)
  );
--> statement-breakpoint
DELETE FROM group_messages
WHERE kind = 'narration'
  AND seq = (SELECT MAX(gm2.seq) FROM group_messages gm2 WHERE gm2.group_id = group_messages.group_id)
  AND substr(body, 1, 1) = '「'
  AND substr(body, -1) = '」'
  AND (length(body) - length(replace(body, char(10), ''))) <= 1
  AND instr(replace(substr(body, 2, length(body) - 2), '」' || char(10) || '「', char(10)), '「') = 0
  AND instr(replace(substr(body, 2, length(body) - 2), '」' || char(10) || '「', char(10)), '」') = 0
  AND instr(body, '"') = 0
  AND EXISTS (
    SELECT 1 FROM groups g
    WHERE g.id = group_messages.group_id
      AND g.self_join = 1
      AND g.roleplay_character_id IS NULL
      AND g.pending_choices = '["' || replace(
          replace(substr(group_messages.body, 2, length(group_messages.body) - 2), '」' || char(10) || '「', char(10)),
          char(10), '","') || '"]'
  );
