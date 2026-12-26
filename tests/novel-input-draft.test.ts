import assert from "node:assert/strict";
import test from "node:test";
import {
  styleAfterViewpointChange,
  emptyNovelInputDraft,
  novelInputDraftHasContent,
  parseNovelInputDraft,
  serializeNovelInputDraft,
} from "../client/src/novel-input-draft";

test("入力途中の内容を保存して読み戻せる", () => {
  const draft = {
    ...emptyNovelInputDraft(),
    step: 2 as const,
    characterIds: [3, 1],
    tier: "medium" as const,
    targetChars: "30000",
    theme: "学園",
    seed: "物語の種",
    style: "emotional" as const,
    viewpointId: 3,
    interval: { kind: "weekly" as const, minutes: 60, weekdays: [1, 3], time: "21:00" },
    skipReview: true,
    skipPolish: true,
    engine: "gemini",
    model: "auto",
  };
  assert.deepEqual(parseNovelInputDraft(serializeNovelInputDraft(draft)), draft);
});

test("長さだけ・空の入力では控えを残さない", () => {
  const empty = emptyNovelInputDraft();
  assert.equal(novelInputDraftHasContent(empty), false);
  assert.equal(serializeNovelInputDraft(empty), "");
  const lengthOnly = { ...empty, tier: "long" as const, targetChars: "100000", step: 2 as const };
  assert.equal(novelInputDraftHasContent(lengthOnly), false);
  assert.equal(serializeNovelInputDraft(lengthOnly), "");
  assert.deepEqual(parseNovelInputDraft(JSON.stringify(lengthOnly)), empty);
});

test("壊れた控えは初期値として扱い、読める部分だけ復帰する", () => {
  assert.deepEqual(parseNovelInputDraft(""), emptyNovelInputDraft());
  assert.deepEqual(parseNovelInputDraft("{壊れた"), emptyNovelInputDraft());
  const parsed = parseNovelInputDraft(
    JSON.stringify({
      seed: "種だけ残る",
      characterIds: [1, 1, -2, "x", 2],
      tier: "unknown",
      style: "unknown",
      interval: { kind: "weekly", weekdays: [0, 9, "x"], time: 12 },
    }),
  );
  assert.equal(parsed.seed, "種だけ残る");
  assert.deepEqual(parsed.characterIds, [1, 2]);
  assert.equal(parsed.tier, "short");
  assert.equal(parsed.style, "objective");
  assert.deepEqual(parsed.interval.weekdays, [0]);
  assert.equal(parsed.interval.time, "");
});

test("旧控えの person は読み捨て、視点キャラの指定だけ残る", () => {
  const parsed = parseNovelInputDraft(
    JSON.stringify({ characterIds: [3], viewpointId: 3, person: "third" }),
  );
  assert.equal(parsed.viewpointId, 3);
  assert.equal("person" in parsed, false);
  // person だけの旧控えは内容なしとして初期値から始める。
  assert.deepEqual(
    parseNovelInputDraft(JSON.stringify({ person: "first" })),
    emptyNovelInputDraft(),
  );
});

test("視点の指定と解除で推奨文体を切り替え、共通の文体とキャラ変更時の選択は維持する", () => {
  assert.equal(styleAfterViewpointChange("objective", null, 1), "subjective");
  assert.equal(styleAfterViewpointChange("objective", 1, 2), "objective");
  assert.equal(styleAfterViewpointChange("subjective", 1, null), "objective");
  for (const style of ["emotional", "minimal"] as const) {
    assert.equal(styleAfterViewpointChange(style, null, 1), style);
    assert.equal(styleAfterViewpointChange(style, 1, null), style);
  }
  assert.equal(parseNovelInputDraft('{"seed":"a","style":"subjective"}').style, "objective");
});
