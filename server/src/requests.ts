import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "./schema";
import { addAppLog } from "./app-log";
import { getMeta, setMeta } from "./core";
import type { Db, RequestRow, ScheduleRow } from "./core";
import { lastDoneUpto, chatRequestTargets, groupRequestTargets } from "./state-builders";


/**
 * 自動生成リクエストの決着（成功/失敗）を自動生成ログへ残す。新規チャット型では
 * 成功時に schedules.last_group_id を今回のグループへ更新する（前回生成した
 * グループの記録として保持する）。
 * manual リクエストでは何もしない。
 */
export async function closeOutAutoRequest(db: Db, req: RequestRow, ok: boolean, reason = "") {
  if (req.origin !== "auto") return;
  const grows = await db.select().from(schema.groups).where(eq(schema.groups.id, req.targetId));
  const gname = grows[0]?.name ?? "（削除済みのグループ）";
  let sched: ScheduleRow | null = null;
  if (req.scheduleId != null) {
    const srows = await db.select().from(schema.schedules).where(eq(schema.schedules.id, req.scheduleId));
    sched = srows[0] ?? null;
  }
  const sname = sched?.name ?? "（削除済みのスケジュール）";
  if (ok) {
    if (sched && sched.targetType === "new") {
      await db
        .update(schema.schedules)
        .set({ lastGroupId: req.targetId, updatedAt: new Date() })
        .where(eq(schema.schedules.id, sched.id));
    }
    await addAppLog(
      db,
      "auto",
      `自動生成が完了: ${sname}`,
      `スケジュール「${sname}」の自動生成が完了し、グループ「${gname}」に会話が追加されました。`,
      "schedule",
      sched?.id,
    );
  } else {
    await addAppLog(
      db,
      "auto",
      `自動生成が失敗: ${sname}`,
      `スケジュール「${sname}」の自動生成（グループ「${gname}」）が失敗しました。理由: ${reason || "generation_error"}。この回は再試行しません。`,
      "schedule",
      sched?.id,
    );
  }
}

/** 有効な（pending / processing / auth_wait / rate_wait）リクエスト。同一対象に最大1件。
 * ログイン切れ保留（auth_wait）・使用量上限の制限待ち（rate_wait）も有効に
 * 含める: 保留中は生成待ちのままなので、新規投稿の抑止・スケジュール発火の
 * 抑止などは pending と同じ扱いにする。 */
export async function activeRequest(db: Db, kind: "chat" | "group", targetId: number) {
  const rows = await db
    .select()
    .from(schema.replyRequests)
    .where(
      and(
        eq(schema.replyRequests.targetKind, kind),
        eq(schema.replyRequests.targetId, targetId),
        inArray(schema.replyRequests.status, ["pending", "processing", "auth_wait", "rate_wait"]),
      ),
    )
    .orderBy(desc(schema.replyRequests.id))
    .limit(1);
  return rows[0] ?? null;
}

export async function latestRequest(db: Db, kind: "chat" | "group", targetId: number) {
  const rows = await db
    .select()
    .from(schema.replyRequests)
    .where(and(eq(schema.replyRequests.targetKind, kind), eq(schema.replyRequests.targetId, targetId)))
    .orderBy(desc(schema.replyRequests.id))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * 対象のリクエスト状態解決（状態取得・一覧で共通）: 有効なリクエストを取り、
 * 無い場合だけ最新リクエストも取る（requestInfo は有効なリクエストがある時
 * 最新側を見ないため、必要な時だけ読む）。
 */
export async function resolveRequestState(
  db: Db,
  kind: "chat" | "group",
  targetId: number,
): Promise<{ active: RequestRow | null; latest: RequestRow | null }> {
  const active = await activeRequest(db, kind, targetId);
  const latest = active ? null : await latestRequest(db, kind, targetId);
  return { active, latest };
}

/** 一覧表示に必要なだけのリクエスト状態（id と status と推敲中かどうか）。
 * polishing は生成済みの原文を預かっている（polish_draft あり）状態で、
 * 推敲待ち（pending）・推敲中（processing）・保留中（auth_wait /
 * rate_wait）のいずれでも立つ。一覧では「推敲中」として見せる。 */
export type RequestStateLite = { id: number; status: string; polishing: boolean };

/**
 * 一覧（listHome）用: 全対象のリクエスト状態（有効なもの・最新のもの・
 * 失敗の表示済み位置）を定数回のクエリでまとめて返す（個人タブの高速化）。キーは `${kind}:${targetId}`。対象ごとの
 * resolveRequestState + buildRequestInfo と同じ判定材料で、有効な
 * リクエストは対象ごとに id が最大のもの、最新は対象ごとの最大 id の行。
 * resolveRequestState と違い、有効なものがある対象でも latest を返す
 * （一覧側は有効なものを優先して使うため結果は同じ）。
 */
export async function requestStatesBulk(
  db: Db,
  scope?: { chatIds?: readonly number[]; groupIds?: readonly number[] },
): Promise<Map<string, { active: RequestStateLite | null; latest: RequestStateLite | null; failAcked: number }>> {
  // scope（個人タブの逐次表示）: 渡した対象分だけに絞る。
  // 省略した側は従来通り全件（listHome は両方省略）。
  const chatIds = scope?.chatIds;
  const groupIds = scope?.groupIds;
  const targetScope =
    chatIds || groupIds
      ? sql`((${schema.replyRequests.targetKind} = 'chat' and ${inArray(schema.replyRequests.targetId, [...(chatIds ?? [])])})
          or (${schema.replyRequests.targetKind} = 'group' and ${inArray(schema.replyRequests.targetId, [...(groupIds ?? [])])}))`
      : undefined;
  const [activeRows, latestRows, ackRows] = await Promise.all([
    db
      .select({
        id: schema.replyRequests.id,
        targetKind: schema.replyRequests.targetKind,
        targetId: schema.replyRequests.targetId,
        status: schema.replyRequests.status,
        // 原文そのものは読まず、推敲中（原文を預かっている）かどうかだけ。
        polishing: sql<number>`case when ${schema.replyRequests.polishDraft} is not null then 1 else 0 end`,
      })
      .from(schema.replyRequests)
      .where(
        and(
          inArray(schema.replyRequests.status, ["pending", "processing", "auth_wait", "rate_wait"]),
          targetScope,
        ),
      )
      .orderBy(asc(schema.replyRequests.id)),
    db
      .select({
        id: schema.replyRequests.id,
        targetKind: schema.replyRequests.targetKind,
        targetId: schema.replyRequests.targetId,
        status: schema.replyRequests.status,
      })
      .from(schema.replyRequests)
      .where(
        and(
          sql`${schema.replyRequests.id} in (select max(id) from reply_requests group by target_kind, target_id)`,
          targetScope,
        ),
      ),
    db
      .select({ key: schema.meta.key, value: schema.meta.value })
      .from(schema.meta)
      .where(sql`substr(${schema.meta.key}, 1, 9) = 'fail_ack:'`),
  ]);
  const map = new Map<string, { active: RequestStateLite | null; latest: RequestStateLite | null; failAcked: number }>();
  const entry = (kind: string, targetId: number) => {
    const key = `${kind}:${targetId}`;
    let e = map.get(key);
    if (!e) {
      e = { active: null, latest: null, failAcked: 0 };
      map.set(key, e);
    }
    return e;
  };
  // id 昇順で上書きするため、対象ごとに id 最大の有効リクエストが残る
  // （activeRequest の desc + limit 1 と同じ）。
  for (const r of activeRows)
    entry(r.targetKind, r.targetId).active = { id: r.id, status: r.status, polishing: r.polishing === 1 };
  for (const r of latestRows)
    entry(r.targetKind, r.targetId).latest = { id: r.id, status: r.status, polishing: false };
  for (const r of ackRows) {
    const rest = r.key.slice("fail_ack:".length);
    const sep = rest.indexOf(":");
    if (sep < 0) continue;
    const kind = rest.slice(0, sep);
    const targetId = Number(rest.slice(sep + 1));
    if (!Number.isFinite(targetId)) continue;
    const v = Number(r.value || "0");
    entry(kind, targetId).failAcked = Number.isFinite(v) ? v : 0;
  }
  return map;
}

/**
 * 一覧の request_status:
 * 有効なリクエストが推敲中（生成済みの原文を預かっている）なら
 * polishing を最優先で見せる。それ以外は processing / pending
 * （ログイン待ち・制限待ちも pending として見せる）、有効なものが
 * 無ければ未表示の失敗がある時だけ failed。
 */
export function homeRequestStatus(
  active: RequestStateLite | null,
  latest: RequestStateLite | null,
  failAcked: number,
): "none" | "pending" | "processing" | "polishing" | "failed" {
  if (active) {
    if (active.polishing) return "polishing";
    return active.status === "processing" ? "processing" : "pending";
  }
  if (latest && latest.status === "failed" && latest.id > failAcked) return "failed";
  return "none";
}

// ------------------------------------------------------- 戻し下書き

/**
 * リクエストが failed に確定した時点で呼ぶ。対象だった利用者発言
 * （最後に done になった upto_seq より後、このリクエストの upto_seq まで）を
 * ログから削除し、本文を時系列順に改行で連結して戻し下書きとして保存する。
 * 対象の発言が既に無い（削除済み等）場合は何もしない。
 */
export async function materializeFailedDraft(db: Db, req: RequestRow, reason: string) {
  // 自動生成（auto）は送信取り消し・戻し下書きの対象外。
  // 対象となる利用者発言が無いため、下書きは作らない。
  if (req.origin === "auto") return;
  const doneUpto = await lastDoneUpto(db, req.targetKind, req.targetId);
  if (req.targetKind === "chat") {
    const targets = await chatRequestTargets(db, req, doneUpto);
    if (!targets.length) return;
    for (const m of targets) {
      await db.delete(schema.messages).where(eq(schema.messages.id, m.id));
    }
    await upsertDraft(db, "chat", req.targetId, targets.map((m) => m.body).join("\n"), reason);
  } else {
    const targets = await groupRequestTargets(db, req, doneUpto);
    if (!targets.length) return;
    for (const m of targets) {
      await db.delete(schema.groupMessages).where(eq(schema.groupMessages.id, m.id));
    }
    await upsertDraft(db, "group", req.targetId, targets.map((m) => m.body).join("\n"), reason);
  }
}

/**
 * 送信取り消し用: リクエスト対象だった利用者発言（最後の done の upto_seq より後〜
 * このリクエストの upto_seq）をログから取り除き、本文を時系列順に返す。
 * 画面は返ってきた本文を入力欄へ戻す。materializeFailedDraft と対象範囲は同じだが、
 * こちらは下書き保存ではなく呼び出し側へ本文を返す。
 */
export async function takeBackRequestMessages(db: Db, req: RequestRow): Promise<string[]> {
  const doneUpto = await lastDoneUpto(db, req.targetKind, req.targetId);
  if (req.targetKind === "chat") {
    const targets = await chatRequestTargets(db, req, doneUpto);
    for (const m of targets) {
      await db.delete(schema.messages).where(eq(schema.messages.id, m.id));
    }
    return targets.map((m) => m.body);
  }
  const targets = await groupRequestTargets(db, req, doneUpto);
  for (const m of targets) {
    await db.delete(schema.groupMessages).where(eq(schema.groupMessages.id, m.id));
  }
  return targets.map((m) => m.body);
}

async function upsertDraft(db: Db, kind: "chat" | "group", targetId: number, body: string, failReason: string) {
  await db
    .insert(schema.drafts)
    .values({ targetKind: kind, targetId, body, failReason, createdAt: new Date() })
    .onConflictDoUpdate({
      target: [schema.drafts.targetKind, schema.drafts.targetId],
      set: { body, failReason, createdAt: new Date() },
    });
}

async function getDraft(db: Db, kind: "chat" | "group", targetId: number) {
  const rows = await db
    .select()
    .from(schema.drafts)
    .where(and(eq(schema.drafts.targetKind, kind), eq(schema.drafts.targetId, targetId)));
  const d = rows[0];
  if (!d) return null;
  return { body: d.body, fail_reason: d.failReason };
}

export async function clearDraft(db: Db, kind: "chat" | "group", targetId: number) {
  await db
    .delete(schema.drafts)
    .where(and(eq(schema.drafts.targetKind, kind), eq(schema.drafts.targetId, targetId)));
}

// ------------------------------------------------------- 失敗通知の表示済み管理
//
// 返信に失敗した時の通知（チャット画面の失敗バナー・一覧の「失敗」バッジ・
// 下書きの失敗理由）は、状態取得では表示済みにしない。チャット画面に
// 居る間に失敗してもバナーが出続け、利用者が×ボタンで閉じるか、
// 次の発言を送信した時（dismissRequestFailure）だけ表示済みにする。
// 状態取得のたびに表示済みにすると、ポーリングの1回分だけ表示されて
// すぐ消えてしまうため。
// 表示済みの位置は meta の `fail_ack:<kind>:<targetId>` に、表示済みにした
// failed リクエストのIDを保持する。新しい失敗（IDが大きい）は再び表示される。

async function failAckedId(db: Db, kind: "chat" | "group", targetId: number): Promise<number> {
  const v = Number((await getMeta(db, `fail_ack:${kind}:${targetId}`)) || "0");
  return Number.isFinite(v) ? v : 0;
}

export async function ackRequestFailure(db: Db, kind: "chat" | "group", targetId: number, requestId: number) {
  const cur = await failAckedId(db, kind, targetId);
  if (requestId > cur) await setMeta(db, `fail_ack:${kind}:${targetId}`, String(requestId));
}

/**
 * 状態取得（1対1／グループ共通の後半処理）: リクエスト情報と戻し下書きを
 * 組み立てる。失敗の表示済み化はここでは行わず、×ボタン／送信時の
 * dismissRequestFailure だけが行う（下書きの本文＝入力欄へ戻す文章は
 * 表示済み後も残す）。
 */
export async function resolveInfoAndDraft(
  db: Db,
  kind: "chat" | "group",
  targetId: number,
  active: RequestRow | null,
  latest: RequestRow | null,
  unrepliedCount: number,
) {
  const acked = await failAckedId(db, kind, targetId);
  const info = await buildRequestInfo(db, kind, targetId, active, latest, unrepliedCount);
  const draftRow = await getDraft(db, kind, targetId);
  const failedUnseen = latest?.status === "failed" && latest.id > acked;
  const draft = draftRow
    ? { body: draftRow.body, fail_reason: failedUnseen ? draftRow.fail_reason : "" }
    : null;
  return { info, draft };
}

/**
 * リクエスト情報の組み立て（状態取得・一覧で共通）: 失敗の表示済み位置を
 * 読み、requestInfo へ渡す。
 */
export async function buildRequestInfo(
  db: Db,
  kind: "chat" | "group",
  targetId: number,
  active: RequestRow | null,
  latest: RequestRow | null,
  unrepliedCount: number,
) {
  return requestInfo(active, latest, unrepliedCount, await failAckedId(db, kind, targetId));
}

/** 既読化の共通処理: 最新 seq が既読位置より先なら、対象テーブルへ書き込む。 */
export async function applyMarkRead(db: Db, kind: "chat" | "group", targetId: number, lastReadSeq: number, maxSeq: number) {
  if (maxSeq <= lastReadSeq) return;
  if (kind === "chat") {
    await db.update(schema.characters).set({ lastReadSeq: maxSeq }).where(eq(schema.characters.id, targetId));
  } else {
    await db.update(schema.groups).set({ lastReadSeq: maxSeq }).where(eq(schema.groups.id, targetId));
  }
}

function requestInfo(
active: RequestRow | null,
latest: RequestRow | null,
unrepliedCount: number,
failAcked = 0,
): { status: "none" | "pending" | "processing" | "failed"; request_id: number | null; fail_reason: string; fail_detail: string; requested_at: string | null; elapsed_seconds: number; unreplied_count: number; origin: string} {
const origin = active?.origin ?? latest?.origin ?? "manual";
if (active) {
return {
// ログイン切れ保留（auth_wait）・制限待ち（rate_wait）は画面では従来
// 通り「返信待ち（pending）」として見せる（保留の区別はキュー画面の
// 「ログイン待ち」「制限待ち」表示が担う）。
status: active.status === "processing"? "processing": "pending",
request_id: active.id,
fail_reason: "",
fail_detail: "",
requested_at: active.createdAt.toISOString(),
elapsed_seconds: Math.max(0, Math.floor((Date.now() - active.createdAt.getTime()) / 1000)),
unreplied_count: unrepliedCount,
origin,
};
}
if (latest && latest.status === "failed" && latest.id > failAcked) {
return {
status: "failed",
request_id: latest.id,
fail_reason: latest.failReason,
fail_detail: latest.failDetail,
requested_at: latest.createdAt.toISOString(),
elapsed_seconds: 0,
unreplied_count: unrepliedCount,
origin,
};
}
return {
status: "none",
request_id: null,
fail_reason: "",
fail_detail: "",
requested_at: null,
elapsed_seconds: 0,
unreplied_count: unrepliedCount,
origin,
};
}

/** クリア・削除の可否: 新鮮な processing があれば不可、pending と
 * ログイン切れ保留（auth_wait）・制限待ち（rate_wait）は cancelled にする。 */
export async function guardDestructive(db: Db, kind: "chat" | "group", targetId: number) {
const rows = await db
.select()
.from(schema.replyRequests)
.where(
and(
eq(schema.replyRequests.targetKind, kind),
eq(schema.replyRequests.targetId, targetId),
inArray(schema.replyRequests.status, ["pending", "processing", "auth_wait", "rate_wait"]),
),
);
if (rows.some((r) => r.status === "processing")) {
throw new Error("返信の生成中はこの操作はできません。生成が終わるか、10分経ってタイムアウトになってからお試しください。");
}
for (const r of rows) {
await db
.update(schema.replyRequests)
.set({ status: "cancelled", finishedAt: new Date()})
.where(eq(schema.replyRequests.id, r.id));
}
}
