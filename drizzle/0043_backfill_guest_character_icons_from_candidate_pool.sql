-- ゲスト発言のアイコン付け直し（2026-12-03）:
-- guest_character_id の照合集合を「その回に実際に送った候補（抽選の最大6人）」から
-- 「候補の母集団（参加者と完全に同じカテゴリへ直接属する非参加キャラ全員）∪ 送った候補」
-- へ広げたことに合わせ、保存済みのゲスト発言のうち、新しい照合規則で一致するものへ
-- guest_character_id を付け直す。対象は character_id が無く guest_character_id も無い
-- character 行で、発言者名が登録キャラの表示名と一意に一致し、そのキャラが
-- グループの参加者ではなく、参加者のいずれかと直接同じカテゴリを共有する場合だけ。
-- （検証: 本番データのコピーでは、グループ「カオスバトル 11/26 07:10」で
-- 抽選外れだったあるキャラのゲスト発言1件だけが対象になった。モブの一般名詞や
-- 同カテゴリでないキャラには付かない。）
UPDATE group_messages
SET guest_character_id = (
  SELECT c.id
  FROM characters c
  WHERE c.display_name = group_messages.speaker_name
    AND NOT EXISTS (
      SELECT 1 FROM group_members gm
      WHERE gm.group_id = group_messages.group_id AND gm.character_id = c.id
    )
    AND EXISTS (
      SELECT 1
      FROM character_categories cc
      JOIN character_categories mc ON mc.category_id = cc.category_id
      JOIN group_members gm2 ON gm2.group_id = group_messages.group_id AND gm2.character_id = mc.character_id
      WHERE cc.character_id = c.id
    )
)
WHERE group_messages.kind = 'character'
  AND group_messages.character_id IS NULL
  AND group_messages.guest_character_id IS NULL
  AND group_messages.speaker_name <> ''
  AND (
    SELECT COUNT(*) FROM characters c2
    WHERE c2.display_name = group_messages.speaker_name
  ) = 1
  AND EXISTS (
    SELECT 1
    FROM characters c3
    WHERE c3.display_name = group_messages.speaker_name
      AND NOT EXISTS (
        SELECT 1 FROM group_members gm3
        WHERE gm3.group_id = group_messages.group_id AND gm3.character_id = c3.id
      )
      AND EXISTS (
        SELECT 1
        FROM character_categories cc3
        JOIN character_categories mc3 ON mc3.category_id = cc3.category_id
        JOIN group_members gm4 ON gm4.group_id = group_messages.group_id AND gm4.character_id = mc3.character_id
        WHERE cc3.character_id = c3.id
      )
  );
