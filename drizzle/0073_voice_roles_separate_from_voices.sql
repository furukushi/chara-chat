-- 声自体に種類（汎用／専用／ナレーター）や性別感を持たせるのをやめ、
-- 別枠の「役割」（モブ／ナレーター／未設定キャラ）で、どの声を使うかを
-- 選ぶ形にする（2026-12-18、利用者要望）。特徴の選択肢は別に作らず、
-- 声の説明文（caption）が特徴の正本で、使い分けはそれを読んで判断する。
-- 既存の割当は役割へ移す: ナレーターの声は先頭の1つだけをナレーター
-- 役割にし（複数選べてしまう状態を解消）、汎用の声はモブ用と
-- 未設定キャラ用の両方の枠を作って従来の使い分けを保つ。
-- 専用の声は枠を作らない（キャラへ直接割り当てる声として残る）。
CREATE TABLE voice_roles (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL DEFAULT 'mob',
  voice_id TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO voice_roles (id, purpose, voice_id, sort_order, created_at)
SELECT 'role_narrator', 'narrator', id, 0, created_at
FROM voices WHERE kind = 'narrator' ORDER BY created_at, id LIMIT 1;
--> statement-breakpoint
INSERT INTO voice_roles (id, purpose, voice_id, sort_order, created_at)
SELECT 'role_mob_' || id, 'mob', id, 0, created_at
FROM voices WHERE kind = 'generic';
--> statement-breakpoint
INSERT INTO voice_roles (id, purpose, voice_id, sort_order, created_at)
SELECT 'role_unset_' || id, 'unset', id, 0, created_at
FROM voices WHERE kind = 'generic';
--> statement-breakpoint
ALTER TABLE mob_voice_assignments ADD COLUMN role_id TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE voices DROP COLUMN kind;
--> statement-breakpoint
ALTER TABLE voices DROP COLUMN gender;
