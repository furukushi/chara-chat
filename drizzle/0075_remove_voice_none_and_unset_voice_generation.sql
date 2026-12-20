-- キャラ音声設定の「なし（読まない）」を廃止し、未設定は原則として
-- 読み上げを生成しない形にする（2026-12-18、利用者要望）。未設定
-- キャラ用役割と「未設定キャラも自動生成する」全体設定は役目が
-- 無くなるため消し、旧「なし」の保存値は未設定（声ID空）へ寄せる。
-- 未設定キャラの生成待ち仕事も取り消し、読み上げを発生させない。
DELETE FROM voice_roles WHERE purpose = 'unset';
--> statement-breakpoint
DELETE FROM meta WHERE key = 'voice_auto_generate_unset_voice';
--> statement-breakpoint
UPDATE voice_jobs
SET status = 'cancelled',
    error_kind = 'voice_unset',
    error_detail = '音声設定が未設定のため取り消しました',
    finished_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE status = 'pending'
  AND target_type = 'dm'
  AND target_id IN (
    SELECT id FROM characters
    WHERE voice_profile_json = ''
       OR voice_profile_json LIKE '%"kind":"none"%'
       OR voice_profile_json LIKE '%"id":""%'
  );
--> statement-breakpoint
UPDATE voice_jobs
SET status = 'cancelled',
    error_kind = 'voice_unset',
    error_detail = '音声設定が未設定のため取り消しました',
    finished_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE status = 'pending'
  AND target_type = 'group'
  AND message_id IN (
    SELECT gm.id
    FROM group_messages gm
    JOIN characters c
      ON c.id = gm.character_id OR c.id = gm.guest_character_id
    WHERE c.voice_profile_json = ''
       OR c.voice_profile_json LIKE '%"kind":"none"%'
       OR c.voice_profile_json LIKE '%"id":""%'
  );
--> statement-breakpoint
UPDATE characters
SET voice_profile_json = REPLACE(voice_profile_json, '"kind":"none"', '"kind":"assigned"')
WHERE voice_profile_json LIKE '%"kind":"none"%';
