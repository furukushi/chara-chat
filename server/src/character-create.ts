import type { Ctx } from "@hatch/space-sdk";
import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import * as schema from "./schema";
import { addAppLog } from "./app-log";
import { PENDING_MAX_KICKS, PENDING_STALE_MS, TEN_MIN_MS } from "./core";
import type { Db } from "./core";
import { kickMediator } from "./mediator";
import { formatResumeAt, rateLimitResumeAt, isGeminiQuotaExhausted, geminiQuotaExhaustedDetail, QUOTA_EXHAUSTED_REASON } from "./rate-limit";
import { elapsedContext, formatFailureLog, redactFailureDetail } from "./failure-detail";
import { notifyErrorStopped } from "./notify";

// ------------------------------------------------------- キャラクター自動作成
//
// 「自動で作成する」の下書き（character_create_drafts）の状態遷移と
// 見張り。工程は生成（phase=create、常に仲介自身）と生成後の設定
// 見直し（phase=review、全体設定のAI）の2段で、見直しが終わって
// 初めて確認待ちになる。状態の枠組み（待ち／生成中／ログイン待ち／
// 制限待ち／失敗／確認待ち）と見張り（processing 10分タイムアウト、
// pending 放置の叩き直し）はレビューと同じ形にする。形式修正後も
// 直らない・タイムアウト・通常の生成エラー等の失敗は、確定させる前に
// 同じ工程を1度だけ自動で再試行する（ログイン切れ・使用量上限の
// 保留は回数に数えない）。生成の失敗時は入力（名前・説明・画像）と
// 前回の生成結果が下書きに残り、再実行・入力を直して再投入・破棄が
// できる。見直しの失敗では、生成直後の設定のまま確認待ちにして
// 理由を残し、確認画面から見直しだけ再実行できる（推敲の失敗時に
// 原文で完了するのと同じ考え方）。

export type CharacterCreateDraftRow = typeof schema.characterCreateDrafts.$inferSelect;

export type CharacterCreateHistoryEntry = {
  /** 初回は説明、再レビューは修正指示。 */
  feedback: string;
  intent: string;
  /** done = 生成完了（確認待ち／承認済み）、failed = 生成失敗。 */
  status: string;
  created_at: string;
};

export function parseCreateHistory(raw: string): CharacterCreateHistoryEntry[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((e): e is Record<string, unknown> => !!e && typeof e === "object")
      .map((e) => ({
        feedback: typeof e.feedback === "string" ? e.feedback : "",
        intent: typeof e.intent === "string" ? e.intent : "",
        status: typeof e.status === "string" ? e.status : "",
        created_at: typeof e.created_at === "string" ? e.created_at : "",
      }));
  } catch {
    return [];
  }
}

/** 履歴へ1件追記する（生成完了・失敗のたびに呼ぶ）。 */
export async function appendCreateHistory(
  db: Db,
  draft: CharacterCreateDraftRow,
  entry: Omit<CharacterCreateHistoryEntry, "created_at">,
) {
  const history = parseCreateHistory(draft.historyJson);
  history.push({ ...entry, created_at: new Date().toISOString() });
  await db
    .update(schema.characterCreateDrafts)
    .set({ historyJson: JSON.stringify(history) })
    .where(eq(schema.characterCreateDrafts.id, draft.id));
}

/** 自動作成失敗の切り分け文脈（全体ログ用）。 */
function createFailureContext(draft: CharacterCreateDraftRow): string[] {
  return [
    `対象: draft_id=${draft.id}（工程: ${draft.phase}、失敗前の状態: ${draft.status}）`,
    elapsedContext("投入時刻", draft.createdAt),
    elapsedContext("開始時刻", draft.startedAt),
    `仲介の叩き直し回数: ${draft.kickCount}`,
  ];
}

/** 下書きの失敗を全体ログへ記録する。 */
async function addCreateFailLog(db: Db, draft: CharacterCreateDraftRow, resultLine: string) {
  await addAppLog(
    db,
    "settings",
    `キャラクター自動作成: ${draft.name}（失敗）`,
    `説明: ${draft.description}\n${resultLine}`,
    "character_create_draft",
    draft.id,
  );
}

/** 現在の工程での自動再試行の上限（工程ごとに1度だけ）。 */
export const CHARACTER_CREATE_AUTO_RETRY_MAX = 1;

/**
 * 生記録（prompt_text）から生成後の見直し以降の節を取り除く。
 * 見直しをやり直す時に使う: getCharacterCreateWorkItems は見直しの節が
 * 無い時だけ今回の見直しプロンプトを追記するため、古い節を残すと
 * 手編集後の設定など新しい材料が記録に残らない。
 */
export function stripCharacterCreateReviewPrompt(promptText: string): string {
  const marker = "\n\n--- 生成後の設定見直し ---";
  const idx = promptText.indexOf(marker);
  return idx >= 0 ? promptText.slice(0, idx) : promptText;
}

/**
 * 失敗を確定させる前に、同じ工程を1度だけ自動で再試行する。
 * 形式修正後も形式違反だった場合・タイムアウト・通常の生成エラー等、
 * ログイン切れ（auth_error）・使用量上限（rate_limited）の保留と、
 * Gemini のクレジット不足・クォータ枯渇（quota_exhausted。再試行せず
 * エラーとして止める）を除く全ての失敗が対象で、再試行は形式修正の
 * 続きではなく工程そのものの
 * やり直し（形式違反が再び出れば形式修正も改めて1回入る）。
 * 上限に達している・状態条件に合わない場合は何もせず false を返す。
 */
export async function retryCharacterCreateDraftOnce(
  ctx: Ctx,
  db: Db,
  draft: CharacterCreateDraftRow,
  reason: string,
  detail: string,
  opts: { fromStatuses?: ("pending" | "processing" | "rate_wait")[]; engine?: string } = {},
): Promise<boolean> {
  if (reason === "auth_error" || reason === "rate_limited" || reason === QUOTA_EXHAUSTED_REASON) return false;
  const safeDetail = redactFailureDetail(detail.trim());
  const res = await db
    .update(schema.characterCreateDrafts)
    .set({
      attemptId: crypto.randomUUID(),
      status: "pending",
      // 見直しの再試行では古い見直しプロンプトの節を落として、
      // 今回の材料で記録し直させる（生成工程は取得時に上書きされる）。
      promptText:
        draft.phase === "review"
          ? stripCharacterCreateReviewPrompt(draft.promptText)
          : draft.promptText,
      jsonFixJson: "",
      autoRetryCount: draft.autoRetryCount + 1,
      // 失敗理由を次回の生成へ伝える（同じ条件で黙って繰り返さない）。
      // getCharacterCreateWorkItems がプロンプト末尾へ添える。
      retryNote: `前回の${draft.phase === "review" ? "見直し" : "生成"}は失敗しました（理由: ${reason}${safeDetail ? `、詳細: ${safeDetail}` : ""}）。同じ失敗を繰り返さないこと。特に文字化け（�）や途中で切れた文章を出力に含めないこと。`,
      failReason: "",
      failDetail: "",
      kickCount: 0,
      lastKickAt: new Date(),
      startedAt: null,
      finishedAt: null,
    })
    .where(
      and(
        eq(schema.characterCreateDrafts.id, draft.id),
        eq(schema.characterCreateDrafts.attemptId, draft.attemptId),
        eq(schema.characterCreateDrafts.phase, draft.phase),
        inArray(schema.characterCreateDrafts.status, opts.fromStatuses ?? ["pending", "processing"]),
        lt(schema.characterCreateDrafts.autoRetryCount, CHARACTER_CREATE_AUTO_RETRY_MAX),
      ),
    )
    .returning({ id: schema.characterCreateDrafts.id });
  if (!res.length) return false;
  const isReview = draft.phase === "review";
  await addAppLog(
    db,
    "settings",
    `キャラクター自動作成: ${draft.name}（${isReview ? "見直し" : "生成"}失敗・自動再試行）`,
    `説明: ${draft.description}\n${formatFailureLog({
      reason,
      engine: opts.engine ?? (isReview ? undefined : "muse"),
      detail: safeDetail,
      context: createFailureContext(draft),
      note: `結果: ${isReview ? "生成後の設定見直し" : "生成"}に失敗しましたが、失敗として確定せず、同じ工程を1度だけ自動で再試行します。`,
    })}`,
    "character_create_draft",
    draft.id,
  );
  await kickMediator(ctx, db, 0, {
    force: true,
    dedupeKey: `chara-mediator-autoretry-create-${draft.id}-${draft.phase}-${Date.now()}`,
  });
  return true;
}

/**
 * 下書きを failed に確定させる。入力と前回の生成結果は残す。
 * 状態条件に合わなければ何もせず false を返す。
 */
export async function failCharacterCreateDraft(
  db: Db,
  draft: CharacterCreateDraftRow,
  reason: string,
  detail: string,
  opts: { fromStatuses?: ("pending" | "processing" | "rate_wait")[]; engine?: string; note?: string } = {},
): Promise<boolean> {
  const safeDetail = redactFailureDetail(detail.trim());
  const where = opts.fromStatuses?.length
    ? and(
        eq(schema.characterCreateDrafts.id, draft.id),
        eq(schema.characterCreateDrafts.attemptId, draft.attemptId),
        inArray(schema.characterCreateDrafts.status, opts.fromStatuses),
      )
    : and(eq(schema.characterCreateDrafts.id, draft.id), eq(schema.characterCreateDrafts.attemptId, draft.attemptId));
  const res = await db
    .update(schema.characterCreateDrafts)
    .set({ status: "failed", failReason: reason, failDetail: safeDetail, finishedAt: new Date() })
    .where(where)
    .returning({ id: schema.characterCreateDrafts.id });
  if (!res.length) return false;
  await appendCreateHistory(db, draft, {
    feedback: draft.feedback || draft.description,
    intent: "",
    status: "failed",
  });
  await addCreateFailLog(
    db,
    draft,
    formatFailureLog({
      reason,
      engine: opts.engine ?? (draft.phase === "create" ? "muse" : undefined),
      detail: safeDetail,
      context: createFailureContext(draft),
      note: opts.note ?? "結果: 生成に失敗しました。入力は残っています。",
    }),
  );
  // 自動再試行を使い切った失敗確定なので通知する（全体設定
  // 「エラーが出た時にMuseに通知する」、既定 ON）。
  if (reason !== "auth_error" && reason !== "rate_limited" && reason !== "cancelled") {
    await notifyErrorStopped(db, {
      key: `character-create:${draft.id}:${draft.attemptId}:failed`,
      what: `キャラクター自動作成「${draft.name}」の${draft.phase === "review" ? "設定見直し" : "生成"}`,
      reason,
      detail: safeDetail,
      hint: "入力は残っています。アプリから作り直せます。",
    });
  }
  return true;
}

/** 生成後の見直しの履歴見出し（確認画面・承認後のレビュー履歴で使う）。 */
export const AUTO_CREATE_REVIEW_HISTORY_FEEDBACK = "生成後の設定見直し（全体設定のAI）";

/**
 * 生成後の見直しが失敗した下書きを、生成直後の設定のまま確認待ち
 * （awaiting_approval）にする。自動再試行（1度）でも解消しなかった
 * 場合にここへ来る。失敗理由は fail_reason / fail_detail に残し、
 * 確認画面で見直しに失敗した旨と「見直しを再実行」ボタンを表示する。
 * ログイン切れ・一時的な使用量上限はここへ来ず、保留（auth_wait /
 * rate_wait）で再開する。Gemini のクレジット不足・クォータ枯渇
 * （quota_exhausted）は再試行せず、理由を残してここで止める
 * （制限待ちに入っていた行からの確定も受ける）。
 * 状態条件に合わなければ何もせず false を返す。
 */
export async function finishCharacterCreateReviewFallback(
  db: Db,
  draft: CharacterCreateDraftRow,
  reason: string,
  detail: string,
  engine?: string,
): Promise<boolean> {
  const safeDetail = redactFailureDetail(detail.trim());
  const res = await db
    .update(schema.characterCreateDrafts)
    .set({
      status: "awaiting_approval",
      feedback: "",
      jsonFixJson: "",
      failReason: reason,
      failDetail: safeDetail,
      finishedAt: new Date(),
    })
    .where(
      and(
        eq(schema.characterCreateDrafts.id, draft.id),
        eq(schema.characterCreateDrafts.attemptId, draft.attemptId),
        eq(schema.characterCreateDrafts.phase, "review"),
        inArray(schema.characterCreateDrafts.status, ["pending", "processing", "rate_wait"]),
      ),
    )
    .returning({ id: schema.characterCreateDrafts.id });
  if (!res.length) return false;
  await appendCreateHistory(db, draft, {
    feedback: AUTO_CREATE_REVIEW_HISTORY_FEEDBACK,
    intent: "",
    status: "failed",
  });
  await addAppLog(
    db,
    "settings",
    `キャラクター自動作成: ${draft.name}（見直し失敗・確認待ち）`,
    `説明: ${draft.description}\n${formatFailureLog({
      reason,
      engine,
      detail: safeDetail,
      context: createFailureContext(draft),
      note: "結果: 生成後の設定見直しに失敗しました。生成直後の設定のまま確認待ちにしています。",
    })}`,
    "character_create_draft",
    draft.id,
  );
  // 見直し失敗のまま確認待ち＝利用者が見に行かないと進まない停止状態
  // なので通知する（通常の完成・確認待ちでは通知しない）。
  await notifyErrorStopped(db, {
    key: `character-create:${draft.id}:${draft.attemptId}:review-fallback`,
    what: `キャラクター自動作成「${draft.name}」の生成後の設定見直し`,
    reason,
    detail: safeDetail,
    hint: "生成直後の設定のまま確認待ちになっています。確認画面から見直しだけ再実行できます。",
  });
  return true;
}

/** ログイン切れ保留（auth_wait）にする。生成工程では通常起きないが、見直し工程（全体設定のAI）では起きる。枠組みは他と揃える。 */
export async function holdCharacterCreateForAuth(
  db: Db,
  draft: CharacterCreateDraftRow,
  detail: string,
  engine?: string,
): Promise<boolean> {
  const safeDetail = redactFailureDetail(detail.trim());
  const res = await db
    .update(schema.characterCreateDrafts)
    .set({
      status: "auth_wait",
      failReason: "auth_error",
      failDetail: safeDetail,
      startedAt: null,
      kickCount: 0,
      lastKickAt: null,
      finishedAt: new Date(),
    })
    .where(
      and(
        eq(schema.characterCreateDrafts.id, draft.id),
        eq(schema.characterCreateDrafts.attemptId, draft.attemptId),
        inArray(schema.characterCreateDrafts.status, ["pending", "processing"]),
      ),
    )
    .returning({ id: schema.characterCreateDrafts.id });
  if (!res.length) return false;
  await addAppLog(
    db,
    "settings",
    `キャラクター自動作成: ${draft.name}（ログイン待ち）`,
    `説明: ${draft.description}\n${formatFailureLog({
      reason: "auth_error",
      engine,
      detail: safeDetail,
      context: createFailureContext(draft),
      note: "結果: ログイン切れのため、失敗として確定せず保留しました。再ログイン後に自動で再開します。",
    })}`,
    "character_create_draft",
    draft.id,
  );
  return true;
}

/** 使用量上限の制限待ち（rate_wait）にする。 */
export async function holdCharacterCreateForRateLimit(
  db: Db,
  draft: CharacterCreateDraftRow,
  detail: string,
  engine?: string,
): Promise<boolean> {
  const safeDetail = redactFailureDetail(detail.trim());
  const resumeAt = rateLimitResumeAt(safeDetail, Date.now());
  const res = await db
    .update(schema.characterCreateDrafts)
    .set({
      status: "rate_wait",
      failReason: "rate_limited",
      failDetail: safeDetail,
      startedAt: null,
      kickCount: 0,
      lastKickAt: null,
      finishedAt: new Date(),
    })
    .where(
      and(
        eq(schema.characterCreateDrafts.id, draft.id),
        eq(schema.characterCreateDrafts.attemptId, draft.attemptId),
        inArray(schema.characterCreateDrafts.status, ["pending", "processing"]),
      ),
    )
    .returning({ id: schema.characterCreateDrafts.id });
  if (!res.length) return false;
  await addAppLog(
    db,
    "settings",
    `キャラクター自動作成: ${draft.name}（制限待ち）`,
    `説明: ${draft.description}\n${formatFailureLog({
      reason: "rate_limited",
      engine,
      detail: safeDetail,
      context: [...createFailureContext(draft), `再開予定: ${formatResumeAt(resumeAt)}（日本時間）`],
      note: "結果: 使用量上限のため、失敗として確定せず制限待ちにしました。再開予定時刻に自動で再開します。",
    })}`,
    "character_create_draft",
    draft.id,
  );
  return true;
}

/**
 * 見張りと保留解除（runSignalAll から呼ぶ）。
 * - processing のまま10分を超えた下書きは、同じ工程を1度だけ自動で
 *   再試行し、それでも超えたら生成工程は failed(timeout)、見直し
 *   工程は生成直後の設定で確認待ちにする。
 * - pending 放置は仲介を叩き直し（最大 PENDING_MAX_KICKS 回）、
 *   使い切ったら同じ工程を1度だけ自動で再試行し、それでも開始
 *   されなければ生成工程は failed(pending_timeout)（入力は残る）、
 *   見直し工程は生成直後の設定で確認待ちにする。
 * - auth_wait は即座に、rate_wait は再開予定時刻を過ぎたものだけ
 *   pending へ戻す。
 * 戻り値は保留を解除した件数（仲介の強制キック判定用）。
 */
export async function sweepCharacterCreateDrafts(ctx: Ctx, db: Db): Promise<number> {
  const now = Date.now();
  const staleProcessing = await db
    .select()
    .from(schema.characterCreateDrafts)
    .where(
      and(
        eq(schema.characterCreateDrafts.status, "processing"),
        sql`${schema.characterCreateDrafts.startedAt} IS NOT NULL AND ${schema.characterCreateDrafts.startedAt} < ${now - TEN_MIN_MS}`,
      ),
    );
  for (const d of staleProcessing) {
    const detail =
      d.phase === "review"
        ? "見直し開始（processing）から10分を超えても完了しなかったため、タイムアウトとして確定しました。"
        : "生成開始（processing）から10分を超えても完了しなかったため、タイムアウトとして失敗に確定しました。";
    if (
      await retryCharacterCreateDraftOnce(ctx, db, d, "timeout", detail, {
        fromStatuses: ["processing"],
      })
    ) {
      continue;
    }
    if (d.phase === "review") {
      await finishCharacterCreateReviewFallback(db, d, "timeout", detail);
    } else {
      await failCharacterCreateDraft(db, d, "timeout", detail, {
        fromStatuses: ["processing"],
        note: "結果: 生成がタイムアウトしました（10分以内に終わりませんでした）。入力は残っています。",
      });
    }
  }
  const stalePending = await db
    .select()
    .from(schema.characterCreateDrafts)
    .where(
      and(
        eq(schema.characterCreateDrafts.status, "pending"),
        sql`${schema.characterCreateDrafts.createdAt} < ${now - PENDING_STALE_MS}`,
      ),
    )
    .orderBy(asc(schema.characterCreateDrafts.id));
  let kickKey = "";
  for (const d of stalePending) {
    const base = Math.max(d.lastKickAt?.getTime() ?? 0, d.createdAt.getTime());
    if (now - base < PENDING_STALE_MS) continue;
    if (d.kickCount < PENDING_MAX_KICKS) {
      const res = await db
        .update(schema.characterCreateDrafts)
        .set({ kickCount: d.kickCount + 1, lastKickAt: new Date(now) })
        .where(
          and(
            eq(schema.characterCreateDrafts.id, d.id),
            eq(schema.characterCreateDrafts.attemptId, d.attemptId),
            eq(schema.characterCreateDrafts.status, "pending"),
          ),
        )
        .returning({ id: schema.characterCreateDrafts.id });
      if (res.length && !kickKey) kickKey = `chara-mediator-watchdog-create-${d.id}-${d.kickCount + 1}`;
    } else {
      const detail =
        d.phase === "review"
          ? "見直しが開始されないまま時間が過ぎたため、失敗として確定しました。"
          : "生成が開始されないまま時間が過ぎたため、失敗として確定しました。";
      if (
        await retryCharacterCreateDraftOnce(ctx, db, d, "pending_timeout", detail, {
          fromStatuses: ["pending"],
        })
      ) {
        continue;
      }
      if (d.phase === "review") {
        await finishCharacterCreateReviewFallback(db, d, "pending_timeout", detail);
      } else {
        await failCharacterCreateDraft(db, d, "pending_timeout", detail, {
          fromStatuses: ["pending"],
          note: "結果: 生成が開始されませんでした。入力は残っています。",
        });
      }
    }
  }
  if (kickKey) {
    await kickMediator(ctx, db, 0, { force: true, dedupeKey: kickKey });
  }
  let released = 0;
  const heldAuth = await db
    .select()
    .from(schema.characterCreateDrafts)
    .where(eq(schema.characterCreateDrafts.status, "auth_wait"));
  for (const d of heldAuth) {
    const res = await db
      .update(schema.characterCreateDrafts)
      .set({ attemptId: crypto.randomUUID(), status: "pending", startedAt: null, finishedAt: null, kickCount: 0, lastKickAt: new Date(now) })
      .where(
        and(
          eq(schema.characterCreateDrafts.id, d.id),
          eq(schema.characterCreateDrafts.attemptId, d.attemptId),
          eq(schema.characterCreateDrafts.status, "auth_wait"),
        ),
      )
      .returning({ id: schema.characterCreateDrafts.id });
    released += res.length;
  }
  const heldRate = await db
    .select()
    .from(schema.characterCreateDrafts)
    .where(eq(schema.characterCreateDrafts.status, "rate_wait"));
  for (const d of heldRate) {
    // Gemini のクレジット不足・クォータ枯渇で制限待ちに入っている
    // ものは、再開予定を待たず quota_exhausted のエラーとして止める
    // （見直し工程は生成直後の設定のまま確認待ち、生成工程は失敗）。
    if (isGeminiQuotaExhausted("", d.failReason || "rate_limited", d.failDetail)) {
      const detail = geminiQuotaExhaustedDetail(d.failDetail);
      const ok =
        d.phase === "review"
          ? await finishCharacterCreateReviewFallback(db, d, QUOTA_EXHAUSTED_REASON, detail, "gemini")
          : await failCharacterCreateDraft(db, d, QUOTA_EXHAUSTED_REASON, detail, {
              fromStatuses: ["rate_wait"],
              engine: "gemini",
            });
      if (ok) released += 1;
      continue;
    }
    const heldAt = (d.finishedAt ?? d.createdAt).getTime();
    if (now < rateLimitResumeAt(d.failDetail, heldAt)) continue;
    const res = await db
      .update(schema.characterCreateDrafts)
      .set({ attemptId: crypto.randomUUID(), status: "pending", startedAt: null, finishedAt: null, kickCount: 0, lastKickAt: new Date(now) })
      .where(
        and(
          eq(schema.characterCreateDrafts.id, d.id),
          eq(schema.characterCreateDrafts.attemptId, d.attemptId),
          eq(schema.characterCreateDrafts.status, "rate_wait"),
        ),
      )
      .returning({ id: schema.characterCreateDrafts.id });
    released += res.length;
  }
  return released;
}

/** pending の下書きがあるか（仲介起動の判定用）。 */
export async function hasPendingCharacterCreateDrafts(db: Db): Promise<boolean> {
  const rows = await db
    .select({ id: schema.characterCreateDrafts.id })
    .from(schema.characterCreateDrafts)
    .where(eq(schema.characterCreateDrafts.status, "pending"))
    .limit(1);
  return rows.length > 0;
}
