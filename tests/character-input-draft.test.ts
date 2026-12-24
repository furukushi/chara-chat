import assert from "node:assert/strict";
import test from "node:test";
import { clearSubmittedAutoInputDraft } from "../server/src/character-input-draft";

const draftJson = (auto: Record<string, unknown>) =>
  JSON.stringify({
    v: 1,
    mode: "auto",
    auto,
    manual: { name: "手動の入力" },
    importJson: "{}",
  });

test("送信内容と一致する自動作成の控えだけを消し、他区分は残す", () => {
  const raw = draftJson({
    name: " テスト ",
    description: "説明文\n",
    image: { image_base64: "abc", image_mime: "image/jpeg" },
    imageUrl: "",
  });
  const cleared = clearSubmittedAutoInputDraft(raw, "テスト", "説明文", "abc");
  assert.ok(cleared);
  const parsed = JSON.parse(cleared) as Record<string, unknown>;
  assert.deepEqual(parsed.auto, { name: "", description: "", image: null, imageUrl: "" });
  assert.deepEqual(parsed.manual, { name: "手動の入力" });
  assert.equal(parsed.importJson, "{}");
});

test("送信内容と一致しない控えは消さない", () => {
  const raw = draftJson({ name: "別のキャラ", description: "説明文", image: null, imageUrl: "" });
  assert.equal(clearSubmittedAutoInputDraft(raw, "テスト", "説明文"), null);
  const raw2 = draftJson({ name: "テスト", description: "別の説明", image: null, imageUrl: "" });
  assert.equal(clearSubmittedAutoInputDraft(raw2, "テスト", "説明文"), null);
  const raw3 = draftJson({
    name: "テスト",
    description: "説明文",
    image: { image_base64: "abc", image_mime: "image/jpeg" },
    imageUrl: "",
  });
  assert.equal(clearSubmittedAutoInputDraft(raw3, "テスト", "説明文", "xyz"), null);
  assert.equal(clearSubmittedAutoInputDraft(raw3, "テスト", "説明文"), null);
});

test("控えが無い・壊れている場合は変更なし", () => {
  assert.equal(clearSubmittedAutoInputDraft("", "テスト", "説明文"), null);
  assert.equal(clearSubmittedAutoInputDraft("{壊れた", "テスト", "説明文"), null);
  assert.equal(clearSubmittedAutoInputDraft("[]", "テスト", "説明文"), null);
  assert.equal(clearSubmittedAutoInputDraft("{}", "テスト", "説明文"), null);
});
