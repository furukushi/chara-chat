-- 自分の声（2026-12-20、利用者要望）: チャット／グループ毎に、自分で
-- 打ったテキストを読み上げる声を個別指定できるようにする。
-- null = 全体設定の自分の声に従う、'' = 個別設定だが声未設定（読まない）、
-- それ以外は声のID。全体設定のON/OFFと声は meta（voice_self_enabled）と
-- voice_roles の purpose='self' 枠（1つだけ）で持つため、追加の表は無い。
ALTER TABLE characters ADD COLUMN self_voice_id TEXT;
--> statement-breakpoint
ALTER TABLE groups ADD COLUMN self_voice_id TEXT;
