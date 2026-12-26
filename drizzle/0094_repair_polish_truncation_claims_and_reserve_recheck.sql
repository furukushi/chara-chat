-- 入力切り詰め申告の修復: 推敲（全体チェック）のプロンプトがCLI側で
-- 切り詰められ、検査対象本文が届かなかった回の申告が問題点として
-- 推敲データへ混入している場合がある。その問題点を取り除き
-- （修正段で本文を直す材料にしない）、未点検のシーン範囲を
-- 全体チェック再点検として予約する。本文自体は変更しない。
UPDATE novels
SET polish_data = json_set(
  polish_data,
  '$.problems',
  COALESCE(
    (
      SELECT json_group_array(json(value) ORDER BY key)
      FROM json_each(novels.polish_data, '$.problems')
      WHERE COALESCE(json_extract(value, '$.issue'), '') NOT LIKE '%truncated%'
        AND COALESCE(json_extract(value, '$.issue'), '') NOT LIKE '%切り詰め%'
        AND COALESCE(json_extract(value, '$.issue'), '') NOT LIKE '%本文が渡されていない%'
        AND COALESCE(json_extract(value, '$.issue'), '') NOT LIKE '%本文が提供されていない%'
    ),
    json('[]')
  )
)
WHERE status = 'polishing'
  AND json_valid(polish_data)
  AND json_type(polish_data, '$.problems') = 'array'
  AND EXISTS (
    SELECT 1
    FROM json_each(novels.polish_data, '$.problems')
    WHERE COALESCE(json_extract(value, '$.issue'), '') LIKE '%truncated%'
       OR COALESCE(json_extract(value, '$.issue'), '') LIKE '%切り詰め%'
       OR COALESCE(json_extract(value, '$.issue'), '') LIKE '%本文が渡されていない%'
       OR COALESCE(json_extract(value, '$.issue'), '') LIKE '%本文が提供されていない%'
  );
--> statement-breakpoint
-- 全体チェックの途中で止まっている作品について、切り詰め申告の
-- 推敲記録（detail 先頭の「シーンN:」）から未点検範囲
-- （そのシーンから同じ章の最大3シーン）を再点検予約へ入れる。
-- 既に予約済みのシーンは保持する。
UPDATE novels
SET polish_data = json_set(
  polish_data,
  '$.recheck_overall_scene_nos',
  COALESCE(
    (
      SELECT json_group_array(no ORDER BY no)
      FROM (
        SELECT DISTINCT no
        FROM (
          SELECT CAST(value AS INTEGER) AS no
          FROM json_each(novels.polish_data, '$.recheck_overall_scene_nos')
          WHERE type IN ('integer', 'real')
          UNION ALL
          SELECT s.scene_no AS no
          FROM novel_polish_records r
          JOIN novel_scenes first_scene
            ON first_scene.novel_id = novels.id
           AND first_scene.scene_no = CAST(substr(r.detail, 4) AS INTEGER)
          JOIN novel_scenes s
            ON s.novel_id = novels.id
           AND s.chapter_id = first_scene.chapter_id
           AND s.scene_no BETWEEN first_scene.scene_no AND first_scene.scene_no + 2
          WHERE r.novel_id = novels.id
            AND r.stage = 'overall'
            AND r.detail LIKE 'シーン%'
            AND (
              r.detail LIKE '%truncated%'
              OR r.detail LIKE '%切り詰め%'
              OR r.detail LIKE '%本文が渡されていない%'
              OR r.detail LIKE '%本文が提供されていない%'
            )
            AND first_scene.scene_no <= COALESCE(CAST(json_extract(novels.polish_data, '$.overall_until') AS INTEGER), 0)
        )
      )
    ),
    json('[]')
  )
)
WHERE status = 'polishing'
  AND polish_stage = 'overall'
  AND json_valid(polish_data)
  AND EXISTS (
    SELECT 1
    FROM novel_polish_records r
    WHERE r.novel_id = novels.id
      AND r.stage = 'overall'
      AND r.detail LIKE 'シーン%'
      AND (
        r.detail LIKE '%truncated%'
        OR r.detail LIKE '%切り詰め%'
        OR r.detail LIKE '%本文が渡されていない%'
        OR r.detail LIKE '%本文が提供されていない%'
      )
  );
--> statement-breakpoint
-- 再点検予約を推敲履歴にも残す（予約が入った作品だけ。既存の予約記録があれば重複させない）。
INSERT INTO novel_polish_records (novel_id, stage, intent, detail, created_at)
SELECT
  id,
  'overall',
  '全体チェック再点検の予約',
  '入力切り詰めで未点検になったシーンを再点検します。対象シーン: ' || (
    SELECT group_concat(value, '、')
    FROM json_each(novels.polish_data, '$.recheck_overall_scene_nos')
  ),
  CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM novels
WHERE status = 'polishing'
  AND polish_stage = 'overall'
  AND json_valid(polish_data)
  AND json_type(polish_data, '$.recheck_overall_scene_nos') = 'array'
  AND json_array_length(polish_data, '$.recheck_overall_scene_nos') > 0
  AND NOT EXISTS (
    SELECT 1
    FROM novel_polish_records existing_rec
    WHERE existing_rec.novel_id = novels.id
      AND existing_rec.stage = 'overall'
      AND existing_rec.intent = '全体チェック再点検の予約'
  )
  AND EXISTS (
    SELECT 1
    FROM novel_polish_records r
    WHERE r.novel_id = novels.id
      AND r.stage = 'overall'
      AND r.detail LIKE 'シーン%'
      AND (
        r.detail LIKE '%truncated%'
        OR r.detail LIKE '%切り詰め%'
        OR r.detail LIKE '%本文が渡されていない%'
        OR r.detail LIKE '%本文が提供されていない%'
      )
  );
