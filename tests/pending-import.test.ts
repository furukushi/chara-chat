import assert from "node:assert/strict";
import test from "node:test";
import { diffImportProfile } from "../server/src/pending-import";

const base = {
  format: "avatar-profile",
  format_version: "1.0",
  id: "profile-1",
  updated_at: "2026-12-25T00:00:00.000Z",
  name: "テストキャラ",
  summary: "概要",
  theme_color: "#112233",
  background: { text: "人物設定" },
  speech: { style: "穏やかな口調", structured: { first_person: "私" } },
  image_base: { image_ref: "https://example.com/a.png", elements: { 髪: "黒髪" } },
  images: [{ file: "https://example.com/a.png", is_primary: true, thumb_base64: "AAAA" }],
};

function diff(incoming: Record<string, unknown>, overrides: Partial<Parameters<typeof diffImportProfile>[0]> = {}) {
  return diffImportProfile({
    existingProfile: base,
    existingSettingsText: "設定本文",
    existingThemeColor: "#112233",
    existingVoiceProfileJson: "",
    currentCategoryPaths: [["分類A", "作品A"]],
    incoming,
    incomingSettingsText: "設定本文",
    ...overrides,
  });
}

test("版の記録と画像参照だけの違いは差分にしない", () => {
  const incoming = {
    ...base,
    id: "profile-2",
    updated_at: "2026-12-26T00:00:00.000Z",
    image_base: { image_ref: "https://example.com/b.png", elements: { 髪: "黒髪" } },
    images: [{ file: "https://example.com/b.png", is_primary: true, thumb_base64: "BBBB" }],
  };
  assert.deepEqual(diff(incoming), []);
});

test("設定の変更を項目ごとに差分にする", () => {
  const incoming = { ...base, summary: "新しい概要", speech: { style: "元気な口調", structured: { first_person: "私" } } };
  const paths = diff(incoming).map((d) => d.path);
  assert.deepEqual(paths.sort(), ["speech.style", "summary"]);
});

test("テーマカラーが空なら既存色を保持し差分にしない", () => {
  const incoming = { ...base, theme_color: "" };
  assert.deepEqual(diff(incoming), []);
});

test("カテゴリは categories がある時だけ現在の割り当てと比べる", () => {
  assert.deepEqual(diff({ ...base }), []);
  assert.deepEqual(diff({ ...base, categories: [["分類A", "作品A"]] }), []);
  const changed = diff({ ...base, categories: [["分類B", "作品A"]] });
  assert.equal(changed.length, 1);
  assert.equal(changed[0]?.path, "categories");
  assert.equal(changed[0]?.before, "分類A > 作品A");
  assert.equal(changed[0]?.after, "分類B > 作品A");
});

test("音声設定は voice_profile がある時だけ比べる", () => {
  assert.deepEqual(diff({ ...base }), []);
  const changed = diff({ ...base, voice_profile: { voice_id: "voice-1" } });
  assert.equal(changed.length, 1);
  assert.equal(changed[0]?.path, "voice_profile");
});

test("保持JSONが無いキャラは設定本文同士で比べる", () => {
  const changed = diff(
    { ...base },
    { existingProfile: null, existingSettingsText: "旧本文", incomingSettingsText: "新本文" },
  );
  assert.deepEqual(changed, [{ path: "settings_text", before: "旧本文", after: "新本文" }]);
});
