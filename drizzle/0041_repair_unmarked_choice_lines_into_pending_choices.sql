UPDATE groups
SET pending_choices = COALESCE((
  SELECT '["' || replace(gm.body, char(10), '","') || '"]'
  FROM group_messages gm
  WHERE gm.group_id = groups.id
    AND gm.kind = 'narration'
    AND gm.seq = (SELECT MAX(seq) FROM group_messages WHERE group_id = groups.id)
    AND instr(gm.body, '"') = 0
    AND (length(gm.body) - length(replace(gm.body, char(10), ''))) <= 1
    AND length(CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END) BETWEEN 1 AND 60
    AND substr(CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END, 1, 1) NOT IN ('「', '『')
    AND (
      CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%！'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%？'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%ね'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%ね。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%よ'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%よ。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%な'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%な。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%さ'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%さ。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%わ'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%わ。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%ぞ'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%ぞ。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%ぜ'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%ぜ。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%かい'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%かい。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%かな'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%かな。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%よね'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%よね。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%だね'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%だね。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%だよ'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%だよ。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%じゃん'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%じゃん。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%でしょう'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%でしょう。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%でしょ'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%でしょ。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%ます'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%ます。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%です'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%です。'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%たい'
      OR CASE WHEN instr(gm.body, char(10)) > 0 THEN substr(gm.body, 1, instr(gm.body, char(10)) - 1) ELSE gm.body END LIKE '%たい。'
    )
    AND (
      instr(gm.body, char(10)) = 0
      OR (
        length(substr(gm.body, instr(gm.body, char(10)) + 1)) BETWEEN 1 AND 60
        AND substr(substr(gm.body, instr(gm.body, char(10)) + 1), 1, 1) NOT IN ('「', '『')
        AND (
          substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%！'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%？'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%ね'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%ね。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%よ'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%よ。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%な'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%な。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%さ'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%さ。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%わ'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%わ。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%ぞ'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%ぞ。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%ぜ'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%ぜ。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%かい'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%かい。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%かな'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%かな。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%よね'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%よね。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%だね'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%だね。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%だよ'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%だよ。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%じゃん'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%じゃん。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%でしょう'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%でしょう。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%でしょ'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%でしょ。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%ます'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%ます。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%です'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%です。'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%たい'
          OR substr(gm.body, instr(gm.body, char(10)) + 1) LIKE '%たい。'
        )
      )
    )
), groups.pending_choices)
WHERE groups.self_join = 1
  AND groups.roleplay_character_id IS NULL
  AND groups.pending_choices = '[]'
  AND EXISTS (
    SELECT 1 FROM group_messages gm
    WHERE gm.group_id = groups.id
      AND gm.kind = 'narration'
      AND gm.seq = (SELECT MAX(seq) FROM group_messages WHERE group_id = groups.id)
  );
--> statement-breakpoint
DELETE FROM group_messages
WHERE kind = 'narration'
  AND seq = (SELECT MAX(gm2.seq) FROM group_messages gm2 WHERE gm2.group_id = group_messages.group_id)
  AND instr(body, '"') = 0
  AND (length(body) - length(replace(body, char(10), ''))) <= 1
  AND EXISTS (
    SELECT 1 FROM groups g
    WHERE g.id = group_messages.group_id
      AND g.self_join = 1
      AND g.roleplay_character_id IS NULL
      AND g.pending_choices = '["' || replace(group_messages.body, char(10), '","') || '"]'
  );
