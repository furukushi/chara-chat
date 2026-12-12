import type { Ctx } from "@hatch/space-sdk";
import { asc, eq } from "drizzle-orm";
import * as schema from "./schema";
import { addAppLog } from "./app-log";
import { findCharacter, objVal } from "./core";
import type { Db, CharacterRow } from "./core";
import { fetchImageBytesDetailed, sha256Hex, validImageMime } from "./images-fetch";
import type { ImageFetchFailReason } from "./images-fetch";
import { profileToParts, uniqueDisplayName } from "./profile";
import type { ProfileParts } from "./profile";
import { applyProfileToCharacter } from "./reviews";
import { applyProfileCategories } from "./state-builders";


/** 取り込み時のキャラ設定変更ログ（設計書 v2.0 / D）。キャラごとに1件記録する。 */
async function logImportSettingsChange(db: Db, displayName: string) {
  await addAppLog(db, "settings", `キャラを取り込み: ${displayName}`, `キャラクター「${displayName}」を取り込みました。`);
}

// ------------------------------------------------------- プロファイル取り込み

type ImportOneResult = { id: number; name: string; display_name: string; is_new: boolean; has_image: boolean };

/**
 * 画像取得の失敗記録を1キャラ1件で記録する（PR #12 取り込み）。
 * 既存の行があれば理由・詳細・URLを新しい試行の内容で上書きするが、
 * stage2_notes（二段目の対応メモ）は保持する。
 */
async function recordImageFetchFailure(
  db: Db,
  characterId: number,
  sourceProfileId: string | null,
  url: string,
  reason: ImageFetchFailReason,
  detail: string,
) {
  const rows = await db
    .select({ id: schema.imageFetchFailures.id })
    .from(schema.imageFetchFailures)
    .where(eq(schema.imageFetchFailures.characterId, characterId));
  if (rows[0]) {
    await db
      .update(schema.imageFetchFailures)
      .set({ sourceProfileId, url, reason, detail, updatedAt: new Date() })
      .where(eq(schema.imageFetchFailures.characterId, characterId));
  } else {
    await db.insert(schema.imageFetchFailures).values({ characterId, sourceProfileId, url, reason, detail });
  }
}

/** 画像の付け直しが成功したキャラの失敗記録を解消（削除）する。 */
export async function clearImageFetchFailure(db: Db, characterId: number) {
  await db.delete(schema.imageFetchFailures).where(eq(schema.imageFetchFailures.characterId, characterId));
}

/** 未解消の失敗記録の一覧（キャラの表示名つき、古い順）。getImageFetchFailures が返す。 */
export async function listImageFetchFailures(db: Db) {
  const rows = await db.select().from(schema.imageFetchFailures).orderBy(asc(schema.imageFetchFailures.id));
  const out = [];
  for (const r of rows) {
    const c = await findCharacter(db, r.characterId);
    out.push({
      character_id: r.characterId,
      display_name: c?.displayName ?? "",
      source_profile_id: r.sourceProfileId,
      url: r.url,
      reason: r.reason,
      detail: r.detail,
      stage2_notes: r.stage2Notes,
      created_at: r.createdAt.toISOString(),
      updated_at: r.updatedAt.toISOString(),
    });
  }
  return out;
}

/** 取り込み画像のバイト列を blob へ保存し、キーを返す（保存キーの規則は従来通り）。 */
export async function saveCharacterImageBlob(
  ctx: Ctx,
  sourceProfileId: string | null,
  bytes: Uint8Array,
  mime: string,
): Promise<string> {
  const key = `char-image/${sourceProfileId ?? "manual"}-${Date.now()}`;
  await ctx.blobs.put(key, bytes, { contentType: mime });
  return key;
}

/**
 * キャラの画像を差し替える: 行のキーを新しいものへ更新し、古い blob を
 * 消す（削除失敗は無視する）。imageSha256 を渡すと新しい画像のハッシュも
 * あわせて記録する（PR #12 取り込み: 画像を保存する全経路で記録する）。
 * 付け直しが成功したので、そのキャラの画像取得の失敗記録は解消する。
 */
export async function replaceCharacterImage(ctx: Ctx, db: Db, c: CharacterRow, newKey: string, imageSha256?: string) {
  await db
    .update(schema.characters)
    .set({ imageBlobKey: newKey, ...(imageSha256 !== undefined ? { imageSha256 } : {}) })
    .where(eq(schema.characters.id, c.id));
  if (c.imageBlobKey && c.imageBlobKey !== newKey) {
    try {
      await ctx.blobs.delete(c.imageBlobKey);
    } catch {
      /* ignore */
    }
  }
  await clearImageFetchFailure(db, c.id);
}

/** プロフィール変換結果（parts）からキャラ行を新規作成し、作成した行を返す。 */
export async function insertCharacterFromParts(
  db: Db,
  parts: ProfileParts,
  json: string,
  extra: { displayName: string; imageBlobKey: string | null; imageSha256?: string | null },
): Promise<CharacterRow> {
  const ins = await db
    .insert(schema.characters)
    .values({
      name: parts.name,
      displayName: extra.displayName,
      settingsText: parts.settingsText,
      relationText: parts.relationText,
      sourceJson: json,
      sourceProfileId: parts.sourceProfileId,
      sourceUpdatedAt: parts.sourceUpdatedAt,
      imageBlobKey: extra.imageBlobKey,
      imageSha256: extra.imageSha256 ?? null,
      themeColor: parts.themeColor,
    })
    .returning();
  return ins[0]!;
}

/** プロファイルに画像そのものが含まれているか（画像が付くべきか）の判定。
 * 取得先URLが無くても画像エントリがある場合は「取得できなかった」として
 * 失敗記録（no_fetchable_url）の対象にする。 */
function profileHasImage(profile: Record<string, unknown>): boolean {
  const imgs = Array.isArray(profile["images"]) ? (profile["images"] as unknown[]) : [];
  if (imgs.length > 0) return true;
  const ref = objVal(profile["image_base"])["image_ref"];
  return typeof ref === "string" && ref.length > 0;
}

/**
 * 保持JSONの代表画像の file が http(s) URL の時だけ、そのURLを返す
 * （画像の再取得用）。代表画像は is_primary、無ければ先頭。
 * URL指定で取り込んだキャラは file が
 * URLそのものだが、アップロード画像だったキャラは file が blob キーで
 * URLは残っていないため undefined になる（その場合は再取得できない）。
 */
export function profileSourceImageFileUrl(profile: Record<string, unknown>): string | undefined {
  const imgs = Array.isArray(profile["images"]) ? (profile["images"] as unknown[]) : [];
  const primary = imgs.find((i) => !!objVal(i)["is_primary"]) ?? imgs[0];
  const file = objVal(primary)["file"];
  return typeof file === "string" && /^https?:\/\//.test(file) ? file : undefined;
}

/**
 * 保持JSONの代表画像の file を指定URLで書き換えた新しいプロファイルを返す
 * （画像変更シートの「URLから取得」で、取得したURLをキャラの保持情報へ
 * 保存するために使う）。代表画像の決め方は profileSourceImageFileUrl と
 * 同じ（is_primary、無ければ先頭）。画像エントリが無い場合は
 * is_primary のエントリを1件作る。他の項目はそのまま保持する。
 */
export function withProfileSourceImageUrl(
  profile: Record<string, unknown>,
  url: string,
): Record<string, unknown> {
  const imgs = (Array.isArray(profile["images"]) ? (profile["images"] as unknown[]) : []).slice();
  const primaryIdx = imgs.findIndex((i) => !!objVal(i)["is_primary"]);
  const targetIdx = primaryIdx >= 0 ? primaryIdx : 0;
  const entry: Record<string, unknown> = { ...objVal(imgs[targetIdx]), file: url };
  if (imgs.length === 0) entry["is_primary"] = true;
  imgs[targetIdx] = entry;
  return { ...profile, images: imgs };
}

/**
 * avatar-profile v1.0 の書き出しJSONを1件取り込む（importCharacter の実体）。
 * 既存キャラの照合: まず source_profile_id で探し、見つからない場合は
 * 書き出しJSONの name（元の名前）と完全一致する既存キャラを更新対象と
 * する（取り込み元アプリの作り直し等でプロファイルIDが変わった場合に
 * 別キャラとして重複登録されるのを防ぐ）。名前で見つけた場合は
 * source_profile_id を新しいIDへ付け替えるため、以後はIDで一致する。
 * 更新時は設定を上書きし、画像は渡された場合のみ差し替え、渡されなければ
 * 既存の画像を保持する。会話履歴・参加グループはキャラ行に紐付くため、
 * 更新でも保持される。カテゴリはJSONの categories（名前パス）があれば
 * その内容で置き換え、無ければ変更しない（applyProfileCategories）。
 * 取り込み時点の元プロファイル更新日時
 * （JSON内の updated_at）は source_updated_at として記録される。
 */
export async function importOneProfile(
  ctx: Ctx,
  db: Db,
  opts: { json: string; imageUrl?: string; imageBase64?: string },
): Promise<ImportOneResult> {
  let profile: Record<string, unknown>;
  try {
    profile = JSON.parse(opts.json) as Record<string, unknown>;
  } catch {
    throw new Error("JSONとして読み取れませんでした");
  }
  const ver = profile["format_version"];
  if (ver !== undefined && ver !== "1.0") throw new Error(`未知の形式バージョンです: ${String(ver)}`);
  const parts = profileToParts(profile);
  let imageBlobKey: string | null = null;
  let imageSha256: string | null = null;
  let imageFailure: { reason: ImageFetchFailReason; detail: string } | null = null;
  // 画像はまず image_url からサーバ側で直接取得する（バイト列を仲介の
  // テキスト経由で運ぶと途中で切れて壊れるため）。base64 は予備経路で、
  // どちらの経路でも完全性チェックを通った画像だけを保存する。壊れた
  // 画像は保存せず、既存の画像も消さない（次回の再取り込みで回復する）。
  // 取得できなかった場合は理由コードと詳細を imageFailure に残し、
  // 取り込みの確定時に失敗記録（image_fetch_failures）へ記録する。
  if (opts.imageUrl) {
    const got = await fetchImageBytesDetailed(ctx, opts.imageUrl);
    if (got.ok) {
      imageBlobKey = await saveCharacterImageBlob(ctx, parts.sourceProfileId, got.bytes, got.mime);
      imageSha256 = await sha256Hex(got.bytes);
    } else {
      imageFailure = { reason: got.reason, detail: got.detail };
    }
  }
  if (!imageBlobKey && opts.imageBase64) {
    const bytes = new Uint8Array(Buffer.from(opts.imageBase64, "base64"));
    const mime = validImageMime(bytes);
    if (mime) {
      imageBlobKey = await saveCharacterImageBlob(ctx, parts.sourceProfileId, bytes, mime);
      imageSha256 = await sha256Hex(bytes);
      imageFailure = null;
    }
  }
  // 画像が付くべきだったか: 取得先が渡されたか、プロファイルに画像
  // エントリがある場合。付くべきで付かなかった場合は失敗として記録する。
  const imageExpected = !!opts.imageUrl || !!opts.imageBase64 || profileHasImage(profile);
  /** 付くべき画像が付かなかった場合は失敗記録を残す。 */
  const recordImageFailureIfNeeded = async (row: CharacterRow) => {
    if (imageBlobKey || !imageExpected) return;
    const fail = imageFailure ?? { reason: "no_fetchable_url" as ImageFetchFailReason, detail: "取得できる画像URLがありませんでした" };
    await recordImageFetchFailure(db, row.id, parts.sourceProfileId, opts.imageUrl ?? "", fail.reason, fail.detail);
  };
  let existing: CharacterRow | null = parts.sourceProfileId
    ? (await db.select().from(schema.characters).where(eq(schema.characters.sourceProfileId, parts.sourceProfileId)))[0] ?? null
    : null;
  if (!existing) {
    const byName = await db.select().from(schema.characters).where(eq(schema.characters.name, parts.name));
    // 同名が複数ある場合は、最初に登録された（IDが最も小さい）ものを正とする。
    existing = byName.sort((a, b) => a.id - b.id)[0] ?? null;
  }
  if (existing) {
    // プロファイルIDの付け替えは、設定適用の更新へ相乗りさせる（別の update に分けない）。
    const extraSet =
      parts.sourceProfileId && existing.sourceProfileId !== parts.sourceProfileId
        ? { sourceProfileId: parts.sourceProfileId }
        : undefined;
    let row = await applyProfileToCharacter(db, existing, profile, opts.json, { extraSet });
    if (imageBlobKey) {
      await replaceCharacterImage(ctx, db, row, imageBlobKey, imageSha256 ?? undefined);
      row = { ...row, imageBlobKey, imageSha256 };
    }
    // カテゴリ（共通JSON形式）: JSONに categories があれば解決して割り当て
    // 直す。無ければ既存の割り当てを変更しない。
    await applyProfileCategories(db, profile, row.id);
    await logImportSettingsChange(db, row.displayName);
    await recordImageFailureIfNeeded(row);
    return { id: existing.id, name: parts.name, display_name: row.displayName, is_new: false, has_image: !!row.imageBlobKey };
  }
  const displayName = await uniqueDisplayName(db, parts.name);
  const row = await insertCharacterFromParts(db, parts, opts.json, { displayName, imageBlobKey, imageSha256 });
  // カテゴリ（共通JSON形式）: 更新時と同じく、categories があれば割り当てる。
  await applyProfileCategories(db, profile, row.id);
  await logImportSettingsChange(db, displayName);
  await recordImageFailureIfNeeded(row);
  return { id: row.id, name: parts.name, display_name: displayName, is_new: true, has_image: !!imageBlobKey };
}
