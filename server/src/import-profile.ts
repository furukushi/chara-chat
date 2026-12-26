import { removeCatchphrase } from "./speech";
import type { Ctx } from "@hatch/space-sdk";
import { asc, eq } from "drizzle-orm";
import * as schema from "./schema";
import { addAppLog } from "./app-log";
import { getMetaMany, parseJsonStringArray, setMeta, findCharacter, objVal } from "./core";
import type { Db, CharacterRow } from "./core";
import { fetchImageBytesDetailed, sha256Hex, IMAGE_FETCH_MAX_BYTES, validImageMime } from "./images-fetch";
import { applyProfileCropToFetchedImage, preserveProfileImageCropIfAbsent } from "./image-crop";
import type { ImageFetchFailReason } from "./images-fetch";
import { parseAvatarProfile, profileToParts, uniqueDisplayName } from "./profile";
import { preserveCharacterRelationsIfAbsent } from "./character-relations";
import type { ProfileParts } from "./profile";
import { applyProfileToCharacter } from "./reviews";
import { applyProfileCategories } from "./state-builders";
import { countGarbleInValue } from "./json-fix";


/**
 * 取り込み時のキャラ設定変更ログ。batch_id がある一括取り込み
 * では、取り込み全体で1件に集約する（初回に1件記録し、以降は同じログの見出しと
 * 本文へ対象キャラ名を集約していく）。batch_id が無い単発取り込みはキャラごとに
 * 1件記録する。集約状態（名前一覧とログID）は meta に batch_id 単位で保持する。
 */
async function logImportSettingsChange(db: Db, batchId: string | undefined, displayName: string) {
  if (!batchId) {
    await addAppLog(db, "settings", `キャラを取り込み: ${displayName}`, `キャラクター「${displayName}」を取り込みました。`);
    return;
  }
  const namesKey = `import_batch_names:${batchId}`;
  const logKey = `import_batch_log:${batchId}`;
  const batchMeta = await getMetaMany(db, [namesKey, logKey]);
  const names = parseJsonStringArray(batchMeta.get(namesKey) ?? "");
  names.push(displayName);
  await setMeta(db, namesKey, JSON.stringify(names));
  const title = `キャラを取り込み（${names.length}件）`;
  const body = `一括取り込みで次のキャラクターを取り込みました: ${names.join("、")}`;
  const logId = Number(batchMeta.get(logKey) || "0");
  if (logId > 0) {
    await db.update(schema.appLogs).set({ title, body }).where(eq(schema.appLogs.id, logId));
  } else {
    const id = await addAppLog(db, "settings", title, body);
    await setMeta(db, logKey, String(id));
  }
}

// ------------------------------------------------------- プロファイル取り込み（共通処理）
//
// importCharacter（単発）と importCharactersBulk（一括転送）の共通処理。
// 一括転送: アバター総合管理の exportAllProfiles が返した全プロファイルを
// 1回のアクション呼び出しで受け取り、差分判定（source_updated_at との
// 突き合わせ）もサーバ側で行う。

type ImportOneResult = { id: number; name: string; display_name: string; is_new: boolean; has_image: boolean };

// 取り込み項目ごとの画像の状態: updated = 画像を
// 差し替えた / unchanged = 画像に触れていない（取得対象が無かった、
// または既存キャラに既に画像があり保持した）/
// failed_kept_existing = 設定の更新は成功したが画像は差し替わらなかった
// （画像未設定の既存キャラ）/ failed = 画像が付かなかった（新規キャラ）。
export type ImportImageStatus = "updated" | "unchanged" | "failed_kept_existing" | "failed";

/**
 * 画像取得の失敗記録を1キャラ1件で記録する。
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
  replaceApproved = false,
) {
  const rows = await db
    .select({ id: schema.imageFetchFailures.id })
    .from(schema.imageFetchFailures)
    .where(eq(schema.imageFetchFailures.characterId, characterId));
  const imageReplaceApproved = replaceApproved ? 1 : 0;
  if (rows[0]) {
    await db
      .update(schema.imageFetchFailures)
      .set({ sourceProfileId, url, reason, detail, imageReplaceApproved, updatedAt: new Date() })
      .where(eq(schema.imageFetchFailures.characterId, characterId));
  } else {
    await db
      .insert(schema.imageFetchFailures)
      .values({ characterId, sourceProfileId, url, reason, detail, imageReplaceApproved });
  }
}

/** 画像の付け直しが成功したキャラの失敗記録を解消（削除）する。 */
export async function clearImageFetchFailure(db: Db, characterId: number) {
  await db.delete(schema.imageFetchFailures).where(eq(schema.imageFetchFailures.characterId, characterId));
}

/** 未解消の失敗記録の一覧（キャラの表示名つき、古い順）。getImportStatus と getImageFetchFailures で共用する。
 * 既に画像が設定されているキャラの記録は、取り込み待ちの承認で画像の
 * 差し替えまで認めたもの（image_replace_approved）だけ出す。それ以外は
 * 付け直しの対象にならず、二段目の付け直しで調整済み画像を壊す経路を
 * 残さない。 */
export async function listImageFetchFailures(db: Db) {
  const rows = await db.select().from(schema.imageFetchFailures).orderBy(asc(schema.imageFetchFailures.id));
  const out = [];
  for (const r of rows) {
    const c = await findCharacter(db, r.characterId);
    if (c?.imageBlobKey && !r.imageReplaceApproved) continue;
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
  const key = `char-image/${sourceProfileId ?? "manual"}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  await ctx.blobs.put(key, bytes, { contentType: mime });
  return key;
}

/**
 * キャラの画像を差し替える: 行のキーを新しいものへ更新し、古い blob を
 * 消す（削除失敗は無視する）。imageSha256 を渡すと新しい画像のハッシュも
 * あわせて記録する（: 画像を保存する全経路で記録する）。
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

/**
 * プロファイルJSONから代表画像のURLを取り出す（貼り付け取り込みの
 * クライアント側 extractProfileImageUrl と同じ規則: 代表画像
 * （is_primary、無ければ先頭）の url → file → image_base.image_ref の
 * 順で、http で始まるもの）。
 */
export function profileImageUrl(profile: Record<string, unknown>): string | undefined {
  const imgs = Array.isArray(profile["images"]) ? (profile["images"] as unknown[]) : [];
  const primary = imgs.find((i) => !!objVal(i)["is_primary"]) ?? imgs[0];
  const candidates = [objVal(primary)["url"], objVal(primary)["file"], objVal(profile["image_base"])["image_ref"]];
  for (const c of candidates) {
    if (typeof c === "string" && /^https?:\/\//.test(c)) return c;
  }
  return undefined;
}

/**
 * プロファイルJSONの代表画像オブジェクトに thumb_base64 が含まれて
 * いれば返す。サーバ側で画像URLから取得できない時の
 * 受け口で、通常の画像と同じ検証（形式・完全性・サイズ上限）を通った
 * ものだけを保存する。代表画像の決め方は profileImageUrl と同じ。
 */
export function profileImageThumbBase64(profile: Record<string, unknown>): string | undefined {
  const imgs = Array.isArray(profile["images"]) ? (profile["images"] as unknown[]) : [];
  const primary = imgs.find((i) => !!objVal(i)["is_primary"]) ?? imgs[0];
  const t = objVal(primary)["thumb_base64"];
  return typeof t === "string" && t.length > 0 ? t : undefined;
}

/** プロファイルに画像そのものが含まれているか（画像が付くべきか）の判定。
 * 取得先URLが無くても画像エントリがある場合は「取得できなかった」として
 * 失敗記録（no_fetchable_url）の対象にする。 */
export function profileHasImage(profile: Record<string, unknown>): boolean {
  const imgs = Array.isArray(profile["images"]) ? (profile["images"] as unknown[]) : [];
  if (imgs.length > 0) return true;
  const ref = objVal(profile["image_base"])["image_ref"];
  return typeof ref === "string" && ref.length > 0;
}

/**
 * 代表画像の参照文字列（url → file → image_base.image_ref の順で最初に
 * 見つかった文字列）。取り込み待ちの画像差分判定で、取得できなかった
 * 時に参照自体が変わったかを見るために使う。
 */
export function profilePrimaryImageRef(profile: Record<string, unknown>): string {
  const imgs = Array.isArray(profile["images"]) ? (profile["images"] as unknown[]) : [];
  const primary = imgs.find((i) => !!objVal(i)["is_primary"]) ?? imgs[0];
  const candidates = [objVal(primary)["url"], objVal(primary)["file"], objVal(profile["image_base"])["image_ref"]];
  for (const c of candidates) {
    if (typeof c === "string" && c) return c;
  }
  return "";
}

/**
 * 保持JSONの代表画像の file が http(s) URL の時だけ、そのURLを返す
 * （画像の再取得用）。代表画像の決め方は profileImageUrl と同じ
 * （is_primary、無ければ先頭）。URL指定で取り込んだキャラは file が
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
 * is_primary のエントリを1件作る。url も同じURLへ揃える（取り込み時の
 * 画像URL抽出は url を先に見るため、古い url が残ると書き出しJSONの
 * 再取り込みで別の画像を取ってしまう）。URLが変わった場合は、前の
 * 画像に対するトリミング範囲（crop）を取り除く（別の画像へ古い範囲を
 * 当てないため）。他の項目はそのまま保持する。
 */
export function withProfileSourceImageUrl(
  profile: Record<string, unknown>,
  url: string,
): Record<string, unknown> {
  const imgs = (Array.isArray(profile["images"]) ? (profile["images"] as unknown[]) : []).slice();
  const primaryIdx = imgs.findIndex((i) => !!objVal(i)["is_primary"]);
  const targetIdx = primaryIdx >= 0 ? primaryIdx : 0;
  const prev = objVal(imgs[targetIdx]);
  const entry: Record<string, unknown> = { ...prev, file: url, url };
  if (prev["file"] !== url) delete entry["crop"];
  if (imgs.length === 0) entry["is_primary"] = true;
  imgs[targetIdx] = entry;
  return { ...profile, images: imgs };
}


/**
 * 取り込みJSONの voice_profileを
 * キャラへ反映する。voice_profile が無いJSONでは既存の声設定を変更
 * しない（アバター管理側の書き出しには含まれないため、一括取り込みで
 * 声設定が消えないようにする）。
 */
async function applyVoiceProfile(db: Db, profile: Record<string, unknown>, characterId: number) {
  const vp = profile["voice_profile"];
  if (!vp || typeof vp !== "object" || Array.isArray(vp)) return;
  await db
    .update(schema.characters)
    .set({ voiceProfileJson: JSON.stringify(vp) })
    .where(eq(schema.characters.id, characterId));
}

/** 取り込みJSONを読み解き、検証と口癖欄の除去まで行う（取り込み待ちの差分判定と共用）。 */
export function parseImportProfile(json: string): {
  profile: Record<string, unknown>;
  parts: ProfileParts;
  json: string;
} {
  let profile: Record<string, unknown>;
  try {
    profile = JSON.parse(json) as Record<string, unknown>;
  } catch {
    throw new Error("JSONとして読み取れませんでした");
  }
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    throw new Error("JSONとして読み取れませんでした");
  }
  // 文字化けした設定JSONは取り込まない（既存キャラの設定を壊さない）。
  const garble = countGarbleInValue(profile);
  if (garble.chars) {
    throw new Error(`取り込むJSONに文字化け（�）が${garble.runs}箇所（${garble.chars}文字）含まれているため、取り込みませんでした`);
  }
  const ver = profile["format_version"];
  if (ver !== undefined && ver !== "1.0") throw new Error(`未知の形式バージョンです: ${String(ver)}`);
  const parts = profileToParts(profile);
  const normalizedJson = removeCatchphrase(profile) ? JSON.stringify(profile, null, 2) : json;
  return { profile, parts, json: normalizedJson };
}

/**
 * 既存キャラの照合: まず source_profile_id で探し、見つからない場合は
 * 書き出しJSONの name（元の名前）と完全一致する既存キャラを対象とする
 * （取り込み元アプリの作り直し等でプロファイルIDが変わった場合に
 * 別キャラとして重複登録されるのを防ぐ）。同名が複数ある場合は
 * 最初に登録された（IDが最も小さい）ものを正とする。
 */
export async function findImportExisting(db: Db, parts: ProfileParts): Promise<CharacterRow | null> {
  const byId = parts.sourceProfileId
    ? (await db.select().from(schema.characters).where(eq(schema.characters.sourceProfileId, parts.sourceProfileId)))[0] ?? null
    : null;
  if (byId) return byId;
  const byName = await db.select().from(schema.characters).where(eq(schema.characters.name, parts.name));
  return byName.sort((a, b) => a.id - b.id)[0] ?? null;
}

/**
 * avatar-profile v1.0 の書き出しJSONを1件取り込む。
 * 新規キャラの登録と、取り込み待ちの承認（既存キャラへの適用）の実体。
 * 既存キャラへの直接適用は承認経路だけが行い、一括取り込み・手動の
 * JSON取り込みは差分を取り込み待ちへ回す（pending-import.ts）。
 * 名前で見つけた既存キャラは source_profile_id を新しいIDへ付け替えるため、
 * 以後はIDで一致する。会話履歴・参加グループはキャラ行に紐付くため、
 * 更新でも保持される。カテゴリはJSONの categories（名前パス）があれば
 * その内容で置き換え、無ければ変更しない（applyProfileCategories）。
 * 取り込み時点の元プロファイル更新日時
 * （JSON内の updated_at）は source_updated_at として記録される。
 *
 * opts.existing（冗長性レビュー B-3）: 一括取り込み（importCharactersBulk）は
 * 全キャラの照合マップを既に持っているため、照合済みの既存行（一致なしは
 * null）を渡せる。undefined でない場合はその行を照合結果として使い、この
 * 関数内の DB 照合（ID照合＋名前照合）は行わない。照合規則そのもの
 * は呼び出し側と同一（ID優先、無ければ名前の完全一致で最小ID）でなければ
 * ならない。
 *
 * opts.overwriteImage: 取り込み待ちの承認で、既存画像があっても
 * 取り込み元の画像へ差し替える。付けない場合は既存画像を保持する
 * （調整済みの切り抜き・配置を崩さない）。
 * opts.stagedImage: 差分判定時に取得して blob へ控えた画像。
 * 承認時は再取得せずそのまま差し替える。
 */
export async function importOneProfile(
  ctx: Ctx,
  db: Db,
  opts: {
    json: string;
    imageUrl?: string;
    imageBase64?: string;
    thumbBase64?: string;
    batchId?: string;
    existing?: CharacterRow | null;
    pendingId?: number;
    overwriteImage?: boolean;
    stagedImage?: { key: string; sha256: string } | null;
    // 画像が付くべきかの上書き。取り込み待ちの承認では、画像差分が
    // 無い時に保持JSONの画像参照だけで失敗記録を作らないため渡す。
    imageExpected?: boolean;
  },
): Promise<{ result: ImportOneResult; row: CharacterRow; imageStatus: ImportImageStatus }> {
  const { profile, parts, json } = parseImportProfile(opts.json);
  // 保持JSONへ thumb_base64（大きな文字列）を残さない。
  let strippedThumb = false;
  if (Array.isArray(profile["images"])) {
    for (const img of profile["images"] as unknown[]) {
      if (img && typeof img === "object" && "thumb_base64" in (img as Record<string, unknown>)) {
        delete (img as Record<string, unknown>)["thumb_base64"];
        strippedThumb = true;
      }
    }
  }
  const cleanJson = strippedThumb ? JSON.stringify(profile, null, 2) : json;
  const existing = opts.existing !== undefined ? opts.existing : await findImportExisting(db, parts);
  const keepExistingImage = !!existing?.imageBlobKey && !opts.overwriteImage;
  let imageBlobKey: string | null = opts.stagedImage?.key ?? null;
  let imageSha256: string | null = opts.stagedImage?.sha256 ?? null;
  let newlyUploadedBlobKey: string | null = null;
  let imageFailure: { reason: ImageFetchFailReason; detail: string } | null = null;
  // 画像はまず image_url からサーバ側で直接取得する（バイト列を仲介の
  // テキスト経由で運ぶと途中で切れて壊れるため）。base64 は予備経路で、
  // どちらの経路でも完全性チェックを通った画像だけを保存する。壊れた
  // 画像は保存せず、既存の画像も消さない（次回の再取り込みで回復する）。
  // 取得できなかった場合は理由コードと詳細を imageFailure に残し、
  // 取り込みの確定時に失敗記録（image_fetch_failures）へ記録する。
  if (!keepExistingImage && !imageBlobKey && opts.imageUrl) {
    const got = await fetchImageBytesDetailed(ctx, opts.imageUrl);
    if (got.ok) {
      // JSONにトリミング範囲（代表画像の crop）が保存されていれば、
      // 取得した画像へ適用して再現する（thumb_base64 / image_base64 は
      // 既に切り抜き済みの画像として扱い、適用しない）。
      const applied = await applyProfileCropToFetchedImage(ctx, profile, opts.imageUrl, got.bytes, got.mime);
      imageBlobKey = await saveCharacterImageBlob(ctx, parts.sourceProfileId, applied.bytes, applied.mime);
      newlyUploadedBlobKey = imageBlobKey;
      imageSha256 = await sha256Hex(applied.bytes);
    } else {
      imageFailure = { reason: got.reason, detail: got.detail };
    }
  }
  // thumb_base64 の受け口: 代表画像オブジェクトに
  // thumb_base64 が含まれている場合、URLから取得できない時の受け口として
  // 使う。通常の画像と同じ検証（形式・完全性・サイズ上限）を通ったもの
  // だけを保存する。thumb 経由で保存できれば失敗とはしない。
  if (!keepExistingImage && !imageBlobKey && opts.thumbBase64) {
    const bytes = new Uint8Array(Buffer.from(opts.thumbBase64, "base64"));
    const mime = bytes.length > 0 && bytes.length <= IMAGE_FETCH_MAX_BYTES ? validImageMime(bytes) : null;
    if (mime) {
      imageBlobKey = await saveCharacterImageBlob(ctx, parts.sourceProfileId, bytes, mime);
      newlyUploadedBlobKey = imageBlobKey;
      imageSha256 = await sha256Hex(bytes);
      imageFailure = null;
    } else if (!imageFailure) {
      imageFailure = { reason: "invalid_image", detail: "thumb_base64 の画像が検証できませんでした" };
    }
  }
  if (!keepExistingImage && !imageBlobKey && opts.imageBase64) {
    const bytes = new Uint8Array(Buffer.from(opts.imageBase64, "base64"));
    const mime = bytes.length > 0 && bytes.length <= IMAGE_FETCH_MAX_BYTES ? validImageMime(bytes) : null;
    if (mime) {
      imageBlobKey = await saveCharacterImageBlob(ctx, parts.sourceProfileId, bytes, mime);
      newlyUploadedBlobKey = imageBlobKey;
      imageSha256 = await sha256Hex(bytes);
      imageFailure = null;
    }
  }
  const cleanupUploadedBlob = async () => {
    if (!newlyUploadedBlobKey) return;
    try {
      await ctx.blobs.delete(newlyUploadedBlobKey);
    } catch {
      /* ignore */
    }
    newlyUploadedBlobKey = null;
  };
  // 画像が付くべきだったか: 取得先が渡されたか、プロファイルに画像
  // エントリがある場合。付くべきで付かなかった場合は失敗として記録する。
  const imageExpected =
    opts.imageExpected ??
    (!!opts.imageUrl || !!opts.thumbBase64 || !!opts.imageBase64 || profileHasImage(profile));
  /** 画像の状態を確定し、付くべきで付かなかった場合は失敗記録を残す。 */
  const settleImageStatus = async (row: CharacterRow, isNew: boolean): Promise<ImportImageStatus> => {
    if (imageBlobKey) return "updated";
    // 既存画像を保持した場合は失敗ではない。古い失敗記録が残っていると
    // 二段目の付け直しで調整済み画像を上書きしてしまうため、ここで解消する。
    if (keepExistingImage) {
      await clearImageFetchFailure(db, row.id);
      return "unchanged";
    }
    if (!imageExpected) return "unchanged";
    const fail = imageFailure ?? { reason: "no_fetchable_url" as ImageFetchFailReason, detail: "取得できる画像URLがありませんでした" };
    await recordImageFetchFailure(
      db,
      row.id,
      parts.sourceProfileId,
      opts.imageUrl ?? "",
      fail.reason,
      fail.detail,
      !!opts.overwriteImage,
    );
    return isNew ? "failed" : "failed_kept_existing";
  };
  if (existing) {
    // 取り込み元JSONに character_relations が無い場合は、このアプリ側で
    // 設定済みの他キャラとの関係を保持する（再取り込みで消さないため）。
    // トリミング範囲（代表画像の crop）も、取り込み元に無く画像URLが
    // 同じ場合は既存の範囲を保持する。
    const existingProfile = parseAvatarProfile(existing.sourceJson);
    let profileChanged = false;
    if (existingProfile) {
      if (preserveCharacterRelationsIfAbsent(profile, existingProfile)) profileChanged = true;
      if (preserveProfileImageCropIfAbsent(profile, existingProfile)) profileChanged = true;
    }
    const finalJson = profileChanged ? JSON.stringify(profile, null, 2) : cleanJson;
    // プロファイルIDの付け替えは、設定適用の更新へ相乗りさせる（別の update に分けない）。
    const extraSet =
      parts.sourceProfileId && existing.sourceProfileId !== parts.sourceProfileId
        ? { sourceProfileId: parts.sourceProfileId }
        : undefined;
    let row: CharacterRow;
    try {
      row = await applyProfileToCharacter(db, existing, profile, finalJson, { extraSet, pendingId: opts.pendingId });
    } catch (e) {
      await cleanupUploadedBlob();
      throw e;
    }
    if (imageBlobKey) {
      await replaceCharacterImage(ctx, db, row, imageBlobKey, imageSha256 ?? undefined);
      newlyUploadedBlobKey = null;
      row = { ...row, imageBlobKey, imageSha256 };
    }
    // カテゴリ（共通JSON形式）: JSONに categories があれば解決して割り当て
    // 直す。無ければ既存の割り当てを変更しない。
    await applyProfileCategories(db, profile, row.id);
    await applyVoiceProfile(db, profile, row.id);
    await logImportSettingsChange(db, opts.batchId, row.displayName);
    const imageStatus = await settleImageStatus(row, false);
    return {
      result: { id: existing.id, name: parts.name, display_name: row.displayName, is_new: false, has_image: !!row.imageBlobKey },
      row,
      imageStatus,
    };
  }
  const displayName = await uniqueDisplayName(db, parts.name);
  let row: CharacterRow;
  try {
    row = await insertCharacterFromParts(db, parts, cleanJson, { displayName, imageBlobKey, imageSha256 });
    newlyUploadedBlobKey = null;
  } catch (e) {
    await cleanupUploadedBlob();
    throw e;
  }
  // カテゴリ（共通JSON形式）: 更新時と同じく、categories があれば割り当てる。
  await applyProfileCategories(db, profile, row.id);
  await applyVoiceProfile(db, profile, row.id);
  await logImportSettingsChange(db, opts.batchId, displayName);
  const imageStatus = await settleImageStatus(row, true);
  return {
    result: { id: row.id, name: parts.name, display_name: displayName, is_new: true, has_image: !!imageBlobKey },
    row,
    imageStatus,
  };
}
