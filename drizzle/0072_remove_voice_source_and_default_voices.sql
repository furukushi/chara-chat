-- 声の出所（source）は掲載しない（2026-12-18、利用者要望）。
-- 同意を取っていることは前提のため、記録・表示・説明文をすべて外す。
-- 汎用声もデフォルト項目としては用意せず、各環境で任意に登録した声
-- だけを残す。既定定義のまま（表示名が既定のまま）の行は登録簿から
-- 消す。実体ファイルは消さないため、ファイルが在る声は「未登録の声
-- ファイル」として出て、任意に登録し直せる。表示名を変えて使って
-- いる行は任意登録として残す。
DELETE FROM voice_samples WHERE voice_id IN (
  SELECT id FROM voices WHERE
    (id = 'generic_female_a' AND display_name = '汎用女1') OR
    (id = 'generic_female_b' AND display_name = '汎用女2') OR
    (id = 'generic_male_a' AND display_name = '汎用男1') OR
    (id = 'generic_male_b' AND display_name = '汎用男2') OR
    (id = 'narrator' AND display_name = 'ナレーター')
);
--> statement-breakpoint
DELETE FROM mob_voice_assignments WHERE voice_id IN (
  SELECT id FROM voices WHERE
    (id = 'generic_female_a' AND display_name = '汎用女1') OR
    (id = 'generic_female_b' AND display_name = '汎用女2') OR
    (id = 'generic_male_a' AND display_name = '汎用男1') OR
    (id = 'generic_male_b' AND display_name = '汎用男2') OR
    (id = 'narrator' AND display_name = 'ナレーター')
);
--> statement-breakpoint
DELETE FROM voices WHERE
  (id = 'generic_female_a' AND display_name = '汎用女1') OR
  (id = 'generic_female_b' AND display_name = '汎用女2') OR
  (id = 'generic_male_a' AND display_name = '汎用男1') OR
  (id = 'generic_male_b' AND display_name = '汎用男2') OR
  (id = 'narrator' AND display_name = 'ナレーター');
--> statement-breakpoint
ALTER TABLE voices DROP COLUMN source;
