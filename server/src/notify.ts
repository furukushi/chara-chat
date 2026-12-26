import { eq } from "drizzle-orm";
import * as schema from "./schema";
import { requestTargetName } from "./app-log";
import { getMeta, setMeta } from "./core";
import type { Db, RequestRow } from "./core";
import { engineLabel, readReplyAiSettings, recordEngineAuthError } from "./reply-ai";
import { redactFailureDetail } from "./failure-detail";


// ------------------------------------------------------- Claude への通知
//
// 返信が届いた時（生成の成功時）に、Muse 側（メインのチャット）へ通知
// メッセージを送る。全体設定「返信が届いたらClaudeに通知する」（meta の
// pref_notify_reply、既定は OFF）が ON の時だけ送る。
// エラーで処理が止まった時（自動再試行・自動修正を使い切って失敗確定／
// 要対応／確認待ちになった時と、生成AIのログイン切れで保留になった時）は、
// 全体設定「エラーが出た時にMuseに通知する」（meta の pref_notify_error、
// 既定は ON。未保存でも ON として扱う）が ON の時だけ通知する。
// 再試行・修正・制限待ちの自動再開が残っている間は通知しない（止まった
// 時だけ送る）。認証失敗の通知は、失敗が連続しても煩くならないよう
// エンジンごとに30分に1回まで。その他のエラー停止も、同じ停止状態で
// 重複しないよう送信済み記録（error_notify_sent）で抑える。
//
// での経路変更（実発生を受けた修復）: は
// completeRequest / failRequest の処理中から ctx.agent.spawnTask で通知専用
// タスクを起動し、そのタスクの報告がユーザーのチャットへ届く想定だった。
// しかし completeRequest 等を呼ぶのは仲介エージェント自身であり、その文脈
// から起動したタスクの報告はユーザーのチャットへ届かない（設定 ON のまま
// 返信が完了しても通知が1件も届かなかった）。そのため通知文は meta の
// notify_outbox（未送信の通知キュー）へ積む方式に変えた。
//
// での経路変更（でも届かなかった実発生を受けた修復）:
// は「仲介エージェントが処理の最後に getPendingNotifications で受け
// 取り、自分の最終報告へ原文のまま含めて ackNotifications で受け渡し済みに
// する。仲介の最終報告はメインのエージェントへ届くため、そこからユーザー
// のチャットへ通知される」という前提だった。しかし仲介は、チャット配送を
// 持たない定期実行（space_action の合図 chara-chat-signal-sweep）の中から
// 起動されており、その最終報告がユーザーのチャットへ届く経路は実在しな
// かった。実地でも、通知はキューへ積まれ仲介が受け渡し済みにした（キュー
// が空に戻った）にもかかわらず、ユーザーのチャットには1件も表示されな
// かった。つまり欠けていたのは「報告→チャット表示」の最後の一区間である。
// そのため では通知の受け渡しを仲介から完全に切り離した。配送は、
// チャット配送先（ユーザーのメインチャット）を明示したエージェント型の
// 定期実行 chara-chat-notify-delivery（5分間隔、所有者はこのスペース）
// が担う: getPendingNotifications で未送信の通知を読み、あれば
// ackNotifications で受け渡し済みにした上で、通知文を原文のまま最終報告
// とする（その報告がスケジューラの配送でチャットへ表示される）。無ければ
// 何も報告せずに終わる。仲介は通知に一切触れない（仲介が先に受け渡し済み
// にしてしまうと、配送経路から通知が消えてしまうため）。
//
// 別環境への移行時の前提: 次の2つの定期実行は
// コードの外（スケジューラ側）にあり、移行先でも同じものを作成しないと
// 予備の巡回と通知配送が動かない。生成の開始自体は、仕事がキューへ
// 入った時点でアプリが仲介を起こすため定期実行に依存しないが、
// 時刻到来（スケジュール・小説の生成間隔・自動議題）・保留解除・
// 起動漏れの見張りは巡回が担う。(1) 予備の巡回: 5分間隔でこのアプリの
// signalAll アクションを呼ぶ。(2) 通知配送: 5分間隔で
// getPendingNotifications を読み、あれば ackNotifications の上で通知文を
// 原文のままチャットへ報告する（無ければ何も報告しない）。

const AUTH_NOTIFY_COOLDOWN_MS = 30 * 60 * 1000;
export const NOTIFY_OUTBOX_KEY = "notify_outbox";
const NOTIFY_OUTBOX_LIMIT = 20;

type PendingNotification = { id: string; text: string; at: number };

export async function readNotifyOutbox(db: Db): Promise<PendingNotification[]> {
  const raw = await getMeta(db, NOTIFY_OUTBOX_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is PendingNotification =>
        typeof x === "object" &&
        x !== null &&
        typeof (x as PendingNotification).id === "string" &&
        typeof (x as PendingNotification).text === "string",
    );
  } catch {
    return [];
  }
}

/** 通知文を未送信キューへ積む。同じ id の通知が既にあれば差し替える（重複防止）。 */
export async function enqueueNotification(db: Db, id: string, text: string) {
  const items = (await readNotifyOutbox(db)).filter((x) => x.id !== id);
  items.push({ id, text, at: Date.now() });
  await setMeta(db, NOTIFY_OUTBOX_KEY, JSON.stringify(items.slice(-NOTIFY_OUTBOX_LIMIT)));
}

/** 全体設定「エラーが出た時にMuseに通知する」の保存キー（既定 ON）。 */
export const NOTIFY_ERROR_KEY = "pref_notify_error";
const ERROR_NOTIFY_SENT_KEY = "error_notify_sent";
/** 送信済み記録の保持期間。これを過ぎた記録は捨てる。 */
const ERROR_NOTIFY_SENT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/** エラー通知が有効か。未保存（既定）でも ON、"0" の時だけ OFF。 */
export async function notifyErrorEnabled(db: Db): Promise<boolean> {
  return (await getMeta(db, NOTIFY_ERROR_KEY)) !== "0";
}

/** 失敗理由コードの表示名（通知文用）。未知のコードはそのまま出す。 */
export function errorReasonLabel(reason: string): string {
  const labels: Record<string, string> = {
    timeout: "タイムアウト",
    pending_timeout: "生成が開始されないまま停止",
    generation_error: "生成エラー",
    auth_error: "ログイン切れ",
    rate_limited: "使用量上限",
    quota_exhausted: "Gemini APIのクレジット不足・クォータ枯渇（使用制限）",
    transfer_error: "生成結果の転送エラー",
    character_deleted: "登場キャラクターの削除",
    no_source_json: "設定JSONが無いため実行不可",
    garbled: "文字化け",
    no_response: "応答なし",
    aborted: "生成を断念",
    no_source: "材料が見つからない",
    post_error: "投稿エラー",
    tool_missing: "音声生成ツールが無い",
    voice_missing: "声ファイルが無い",
    synth_error: "音声合成エラー",
    failed: "失敗",
  };
  return labels[reason] ?? reason;
}

/** 通知文に入れる詳細の抜粋（伏せ字処理の上で1行に畳み、長ければ切る）。 */
export function errorDetailExcerpt(detail: string): string {
  const flat = redactFailureDetail(detail.trim()).replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length > 200 ? `${flat.slice(0, 200)}…` : flat;
}

export type ErrorStoppedNotice = {
  /** 重複防止キー。仕事IDなど、その停止1回分を指すものにする。 */
  key: string;
  /** 何が止まったか（例: 小説「題名」の構想生成、〇〇への返信生成）。 */
  what: string;
  /** 失敗理由コード。 */
  reason: string;
  /** 失敗の詳細（原文でよい。伏せ字と抜粋はここで行う）。 */
  detail?: string;
  /** 復帰方法の案内（任意。例: アプリで再試行できます）。 */
  hint?: string;
  /**
   * 同じキーの再通知を抑える期間。既定は送信済み記録の保持期間いっぱい
   * （仕事ID単位のキーでは実質1回だけ）。対象＋理由単位のキー（音声・
   * 議題・再生成の段など、同じ対象で繰り返し起き得るもの）は短くする。
   */
  dedupeWindowMs?: number;
};

/**
 * エラーで処理が止まったことの通知。全体設定「エラーが出た時にMuseに
 * 通知する」が ON の時だけ、未送信キューへ積む。自動再試行・自動修正・
 * 自動再開が残っている段階では呼ばないこと（止まった確定時にだけ呼ぶ）。
 * 同じ key の通知は dedupeWindowMs の間は重複させない。実際に積んだ時
 * だけ true を返す。
 */
export async function notifyErrorStopped(db: Db, notice: ErrorStoppedNotice): Promise<boolean> {
  if (!(await notifyErrorEnabled(db))) return false;
  const now = Date.now();
  const window = notice.dedupeWindowMs ?? ERROR_NOTIFY_SENT_KEEP_MS;
  let sent: Record<string, number> = {};
  try {
    const parsed: unknown = JSON.parse((await getMeta(db, ERROR_NOTIFY_SENT_KEY)) || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "number" && now - v < ERROR_NOTIFY_SENT_KEEP_MS) sent[k] = v;
      }
    }
  } catch {
    sent = {};
  }
  const last = sent[notice.key];
  if (last !== undefined && now - last < window) return false;
  sent[notice.key] = now;
  const excerpt = errorDetailExcerpt(notice.detail ?? "");
  const reasonText =
    errorReasonLabel(notice.reason) === notice.reason
      ? notice.reason
      : `${errorReasonLabel(notice.reason)}（${notice.reason}）`;
  await enqueueNotification(
    db,
    `error:${notice.key}`,
    `【キャラクターチャット】${notice.what}がエラーで止まっています。理由: ${reasonText}${excerpt ? `。詳細: ${excerpt}` : ""}。アプリを開いて確認してください。${notice.hint ?? ""}`,
  );
  await setMeta(db, ERROR_NOTIFY_SENT_KEY, JSON.stringify(sent));
  return true;
}

/** 返信到着の通知（全体設定が ON の時だけ）。completeRequest の成功時に呼ぶ。 */
export async function maybeNotifyReply(db: Db, req: RequestRow) {
  if ((await getMeta(db, "pref_notify_reply")) !== "1") return;
  const name = await requestTargetName(db, req);
  let extra = "";
  if (req.origin === "auto" && req.scheduleId != null) {
    const srows = await db.select().from(schema.schedules).where(eq(schema.schedules.id, req.scheduleId));
    if (srows[0]) extra = `（スケジュール「${srows[0].name}」の自動生成）`;
  }
  await enqueueNotification(db, `reply-${req.id}`, `【キャラクターチャット】${name}から返信が届きました${extra}。アプリを開くと読めます。`);
}

/** 小説: 構想の確認待ちの通知（全体設定が ON の時だけ。スキップ作品では送らない）。 */
export async function notifyNovelPlanReady(db: Db, novelId: number, title: string) {
  if ((await getMeta(db, "pref_notify_reply")) !== "1") return;
  await enqueueNotification(
    db,
    `novel-plan-${novelId}`,
    `【キャラクターチャット】小説「${title}」の構想ができました。アプリで確認して、確定するかレビューで指摘してください。`,
  );
}

/** 小説: 作品の完成の通知（全体設定が ON の時だけ）。 */
export async function notifyNovelCompleted(db: Db, novelId: number, title: string) {
  if ((await getMeta(db, "pref_notify_reply")) !== "1") return;
  await enqueueNotification(
    db,
    `novel-done-${novelId}`,
    `【キャラクターチャット】小説「${title}」が完成しました。アプリで読めます。`,
  );
}

/**
 * 生成AIのログイン切れ（auth_error）による失敗の通知。全体設定
 * 「エラーが出た時にMuseに通知する」（既定 ON）が ON の時だけ送る
 * （エンジンごとに30分に1回まで）。engine は失敗した
 * 生成のエンジン（"claude" / "copilot" / "codex" 等）で、通知文にエンジン名を
 * 出す。省略時は全体設定のエンジンとして扱う。
 */
export async function notifyAuthFailure(db: Db, where: string, engineArg?: string) {
  const engine = engineArg ?? (await readReplyAiSettings(db)).engine;
  // 設定画面の赤色表示用に、ログイン切れが起きたエンジンを記録する。
  // 通知が OFF・クールダウン中でも記録は毎回行う。
  await recordEngineAuthError(db, engine);
  if (!(await notifyErrorEnabled(db))) return;
  const name = engineLabel(engine);
  const cooldownKey = `last_auth_notify_at:${engine}`;
  const last = Number((await getMeta(db, cooldownKey)) || "0");
  if (Date.now() - last < AUTH_NOTIFY_COOLDOWN_MS) return;
  await setMeta(db, cooldownKey, String(Date.now()));
  const relogin =
    engine === "copilot"
      ? "GitHub Copilotへ再ログインしてください（copilot login --device-code）。"
      : engine === "codex"
        ? "Codex CLIへ再ログインしてください（codex login）。"
        : engine === "gemini"
          ? "GeminiのAPIキーを設定し直してください。"
          : engine === "antigravity"
            ? "Antigravity CLIへ再ログインしてください（agy login --no-browser）。"
          : `${name}へ再ログインしてください。`;
  await enqueueNotification(
    db,
    `auth-error:${engine}`,
    `【キャラクターチャット】生成が${name}のログイン切れ（トークン切れ）で失敗しています（${where}）。このままでは返信が作れません。${relogin}`,
  );
}
