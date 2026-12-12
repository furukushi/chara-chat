import { z } from "@hatch/space-sdk";
import { lt } from "drizzle-orm";
import * as schema from "./schema";
import type { Db } from "./core";


export const createCharacterResponse = z.object({ id: z.number(), display_name: z.string() });

// ------------------------------------------------------- actions

export const okResponse = z.object({ ok: z.literal(true) });

/** デバイス別設定のデバイス識別子（クライアントが端末情報から作るハッシュ）。 */
export const deviceKeyArg = z.string().regex(/^[a-z0-9]{8,32}$/).optional();

// beginTopic の応答: 主張できたかどうかで ok が true / false の両方を取り得る。
export const beginTopicResponse = z.object({ ok: z.boolean() });

// 画像取得の失敗記録1件の応答スキーマ（PR #12 取り込み）。
// getImageFetchFailures が返す。
export const imageFailureOutSchema = z.object({
  character_id: z.number(),
  display_name: z.string(),
  source_profile_id: z.string().nullable(),
  url: z.string(),
  reason: z.string(),
  detail: z.string(),
  stage2_notes: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});

// 分割転送のステージングの有効期限（作成から24時間、PR #12 取り込み）。
export const IMAGE_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

/** 期限切れの分割転送ステージング行を掃除する（begin / status / commit の呼び出し時に行う）。 */
export async function cleanupExpiredImageUploads(db: Db) {
  await db.delete(schema.imageUploads).where(lt(schema.imageUploads.expiresAt, new Date()));
}
