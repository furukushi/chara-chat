-- 旧フォームから生成された「話し方の要点」だけを更新する。
-- 元のJSONや自由記述の「話し方」、確定済み小説のスナップショットは変更しない。
WITH source AS (
  SELECT id, json_extract(CASE WHEN json_valid(source_json) THEN source_json END,
                          '$.speech.structured') AS fields
  FROM characters WHERE instr(settings_text, '口癖: ') > 0
), lines AS (
  SELECT id,
    '「話し方の要点」' ||
    coalesce(char(10) || '一人称: ' || nullif(json_extract(fields, '$.first_person'), ''), '') ||
    coalesce(char(10) || '二人称: ' || nullif(json_extract(fields, '$.second_person'), ''), '') AS heading,
    char(10) || '口癖: ' || nullif(json_extract(fields, '$.catchphrase'), '') AS phrase,
    coalesce(char(10) || '話し方のメモ: ' || nullif(json_extract(fields, '$.memo'), ''), '') AS memo
  FROM source WHERE json_valid(fields)
)
UPDATE characters
SET settings_text = replace(settings_text, heading || phrase || memo,
  CASE WHEN heading || memo = '「話し方の要点」' THEN '' ELSE heading || memo END)
FROM lines
WHERE characters.id = lines.id AND phrase IS NOT NULL;
