import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "./schema";
import { targetLabel } from "./app-log";
import { findCharacter, getMeta, getMetaMany } from "./core";
import type { Db } from "./core";
import { materializeFailedDraft } from "./requests";
import { topicPendingStartedAt, clearTopicState, topicAuthWaitKey, topicRateWaitKey, topicClaimedKey, topicAutoKey, topicScheduleIdKey } from "./topics";
import { rateLimitResumeAt } from "./rate-limit";
import { VOICE_JOB_TERMINAL_SCRUB } from "./voice";
import { setNovelFail, unfinishedWork, WORK_KIND_LABELS } from "./novel";
import { isReplyEngine, readReplyAiSettings, waitEngineOf } from "./reply-ai";


// ------------------------------------------------------- 生成待ちキュー
//
// キュー画面（listQueue / cancelQueueItem / cancelAllQueueItems）で共用する
// 一覧の組み立てとキャンセル処理。待ちの正は既存の各テーブル・meta で、
// 新規テーブルは持たない。
// - reply: reply_requests の pending / processing / auth_wait / rate_wait
// - review: reviews の pending / processing / auth_wait / rate_wait
// - regen: regenerations の pending / processing / auth_wait / rate_wait（候補 seq>=1）
// - character_create: character_create_drafts の pending / processing /
//   auth_wait / rate_wait（キャラクター自動作成。キャンセルは下書きごと削除）
// - topic: meta の topic_pending が立っている対象（保留は topic_auth_wait、
// 制限待ちは topic_rate_wait）
//
// auth_wait: 生成AI（Antigravity CLI / Claude / Codex CLI / Gemini /
// GitHub Copilot）のログイン切れ・APIキー未設定や無効（auth_error）で
// 失敗とせず保留している状態。キュー画面では「ログイン待ち」（Geminiは
// 「APIキー認証待ち」）として通常の
// 待機中・処理中と区別して表示する。再開は runSignalAll の保留再開判定
// （releaseAuthHeld*）が担い、ここでは表示と取りやめだけを行う。
// rate_wait: 生成AIの使用量上限（rate_limited）で失敗と
// せず保留している状態。キュー画面では「制限待ち」として区別し、再開
// 予定時刻（resume_at）も示す。再開は releaseRateHeld* が担う。

export type QueueItemRow = {
  kind: "reply" | "review" | "regen" | "topic" | "novel" | "voice" | "character_create";
  /** reply=リクエストID / review=レビューID / regen=再生成ID / topic=対象ID。 */
  id: number;
  /** reply・regen・topic は対象の種別（chat / group）。review は対象種別
   * （chat / group / settings）。キャンセル時は topic でのみ使う。 */
  target_kind: string;
  target_label: string;
  detail: string;
  status: "pending" | "processing" | "auth_wait" | "rate_wait";
  origin: "manual" | "auto" | "schedule";
  created_at: string;
  /** 制限待ち（rate_wait）の再開予定時刻（ISO文字列）。それ以外は ""。 */
  resume_at: string;
  /** ログイン待ち・制限待ちの理由表示用エンジン（分からない時・保留でない時は ""）。 */
  engine: string;
};

/** テーブル行の状態をキュー表示の状態へ寄せる。 */
function queueStatusOf(s: string): QueueItemRow["status"] {
  return s === "processing" ? "processing" : s === "auth_wait" ? "auth_wait" : s === "rate_wait" ? "rate_wait" : "pending";
}

/** 制限待ちの再開予定時刻（ISO文字列）。失敗の詳細と保留開始時刻から算出する。 */
function resumeAtIso(detail: string, finishedAt: Date | null, createdAt: Date): string {
  return new Date(rateLimitResumeAt(detail, (finishedAt ?? createdAt).getTime())).toISOString();
}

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
    .where(inArray(schema.replyRequests.status, ["pending", "processing", "auth_wait", "rate_wait"]))
    .orderBy(asc(schema.replyRequests.id));
  for (const r of reqs) {
    const fromSchedule = r.scheduleId != null;
    items.push({
      kind: "reply",
      id: r.id,
      target_kind: r.targetKind,
      target_label: await targetLabel(db, r.targetKind, r.targetId, "request"),
      // 推敲中（原文を預かっている）は detail の先頭に "polish:" を付け、
      // 画面側で「推敲中」と表示する（スケジュール名はその後に続く）。
      detail:
        (r.polishDraft != null ? "polish:" : "") +
        (fromSchedule ? (scheduleName.get(r.scheduleId!) ?? "") : ""),
      status: queueStatusOf(r.status),
      origin: fromSchedule ? "schedule" : r.origin === "auto" ? "auto" : "manual",
      created_at: r.createdAt.toISOString(),
      resume_at: r.status === "rate_wait" ? resumeAtIso(r.failDetail, r.finishedAt, r.createdAt) : "",
      engine: r.status === "auth_wait" || r.status === "rate_wait" ? waitEngineOf("", r.failDetail) : "",
    });
  }

  // レビュー見直し: pending / processing / auth_wait のレビュー
  // （手動・自動・再レビュー）。
  const revs = await db
    .select()
    .from(schema.reviews)
    .where(inArray(schema.reviews.status, ["pending", "processing", "auth_wait", "rate_wait"]))
    .orderBy(asc(schema.reviews.id));
  for (const r of revs) {
    const c = await findCharacter(db, r.characterId);
    const charName = c ? c.displayName : "（削除済みのキャラクター）";
    let targetLabelForReview: string;
    if (r.targetKind === "settings") {
      targetLabelForReview = charName;
    } else if (r.targetKind === "novel") {
      const nrows = await db.select().from(schema.novels).where(eq(schema.novels.id, r.targetId));
      const n = nrows[0];
      targetLabelForReview = `小説「${n ? n.title || "（タイトル未定）" : "（削除済みの作品）"}」`;
    } else {
      targetLabelForReview = await targetLabel(db, r.targetKind, r.targetId, "request");
    }
    items.push({
      kind: "review",
      id: r.id,
      target_kind: r.targetKind,
      target_label: targetLabelForReview,
      // 指示書に沿って整理（tidy）は設定全体レビューと区別できる印にする。
      detail: r.reviewKind === "tidy" ? "tidy" : r.targetKind === "settings" ? "settings" : charName,
      status: queueStatusOf(r.status),
      origin: r.reviewKind === "auto" ? "auto" : "manual",
      created_at: r.createdAt.toISOString(),
      resume_at: r.status === "rate_wait" ? resumeAtIso(r.failDetail, r.finishedAt, r.createdAt) : "",
      engine: r.status === "auth_wait" || r.status === "rate_wait" ? waitEngineOf("", r.failDetail) : "",
    });
  }

  // 再生成: pending / processing / auth_wait の候補（seq 0 は元の生成なので除く）。
  const regens = await db
    .select()
    .from(schema.regenerations)
    .where(inArray(schema.regenerations.status, ["pending", "processing", "auth_wait", "rate_wait"]))
    .orderBy(asc(schema.regenerations.id));
  for (const r of regens) {
    if (r.seqNo < 1) continue;
    items.push({
      kind: "regen",
      id: r.id,
      target_kind: r.targetKind,
      target_label: await targetLabel(db, r.targetKind, r.targetId, "request"),
      detail: String(r.seqNo),
      status: queueStatusOf(r.status),
      origin: "manual",
      created_at: r.createdAt.toISOString(),
      resume_at: r.status === "rate_wait" ? resumeAtIso(r.error, r.finishedAt, r.createdAt) : "",
      engine: r.status === "auth_wait" || r.status === "rate_wait" ? waitEngineOf(r.engine, r.error) : "",
    });
  }

  // 議題作成: meta の topic_pending が立っている対象。仲介が着手を
  // 主張済み（topic_claimed あり）なら処理中、未主張なら待機中、
  // ログイン切れ保留（topic_auth_wait あり）ならログイン待ち、
  // 使用量上限の制限待ち（topic_rate_wait あり）なら制限待ち
  // （topic_rate_wait の値は再開予定時刻そのもの）。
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
      topicRateWaitKey(kind, targetId),
      topicAutoKey(kind, targetId),
      topicScheduleIdKey(kind, targetId),
    ]);
    const authWait = Number(state.get(topicAuthWaitKey(kind, targetId)) || "0") > 0;
    const rateResumeAt = Number(state.get(topicRateWaitKey(kind, targetId)) || "0");
    const claimed = Number(state.get(topicClaimedKey(kind, targetId)) || "0") > 0;
    const scheduleId = Number(state.get(topicScheduleIdKey(kind, targetId)) || "0");
    const fromSchedule = Number.isFinite(scheduleId) && scheduleId > 0;
    items.push({
      kind: "topic",
      id: targetId,
      target_kind: kind,
      target_label: await targetLabel(db, kind, targetId, "topic"),
      detail: fromSchedule ? (scheduleName.get(scheduleId) ?? "") : "",
      status: rateResumeAt > 0 ? "rate_wait" : authWait ? "auth_wait" : claimed ? "processing" : "pending",
      origin: fromSchedule ? "schedule" : state.get(topicAutoKey(kind, targetId)) === "1" ? "auto" : "manual",
      created_at: new Date(startedAt).toISOString(),
      resume_at: rateResumeAt > 0 ? new Date(rateResumeAt).toISOString() : "",
      engine: "",
    });
  }

  // 小説の生成: novel_work_items の pending / processing / auth_wait。
  const novelWorks = await db
    .select()
    .from(schema.novelWorkItems)
    .where(inArray(schema.novelWorkItems.status, ["pending", "processing", "auth_wait", "rate_wait"]))
    .orderBy(asc(schema.novelWorkItems.id));
  const novelKindLabels: Record<string, string> = {
    plan: "構想生成",
    plan_chapter: "構想生成（章別）",
    plan_critique: "構想の批評",
    style_design: "作品の文体設計",
    continuity: "状態記録・整合性検査",
    plan_review: "構想の再生成",
    research: "リサーチ",
    pre_research: "事前リサーチ",
    material: "執筆用資料",
    scene: "シーン生成",
    summary: "要約生成",
    polish_overall: "推敲（全体チェック）",
    polish_style: "推敲（文体チェック）",
    polish_fix: "推敲（修正）",
    blurb: "紹介文の生成",
    cover: "表紙画像の生成",
  };
  for (const w of novelWorks) {
    const nrows = await db.select().from(schema.novels).where(eq(schema.novels.id, w.novelId));
    const n = nrows[0];
    // シーン生成はまとまり単位: 対象シーンの
    // 範囲が分かるよう detail へ範囲を添える。
    let detail = novelKindLabels[w.kind] ?? w.kind;
    // 構想前の事前リサーチは表示上だけ分ける（仕事の kind は research）。
    try {
      const phase = (JSON.parse(w.payloadJson || "{}") as Record<string, unknown>).phase;
      if (w.kind === "research" && phase === "pre_plan") detail = novelKindLabels.pre_research ?? "事前リサーチ";
    } catch {
      // payload が読めない場合は通常表示のまま。
    }
    // JSON形式の自動修正中（payload に json_fix がある仕事）はその旨を
    // 添える。自動再生成の仕事はその回数を添える。
    // シーン生成の detail 上書きで消えないよう、接尾辞として最後に付ける。
    let detailSuffix = "";
    try {
      const payload = JSON.parse(w.payloadJson || "{}") as Record<string, unknown>;
      if (payload.json_fix && typeof payload.json_fix === "object") detailSuffix = "（JSON修正）";
      else if (typeof payload.auto_retry === "number" && payload.auto_retry > 0) {
        detailSuffix = `（自動再生成${payload.auto_retry}回目）`;
      }
    } catch {
      // payload が読めない場合は通常表示のまま。
    }
    if (w.kind === "scene" || w.kind === "continuity") {
      let nos: number[] = [];
      try {
        const payload = JSON.parse(w.payloadJson || "{}") as Record<string, unknown>;
        if (Array.isArray(payload.scene_nos)) {
          nos = payload.scene_nos.filter((x): x is number => typeof x === "number");
        }
      } catch {
        nos = [];
      }
      if (nos.length) {
        const first = nos[0]!;
        const last = nos[nos.length - 1]!;
        detail += first === last ? `（シーン${first}）` : `（シーン${first}〜${last}）`;
      }
    }
    items.push({
      kind: "novel",
      id: w.id,
      target_kind: "novel",
      target_label: `小説「${n ? n.title || "（タイトル未定）" : "（削除済みの作品）"}」`,
      detail: `${detail}${detailSuffix}`,
      status: queueStatusOf(w.status),
      origin: "manual",
      created_at: w.createdAt.toISOString(),
      resume_at: w.status === "rate_wait" ? resumeAtIso(w.failDetail, w.finishedAt, w.createdAt) : "",
      // 理由表示用エンジン: 記録・失敗詳細の接頭辞が正で、無い旧行は
      // 作品指定・全体設定のエンジンで補う（小説一覧・詳細と同じ規則）。
      engine:
        w.status === "auth_wait" || w.status === "rate_wait"
          ? waitEngineOf(w.failEngine, w.failDetail) ||
            (n && isReplyEngine(n.engine) && n.engine !== "muse"
              ? n.engine
              : await readReplyAiSettings(db).then((s) => (s.engine === "muse" ? "" : s.engine)))
          : "",
    });
  }

  // 音声読み上げ: voice_jobs の pending / running。detail は話者名、origin は手動／自動。
  const voiceJobs = await db
    .select()
    .from(schema.voiceJobs)
    .where(inArray(schema.voiceJobs.status, ["pending", "running"]))
    .orderBy(asc(schema.voiceJobs.id));
  for (const j of voiceJobs) {
    // 小説の読み上げは作品名を出し、detail は章名。
    let voiceTargetLabel: string;
    if (j.targetType === "novel") {
      const nrows = await db.select().from(schema.novels).where(eq(schema.novels.id, j.targetId));
      const n = nrows[0];
      voiceTargetLabel = `小説「${n ? n.title || "（タイトル未定）" : "（削除済みの作品）"}」`;
    } else {
      voiceTargetLabel = await targetLabel(db, j.targetType === "dm" ? "chat" : "group", j.targetId, "request");
    }
    items.push({
      kind: "voice",
      id: j.id,
      target_kind: j.targetType === "dm" ? "chat" : j.targetType === "novel" ? "novel" : "group",
      target_label: voiceTargetLabel,
      detail: j.speakerLabel,
      status: j.status === "running" ? "processing" : "pending",
      origin: j.priority === "auto" ? "auto" : "manual",
      created_at: j.createdAt.toISOString(),
      resume_at: "",
      engine: "",
    });
  }

  // キャラクター自動作成: pending / processing / auth_wait / rate_wait の下書き。
  const createDrafts = await db
    .select()
    .from(schema.characterCreateDrafts)
    .where(
      inArray(schema.characterCreateDrafts.status, ["pending", "processing", "auth_wait", "rate_wait"]),
    )
    .orderBy(asc(schema.characterCreateDrafts.id));
  for (const d of createDrafts) {
    items.push({
      kind: "character_create",
      id: d.id,
      target_kind: "character_create",
      target_label: d.name,
      detail: [d.targetCharacterId != null ? "一から作り直す" : "", d.phase === "review" ? "設定見直し" : d.feedback ? "再レビュー" : ""].filter(Boolean).join("・"),
      status: queueStatusOf(d.status),
      origin: "manual",
      created_at: d.createdAt.toISOString(),
      resume_at: d.status === "rate_wait" ? resumeAtIso(d.failDetail, d.finishedAt, d.createdAt) : "",
      engine: d.status === "auth_wait" || d.status === "rate_wait" ? waitEngineOf("", d.failDetail) : "",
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
 *   materializeFailedDraft が発生源で判定する）。
 * - review / regen: その仕事を取りやめるだけ（状態を cancelled にする）
 *   で、会話データには影響させない。処理中のものを取りやめた場合も、
 *   書き戻しは processing の時だけ受理されるため結果は反映されない。
 * - topic: 議題の状態（準備中・主張・保留）をすべて消す。処理中だった
 *   場合も、postTopic が準備中の残っていない対象への投稿を拒むため、
 *   後から投稿されることはない。
 */
export async function cancelQueueItem(
  db: Db,
  ref: { kind: "reply" | "review" | "regen" | "topic" | "novel" | "voice" | "character_create"; id: number; target_kind: string },
): Promise<boolean> {
  if (ref.kind === "character_create") {
    // 自動作成のキャンセルは下書きごと削除する（入力・画像も残さない。
    // 失敗時だけ入力を残す扱いと分ける）。
    const res = await db
      .delete(schema.characterCreateDrafts)
      .where(
        and(
          eq(schema.characterCreateDrafts.id, ref.id),
          inArray(schema.characterCreateDrafts.status, ["pending", "processing", "auth_wait", "rate_wait"]),
        ),
      )
      .returning({ id: schema.characterCreateDrafts.id });
    return res.length > 0;
  }
  if (ref.kind === "voice") {
    const res = await db
      .update(schema.voiceJobs)
      .set({ ...VOICE_JOB_TERMINAL_SCRUB, status: "cancelled", finishedAt: new Date() })
      .where(
        and(
          eq(schema.voiceJobs.id, ref.id),
          inArray(schema.voiceJobs.status, ["pending", "running"]),
        ),
      )
      .returning({ id: schema.voiceJobs.id });
    return res.length > 0;
  }
  if (ref.kind === "novel") {
    const rows = await db.select().from(schema.novelWorkItems).where(eq(schema.novelWorkItems.id, ref.id));
    const work = rows[0];
    if (!work) return false;
    const res = await db
      .update(schema.novelWorkItems)
      .set({ status: "cancelled", finishedAt: new Date() })
      .where(
        and(
          eq(schema.novelWorkItems.id, ref.id),
          inArray(schema.novelWorkItems.status, ["pending", "processing", "auth_wait", "rate_wait"]),
        ),
      )
      .returning({ id: schema.novelWorkItems.id });
    if (!res.length) return false;
    // キャンセルした工程から再開できるよう、他に未完了の仕事が無ければ
    // 作品を再試行待ち（fail_reason=cancelled）にし、作品ページの
    // 「再試行する」ボタンで同じ工程を再開できるようにする。
    if (!(await unfinishedWork(db, work.novelId))) {
      await setNovelFail(
        db,
        work.novelId,
        work.kind,
        WORK_KIND_LABELS[work.kind] ?? work.kind,
        "cancelled",
        "生成をキャンセルしました。再試行すると、この工程から再開します。",
        false,
      );
    }
    return true;
  }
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
          inArray(schema.replyRequests.status, ["pending", "processing", "auth_wait", "rate_wait"]),
        ),
      )
      .returning({ id: schema.replyRequests.id });
    if (!res.length) return false;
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
          inArray(schema.reviews.status, ["pending", "processing", "auth_wait", "rate_wait"]),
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
          inArray(schema.regenerations.status, ["pending", "processing", "auth_wait", "rate_wait"]),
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
  const rateWait = Number((await getMeta(db, topicRateWaitKey(kind, ref.id))) || "0") > 0;
  if (startedAt <= 0 && !authWait && !rateWait) return false;
  await clearTopicState(db, kind, ref.id);
  return true;
}
