import type { Ctx } from "@hatch/space-sdk";
import { asc, eq, sql } from "drizzle-orm";
import * as schema from "./schema";
import { addAppLog } from "./app-log";
import { objVal, findCharacter } from "./core";
import type { CharacterRow, Db } from "./core";
import { collectDiff } from "./diff";
import type { DiffEntry } from "./diff";
import { fetchImageBytesDetailed, sha256Hex, IMAGE_FETCH_MAX_BYTES, validImageMime } from "./images-fetch";
import { applyProfileCropToFetchedImage, preserveProfileImageCropIfAbsent, profileImageCrop } from "./image-crop";
import {
  importOneProfile,
  parseImportProfile,
  profileHasImage,
  profileImageThumbBase64,
  profileImageUrl,
  profilePrimaryImageRef
} from "./import-profile";
import type { ImportImageStatus } from "./import-profile";
import { normalizeThemeColor, parseAvatarProfile } from "./profile";
import { preserveCharacterRelationsIfAbsent, stripRelationTargetIds } from "./character-relations";
import { allCategoryRows, categoryIdsByCharacter, categoryNamePath } from "./state-builders";

// 取り込み待ち（pending_import_updates）: 既存キャラへの取り込みは、
// 一括取り込みでも手動のJSON取り込みでも、差分を洗い出して承認待ちに
// し、変更はまだ適用しない。新規キャラはそのまま登録する（呼び出し側）。
// 承認で設定・カテゴリ・画像を取り入れ、却下では設定を変えずに
// 同じ版を再表示しないよう取り込み元の版だけを記録する。

export type PendingImportRow = typeof schema.pendingImportUpdates.$inferSelect;

function cloneProfile(profile: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(profile)) as Record<string, unknown>;
}

/** 差分比較用に、適用結果へ影響しない欄を取り除いた複製を作る。 */
function profileForDiff(profile: Record<string, unknown>): Record<string, unknown> {
  const p = cloneProfile(profile);
  // 版の記録（id / updated_at）と画像参照・カテゴリ・音声設定は
  // 別途比較する（画像はバイト列、カテゴリは現在の割り当てと比べる）。
  delete p["id"];
  delete p["updated_at"];
  delete p["images"];
  delete p["categories"];
  delete p["voice_profile"];
  // image_base は外見の特徴（elements）だけが設定。画像参照は除く。
  const elements = objVal(objVal(p["image_base"])["elements"]);
  if (Object.keys(elements).length > 0) p["image_base"] = { elements };
  else delete p["image_base"];
  if (typeof p["name"] === "string") p["name"] = (p["name"] as string).trim();
  stripRelationTargetIds(p);
  return p;
}

function categoryPathsText(paths: string[][]): string {
  if (paths.length === 0) return "（未分類）";
  return paths.map((p) => p.join(" > ")).join("、");
}

function normalizeCategoryPaths(raw: unknown): string[][] | null {
  if (!Array.isArray(raw)) return null;
  const paths: string[][] = [];
  const seen = new Set<string>();
  for (const p of raw) {
    if (!Array.isArray(p) || p.length === 0) continue;
    const segs = p.filter((s): s is string => typeof s === "string" && s.trim() !== "").map((s) => s.trim());
    if (segs.length === p.length && segs.length > 0) {
      const k = JSON.stringify(segs);
      if (!seen.has(k)) {
        seen.add(k);
        paths.push(segs);
      }
    }
  }
  return paths;
}

function sortedPaths(paths: string[][]): string {
  return JSON.stringify([...new Set(paths.map((p) => JSON.stringify(p)))].sort());
}

function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, val]) => `${JSON.stringify(k)}:${canonicalJson(val)}`);
  return `{${entries.join(",")}}`;
}

/**
 * 既存キャラと取り込み元プロファイルの差分（画像を除く）。
 * レビュー承認と同じ {path, before, after} 形式で返す。
 * 適用時に保持されるもの（テーマカラーが空の時の既存色、
 * character_relations が無い時の既存の関係、voice_profile が
 * 無い時の声設定、categories が無い時のカテゴリ）は差分にしない。
 */
export function diffImportProfile(args: {
  existingProfile: Record<string, unknown> | null;
  existingSettingsText: string;
  existingThemeColor: string;
  existingVoiceProfileJson: string;
  currentCategoryPaths: string[][];
  incoming: Record<string, unknown>;
  incomingSettingsText: string;
}): DiffEntry[] {
  const diff: DiffEntry[] = [];
  const incoming = profileForDiff(args.incoming);
  // テーマカラーは空なら既存色を保持する適用規則に合わせる。
  const incomingTheme = normalizeThemeColor(incoming["theme_color"]);
  if (incomingTheme) incoming["theme_color"] = incomingTheme;
  else if (args.existingThemeColor) incoming["theme_color"] = args.existingThemeColor;
  else delete incoming["theme_color"];

  if (args.existingProfile) {
    const existing = profileForDiff(args.existingProfile);
    const existingTheme = normalizeThemeColor(existing["theme_color"]) || args.existingThemeColor;
    if (existingTheme) existing["theme_color"] = existingTheme;
    else delete existing["theme_color"];
    collectDiff("", existing, incoming, diff);
  } else if (args.existingSettingsText !== args.incomingSettingsText) {
    // 保持JSONが無いキャラ（手動作成など）は設定本文同士で比べる。
    diff.push({
      path: "settings_text",
      before: args.existingSettingsText,
      after: args.incomingSettingsText,
    });
  }

  // カテゴリ: JSONに categories がある時だけ、現在の割り当てと比べる。
  if ("categories" in args.incoming) {
    const incomingPaths = normalizeCategoryPaths(args.incoming["categories"]);
    if (incomingPaths && sortedPaths(incomingPaths) !== sortedPaths(args.currentCategoryPaths)) {
      diff.push({
        path: "categories",
        before: categoryPathsText(args.currentCategoryPaths),
        after: categoryPathsText(incomingPaths),
      });
    }
  }

  // トリミング範囲: JSONに crop がある時だけ比べる（無い時は既存の
  // 範囲を保持する適用規則に合わせ、差分にしない）。範囲だけ変わって
  // 画像のバイト列が同じ場合も、承認で範囲を取り入れるため差分にする。
  const incomingCrop = profileImageCrop(args.incoming);
  if (incomingCrop) {
    const existingCrop = args.existingProfile ? profileImageCrop(args.existingProfile) : null;
    if (JSON.stringify(existingCrop) !== JSON.stringify(incomingCrop)) {
      diff.push({
        path: "image_crop",
        before: existingCrop ? JSON.stringify(existingCrop) : "（なし）",
        after: JSON.stringify(incomingCrop),
      });
    }
  }

  // 音声設定: JSONに voice_profile がある時だけ比べる（無い時は保持）。
  const vp = args.incoming["voice_profile"];
  if (vp && typeof vp === "object" && !Array.isArray(vp)) {
    let current: unknown = null;
    try {
      current = args.existingVoiceProfileJson ? JSON.parse(args.existingVoiceProfileJson) : null;
    } catch {
      current = null;
    }
    if (canonicalJson(current ?? null) !== canonicalJson(vp)) {
      diff.push({
        path: "voice_profile",
        before: current ? JSON.stringify(current, null, 2) : "（なし）",
        after: JSON.stringify(vp, null, 2),
      });
    }
  }
  return diff;
}

/** 現在のカテゴリ割り当てを名前パスの配列で返す。 */
async function currentCategoryPaths(db: Db, characterId: number): Promise<string[][]> {
  const [catRows, catMap] = await Promise.all([
    allCategoryRows(db),
    categoryIdsByCharacter(db, [characterId]),
  ]);
  return (catMap.get(characterId) ?? [])
    .map((id) => categoryNamePath(catRows, id))
    .filter((p) => p.length > 0);
}

// 既読・お気に入りなど、取り込みで書き換えない状態は比較から外す。
function importBaseHash(c: CharacterRow, paths: string[][]) {
  return sha256Hex(JSON.stringify([
    c.name, c.displayName, c.settingsText, c.relationText, c.sourceJson,
    c.sourceProfileId, c.sourceUpdatedAt, c.themeColor, c.voiceProfileJson,
    c.imageBlobKey, c.imageSha256, sortedPaths(paths),
  ]));
}

export async function pendingImportMatches(db: Db, pending: PendingImportRow, character: CharacterRow) {
  return !!pending.baseHash && pending.baseHash === await importBaseHash(character, await currentCategoryPaths(db, character.id));
}

/** 取り込み待ち行と、控えた画像blobを消す。キャラが現在参照中のblobは決して消さない。 */
async function deletePendingRow(ctx: Ctx, db: Db, row: PendingImportRow, keepImageBlob = false) {
  await db.delete(schema.pendingImportUpdates).where(eq(schema.pendingImportUpdates.id, row.id));
  if (row.imageBlobKey && !keepImageBlob) {
    const live = await findCharacter(db, row.characterId);
    if (live?.imageBlobKey === row.imageBlobKey) return;
    try {
      await ctx.blobs.delete(row.imageBlobKey);
    } catch {
      /* ignore */
    }
  }
}

export async function listPendingImportRows(db: Db) {
  const row = schema.pendingImportUpdates;
  return db.select({
    id: row.id, characterId: row.characterId, updatedAt: row.updatedAt,
    displayName: schema.characters.displayName,
    diffCount: sql<number>`case when json_valid(${row.diffJson}) then coalesce(json_array_length(${row.diffJson}), 0) else 0 end`,
  }).from(row).leftJoin(schema.characters, eq(schema.characters.id, row.characterId)).orderBy(asc(row.id));
}

/**
 * 既存キャラへの取り込みを差分判定し、差分があれば取り込み待ちへ
 * 保持する。差分が無ければ、同じ版を繰り返し判定しないよう
 * 取り込み元の版だけを記録して "unchanged" を返す。
 * 画像も差分対象: 取り込み元の画像を取得できれば現在の画像と
 * ハッシュで比べ、違う時だけ blob へ控えて承認時に差し替える。
 * 取得できない時は参照の変化で判定し、承認時に再取得する。
 */
export async function stagePendingImport(
  ctx: Ctx,
  db: Db,
  existing: CharacterRow,
  opts: {
    json: string;
    imageUrl?: string;
    imageBase64?: string;
    thumbBase64?: string;
    batchId?: string;
  },
): Promise<{ status: "pending" | "unchanged"; pendingId: number | null; diff: DiffEntry[] }> {
  const { profile, parts } = parseImportProfile(opts.json);
  const existingProfile = parseAvatarProfile(existing.sourceJson);
  // 適用時と同じ保持規則を先に掛け、承認で実際に変わる分だけを差分にする。
  if (existingProfile) {
    preserveCharacterRelationsIfAbsent(profile, existingProfile);
    preserveProfileImageCropIfAbsent(profile, existingProfile);
  }
  const thumbBase64 = opts.thumbBase64 ?? profileImageThumbBase64(profile);
  const imageUrl = opts.imageUrl ?? profileImageUrl(profile);
  // 保持JSONへ thumb_base64（大きな文字列）を残さない。受け口は
  // image_base64 列へ分けて持つ。
  const storedProfile = cloneProfile(profile);
  if (Array.isArray(storedProfile["images"])) {
    for (const img of storedProfile["images"] as unknown[]) {
      if (img && typeof img === "object") delete (img as Record<string, unknown>)["thumb_base64"];
    }
  }

  const paths = await currentCategoryPaths(db, existing.id);
  const diff = diffImportProfile({
    existingProfile,
    existingSettingsText: existing.settingsText,
    existingThemeColor: existing.themeColor,
    existingVoiceProfileJson: existing.voiceProfileJson,
    currentCategoryPaths: paths,
    incoming: profile,
    incomingSettingsText: parts.settingsText,
  });

  // 画像差分: 候補画像を取得（または復号）して現在の画像と比べる。
  let stagedImage: { key: string; sha256: string } | null = null;
  let imageChanged = false;
  let imageFetchFailed = false;
  const candidateExpected = !!imageUrl || !!thumbBase64 || !!opts.imageBase64 || profileHasImage(profile);
  if (candidateExpected) {
    let bytes: Uint8Array | null = null;
    let mime: string | null = null;
    if (opts.imageBase64) {
      const decoded = new Uint8Array(Buffer.from(opts.imageBase64, "base64"));
      mime = decoded.length > 0 && decoded.length <= IMAGE_FETCH_MAX_BYTES ? validImageMime(decoded) : null;
      if (mime) bytes = decoded;
    }
    if (!bytes && imageUrl) {
      const got = await fetchImageBytesDetailed(ctx, imageUrl);
      if (got.ok) {
        // JSONのトリミング範囲（代表画像の crop）を適用した画像で
        // 差分判定し、そのまま承認時の画像として控える。
        const applied = await applyProfileCropToFetchedImage(ctx, profile, imageUrl, got.bytes, got.mime);
        bytes = applied.bytes;
        mime = applied.mime;
      }
    }
    if (!bytes && thumbBase64) {
      const decoded = new Uint8Array(Buffer.from(thumbBase64, "base64"));
      mime = decoded.length > 0 && decoded.length <= IMAGE_FETCH_MAX_BYTES ? validImageMime(decoded) : null;
      if (mime) bytes = decoded;
    }
    if (bytes && mime) {
      const sha = await sha256Hex(bytes);
      let currentSha = existing.imageSha256;
      if (!currentSha && existing.imageBlobKey) {
        const head = await ctx.blobs.head(existing.imageBlobKey).catch(() => null);
        currentSha = head?.etag ?? null;
      }
      if (!existing.imageBlobKey || sha !== currentSha) {
        imageChanged = true;
        const key = `pending-import-image/${existing.id}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
        await ctx.blobs.put(key, bytes, { contentType: mime });
        stagedImage = { key, sha256: sha };
      }
    } else {
      imageFetchFailed = true;
      // 取得できない時は参照の変化で判定する。参照が同じで既に画像が
      // ある場合は、同じ画像として差分にしない。
      const incomingRef = profilePrimaryImageRef(profile);
      const existingRef = existingProfile ? profilePrimaryImageRef(existingProfile) : "";
      imageChanged = !existing.imageBlobKey || incomingRef !== existingRef;
    }
  }
  if (imageChanged) {
    diff.push({
      path: "image",
      before: existing.imageBlobKey ? "現在の画像" : "（画像なし）",
      after: imageFetchFailed
        ? "取り込み元の画像（取得できませんでした。承認時に再取得します）"
        : "取り込み元の画像",
    });
  }

  const prevRows = await db
    .select()
    .from(schema.pendingImportUpdates)
    .where(eq(schema.pendingImportUpdates.characterId, existing.id));
  const prev = prevRows[0] ?? null;

  if (diff.length === 0) {
    if (stagedImage) {
      try {
        await ctx.blobs.delete(stagedImage.key);
      } catch {
        /* ignore */
      }
    }
    if (prev) await deletePendingRow(ctx, db, prev);
    // 変更なし: 版の記録だけ進め、次回の一括取り込みで再判定しない。
    const versionSet = {
      ...(parts.sourceProfileId ? { sourceProfileId: parts.sourceProfileId } : {}),
      ...(parts.sourceUpdatedAt ? { sourceUpdatedAt: parts.sourceUpdatedAt } : {}),
    };
    if (Object.keys(versionSet).length > 0) {
      await db
        .update(schema.characters)
        .set(versionSet)
        .where(eq(schema.characters.id, existing.id));
    }
    return { status: "unchanged", pendingId: null, diff };
  }

  const validFallbackImageBase64 = (() => {
    for (const cand of [opts.imageBase64, thumbBase64]) {
      if (!cand) continue;
      const b = new Uint8Array(Buffer.from(cand, "base64"));
      if (b.length > 0 && b.length <= IMAGE_FETCH_MAX_BYTES && validImageMime(b)) return cand;
    }
    return "";
  })();

  const values = {
    baseHash: await importBaseHash(existing, paths),
    characterId: existing.id,
    sourceProfileId: parts.sourceProfileId,
    sourceUpdatedAt: parts.sourceUpdatedAt,
    profileJson: JSON.stringify(storedProfile, null, 2),
    diffJson: JSON.stringify(diff),
    // 画像差分がある時だけ承認時の再取得先を持つ。差分が無い画像は
    // 承認でも触れない（調整済みの切り抜き・配置を保持する）。
    imageUrl: imageChanged && !stagedImage ? (imageUrl ?? "") : "",
    imageBase64: imageChanged && !stagedImage ? validFallbackImageBase64 : "",
    imageBlobKey: stagedImage?.key ?? null,
    imageSha256: stagedImage?.sha256 ?? null,
    batchId: opts.batchId ?? null,
    updatedAt: new Date(),
  };
  let pendingId: number;
  try {
    // 同時取り込みによる UNIQUE(character_id) 競合を防ぎつつ、
    // 差分画面を開いたまま別候補に更新されても古いIDで承認させない。
    const [, inserted] = await db.batch([
      db.delete(schema.pendingImportUpdates).where(eq(schema.pendingImportUpdates.characterId, existing.id)),
      db.insert(schema.pendingImportUpdates).values(values).returning({ id: schema.pendingImportUpdates.id }),
    ]);
    pendingId = inserted[0]!.id;
  } catch (e) {
    if (stagedImage) {
      try {
        await ctx.blobs.delete(stagedImage.key);
      } catch {
        /* ignore */
      }
    }
    throw e;
  }
  if (prev?.imageBlobKey && prev.imageBlobKey !== stagedImage?.key && prev.imageBlobKey !== existing.imageBlobKey) {
    try {
      await ctx.blobs.delete(prev.imageBlobKey);
    } catch {
      /* ignore */
    }
  }
  return { status: "pending", pendingId, diff };
}

/** 取り込み待ちを承認し、設定・カテゴリ・画像を取り入れる。 */
export async function approvePendingImport(
  ctx: Ctx,
  db: Db,
  pendingId: number,
): Promise<{ characterId: number; displayName: string; imageStatus: ImportImageStatus }> {
  const rows = await db
    .select()
    .from(schema.pendingImportUpdates)
    .where(eq(schema.pendingImportUpdates.id, pendingId));
  const pending = rows[0];
  if (!pending) throw new Error("取り込み待ちが見つかりません（既に処理済みの可能性があります）");
  const character = await findCharacter(db, pending.characterId);
  if (!character) {
    await deletePendingRow(ctx, db, pending);
    throw new Error("対象のキャラクターが見つかりません");
  }
  if (!(await pendingImportMatches(db, pending, character))) {
    throw new Error("取り込み時の設定と一致することを確認できません。もう一度取り込み、最新の差分を確認してください。");
  }
  let diff: DiffEntry[] = [];
  try {
    const parsed = JSON.parse(pending.diffJson) as DiffEntry[];
    if (Array.isArray(parsed)) diff = parsed;
  } catch {
    diff = [];
  }
  const hasImageDiff = diff.some((d) => d.path === "image");
  const { result, imageStatus } = await importOneProfile(ctx, db, {
    pendingId,
    json: pending.profileJson,
    imageUrl: pending.imageUrl || undefined,
    thumbBase64: pending.imageBase64 || undefined,
    existing: character,
    overwriteImage: hasImageDiff,
    stagedImage:
      pending.imageBlobKey && pending.imageSha256
        ? { key: pending.imageBlobKey, sha256: pending.imageSha256 }
        : null,
    imageExpected: hasImageDiff,
  });
  // 控えた画像はキャラの画像になったため、blob は消さない。
  await deletePendingRow(ctx, db, pending, imageStatus === "updated");
  await addAppLog(
    db,
    "import",
    `取り込みを承認: ${result.display_name}`,
    `取り込み待ちの変更を承認し、「${result.display_name}」へ取り入れました。`,
    "character",
    character.id,
  );
  return { characterId: character.id, displayName: result.display_name, imageStatus };
}

/**
 * 取り込み待ちを却下する。設定・画像は変えず、同じ版を次回の一括
 * 取り込みで再表示しないよう、取り込み元の版だけを記録する。
 * 取り込み元で更に変更されれば、改めて取り込み待ちになる。
 */
export async function rejectPendingImport(
  ctx: Ctx,
  db: Db,
  pendingId: number,
): Promise<{ characterId: number; displayName: string }> {
  const rows = await db
    .select()
    .from(schema.pendingImportUpdates)
    .where(eq(schema.pendingImportUpdates.id, pendingId));
  const pending = rows[0];
  if (!pending) throw new Error("取り込み待ちが見つかりません（既に処理済みの可能性があります）");
  const character = await findCharacter(db, pending.characterId);
  if (!character) {
    await deletePendingRow(ctx, db, pending);
    throw new Error("対象のキャラクターが見つかりません");
  }
  const versionSet = {
    ...(pending.sourceProfileId ? { sourceProfileId: pending.sourceProfileId } : {}),
    ...(pending.sourceUpdatedAt ? { sourceUpdatedAt: pending.sourceUpdatedAt } : {}),
  };
  if (Object.keys(versionSet).length > 0) {
    await db
      .update(schema.characters)
      .set(versionSet)
      .where(eq(schema.characters.id, character.id));
  }
  await deletePendingRow(ctx, db, pending);
  await addAppLog(
    db,
    "import",
    `取り込みを却下: ${character.displayName}`,
    `取り込み待ちの変更を却下し、「${character.displayName}」は変更しませんでした。`,
    "character",
    character.id,
  );
  return { characterId: character.id, displayName: character.displayName };
}

/** キャラ削除時に取り込み待ちと控えた画像を消す。 */
export async function deletePendingImportForCharacter(ctx: Ctx, db: Db, characterId: number) {
  const rows = await db
    .select()
    .from(schema.pendingImportUpdates)
    .where(eq(schema.pendingImportUpdates.characterId, characterId));
  for (const row of rows) await deletePendingRow(ctx, db, row);
}
