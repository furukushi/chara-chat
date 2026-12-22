import { z } from "@hatch/space-sdk";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "./schema";
import type { Db } from "./core";
import { parseRevisionDiff, diffEntryOut } from "./diff";
import type { DiffEntry } from "./diff";


// 自動レビューは廃止済みで、新規登録も見直しの実行も行わない
// （未実行分は廃止の移行で cancelled 済み）。このファイルに残るのは、
// 過去の自動レビューの記録を履歴として表示するための読み取り
// （autoReviewsForTarget / autoReviewOut）と、手動・整理・再レビューで
// 共用する方針の行（REVIEW_LINE_*）だけである。
// レビューモード自体・手動レビュー・再レビュー・レビュー履歴は従来通り。

// 手動・整理・再レビューの方針で言い回しが完全一致する行は、
// 表記のずれを防ぐため定数へ寄せて参照する（生成文字列は従来と同一）。
export const REVIEW_LINE_NO_RECENCY =
  "- 設定変更が短い間隔で行われたかどうか、変更が新しいかどうかは、判断材料に含めない。直近で変更されたばかりであることを、変更しない理由にも変更する理由にもしない。判断は内容だけで行う。";
// レビュー出力ルールのうち、各種レビューで完全一致する「形式維持」の行。
export const REVIEW_LINE_FORMAT =
  "- 形式は avatar-profile v1.0 のままにする: \"format\" は \"avatar-profile\"、\"format_version\" は \"1.0\"、\"id\" は元のプロファイルIDをそのまま維持し、\"name\" は変更しない。";

/**
 * 会話（1対1／グループ）の自動レビュー結果一覧を返す（画面の「レビュー結果」
 * 表示用）。その会話で走った自動レビュー全件を、生成リクエスト単位で引ける
 * 形で返す。表示の有無は「その回に自動レビューが走ったかどうか」だけで決まり、
 * 現在の ON/OFF 設定には連動しない。
 */
export async function autoReviewsForTarget(db: Db, kind: "chat" | "group", targetId: number) {
  const rows = await db
    .select()
    .from(schema.reviews)
    .where(
      and(
        eq(schema.reviews.reviewKind, "auto"),
        eq(schema.reviews.targetKind, kind),
        eq(schema.reviews.targetId, targetId),
        sql`${schema.reviews.requestId} IS NOT NULL`,
      ),
    )
    .orderBy(asc(schema.reviews.id));
  if (!rows.length) return [];
  const charIds = [...new Set(rows.map((r) => r.characterId))];
  const chars = await db.select().from(schema.characters).where(inArray(schema.characters.id, charIds));
  const nameById = new Map(chars.map((c) => [c.id, c.displayName]));
  const revRows = await db
    .select()
    .from(schema.settingRevisions)
    .where(inArray(schema.settingRevisions.characterId, charIds));
  const revByReview = new Map(revRows.map((r) => [r.reviewId, r]));
  return rows.map((r) => {
    const rev = revByReview.get(r.id);
    const diff: DiffEntry[] = rev ? parseRevisionDiff(rev) : [];
    return {
      request_id: r.requestId ?? 0,
      review_id: r.id,
      character_id: r.characterId,
      character_name: nameById.get(r.characterId) ?? "（削除済みのキャラクター）",
      status: r.status as string,
      intent: r.intent,
      fail_reason: r.failReason,
      fail_detail: r.failDetail,
      prompt_text: r.promptText,
      response_text: r.responseText,
      diff,
      reverted_at: rev?.revertedAt ? rev.revertedAt.toISOString() : null,
    };
  });
}

/** レビュー対象になった発言のID一覧（重複なし）。会話画面で、対象の発言の
 * 吹き出しの下に「レビュー履歴」ボタンを出す判定に使う。対象の発言が無い
 * レビュー（設定全体へのレビュー・自動レビュー）は含まない。 */
export async function reviewedMessageIds(db: Db, kind: "chat" | "group", targetId: number): Promise<number[]> {
  const rows = await db
    .select({ messageId: schema.reviews.messageId })
    .from(schema.reviews)
    .where(and(eq(schema.reviews.targetKind, kind), eq(schema.reviews.targetId, targetId)));
  return [...new Set(rows.map((r) => r.messageId).filter((id): id is number => id != null))];
}

/** 自動レビューの結果表示（状態応答）で共用する応答スキーマ。 */
export const autoReviewOut = z.object({
  request_id: z.number(),
  review_id: z.number(),
  character_id: z.number(),
  character_name: z.string(),
  status: z.string(),
  intent: z.string(),
  fail_reason: z.string(),
  fail_detail: z.string(),
  // 自動レビューの生記録: 送ったプロンプト全文と返ってきたレスポンス全文
  // （記録される前の自動レビューでは空）。
  prompt_text: z.string(),
  response_text: z.string(),
  diff: z.array(diffEntryOut),
  reverted_at: z.string().nullable(),
});
