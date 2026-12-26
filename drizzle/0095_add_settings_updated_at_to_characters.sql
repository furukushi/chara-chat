-- キャラ設定の更新日時（「設定を編集する」の概要表示と、個人タブの
-- 「設定が新しい順」の判定用）。これまで設定を最後に編集した日時は
-- 保持しておらず、取り込み元プロファイルの更新日時
-- （source_updated_at）しか無かった。
-- 既存キャラの初期値は登録日時を基本にし、適用済みレビュー
-- （reviews.status = 'done' の改訂。承認で適用された時刻は
-- reviews.finished_at、無ければ改訂行の作成時刻）と、レビュー適用の
-- 取り消し（setting_revisions.reverted_at）がそれより新しければ
-- その時刻にする。手修正・再取り込みの過去分は記録が無いため
-- 反映されない。
ALTER TABLE characters ADD COLUMN settings_updated_at INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE characters
SET settings_updated_at = max(
  created_at,
  COALESCE(
    (
      SELECT max(COALESCE(r.finished_at, sr.created_at))
      FROM setting_revisions sr
      JOIN reviews r ON r.id = sr.review_id
      WHERE sr.character_id = characters.id AND r.status = 'done'
    ),
    0
  ),
  COALESCE(
    (
      SELECT max(sr.reverted_at)
      FROM setting_revisions sr
      WHERE sr.character_id = characters.id
    ),
    0
  )
);
