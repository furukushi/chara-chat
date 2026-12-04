import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "./schema";
import { targetLabel } from "./app-log";
import { deletePendingAutoReviews } from "./auto-review";
import { findCharacter, getMeta, getMetaMany } from "./core";
import type { Db } from "./core";
import { materializeFailedDraft } from "./requests";
import { topicPendingStartedAt, clearTopicState, topicAuthWaitKey, topicClaimedKey, topicAutoKey, topicScheduleIdKey } from "./topics";


// ------------------------------------------------------- 生成待ちキュー（2026-12-02）
//
// キュー画面（listQueue / cancelQueueItem / cancelAllQueueItems）で共用する
// 一覧の組み立てとキャンセル処理。待ちの正は既存の各テーブル・meta で、
// 新規テーブルは持たない。
// - reply: reply_requests の pending / processing / auth_wait
// - review: reviews の pending / processing / auth_wait（自動レビュー含む）
// - regen: regenerations の pending / processing / auth_wait（候補 seq>=1）
// - topic: meta の topic_pending が立っている対象（保留は topic_auth_wait）
//
// auth_wait（2026-12-02）: Claude のログイン切れ（auth_error）で失敗と
// せず保留している状態。キュー画面では「ログイン待ち」として通常の
// 待機中・処理中と区別して表示する。再開は runSignalAll の保留再開判定
// （releaseAuthHeld*）が担い、ここでは表示と取りやめだけを行う。

export type QueueItemRow = {
  kind: "reply" | "review" | "regen" | "topic";
  /** reply=リクエストID / review=レビューID / regen=再生成ID / topic=対象ID。 */
  id: number;
  /** reply・regen・topic は対象の種別（chat / group）。review は対象種別
   * （chat / group / settings）。キャンセル時は topic でのみ使う。 */
  target_kind: string;
  target_label: string;
  detail: string;
  status: "pending" | "processing" | "auth_wait";
  origin: "manual" | "auto" | "schedule";
  created_at: string;
};

/** 現在の待ち（pending / processing / auth_wait）を全種別まとめて古い順に返す。 */
export async function collectQueueItems(db: Db): Promise<QueueItemRow[]> {
  const items: QueueItemRow[] = [];
  // スケジュール名の解決（reply_requests.schedule_id / 議題の上書き用）。
  const scheduleRows = await db.select({ id: schema.schedules.id, name: schema.schedules.name }).from(schema.schedules);
  const scheduleName = new Map(scheduleRows.map((s) => [s.id, s.name]));

  // 返信生成: pending / processing / auth_wait のリクエスト。
  const reqs = await db
    .select()
    .from(schema.replyRequests)
    .where(inArray(schema.replyRequests.status, ["pending", "processing", "auth_wait"]))
    .orderBy(asc(schema.replyRequests.id));
  for (const r of reqs) {
    const fromSchedule = r.scheduleId != null;
    items.push({
      kind: "reply",
      id: r.id,
      target_kind: r.targetKind,
      target_label: await targetLabel(db, r.targetKind, r.targetId, "request"),
      detail: fromSchedule ? (scheduleName.get(r.scheduleId!) ?? "") : "",
      status: r.status === "processing" ? "processing" : r.status === "auth_wait" ? "auth_wait" : "pending",
      origin: fromSchedule ? "schedule" : r.origin === "auto" ? "auto" : "manual",
      created_at: r.createdAt.toISOString(),
    });
  }

  // レビュー見直し: pending / processing / auth_wait のレビュー
  // （手動・自動・再レビュー）。
  const revs = await db
    .select()
    .from(schema.reviews)
    .where(inArray(schema.reviews.status, ["pending", "processing", "auth_wait"]))
    .orderBy(asc(schema.reviews.id));
  for (const r of revs) {
    const c = await findCharacter(db, r.characterId);
    const charName = c ? c.displayName : "（削除済みのキャラクター）";
    items.push({
      kind: "review",
      id: r.id,
      target_kind: r.targetKind,
      target_label:
        r.targetKind === "settings"
          ? charName
          : await targetLabel(db, r.targetKind, r.targetId, "request"),
      detail: r.targetKind === "settings" ? "settings" : charName,
      status: r.status === "processing" ? "processing" : r.status === "auth_wait" ? "auth_wait" : "pending",
      origin: r.reviewKind === "auto" ? "auto" : "manual",
      created_at: r.createdAt.toISOString(),
    });
  }

  // 再生成: pending / processing / auth_wait の候補（seq 0 は元の生成なので除く）。
  const regens = await db
    .select()
    .from(schema.regenerations)
    .where(inArray(schema.regenerations.status, ["pending", "processing", "auth_wait"]))
    .orderBy(asc(schema.regenerations.id));
  for (const r of regens) {
    if (r.seqNo < 1) continue;
    items.push({
      kind: "regen",
      id: r.id,
      target_kind: r.targetKind,
      target_label: await targetLabel(db, r.targetKind, r.targetId, "request"),
      detail: String(r.seqNo),
      status: r.status === "processing" ? "processing" : r.status === "auth_wait" ? "auth_wait" : "pending",
      origin: "manual",
      created_at: r.createdAt.toISOString(),
    });
  }

  // 議題作成: meta の topic_pending が立っている対象。仲介が着手を
  // 主張済み（topic_claimed あり）なら処理中、未主張なら待機中、
  // ログイン切れ保留（topic_auth_wait あり）ならログイン待ち。
  const pendingRows = await db
    .select()
    .from(schema.meta)
    .where(sql`${schema.meta.key} LIKE 'topic_pending:%' AND ${schema.meta.value} != ''`);
  for (const row of pendingRows) {
    const m = /^topic_pending:(chat|group):(\d+)$/.exec(row.key);
    if (!m) continue;
    const kind = m[1] as "chat" | "group";
    const targetId = Number(m[2]);
    const startedAt = Number(row.value || "0");
    if (!Number.isFinite(startedAt) || startedAt <= 0) continue;
    const state = await getMetaMany(db, [
      topicClaimedKey(kind, targetId),
      topicAuthWaitKey(kind, targetId),
      topicAutoKey(kind, targetId),
      topicScheduleIdKey(kind, targetId),
    ]);
    const authWait = Number(state.get(topicAuthWaitKey(kind, targetId)) || "0") > 0;
    const claimed = Number(state.get(topicClaimedKey(kind, targetId)) || "0") > 0;
    const scheduleId = Number(state.get(topicScheduleIdKey(kind, targetId)) || "0");
    const fromSchedule = Number.isFinite(scheduleId) && scheduleId > 0;
    items.push({
      kind: "topic",
      id: targetId,
      target_kind: kind,
      target_label: await targetLabel(db, kind, targetId, "topic"),
      detail: fromSchedule ? (scheduleName.get(scheduleId) ?? "") : "",
      status: authWait ? "auth_wait" : claimed ? "processing" : "pending",
      origin: fromSchedule ? "schedule" : state.get(topicAutoKey(kind, targetId)) === "1" ? "auto" : "manual",
      created_at: new Date(startedAt).toISOString(),
    });
  }

  items.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  return items;
}

/**
 * キューの1項目を取りやめる。実際に取りやめられた場合だけ true を返す
 * （既に終わっていた・対象が無い場合は false）。
 * - reply: 「送信を取り消す」と同じ扱いにする。リクエストを cancelled
 *   にし（処理中でも同様。その場合、生成結果は completeRequest が
 *   processing の時だけ受理するため破棄される）、対象だった利用者発言を
 *   ログから取り除いて戻し下書きへ保存する（自動生成は下書きを作らない。
 *   materializeFailedDraft が発生源で判定する）。紐付く未実行・保留中の
 *   自動レビューも取り除く（実行中の分は completeReview 側で、紐付く
 *   リクエストが取り消されていたら適用しないことで対処する）。
 * - review / regen: その仕事を取りやめるだけ（状態を cancelled にする）
 *   で、会話データには影響させない。処理中のものを取りやめた場合も、
 *   書き戻しは processing の時だけ受理されるため結果は反映されない。
 * - topic: 議題の状態（準備中・主張・保留）をすべて消す。処理中だった
 *   場合も、postTopic が準備中の残っていない対象への投稿を拒むため、
 *   後から投稿されることはない。
 */
export async function cancelQueueItem(
  db: Db,
  ref: { kind: "reply" | "review" | "regen" | "topic"; id: number; target_kind: string },
): Promise<boolean> {
  if (ref.kind === "reply") {
    const rows = await db.select().from(schema.replyRequests).where(eq(schema.replyRequests.id, ref.id));
    const req = rows[0];
    if (!req) return false;
    const res = await db
      .update(schema.replyRequests)
      .set({ status: "cancelled", finishedAt: new Date() })
      .where(
        and(
          eq(schema.replyRequests.id, req.id),
          inArray(schema.replyRequests.status, ["pending", "processing", "auth_wait"]),
        ),
      )
      .returning({ id: schema.replyRequests.id });
    if (!res.length) return false;
    await deletePendingAutoReviews(db, req.id);
    await materializeFailedDraft(db, req, "cancelled");
    return true;
  }
  if (ref.kind === "review") {
    const res = await db
      .update(schema.reviews)
      .set({ status: "cancelled", finishedAt: new Date() })
      .where(
        and(
          eq(schema.reviews.id, ref.id),
          inArray(schema.reviews.status, ["pending", "processing", "auth_wait"]),
        ),
      )
      .returning({ id: schema.reviews.id });
    return res.length > 0;
  }
  if (ref.kind === "regen") {
    const res = await db
      .update(schema.regenerations)
      .set({ status: "cancelled", finishedAt: new Date() })
      .where(
        and(
          eq(schema.regenerations.id, ref.id),
          inArray(schema.regenerations.status, ["pending", "processing", "auth_wait"]),
        ),
      )
      .returning({ id: schema.regenerations.id });
    return res.length > 0;
  }
  // topic
  if (ref.target_kind !== "chat" && ref.target_kind !== "group") return false;
  const kind = ref.target_kind;
  const startedAt = await topicPendingStartedAt(db, kind, ref.id);
  const authWait = Number((await getMeta(db, topicAuthWaitKey(kind, ref.id))) || "0") > 0;
  if (startedAt <= 0 && !authWait) return false;
  await clearTopicState(db, kind, ref.id);
  return true;
}
