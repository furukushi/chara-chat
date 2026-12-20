UPDATE group_messages
SET body = ltrim(substr(body, 3), '：: 　')
WHERE kind = 'narration'
AND (substr(body, 1, 2) IN ('『』', '「」', char(12304, 12305)))
AND length(trim(substr(body, 3))) > 0;
--> statement-breakpoint
UPDATE group_messages
SET body = ltrim(substr(body, 9), '：: 　')
WHERE kind = 'narration'
AND substr(body, 1, 8) IN ('『ナレーション』', '（ナレーション）', '[ナレーション]')
AND length(trim(substr(body, 9))) > 0;
