import { defineAction, z } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { eq, sql } from "drizzle-orm";
import * as schema from "./schema";
import { imageFailureOutSchema, cleanupExpiredImageUploads, IMAGE_UPLOAD_TTL_MS } from "./action-shared";
import { addAppLog } from "./app-log";
import { getDb, getCharacterOrThrow } from "./core";
import { sha256Hex, IMAGE_FETCH_MAX_BYTES, validImageMime } from "./images-fetch";
import { importOneProfile, listImageFetchFailures, clearImageFetchFailure, saveCharacterImageBlob, replaceCharacterImage } from "./import-profile";

// キャラクターの追加・取り込みまわりのアクション。追加の経路は
// 「一から作成」（actions-chat の createCharacter）と、書き出しJSONの
// 貼り付け・ファイル選択（importCharacter）のみ。アバター総合管理との
// 一括取り込み・カテゴリ反映の連携は撤去した（2026-12-12 利用者要望）。
export const importActions = {

  importCharacter: defineAction({
    description: "avatar-profile v1.0 の書き出しJSON（＋任意で画像base64）からキャラクターを取り込みます。既存キャラの照合はプロファイルIDで行い、IDで見つからない場合はプロファイルの name と完全一致する既存キャラを更新対象とし、そのキャラのプロファイルIDを新しいIDへ付け替えます（取り込み元でIDが作り直されても重複登録されません）。更新時は設定を上書きし（画像は渡された場合のみ差し替え、渡されなければ既存の画像を保持します）、会話履歴・参加グループは保持します。カテゴリは、JSONに共通形式の categories（名前パスの配列の配列）がある場合だけ、その内容で置き換えます（パスを辿って同名・同親のカテゴリを再利用し、無い階層は自動作成して一番深いカテゴリへ割り当て、祖先除外の正規化を適用）。categories が無いJSONではカテゴリを変更しません。",
    request: z.object({
      json: z.string().min(1).max(2_000_000),
      image_url: z.string().max(2000).optional(),
      image_base64: z.string().max(8_000_000).optional(),
      image_mime: z.string().max(100).optional(),
    }),
    response: z.object({ id: z.number(), name: z.string(), display_name: z.string(), is_new: z.boolean(), has_image: z.boolean() }),
    // 画像取得の内部アドレス遮断で、取得先ホスト名の名前解決（privileged）を使う。
    privileged: [privileged.resolveHostAddresses],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const result = await importOneProfile(ctx, db, {
        json: args.json,
        imageUrl: args.image_url,
        imageBase64: args.image_base64,
      });
      ctx.invalidateQueries();
      return result;
    },
  }),

  getImageFetchFailures: defineAction({
    description: "画像取得の失敗記録のうち、未解消の一覧を返します（キャラ・取り込み元プロファイルID・URL・理由コード・詳細・二段目の対応メモ）。画像の付け直しが成功したキャラの記録は自動で解消され、ここには残りません。",
    request: z.object({}),
    response: z.object({ failures: z.array(imageFailureOutSchema) }),
    async handler(ctx) {
      const db = getDb(ctx);
      return { failures: await listImageFetchFailures(db) };
    },
  }),

  reportImageFetchFailure: defineAction({
    description: "画像の二段目（付け直しの試行）の結果を、失敗記録の stage2_notes へ追記します。失敗記録が無いキャラでは何もしません（recorded=false）。",
    request: z.object({
      character_id: z.number().int().positive(),
      note: z.string().trim().min(1).max(2000),
    }),
    response: z.object({ ok: z.literal(true), recorded: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; recorded: boolean }> {
      const db = getDb(ctx);
      const rows = await db
        .select()
        .from(schema.imageFetchFailures)
        .where(eq(schema.imageFetchFailures.characterId, args.character_id));
      const row = rows[0];
      if (!row) return { ok: true, recorded: false };
      const notes = row.stage2Notes ? `${row.stage2Notes}\n${args.note}` : args.note;
      await db
        .update(schema.imageFetchFailures)
        .set({ stage2Notes: notes, updatedAt: new Date() })
        .where(eq(schema.imageFetchFailures.characterId, args.character_id));
      return { ok: true, recorded: true };
    },
  }),

  // 検証つき分割転送（PR #12 取り込み）: 大きな画像を base64 文字列の
  // チャンク列で受け取り、全体の sha256 照合と画像検証を通した場合だけ
  // キャラの画像を差し替える。begin → append（チャンクごと）→ commit の
  // 3段で、現在画像と同一なら begin の時点で already_current を返す。
  beginImageUpload: defineAction({
    description: "検証つき分割転送の開始: 送りたい画像の total_chars（base64文字列の総文字数）・total_sha256（画像バイト列のsha256）・chunk_count・mime を受けます。現在の画像の sha256 が total_sha256 と一致すれば already_current=true を返しステージングは作りません（失敗記録が残っていれば解消します）。それ以外はステージングを作成して upload_id を返します（同じキャラ・同じ内容の未期限ステージングがあれば再利用し、期限を24時間へ延長します）。",
    request: z.object({
      character_id: z.number().int().positive(),
      total_chars: z.number().int().positive().max(12_000_000),
      total_sha256: z.string().regex(/^[0-9a-f]{64}$/),
      chunk_count: z.number().int().positive().max(2000),
      mime: z.string().trim().min(1).max(100),
    }),
    response: z.object({ already_current: z.boolean(), upload_id: z.number().nullable() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      await cleanupExpiredImageUploads(db);
      const c = await getCharacterOrThrow(db, args.character_id);
      // 現在の画像の sha256: 記録があればそれを使い、未記録の既存キャラは
      // 現在の画像 blob から計算して記録する（blob の etag がバイト列の
      // sha256 そのもの）。
      let currentSha = c.imageSha256;
      if (!currentSha && c.imageBlobKey) {
        const head = await ctx.blobs.head(c.imageBlobKey).catch(() => null);
        if (head?.etag) {
          currentSha = head.etag;
          await db.update(schema.characters).set({ imageSha256: currentSha }).where(eq(schema.characters.id, c.id));
        }
      }
      if (currentSha && currentSha === args.total_sha256) {
        await clearImageFetchFailure(db, c.id);
        return { already_current: true, upload_id: null };
      }
      const stagings = await db.select().from(schema.imageUploads).where(eq(schema.imageUploads.characterId, c.id));
      const reusable = stagings.find(
        (s) => s.totalChars === args.total_chars && s.totalSha256 === args.total_sha256 && s.chunkCount === args.chunk_count,
      );
      if (reusable) {
        await db
          .update(schema.imageUploads)
          .set({ expiresAt: new Date(Date.now() + IMAGE_UPLOAD_TTL_MS) })
          .where(eq(schema.imageUploads.id, reusable.id));
        return { already_current: false, upload_id: reusable.id };
      }
      // 新しいステージングを作る時は、そのキャラの他の未期限ステージングを削除する。
      if (stagings.length > 0) {
        await db.delete(schema.imageUploads).where(eq(schema.imageUploads.characterId, c.id));
      }
      const ins = await db
        .insert(schema.imageUploads)
        .values({
          characterId: c.id,
          totalChars: args.total_chars,
          totalSha256: args.total_sha256,
          chunkCount: args.chunk_count,
          mime: args.mime,
          chunks: "{}",
          expiresAt: new Date(Date.now() + IMAGE_UPLOAD_TTL_MS),
        })
        .returning({ id: schema.imageUploads.id });
      return { already_current: false, upload_id: ins[0]!.id };
    },
  }),

  appendImageChunk: defineAction({
    description: "分割転送のチャンクを1つ受け取ります。data 文字列そのものの sha256 が chunk_sha256 と一致すれば保存して ok=true を返し、不一致なら保存せず mismatch=true を返します（そのチャンクだけ再送してください）。受領済み合計が total_chars を超える場合はエラーで拒否します。",
    request: z.object({
      upload_id: z.number().int().positive(),
      index: z.number().int().min(0),
      data: z.string().min(1).max(2_000_000),
      chunk_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    }),
    response: z.object({ ok: z.boolean(), mismatch: z.boolean() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.imageUploads).where(eq(schema.imageUploads.id, args.upload_id));
      const up = rows[0];
      if (!up) throw new Error("ステージングが見つかりません（期限切れで削除された可能性があります）");
      if (up.expiresAt.getTime() <= Date.now()) {
        await db.delete(schema.imageUploads).where(eq(schema.imageUploads.id, up.id));
        throw new Error("ステージングの期限が切れています。beginImageUpload からやり直してください");
      }
      if (args.index >= up.chunkCount) throw new Error("チャンクの index が範囲外です");
      const digest = await sha256Hex(args.data);
      if (digest !== args.chunk_sha256) return { ok: false, mismatch: true };
      // chunks への書き込みは json_set の1文で原子的に行う（読み取って
      // 書き戻す方式だと、並行した append が互いを上書きして受領済み
      // チャンクが消える）。受領済み合計が total_chars を超える場合は
      // 同じ文の WHERE で弾き、書き込まない（エラーで拒否）。
      const path = `$."${args.index}"`;
      await db.run(sql`
        UPDATE image_uploads
        SET chunks = json_set(chunks, ${path}, ${args.data})
        WHERE id = ${up.id}
          AND (SELECT COALESCE(SUM(LENGTH(value)), 0) FROM json_each(chunks) WHERE CAST(key AS INTEGER) != ${args.index}) + ${args.data.length} <= total_chars
      `);
      const after = await db
        .select({ chunks: schema.imageUploads.chunks })
        .from(schema.imageUploads)
        .where(eq(schema.imageUploads.id, up.id));
      let saved = false;
      try {
        const parsed = JSON.parse(after[0]?.chunks ?? "{}") as Record<string, string>;
        saved = parsed[String(args.index)] === args.data;
      } catch {
        saved = false;
      }
      if (!saved) throw new Error("受領済みチャンクの合計が total_chars を超えました");
      return { ok: true, mismatch: false };
    },
  }),

  getImageUploadStatus: defineAction({
    description: "分割転送のステージングの受領状況を返します（received / missing の index 一覧と chunk_count）。",
    request: z.object({ upload_id: z.number().int().positive() }),
    response: z.object({
      received: z.array(z.number()),
      missing: z.array(z.number()),
      chunk_count: z.number(),
    }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      await cleanupExpiredImageUploads(db);
      const rows = await db.select().from(schema.imageUploads).where(eq(schema.imageUploads.id, args.upload_id));
      const up = rows[0];
      if (!up) throw new Error("ステージングが見つかりません（期限切れで削除された可能性があります）");
      let chunks: Record<string, string> = {};
      try {
        const parsed = JSON.parse(up.chunks) as unknown;
        if (parsed && typeof parsed === "object") chunks = parsed as Record<string, string>;
      } catch {
        chunks = {};
      }
      const received: number[] = [];
      const missing: number[] = [];
      for (let i = 0; i < up.chunkCount; i++) {
        if (typeof chunks[String(i)] === "string") received.push(i);
        else missing.push(i);
      }
      return { received, missing, chunk_count: up.chunkCount };
    },
  }),

  commitImageUpload: defineAction({
    description: "分割転送の確定: 全チャンクを連結・復号し、全体の sha256 を照合し、画像検証を通った場合だけキャラの画像を原子的に差し替えます。欠落がある場合は reason=missing_chunks（ステージングは残ります）、ハッシュ不一致は reason=hash_mismatch、画像として不正なら reason=invalid_image を返し、いずれも既存画像は保持します（hash_mismatch と invalid_image ではステージングも削除します）。成功時はステージングを削除し ok=true・image_status=updated を返し、画像取得の失敗記録があれば解消します。",
    request: z.object({ upload_id: z.number().int().positive() }),
    response: z.object({
      ok: z.boolean(),
      reason: z.string(),
      image_status: z.enum(["updated"]).nullable(),
    }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      await cleanupExpiredImageUploads(db);
      const rows = await db.select().from(schema.imageUploads).where(eq(schema.imageUploads.id, args.upload_id));
      const up = rows[0];
      if (!up) throw new Error("ステージングが見つかりません（期限切れで削除された可能性があります）");
      const c = await getCharacterOrThrow(db, up.characterId);
      let chunks: Record<string, string> = {};
      try {
        const parsed = JSON.parse(up.chunks) as unknown;
        if (parsed && typeof parsed === "object") chunks = parsed as Record<string, string>;
      } catch {
        chunks = {};
      }
      const parts: string[] = [];
      for (let i = 0; i < up.chunkCount; i++) {
        const part = chunks[String(i)];
        if (typeof part !== "string") return { ok: false, reason: "missing_chunks", image_status: null };
        parts.push(part);
      }
      const bytes = new Uint8Array(Buffer.from(parts.join(""), "base64"));
      const digest = await sha256Hex(bytes);
      if (digest !== up.totalSha256) {
        await db.delete(schema.imageUploads).where(eq(schema.imageUploads.id, up.id));
        return { ok: false, reason: "hash_mismatch", image_status: null };
      }
      const mime = bytes.length > 0 && bytes.length <= IMAGE_FETCH_MAX_BYTES ? validImageMime(bytes) : null;
      if (!mime) {
        await db.delete(schema.imageUploads).where(eq(schema.imageUploads.id, up.id));
        return { ok: false, reason: "invalid_image", image_status: null };
      }
      const key = await saveCharacterImageBlob(ctx, c.sourceProfileId, bytes, mime);
      await replaceCharacterImage(ctx, db, c, key, digest);
      await db.delete(schema.imageUploads).where(eq(schema.imageUploads.id, up.id));
      await addAppLog(db, "import", `キャラ画像を更新: ${c.displayName}`, "検証つき分割転送（commitImageUpload）で画像を差し替えました。", "character", c.id);
      ctx.invalidateQueries();
      return { ok: true, reason: "", image_status: "updated" as const };
    },
  }),
};
