import { z } from "@hatch/space-sdk";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "./schema";
import { TEN_MIN_MS } from "./core";
import type { Db, CharacterRow } from "./core";
import { parseRevisionDiff, diffEntryOut } from "./diff";
import { failReviewRow } from "./failures";
import { profileToParts, uniqueDisplayName } from "./profile";


// ------------------------------------------------------- reviews

/**
 * 見直しの「変更なし」応答のマーカー行。変更が無い場合、見直しAIは設定JSONを
 * 再送せず、この行と「===改訂の意図===」以降の変更しなかった理由だけを返す
 * （プロンプト側の出力ルールと completeReview の受理判定で共用する）。
 */
export const NO_CHANGE_MARKER = "===変更なし===";
/** 改訂の意図の区切り行（生成出力の形式）。プロンプト文面と completeReview の分離判定で共用する。 */
export const INTENT_MARKER = "===改訂の意図===";

/** 全体ログ見出しのレビュー種別接頭辞（指示書整理だけ区別する）。 */
export function reviewKindLabelPrefix(reviewKind: string): string {
  return reviewKind === "tidy" ? "指示書整理・" : "";
}

/** 開始から10分を超えた processing のレビューを failed(timeout) に確定する。 */
export async function sweepReviewTimeouts(db: Db) {
  const cutoff = Date.now() - TEN_MIN_MS;
  const stale = await db
    .select()
    .from(schema.reviews)
    .where(
      and(
        eq(schema.reviews.status, "processing"),
        sql`${schema.reviews.startedAt} IS NOT NULL AND ${schema.reviews.startedAt} < ${cutoff}`,
      ),
    );
  for (const r of stale) {
    await failReviewRow(
      db,
      r,
      "timeout",
      "見直し開始（processing）から10分を超えても完了しなかったため、タイムアウトとして失敗に確定しました。",
      {
        fromStatuses: ["processing"],
        note: "結果: 見直しがタイムアウトしました（10分以内に終わりませんでした）。設定は変更されていません。",
      },
    );
  }
}

/**
 * プロファイルJSONをキャラへ適用する（設定本文の再変換は importCharacter の
 * 再取り込みと同一経路）。会話履歴・画像には触れない。更新後の行を返す。
 * opts.extraSet: あわせて書き換える追加カラム（取り込み時の source_profile_id
 * 付け替えを、別の update に分けず同じ更新で済ませるため）。
 */
export async function applyProfileToCharacter(
  db: Db,
  existing: CharacterRow,
  profile: Record<string, unknown>,
  jsonStr: string,
  opts?: {
    pendingId?: number;
    keepDisplayName?: boolean;
    extraSet?: { sourceProfileId?: string | null; sourceUpdatedAt?: string | null };
    // exactThemeColor: テーマカラーをJSONの値そのまま（未設定なら空）で
    // 反映する。「設定を編集する」で色を消した場合に、既存色の保持で
    // 消せなくならないようにするため。レビュー適用などでは付けず、
    // JSONに色が無い時は既存色を保持する従来の扱いにする。
    exactThemeColor?: boolean;
  },
): Promise<CharacterRow> {
  const parts = profileToParts(profile);
  // keepDisplayName: 表示名を名前に合わせて付け直さず、既存の表示名を保持する
  // （アプリ内の「設定を編集する」は表示名を扱わない設計のため）。
  const displayName = opts?.keepDisplayName
    ? existing.displayName
    : await uniqueDisplayName(db, parts.name, existing.id);
  const rows = await db
    .update(schema.characters)
    .set({
      name: parts.name,
      displayName,
      settingsText: parts.settingsText,
      relationText: parts.relationText,
      sourceJson: jsonStr,
      // 差分取り込みの記録: 適用するJSONに updated_at があれば取り込み時点の
      // 元プロファイル更新日時として更新する。無ければ既存の記録を保持する。
      sourceUpdatedAt:
        opts?.extraSet?.sourceUpdatedAt !== undefined
          ? opts.extraSet.sourceUpdatedAt
          : (parts.sourceUpdatedAt ?? existing.sourceUpdatedAt),
      themeColor: opts?.exactThemeColor ? parts.themeColor : parts.themeColor || existing.themeColor,
      // 設定の更新日時: 設定適用の全経路（手修正・レビュー承認・
      // 取り消し・再取り込み・自動作成の上書き）がここを通るため、
      // ここで現在時刻へ進める。
      settingsUpdatedAt: new Date(),
      ...(opts?.extraSet?.sourceProfileId !== undefined
        ? { sourceProfileId: opts.extraSet.sourceProfileId }
        : {}),
    })
    .where(and(
      eq(schema.characters.id, existing.id),
      // 画像取得などを待つ間の再編集・候補差し替えも更新時点で検出する。
      opts?.pendingId == null ? undefined : and(
        eq(schema.characters.settingsUpdatedAt, existing.settingsUpdatedAt),
        sql`${schema.characters.sourceJson} IS ${existing.sourceJson}`,
        sql`${schema.characters.displayName} IS ${existing.displayName}`,
        sql`${schema.characters.themeColor} IS ${existing.themeColor}`,
        sql`${schema.characters.voiceProfileJson} IS ${existing.voiceProfileJson}`,
        sql`${schema.characters.imageBlobKey} IS ${existing.imageBlobKey}`,
        sql`${schema.characters.imageSha256} IS ${existing.imageSha256}`,
        sql`${schema.characters.sourceProfileId} IS ${existing.sourceProfileId}`,
        sql`${schema.characters.sourceUpdatedAt} IS ${existing.sourceUpdatedAt}`,
        sql`exists (select 1 from ${schema.pendingImportUpdates} where ${schema.pendingImportUpdates.id} = ${opts.pendingId})`,
      ),
    ))
    .returning();
  if (!rows[0]) throw new Error("設定または取り込み候補が変更されました。最新の差分を確認してください。");
  return rows[0];
}

type RevisionRow = typeof schema.settingRevisions.$inferSelect;

/** 改訂行を応答用の形へ整形する（レビュー履歴・全体ログ本文で共用）。 */
function revisionOut(rev: RevisionRow) {
  return {
    id: rev.id,
    diff: parseRevisionDiff(rev),
    before_json: rev.beforeJson,
    after_json: rev.afterJson,
    applied_at: rev.createdAt.toISOString(),
    reverted_at: rev.revertedAt ? rev.revertedAt.toISOString() : null,
  };
}

type ReviewRowFull = typeof schema.reviews.$inferSelect;

/** レビュー履歴1件の応答スキーマ（キャラ別履歴・会話別履歴で共用）。 */
export const reviewHistoryEntryOut = z.object({
  id: z.number(),
  // 種別: "manual" = 手動レビュー、"auto" = 自動レビュー、
  // "rereview" = 再レビュー（parent_review_id が元のレビュー）、
  // "tidy" = 指示書に沿って整理。差分があった見直しは種別によらず
  // 承認待ち status=awaiting_approval で止まり、承認で done・却下で
  // rejected になる。
  review_kind: z.string(),
  parent_review_id: z.number().nullable(),
  character_id: z.number(),
  character_name: z.string(),
  target_kind: z.string(),
  target_id: z.number(),
  // レビュー対象の発言のID。対象の発言が無いレビュー（設定全体・自動）では null。
  message_id: z.number().nullable(),
  message_body: z.string(),
  batch_text: z.string(),
  prompt_text: z.string(),
  response_text: z.string(),
  feedback: z.string(),
  // グッド／バッドの区別: 手動レビューの発言レビューだけが
  // "good" / "bad" を持ち、それ以外（設定全体・自動・再レビュー・旧記録）は ""。
  verdict: z.string(),
  intent: z.string(),
  status: z.string(),
  fail_reason: z.string(),
  fail_detail: z.string(),
  created_at: z.string(),
  revision: z
    .object({
      id: z.number(),
      diff: z.array(diffEntryOut),
      before_json: z.string(),
      after_json: z.string(),
      applied_at: z.string(),
      reverted_at: z.string().nullable(),
    })
    .nullable(),
});

/** レビュー行とその改訂行を履歴表示用の形へ整形する（共用）。 */
export function reviewHistoryEntry(r: ReviewRowFull, rev: RevisionRow | undefined, characterName: string) {
  return {
    id: r.id,
    review_kind: r.reviewKind,
    parent_review_id: r.parentReviewId,
    character_id: r.characterId,
    character_name: characterName,
    target_kind: r.targetKind,
    target_id: r.targetId,
    message_id: r.messageId,
    message_body: r.messageBody,
    batch_text: r.batchText,
    prompt_text: r.promptText,
    response_text: r.responseText,
    feedback: r.feedback,
    verdict: r.verdict,
    intent: r.intent,
    status: r.status,
    fail_reason: r.failReason,
    fail_detail: r.failDetail,
    created_at: r.createdAt.toISOString(),
    revision: rev ? revisionOut(rev) : null,
  };
}
