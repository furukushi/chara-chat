import type { Ctx } from "@hatch/space-sdk";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "./schema";
import { appendGenerationLog, addAppLog } from "./app-log";
import { deletePendingAutoReviews } from "./auto-review";
import { TEN_MIN_MS, PENDING_STALE_MS, PENDING_MAX_KICKS, findCharacter, invalidateGenerationQueries } from "./core";
import type { Db, RequestRow, ReviewRow } from "./core";
import { kickMediator } from "./mediator";
import { engineLabel } from "./reply-ai";
import { rateLimitResumeAt, formatResumeAt } from "./rate-limit";
import { materializeFailedDraft, closeOutAutoRequest } from "./requests";


// ---------------------------------------------------------------- helpers

/** 開始から10分を超えた processing を failed(timeout) に確定し、戻し下書きを作る（設計書7章）。 */
export async function sweepTimeouts(db: Db) {
  const cutoff = Date.now() - TEN_MIN_MS;
  const stale = await db
    .select()
    .from(schema.replyRequests)
    .where(
      and(
        eq(schema.replyRequests.status, "processing"),
        sql`${schema.replyRequests.startedAt} IS NOT NULL AND ${schema.replyRequests.startedAt} < ${cutoff}`,
      ),
    );
  for (const req of stale) {
    // 推敲中（polish_draft あり）のタイムアウトは推敲自体の失敗として扱い、
    // 生成全体は失敗させない（2026-12-20）。原文を預かったまま pending へ
    // 戻して polish_skipped を立て、次の getWorkItems で原文のまま
    // 完了させる（保存・通知・音声自動生成はその確定時に行われる）。
    if (req.polishDraft != null) {
      await db
        .update(schema.replyRequests)
        .set({
          status: "pending",
          startedAt: null,
          kickCount: 0,
          lastKickAt: null,
          polishSkipped: 1,
          polishSkipReason: "推敲が10分以内に終わらなかったため、原文のまま保存しました。",
        })
        .where(and(eq(schema.replyRequests.id, req.id), eq(schema.replyRequests.status, "processing")));
      // 全体ログへの記録は、原文確定時（getWorkItems の polish_skipped
      // 確定）が推敲ログとして1件だけ残す。ここで先に書くと二重になる。
      continue;
    }
    await failRequestRow(
      db,
      req,
      "timeout",
      "生成開始（processing）から10分を超えても完了しなかったため、タイムアウトとして失敗に確定しました。",
      {
        fromStatuses: ["processing"],
        logText: "理由: timeout（10分以内に生成が終わりませんでした）",
        closeOut: true,
      },
    );
  }
}

/**
 * pending 放置の見張り。
 * processing のタイムアウト（sweepTimeouts）と違い、こちらは「仲介に一度も
 * 拾われず pending のまま止まった」リクエスト／レビューが対象。従来はこの
 * 状態に救済経路が無く、合図（signalAll）が流れても仲介が起動しない／起動
 * しても取りこぼすと無期限に「返信待ち」のまま固まっていた。
 * runSignalAll（2分間隔の定期実行と発言直後の共通経路）から呼ばれる。
 * - 作成から3分以上 pending で、前回の叩き直し（または作成）から3分以上
 *   経っていれば、kick_count を数えて仲介を強制キックし直す（通常キックの
 *   30秒スロットルを迂回し、dedupeKey も専用のものにして、既存の仲介
 *   タスクの重複排除に潰されないようにする）。最大 PENDING_MAX_KICKS 回。
 * - 叩き直しを使い切っても始まらなければ failed(pending_timeout) に確定し、
 *   リクエストは戻し下書きを作る（レビューはそのまま失敗として記録）。
 */
export async function sweepStalePending(ctx: Ctx, db: Db) {
  const now = Date.now();
  const staleCutoff = now - PENDING_STALE_MS;
  let kickHint = 0;
  let kickKey = "";

  const staleReqs = await db
    .select()
    .from(schema.replyRequests)
    .where(
      and(
        eq(schema.replyRequests.status, "pending"),
        sql`${schema.replyRequests.createdAt} < ${staleCutoff}`,
      ),
    )
    .orderBy(asc(schema.replyRequests.id));
  for (const req of staleReqs) {
    const base = Math.max(req.lastKickAt?.getTime() ?? 0, req.createdAt.getTime());
    if (now - base < PENDING_STALE_MS) continue;
    if (req.kickCount < PENDING_MAX_KICKS) {
      const res = await db
        .update(schema.replyRequests)
        .set({ kickCount: req.kickCount + 1, lastKickAt: new Date(now) })
        .where(and(eq(schema.replyRequests.id, req.id), eq(schema.replyRequests.status, "pending")))
        .returning({ id: schema.replyRequests.id });
      if (res.length && !kickHint) {
        kickHint = req.id;
        kickKey = `chara-mediator-watchdog-req-${req.id}-${req.kickCount + 1}`;
      }
    } else if (req.polishDraft != null) {
      // 推敲待ちのまま拾われない場合も生成全体は失敗させない（2026-12-20）。
      // polish_skipped を立てて仲介を叩き直し、次の getWorkItems で
      // 原文のまま完了させる。叩き直しの回数は数え直す。
      const res = await db
        .update(schema.replyRequests)
        .set({
          kickCount: 0,
          lastKickAt: new Date(now),
          polishSkipped: 1,
          polishSkipReason: "推敲が開始されなかったため、原文のまま保存しました。",
        })
        .where(and(eq(schema.replyRequests.id, req.id), eq(schema.replyRequests.status, "pending")))
        .returning({ id: schema.replyRequests.id });
      if (res.length && !kickHint) {
        kickHint = req.id;
        kickKey = `chara-mediator-watchdog-req-${req.id}-polish-skip`;
      }
    } else {
      const ageMin = Math.max(1, Math.round((now - req.createdAt.getTime()) / 60000));
      await failRequestRow(
        db,
        req,
        "pending_timeout",
        `返信リクエストが pending（待ち）のまま${ageMin}分間開始されませんでした。仲介の叩き直しを${req.kickCount}回試みても生成が始まらなかったため、失敗として確定しました。`,
        { fromStatuses: ["pending"] },
      );
    }
  }

  const staleRevs = await db
    .select()
    .from(schema.reviews)
    .where(
      and(
        eq(schema.reviews.status, "pending"),
        sql`${schema.reviews.createdAt} < ${staleCutoff}`,
      ),
    )
    .orderBy(asc(schema.reviews.id));
  // 同じキャラに処理中・承認待ちのレビューがある間は、その決定まで
  // 次の見直しを意図的に待たせている（getReviewWorkItems が返さない。
  // 2026-12-16）。待たされている pending を見張りで失敗確定させない。
  const blockedRows = await db
    .select({ characterId: schema.reviews.characterId })
    .from(schema.reviews)
    .where(inArray(schema.reviews.status, ["processing", "awaiting_approval"]));
  const blockedChars = new Set(blockedRows.map((r) => r.characterId));
  for (const rev of staleRevs) {
    if (blockedChars.has(rev.characterId)) continue;
    const base = Math.max(rev.lastKickAt?.getTime() ?? 0, rev.createdAt.getTime());
    if (now - base < PENDING_STALE_MS) continue;
    if (rev.kickCount < PENDING_MAX_KICKS) {
      const res = await db
        .update(schema.reviews)
        .set({ kickCount: rev.kickCount + 1, lastKickAt: new Date(now) })
        .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "pending")))
        .returning({ id: schema.reviews.id });
      if (res.length && !kickKey) {
        kickKey = `chara-mediator-watchdog-rev-${rev.id}-${rev.kickCount + 1}`;
      }
    } else {
      const ageMin = Math.max(1, Math.round((now - rev.createdAt.getTime()) / 60000));
      await failReviewRow(
        db,
        rev,
        "pending_timeout",
        `レビューが pending（処理待ち）のまま${ageMin}分間開始されませんでした。仲介の叩き直しを${rev.kickCount}回試みても見直しが始まらなかったため、失敗として確定しました。`,
        { fromStatuses: ["pending"] },
      );
    }
  }

  if (kickKey) {
    invalidateGenerationQueries(ctx, undefined, [["pendingReviewApprovals"], ["reviewHistory"]]);
    await kickMediator(ctx, db, kickHint, { force: true, dedupeKey: kickKey });
  }
}

// ------------------------------------------------------- 失敗確定の共通処理
//
// 「対象行を failed に更新（状態条件つき）→失敗下書きの実体化→生成ログへ
// 失敗を追記→自動リクエストの後始末」という手順骨格は、タイムアウトの
// 見張り・仲介からの失敗報告・生成結果の検証失敗で共通のため、差分
// （理由・詳細・ログ文面・後始末の有無）だけを引数で受ける形に寄せる。

/**
 * 返信リクエストを failed に確定させる共通処理。状態条件（fromStatuses）に
 * 合わなければ何もせず false を返す。logText を渡した場合だけ生成ログへ
 * 失敗を追記し、closeOut が true の時だけ自動リクエストの後始末を行う。
 */
export async function failRequestRow(
  db: Db,
  req: RequestRow,
  reason: string,
  detail: string,
  opts: { fromStatuses?: ("pending" | "processing")[]; logText?: string; closeOut?: boolean } = {},
): Promise<boolean> {
  const where = opts.fromStatuses?.length
    ? and(eq(schema.replyRequests.id, req.id), inArray(schema.replyRequests.status, opts.fromStatuses))
    : eq(schema.replyRequests.id, req.id);
  const res = await db
    .update(schema.replyRequests)
    .set({ status: "failed", failReason: reason, failDetail: detail, finishedAt: new Date() })
    .where(where)
    .returning({ id: schema.replyRequests.id });
  if (!res.length) return false;
  // 失敗したリクエストに紐付く未実行の自動レビューは取り除く（材料の発言は
  // 下書きへ戻され、再送時は新しいリクエストで登録し直される）。
  await deletePendingAutoReviews(db, req.id);
  await materializeFailedDraft(db, req, reason);
  if (opts.logText !== undefined) await appendGenerationLog(db, req, "失敗", opts.logText);
  if (opts.closeOut) await closeOutAutoRequest(db, req, false, reason);
  return true;
}

/** レビューの失敗を全体ログへ記録する（見出し・本文の組み立ては失敗経路で共通）。 */
async function addReviewFailLog(db: Db, rev: ReviewRow, resultLine: string) {
  const c = await findCharacter(db, rev.characterId);
  await addAppLog(
    db,
    "review",
    `レビュー結果: ${c?.displayName ?? "（削除済みのキャラクター）"}（失敗）`,
    `指摘: ${rev.feedback}\n${resultLine}`,
    // 結果ログはレビューIDへ紐付ける（completeReview 側の結果ログと同じ）。
    "review",
    rev.id,
  );
}

/**
 * レビューを failed に確定させる共通処理。状態条件に合わなければ何もせず
 * false を返す。logResult を渡した場合だけ全体ログへ失敗を記録する。
 */
export async function failReviewRow(
  db: Db,
  rev: ReviewRow,
  reason: string,
  detail: string,
  opts: { fromStatuses?: ("pending" | "processing")[]; logResult?: string } = {},
): Promise<boolean> {
  const where = opts.fromStatuses?.length
    ? and(eq(schema.reviews.id, rev.id), inArray(schema.reviews.status, opts.fromStatuses))
    : eq(schema.reviews.id, rev.id);
  const res = await db
    .update(schema.reviews)
    .set({ status: "failed", failReason: reason, failDetail: detail, finishedAt: new Date() })
    .where(where)
    .returning({ id: schema.reviews.id });
  if (!res.length) return false;
  if (opts.logResult !== undefined) await addReviewFailLog(db, rev, opts.logResult);
  return true;
}

// ------------------------------------------------------- ログイン切れ保留（auth_wait、2026-12-02）
//
// 生成AI（Claude / GitHub Copilot / Codex CLI / Gemini）のログイン切れ（auth_error）で失敗した仕事は、失敗として確定
// させず状態 auth_wait でキューに残し、再ログインを待つ。保留中は各見張り
// （processing タイムアウト・pending 放置・議題）の対象外になり、仕事は
// 消費されない。保留の開始時刻は finished_at へ記録する（記録用で、再開の
// 判定には使わない）。再開は runSignalAll の releaseAuthHeldRequestsAndReviews
// が担い、保留中の仕事は経過時間によらず即座に pending へ戻す。戻した
// 仕事は通常の走査が拾って仲介が再試行し、再ログイン済みならそのまま
// 完了する（仲介は起動のたびに認証コピーを更新するため、再ログインは
// 再試行の成功で検知される）。まだ切れていれば仲介の fail 系が再び保留
// へ戻す。ログイン切れの通知は従来通り fail 系の呼び出し側が
// notifyAuthFailure で行う（30分に1回まで）。
//
// 2026-12-04 修正（スケジュール由来の保留が戻らない事象）: 当初、再開は
// 「保留から5分経過した仕事だけ」としていた。しかし再試行のたびに
// holdRequestForAuth が finished_at を上書きするため、再ログインの直前
// 直後に走った再試行が（認証コピーの更新前などで）失敗して保留し直すと、
// そこから新たな5分待ちが始まり、再ログイン後に signalAll を実行しても
// created=0 のまま auth_wait が解けなかった（実例: スケジュール由来の
// リクエスト #371 が再ログインと同時刻の 09:19:20 JST に保留し直され、
// 合図2回でも戻らなかった。手動由来の仕事は最終保留が5分より古かった
// ため即座に戻り、由来で漏れているように見えた）。サーバ側では再ログイン
// 自体を検知できないため、再開の時間条件を廃し、signalAll のたびに由来を
// 問わず即座へ pending へ戻す。ログイン切れが続いている間の再試行間隔は
// 仲介キックのスロットル（30秒）と重複排除、見張りの間隔が実質の間隔に
// なる。

/**
 * 返信リクエストをログイン切れ保留（auth_wait）にする。失敗確定と違い、
 * 対象の利用者発言は取り除かず、下書きも作らない（生成待ちのまま残る）。
 * 状態条件（pending / processing）に合わなければ何もせず false を返す。
 */
export async function holdRequestForAuth(db: Db, req: RequestRow, detail: string, engine?: string): Promise<boolean> {
  const res = await db
    .update(schema.replyRequests)
    .set({
      status: "auth_wait",
      failReason: "auth_error",
      failDetail: detail,
      startedAt: null,
      kickCount: 0,
      lastKickAt: null,
      finishedAt: new Date(),
    })
    .where(and(eq(schema.replyRequests.id, req.id), inArray(schema.replyRequests.status, ["pending", "processing"])))
    .returning({ id: schema.replyRequests.id });
  if (!res.length) return false;
  await appendGenerationLog(
    db,
    req,
    "保留",
    `理由: auth_error（${engineLabel(engine ?? "claude")}のログイン切れ）。失敗として確定せず保留し、再ログイン後に自動で再開します。`,
  );
  return true;
}

/** レビューをログイン切れ保留（auth_wait）にする。設定は変更しない。 */
export async function holdReviewForAuth(db: Db, rev: ReviewRow, detail: string, engine?: string): Promise<boolean> {
  const res = await db
    .update(schema.reviews)
    .set({
      status: "auth_wait",
      failReason: "auth_error",
      failDetail: detail,
      startedAt: null,
      kickCount: 0,
      lastKickAt: null,
      finishedAt: new Date(),
    })
    .where(and(eq(schema.reviews.id, rev.id), inArray(schema.reviews.status, ["pending", "processing"])))
    .returning({ id: schema.reviews.id });
  if (!res.length) return false;
  const c = await findCharacter(db, rev.characterId);
  await addAppLog(
    db,
    "review",
    `レビュー結果: ${c?.displayName ?? "（削除済みのキャラクター）"}（ログイン待ち）`,
    `指摘: ${rev.feedback}\n結果: ${engineLabel(engine ?? "claude")}のログイン切れ（auth_error）のため、失敗として確定せず保留しました。再ログイン後に自動で再開します。設定は変更されていません。`,
    "review",
    rev.id,
  );
  return true;
}

/**
 * 保留（auth_wait）中の返信リクエスト／レビューを、由来（manual / auto
 * ＝スケジュール由来を含む）や保留からの経過時間によらず全て pending へ
 * 戻し、再試行できるようにする。runSignalAll の見張りの後に呼び、戻した
 * 件数を返す。戻した仕事はこの後の通常の走査・仲介起動で処理される。
 * 時間条件を置かない理由は auth_wait 節の 2026-12-04 修正コメント参照。
 */
export async function releaseAuthHeldRequestsAndReviews(db: Db): Promise<number> {
  let released = 0;
  const heldReqs = await db
    .select()
    .from(schema.replyRequests)
    .where(eq(schema.replyRequests.status, "auth_wait"));
  for (const req of heldReqs) {
    const res = await db
      .update(schema.replyRequests)
      .set({ status: "pending", startedAt: null, finishedAt: null, kickCount: 0, lastKickAt: null })
      .where(and(eq(schema.replyRequests.id, req.id), eq(schema.replyRequests.status, "auth_wait")))
      .returning({ id: schema.replyRequests.id });
    released += res.length;
  }
  const heldRevs = await db
    .select()
    .from(schema.reviews)
    .where(eq(schema.reviews.status, "auth_wait"));
  for (const rev of heldRevs) {
    const res = await db
      .update(schema.reviews)
      .set({ status: "pending", startedAt: null, finishedAt: null, kickCount: 0, lastKickAt: null })
      .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "auth_wait")))
      .returning({ id: schema.reviews.id });
    released += res.length;
  }
  return released;
}

// ------------------------------------------------------- 使用量上限の制限待ち（rate_wait、2026-12-08）
//
// 生成AIの使用量上限（rate_limited。Copilot のAIクレジット枯渇・Codex の使用量上限を含む）で失敗した仕事は、auth_error と同様に
// 失敗として確定させず、状態 rate_wait（制限待ち）でキューに残す。保留中は
// 各見張りの対象外で、仕事は消費されず、自動再試行の回数にも数えない。
// 再開予定時刻は失敗の詳細に含まれるリセット時刻から求め（解釈できなけ
// れば保留から60分後。rate-limit.ts）、runSignalAll の
// releaseRateHeldRequestsAndReviews が、予定を過ぎた制限待ちだけを
// pending へ戻す。戻した仕事が再び rate_limited になれば、fail 系が再び
// 制限待ちへ戻す（回数上限なし）。保留の開始時刻は auth_wait と同じく
// finished_at へ記録し、再開予定時刻の算出（詳細の解釈とフォールバック）
// に使う。

/**
 * 返信リクエストを使用量上限の制限待ち（rate_wait）にする。失敗確定と
 * 違い、対象の利用者発言は取り除かず、下書きも作らない（生成待ちのまま
 * 残る）。状態条件（pending / processing）に合わなければ何もせず false
 * を返す。
 */
export async function holdRequestForRateLimit(db: Db, req: RequestRow, detail: string, engine?: string): Promise<boolean> {
  const now = Date.now();
  const resumeAt = rateLimitResumeAt(detail, now);
  const res = await db
    .update(schema.replyRequests)
    .set({
      status: "rate_wait",
      failReason: "rate_limited",
      failDetail: detail,
      startedAt: null,
      kickCount: 0,
      lastKickAt: null,
      finishedAt: new Date(now),
    })
    .where(and(eq(schema.replyRequests.id, req.id), inArray(schema.replyRequests.status, ["pending", "processing"])))
    .returning({ id: schema.replyRequests.id });
  if (!res.length) return false;
  await appendGenerationLog(
    db,
    req,
    "制限待ち",
    `理由: rate_limited（${engineLabel(engine ?? "claude")}の使用量上限）。失敗として確定せず制限待ちにし、${formatResumeAt(resumeAt)}（日本時間）に自動で再開します。${detail ? `\n詳細: ${detail}` : ""}`,
  );
  return true;
}

/** レビューを使用量上限の制限待ち（rate_wait）にする。設定は変更しない。 */
export async function holdReviewForRateLimit(db: Db, rev: ReviewRow, detail: string, engine?: string): Promise<boolean> {
  const now = Date.now();
  const resumeAt = rateLimitResumeAt(detail, now);
  const res = await db
    .update(schema.reviews)
    .set({
      status: "rate_wait",
      failReason: "rate_limited",
      failDetail: detail,
      startedAt: null,
      kickCount: 0,
      lastKickAt: null,
      finishedAt: new Date(now),
    })
    .where(and(eq(schema.reviews.id, rev.id), inArray(schema.reviews.status, ["pending", "processing"])))
    .returning({ id: schema.reviews.id });
  if (!res.length) return false;
  const c = await findCharacter(db, rev.characterId);
  await addAppLog(
    db,
    "review",
    `レビュー結果: ${c?.displayName ?? "（削除済みのキャラクター）"}（制限待ち）`,
    `指摘: ${rev.feedback}\n結果: ${engineLabel(engine ?? "claude")}の使用量上限（rate_limited）のため、失敗として確定せず制限待ちにしました。${formatResumeAt(resumeAt)}（日本時間）に自動で再開します。設定は変更されていません。`,
    "review",
    rev.id,
  );
  return true;
}

/**
 * 制限待ち（rate_wait）中の返信リクエスト／レビューのうち、再開予定時刻
 * （失敗の詳細のリセット時刻。解釈できなければ保留から60分後）を過ぎた
 * ものを pending へ戻す。runSignalAll の見張りの後に呼び、戻した件数を
 * 返す。予定前のものはそのまま残し、次の合図で改めて判定する。
 */
export async function releaseRateHeldRequestsAndReviews(db: Db): Promise<number> {
  const now = Date.now();
  let released = 0;
  const heldReqs = await db
    .select()
    .from(schema.replyRequests)
    .where(eq(schema.replyRequests.status, "rate_wait"));
  for (const req of heldReqs) {
    const heldAt = (req.finishedAt ?? req.createdAt).getTime();
    if (now < rateLimitResumeAt(req.failDetail, heldAt)) continue;
    const res = await db
      .update(schema.replyRequests)
      .set({ status: "pending", startedAt: null, finishedAt: null, kickCount: 0, lastKickAt: null })
      .where(and(eq(schema.replyRequests.id, req.id), eq(schema.replyRequests.status, "rate_wait")))
      .returning({ id: schema.replyRequests.id });
    released += res.length;
  }
  const heldRevs = await db
    .select()
    .from(schema.reviews)
    .where(eq(schema.reviews.status, "rate_wait"));
  for (const rev of heldRevs) {
    const heldAt = (rev.finishedAt ?? rev.createdAt).getTime();
    if (now < rateLimitResumeAt(rev.failDetail, heldAt)) continue;
    const res = await db
      .update(schema.reviews)
      .set({ status: "pending", startedAt: null, finishedAt: null, kickCount: 0, lastKickAt: null })
      .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "rate_wait")))
      .returning({ id: schema.reviews.id });
    released += res.length;
  }
  return released;
}

/**
 * レビューを「変更なし」に確定させる共通処理（processing の間だけ）。
 * 全体ログへの記録は呼び出し側の判断（取り消しに伴う変更なしでは記録しない）。
 */
export async function markReviewNoChange(db: Db, rev: ReviewRow, intent: string): Promise<boolean> {
  const res = await db
    .update(schema.reviews)
    .set({ status: "no_change", intent, finishedAt: new Date() })
    .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "processing")))
    .returning({ id: schema.reviews.id });
  return res.length > 0;
}
