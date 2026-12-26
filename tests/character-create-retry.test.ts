import assert from "node:assert/strict";
import test from "node:test";
import {
  CHARACTER_CREATE_AUTO_RETRY_MAX,
  stripCharacterCreateReviewPrompt,
} from "../server/src/character-create";
import { normalizeThemeColor, themeColorCandidateFromAppearance } from "../server/src/profile";
import { buildCharacterCreatePrompt } from "../server/src/settings-guide";
import { buildAutoCreateReviewPrompt } from "../server/src/review-prompts";

test("自動再試行は工程ごとに1度だけ", () => {
  assert.equal(CHARACTER_CREATE_AUTO_RETRY_MAX, 1);
});

test("見直しのやり直しでは古い見直しプロンプトの節を取り除く", () => {
  const prompt =
    "--- システムプロンプト ---\n生成の指示\n\n--- ユーザープロンプト ---\n入力" +
    "\n\n--- 生成後の設定見直し ---\n--- システムプロンプト ---\n見直しの指示" +
    "\n\n--- JSON形式の修正指示 ---\n--- システムプロンプト ---\n修正の指示";
  assert.equal(
    stripCharacterCreateReviewPrompt(prompt),
    "--- システムプロンプト ---\n生成の指示\n\n--- ユーザープロンプト ---\n入力",
  );
  // 見直しの節が無ければそのまま。
  assert.equal(stripCharacterCreateReviewPrompt("生成だけ"), "生成だけ");
});

test("テーマカラーは #rrggbb だけを正規化して受け付ける", () => {
  assert.equal(normalizeThemeColor("#E63946"), "#e63946");
  assert.equal(normalizeThemeColor(" #2a6baa "), "#2a6baa");
  assert.equal(normalizeThemeColor("red"), "");
  assert.equal(normalizeThemeColor("#12345"), "");
  assert.equal(normalizeThemeColor(null), "");
  assert.equal(
    themeColorCandidateFromAppearance("赤い帽子。\nテーマカラー候補: #D62828（指定画像の特徴的な色）"),
    "#d62828",
  );
  assert.equal(themeColorCandidateFromAppearance("赤い帽子。"), "");
});

test("最初の生成でテーマカラーを指定させ、見直しでは保たせる", () => {
  const { systemPrompt, userPrompt } = buildCharacterCreatePrompt({
    name: "テストキャラ",
    description: "説明",
    imageAppearance: "赤い帽子。\nテーマカラー候補: #d62828（指定画像の特徴的な色）",
    currentProfileJson: "",
    feedback: "",
  });
  assert.match(systemPrompt, /"theme_color": "#rrggbb/);
  assert.match(systemPrompt, /テーマカラー候補がある場合は原則その色/);
  assert.match(systemPrompt, /画像が無い場合は、公開情報にあるイメージカラー/);
  assert.match(systemPrompt, /人物像・性格・雰囲気から判別して決める/);
  assert.match(userPrompt, /テーマカラー候補がある場合は theme_color に原則その色/);

  const review = buildAutoCreateReviewPrompt({
    name: "テストキャラ",
    description: "説明",
    feedback: "",
    intent: "",
    sourceJson: "{}",
  });
  assert.match(review.userPrompt, /theme_color は生成時に決めたアバターの枠色であり、原則そのまま保ってください/);
  assert.match(review.userPrompt, /欠けている・#rrggbb形式でない場合だけ/);
});
