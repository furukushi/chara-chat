import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  cropAppliesToUrl,
  normalizeCropRect,
  preserveProfileImageCropIfAbsent,
  profileImageCrop,
  withProfileImageCrop,
} from "../server/src/image-crop";
import { withProfileSourceImageUrl } from "../server/src/import-profile";
import { diffImportProfile } from "../server/src/pending-import";
import { privileged, privilegedHandlers } from "../server/src/privileged";

// cropImage ハンドラ本体（契約の同一性で引く）。
const cropImageHandler = privilegedHandlers.entries.find(
  (e) => e.contract === privileged.cropImage,
)!.handler as (args: {
  image_base64: string;
  x: number;
  y: number;
  width: number;
  height: number;
}) => Promise<{ ok: boolean; error: string; image_base64: string }>;

// 画像URLから取得してトリミング保存した範囲（代表画像の crop）の
// 保存・保持・差分判定と、取り込み時の切り抜き（ffmpeg）。

const crop = { x: 0.25, y: 0, width: 0.5, height: 1 };
const profileWithCrop = {
  format: "avatar-profile",
  name: "テストキャラ",
  images: [{ file: "https://example.com/a.png", url: "https://example.com/a.png", is_primary: true, crop }],
};

test("妥当な範囲だけを受け付ける", () => {
  assert.deepEqual(normalizeCropRect(crop), crop);
  assert.equal(normalizeCropRect(null), null);
  assert.equal(normalizeCropRect({ x: -0.1, y: 0, width: 0.5, height: 1 }), null);
  assert.equal(normalizeCropRect({ x: 0.6, y: 0, width: 0.5, height: 1 }), null);
  assert.equal(normalizeCropRect({ x: 0, y: 0, width: 0, height: 1 }), null);
  assert.equal(normalizeCropRect({ x: "0.25", y: 0, width: 0.5, height: 1 }), null);
});

test("代表画像の範囲を読み書きできる", () => {
  assert.deepEqual(profileImageCrop(profileWithCrop), crop);
  assert.equal(profileImageCrop({ format: "avatar-profile", images: [] }), null);
  const written = withProfileImageCrop(
    { format: "avatar-profile", images: [{ file: "https://example.com/a.png", is_primary: true }] },
    crop,
  );
  assert.deepEqual(profileImageCrop(written), crop);
  const removed = withProfileImageCrop(profileWithCrop, null);
  assert.equal(profileImageCrop(removed), null);
});

test("範囲は取得先URLが元URLと一致する時だけ適用できる", () => {
  assert.equal(cropAppliesToUrl(profileWithCrop, "https://example.com/a.png"), true);
  assert.equal(cropAppliesToUrl(profileWithCrop, "https://example.com/b.png"), false);
  assert.equal(cropAppliesToUrl(profileWithCrop, ""), false);
});

test("URLを書き換えて取得すると前の範囲を取り除く（同じURLなら残す）", () => {
  const same = withProfileSourceImageUrl(profileWithCrop, "https://example.com/a.png");
  assert.deepEqual(profileImageCrop(same), crop);
  const changed = withProfileSourceImageUrl(profileWithCrop, "https://example.com/b.png");
  assert.equal(profileImageCrop(changed), null);
  const entry = (changed["images"] as Record<string, unknown>[])[0]!;
  assert.equal(entry["file"], "https://example.com/b.png");
  assert.equal(entry["url"], "https://example.com/b.png");
});

test("取り込み元に範囲が無く画像URLが同じなら既存の範囲を保持する", () => {
  const incoming: Record<string, unknown> = {
    format: "avatar-profile",
    images: [{ file: "https://example.com/a.png", is_primary: true }],
  };
  assert.equal(preserveProfileImageCropIfAbsent(incoming, profileWithCrop), true);
  assert.deepEqual(profileImageCrop(incoming), crop);

  const differentUrl: Record<string, unknown> = {
    format: "avatar-profile",
    images: [{ file: "https://example.com/b.png", is_primary: true }],
  };
  assert.equal(preserveProfileImageCropIfAbsent(differentUrl, profileWithCrop), false);
  assert.equal(profileImageCrop(differentUrl), null);
});

test("範囲だけの変更は取り込み待ちの差分になる（範囲が無いJSONでは差分にしない）", () => {
  const base = {
    format: "avatar-profile",
    name: "テストキャラ",
    summary: "概要",
    background: { text: "人物設定" },
    speech: { style: "穏やかな口調", structured: { first_person: "私" } },
    images: [{ file: "https://example.com/a.png", is_primary: true }],
  };
  const args = {
    existingProfile: base,
    existingSettingsText: "設定本文",
    existingThemeColor: "",
    existingVoiceProfileJson: "",
    currentCategoryPaths: [],
    incomingSettingsText: "設定本文",
  };
  const withCrop = {
    ...base,
    images: [{ file: "https://example.com/a.png", is_primary: true, crop }],
  };
  const diff = diffImportProfile({ ...args, incoming: withCrop });
  assert.deepEqual(diff.map((d) => d.path), ["image_crop"]);
  assert.deepEqual(diffImportProfile({ ...args, incoming: { ...base } }), []);
});

// 200×100、左半分が透明・右半分が赤の PNG。
const ALPHA_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAMgAAABkCAYAAADDhn8LAAABHUlEQVR4nO3ToQHAIBDAwKf77wyyLhbE3QQxWcNT9sy+3cDvux0ALzMIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAMAgEg0AwCASDQDAIBINAONHaAsbxE1lMAAAAAElFTkSuQmCC";

const ffmpegAvailable = spawnSync("ffmpeg", ["-version"]).status === 0;

test(
  "切り抜きは512×512のJPEGを返す（ffmpegがある環境）",
  { skip: !ffmpegAvailable },
  async () => {
    const r = await cropImageHandler({
      image_base64: ALPHA_PNG_BASE64,
      x: crop.x,
      y: crop.y,
      width: crop.width,
      height: crop.height,
    });
    assert.equal(r.ok, true, r.error);
    const bytes = Buffer.from(r.image_base64, "base64");
    assert.equal(bytes[0], 0xff);
    assert.equal(bytes[1], 0xd8);
    assert.equal(bytes[bytes.length - 2], 0xff);
    assert.equal(bytes[bytes.length - 1], 0xd9);
    // JPEG の SOF0 から寸法を読む。
    let size: [number, number] | null = null;
    for (let i = 2; i + 9 < bytes.length; i++) {
      if (bytes[i] === 0xff && bytes[i + 1] === 0xc0) {
        size = [bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5)];
        break;
      }
    }
    assert.deepEqual(size, [512, 512]);
  },
);

test("画像の外の範囲は切り抜かない", async () => {
  const r = await cropImageHandler({
    image_base64: ALPHA_PNG_BASE64,
    x: 0.6,
    y: 0,
    width: 0.5,
    height: 1,
  });
  assert.equal(r.ok, false);
  assert.equal(r.image_base64, "");
});
