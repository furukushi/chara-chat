-- SE再生モード（2026-12-18、利用者要望）: キャラの音声設定で読み上げの
-- 代わりに指定したSEを再生できるようにする。SEの追加は全体設定の音声で
-- 読み上げとは別枠で行い、実体は blobs（sound-effect/<id>.<ext>）に置く。
-- キャラ毎の指定（どのSEか・一回だけか文字数分か・再生間隔）は
-- characters.voice_profile_json の mode / se に入るため、ここでは
-- SEの登録簿だけを作る。
CREATE TABLE sound_effects (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  blob_key TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT 'audio/mpeg',
  byte_size INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
