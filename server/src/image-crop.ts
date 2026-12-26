import type { Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { objVal } from "./core";
import { validImageMime } from "./images-fetch";

// 画像URLから取得した画像のトリミング情報（位置・拡大縮小）。
//
// 保存形式は保持JSON（avatar-profile）の代表画像エントリの crop で、
// 元画像の幅・高さに対する割合（x / y は左上、width / height は大きさ。
// いずれも 0〜1）。クライアント側の同じ定義は client/src/crop-zoom.ts の
// ImageCropRect。割合で持つため、元画像の解像度が変わっても同じ構図に
// なる。書き出しJSONには保持JSONのまま含まれるため、取り込み時に
// 画像URLから取得した画像へこの範囲を適用して画像を再現する。
//
// 適用（実際の切り抜き）はサーバ側の画像処理が要るため、privileged の
// cropImage（ffmpeg）で行う。ffmpeg が無い環境や切り抜きに失敗した
// 場合は、取得した画像をそのまま使う（取り込み自体は止めない）。

export type ImageCropRect = { x: number; y: number; width: number; height: number };

/** 保存形式として妥当な範囲だけを返す（壊れた値は null で、切り抜きなしになる）。 */
export function normalizeCropRect(value: unknown): ImageCropRect | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  const nums = [r["x"], r["y"], r["width"], r["height"]];
  if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  const [x, y, width, height] = nums as [number, number, number, number];
  if (x < 0 || y < 0 || width <= 0 || height <= 0) return null;
  if (x + width > 1.000001 || y + height > 1.000001) return null;
  const round = (n: number) => Math.round(n * 1_000_000) / 1_000_000;
  return { x: round(x), y: round(y), width: round(width), height: round(height) };
}

/** 代表画像エントリ（is_primary、無ければ先頭）の添字。画像が無ければ -1。 */
function primaryImageIndex(profile: Record<string, unknown>): number {
  const imgs = Array.isArray(profile["images"]) ? (profile["images"] as unknown[]) : [];
  if (imgs.length === 0) return -1;
  const primaryIdx = imgs.findIndex((i) => !!objVal(i)["is_primary"]);
  return primaryIdx >= 0 ? primaryIdx : 0;
}

/** 保持JSONの代表画像に保存されたトリミング範囲（無ければ null）。 */
export function profileImageCrop(profile: Record<string, unknown>): ImageCropRect | null {
  const idx = primaryImageIndex(profile);
  if (idx < 0) return null;
  const imgs = profile["images"] as unknown[];
  return normalizeCropRect(objVal(imgs[idx])["crop"]);
}

/**
 * 保持JSONの代表画像へトリミング範囲を書き込んだ新しいプロファイルを返す。
 * 画像エントリが無い場合は is_primary のエントリを1件作る（file は
 * sourceUrl）。crop が null の時は保存済みの範囲を取り除く。
 */
export function withProfileImageCrop(
  profile: Record<string, unknown>,
  crop: ImageCropRect | null,
  sourceUrl?: string,
): Record<string, unknown> {
  const imgs = (Array.isArray(profile["images"]) ? (profile["images"] as unknown[]) : []).slice();
  if (imgs.length === 0 && !crop && !sourceUrl) return profile;
  const idx = primaryImageIndex(profile);
  const targetIdx = idx >= 0 ? idx : 0;
  const entry: Record<string, unknown> = { ...objVal(imgs[targetIdx]) };
  if (imgs.length === 0) {
    entry["is_primary"] = true;
    if (sourceUrl) entry["file"] = sourceUrl;
  }
  if (crop) entry["crop"] = crop;
  else delete entry["crop"];
  imgs[targetIdx] = entry;
  return { ...profile, images: imgs };
}

/**
 * 取り込み元JSONにトリミング範囲が無い場合、既存キャラの範囲を保持する
 * （アバター管理側の書き出しに crop が含まれない場合に、再取り込みで
 * 範囲が消えないようにするため。voice_profile / categories と同じ保持
 * 規則）。保持するのは、取り込み元の代表画像が既存の範囲の元URL
 * （file または url）と一致する時だけ。保持したら true。
 */
export function preserveProfileImageCropIfAbsent(
  incoming: Record<string, unknown>,
  existing: Record<string, unknown>,
): boolean {
  if (profileImageCrop(incoming)) return false;
  const existingCrop = profileImageCrop(existing);
  if (!existingCrop) return false;
  const existingIdx = primaryImageIndex(existing);
  const incomingIdx = primaryImageIndex(incoming);
  if (existingIdx < 0 || incomingIdx < 0) return false;
  const existingEntry = objVal((existing["images"] as unknown[])[existingIdx]);
  const sourceUrl =
    (typeof existingEntry["file"] === "string" && existingEntry["file"]) ||
    (typeof existingEntry["url"] === "string" && existingEntry["url"]) ||
    "";
  if (!sourceUrl) return false;
  if (!cropAppliesToUrl(incoming, sourceUrl)) return false;
  const imgs = (incoming["images"] as unknown[]).slice();
  imgs[incomingIdx] = { ...objVal(imgs[incomingIdx]), crop: existingCrop };
  incoming["images"] = imgs;
  return true;
}

/**
 * トリミング範囲が、取得した画像URLのものとして適用できるか。
 * 範囲は代表画像の file（画像変更シートでURLから取得した時に保存される
 * URL）に紐付くため、取得先URLが file または url と一致する時だけ
 * 適用する（JSONのURLだけ書き換えられた場合に、別の画像へ古い範囲を
 * 当てないため）。
 */
export function cropAppliesToUrl(profile: Record<string, unknown>, fetchedUrl: string): boolean {
  const idx = primaryImageIndex(profile);
  if (idx < 0 || !fetchedUrl) return false;
  const imgs = profile["images"] as unknown[];
  const entry = objVal(imgs[idx]);
  return entry["file"] === fetchedUrl || entry["url"] === fetchedUrl;
}

/**
 * 画像URLから取得したバイト列へ、保持JSONのトリミング範囲を適用する。
 * 範囲が無い・取得先URLが範囲の元URLと違う・切り抜きに失敗した場合は、
 * 取得した画像をそのまま返す。切り抜き結果は 512×512 の JPEG
 * （アプリ内でトリミング保存した時と同じ形）。
 */
export async function applyProfileCropToFetchedImage(
  ctx: Ctx,
  profile: Record<string, unknown>,
  fetchedUrl: string,
  bytes: Uint8Array,
  mime: string,
): Promise<{ bytes: Uint8Array; mime: string }> {
  const crop = profileImageCrop(profile);
  if (!crop || !cropAppliesToUrl(profile, fetchedUrl)) return { bytes, mime };
  try {
    const r = await ctx.executePrivileged(privileged.cropImage, {
      image_base64: Buffer.from(bytes).toString("base64"),
      x: crop.x,
      y: crop.y,
      width: crop.width,
      height: crop.height,
    });
    if (!r.ok || !r.image_base64) return { bytes, mime };
    const cropped = new Uint8Array(Buffer.from(r.image_base64, "base64"));
    // 切り抜き結果も通常の画像と同じ完全性チェックを通ったものだけ使う。
    if (validImageMime(cropped) !== "image/jpeg") return { bytes, mime };
    return { bytes: cropped, mime: "image/jpeg" };
  } catch {
    // privileged 未宣言のアクションや ffmpeg 無し環境ではそのまま使う。
    return { bytes, mime };
  }
}
