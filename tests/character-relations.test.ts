import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCharacterRelationsSection,
  formatAllCharacterRelationsPreview,
  parseCharacterRelations,
  preserveCharacterRelationsIfAbsent,
  restoreRelationTargetIds,
  settingsTextWithRelations,
  stripRelationTargetIds,
} from "../server/src/character-relations";

test("character_relations の抽出は空要素を除外し、ID無しでも名前で保持する", () => {
  const json = JSON.stringify({
    format: "avatar-profile",
    character_relations: [
      { target_name: "主君A", target_character_id: 10, attitude: "「殿」と呼び常に敬語", always_include: true },
      { target_name: "相棒B", attitude: "タメ口で軽口を叩く", always_include: false },
      { target_name: "", attitude: "名前欠落", always_include: false },
      { target_name: "空態度", attitude: "   ", always_include: true },
    ],
  });
  const rels = parseCharacterRelations(json);
  assert.equal(rels.length, 2);
  assert.deepEqual(rels[0], {
    target_name: "主君A",
    target_character_id: 10,
    attitude: "「殿」と呼び常に敬語",
    always_include: true,
  });
  assert.deepEqual(rels[1], {
    target_name: "相棒B",
    target_character_id: null,
    attitude: "タメ口で軽口を叩く",
    always_include: false,
  });
});

test("不在時は always_include のみ注入し、同席時は名前・IDどちらでも接し方へ昇格する", () => {
  const rels = [
    { target_name: "主君A", target_character_id: 10, attitude: "「殿」と呼び常に敬語", always_include: true },
    { target_name: "相棒 B", target_character_id: null, attitude: "タメ口で軽口を叩く", always_include: false },
  ];

  // 1対1（同席者なし）: always_include=true のみ「不在」節へ
  const solo = buildCharacterRelationsSection(rels, []);
  assert.ok(solo.includes("「重要な人物との関係（この場には不在）」"));
  assert.ok(solo.includes("- 主君A: 「殿」と呼び常に敬語"));
  assert.ok(!solo.includes("相棒 B"));

  // グループ（相棒Bが全角スペース・大文字小文字揺れで同席、主君Aは不在）
  const withB = buildCharacterRelationsSection(rels, [{ id: 99, name: "相棒　b", displayName: "相棒　b" }]);
  assert.ok(withB.includes("「この場にいる相手への接し方」"));
  assert.ok(withB.includes("- 相棒 B: タメ口で軽口を叩く"));
  assert.ok(withB.includes("「重要な人物との関係（この場には不在）」"));
  assert.ok(withB.includes("- 主君A: 「殿」と呼び常に敬語"));

  // グループ（主君AがID一致で同席。表示名が変わっていても一致し、不在節へは重複しない）
  const withA = buildCharacterRelationsSection(rels, [{ id: 10, name: "旧名", displayName: "別の表示名" }]);
  assert.ok(withA.includes("「この場にいる相手への接し方」"));
  assert.ok(withA.includes("- 主君A: 「殿」と呼び常に敬語"));
  assert.ok(!withA.includes("「重要な人物との関係（この場には不在）」"));
});

test("settingsTextWithRelations は該当関係が無ければ元の settingsText をそのまま返す", () => {
  const char = {
    settingsText: "元の設定本文",
    sourceJson: JSON.stringify({
      character_relations: [
        { target_name: "知人C", attitude: "丁寧に話す", always_include: false },
      ],
    }),
  };
  assert.equal(settingsTextWithRelations(char, []), "元の設定本文");
  const withC = settingsTextWithRelations(char, [{ id: 5, name: "知人C", displayName: "知人C" }]);
  assert.ok(withC.startsWith("元の設定本文\n\n「この場にいる相手への接し方」"));
});

test("レビュー送信時のID除去・完了時のID復元・再取り込み時の保持が正しく動く", () => {
  const before: Record<string, unknown> = {
    character_relations: [
      { target_name: "主君A", target_character_id: 10, attitude: "敬語", always_include: true },
    ],
  };
  const forReview = JSON.parse(JSON.stringify(before)) as Record<string, unknown>;
  stripRelationTargetIds(forReview);
  assert.equal((forReview.character_relations as Record<string, unknown>[])[0]!["target_character_id"], undefined);

  // レビューAIがID無しで更新文を返しても、同名の target_character_id が復元される
  const aiOut: Record<string, unknown> = {
    character_relations: [
      { target_name: "主君a", attitude: "敬語かつ控えめ", always_include: true },
    ],
  };
  restoreRelationTargetIds(aiOut, before);
  assert.equal((aiOut.character_relations as Record<string, unknown>[])[0]!["target_character_id"], 10);

  // 再取り込み元JSONに character_relations が無ければ既存値を保持
  const imported: Record<string, unknown> = { format: "avatar-profile", name: "テスト" };
  assert.equal(preserveCharacterRelationsIfAbsent(imported, before), true);
  assert.deepEqual(imported.character_relations, before.character_relations);

  // 出力プレビューは常時／同席時のみのラベル付きで全件表示
  const preview = formatAllCharacterRelationsPreview(JSON.stringify(before));
  assert.ok(preview.includes("主君A（不在でも常に含める）: 敬語"));
});
