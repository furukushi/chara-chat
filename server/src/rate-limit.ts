// ------------------------------------------------------- 使用量上限の制限待ち（rate_wait）
//
// Claude の使用量上限（rate_limited）で失敗した仕事は、auth_error の
// ログイン待ち（auth_wait）と同様に失敗として確定させず、状態 rate_wait
// （制限待ち）でキューに残す。再開予定時刻は、失敗の詳細（detail）に
// 含まれるリセット時刻（例: "You've hit your 5-hour limit · resets 6pm
// (UTC)"）を解釈できればその時刻、解釈できなければ保留開始から60分後。
// GitHub Copilot のAIクレジット枯渇と Codex CLI の
// 使用量上限も同じ制限待ちに載せる。Codex の上限
// メッセージのリセット時刻形式は未確認のため、解釈できない場合は
// 60分後の再開へ倒し、再び上限なら再び制限待ちに入る。クレジットは月次リセットのため、リセット日を解釈できない
// クレジット枯渇らしい詳細では再開を24時間後へ倒す（月次リセットまで
// 丸ごと待たせると、追加利用の有効化やプラン変更で復旧しても再開が
// 遅れるため、1日ごとに再試行して再び枯渇していれば再び制限待ちに
// 入る形にする）。
// 見張り（runSignalAll／小説の仕事取得）が再開予定時刻を過ぎた制限待ちを
// pending へ戻し、自動で再開する。再開後に再び rate_limited になれば
// 再度制限待ちに入る（回数上限なし）。制限待ちは通常の自動再試行の
// 回数（小説のシーン試行回数など）には数えない（保留は失敗確定の経路を
// 通らないため、試行回数を増やす処理自体が呼ばれない）。
// 例外: Gemini API のクレジット不足・クォータ枯渇のように、増やさない
// 限り復帰しない使用制限は制限待ちにせず、quota_exhausted のエラー
// として即座に止める（下の isGeminiQuotaExhausted 参照。既に制限待ちに
// 入っている行も、見張りの再開判定でエラーへ確定させる）。

/** リセット時刻を解釈できない場合の再開までの待ち時間（60分）。 */
export const RATE_LIMIT_FALLBACK_MS = 60 * 60 * 1000;

// ------------------------------------------------------- Gemini のクレジット不足・クォータ枯渇
//
// Gemini API の使用制限のうち、クレジット不足（Prepay 残高ゼロ等）・
// 月次支出上限・クォータ枯渇のように、クレジットを増やすか上限・課金
// 設定を見直さない限り復帰しないものは、制限待ち（rate_wait）で
// 再試行し続けず、理由 quota_exhausted のエラーとして即座に止める。
// 一時的なレート制限（分単位の上限など、待てば復帰するもの）は
// 従来通り rate_limited の制限待ちに載せる。
// 判定はアダプタ（tools/gemini-generate.py の GEMINI_QUOTA_EXHAUSTED）
// が正で、ここは仲介が rate_limited / generation_error 等へ読み替えて
// 報告した場合と、既に制限待ちに入っている行への安全弁として同じ
// 判定をサーバ側でも行う（全生成経路共通）。

/** Gemini のクレジット不足・クォータ枯渇で止める時の失敗理由コード。 */
export const QUOTA_EXHAUSTED_REASON = "quota_exhausted";

/** クレジット・課金・上限そのものが原因で、待っても復帰しない文面。 */
const GEMINI_HARD_QUOTA_PATTERNS: RegExp[] = [
  /prepay(?:ment)? credits? (?:are )?depleted/,
  /credits? (?:are )?depleted/,
  /insufficient (?:credits?|balance|funds)/,
  /credit balance/,
  /balance is (?:too low|depleted|insufficient)/,
  /payment_required/,
  /\bhttp 402\b/,
  /(?:monthly )?(?:spending|spend) cap/,
  /billing account has exceeded/,
  /billing (?:account )?(?:is )?(?:not configured|disabled|inactive)/,
  /requires billing/,
  /enable billing/,
  /budget (?:has been )?exceeded/,
  // そのモデルにクォータ自体が無い（limit: 0）は待っても復帰しない。
  /\blimit:\s*0\b/,
];

/**
 * Gemini の失敗がクレジット不足・クォータ枯渇（再試行せず止める種類）
 * かどうか。engine が gemini の時と、詳細にアダプタ接頭辞
 * （GEMINI_...）が残っている時だけ判定する（他エンジンのクレジット
 * 枯渇は従来通り制限待ち）。分単位・日単位の上限と分かる文面
 * （quotaId の PerMinute / PerDay 等）は、待てば復帰するため対象外。
 * ただしクレジット枯渇等の文面や limit: 0 はそれより優先する。
 */
export function isGeminiQuotaExhausted(
  engine: string | undefined | null,
  reason: string,
  detail: string,
): boolean {
  const text = detail ?? "";
  const isGemini =
    engine === "gemini" ||
    reason === QUOTA_EXHAUSTED_REASON ||
    /GEMINI_(?:AUTH_ERROR|RATE_LIMITED|QUOTA_EXHAUSTED|ERROR)/.test(text);
  if (!isGemini) return false;
  if (reason === QUOTA_EXHAUSTED_REASON || /GEMINI_QUOTA_EXHAUSTED/.test(text)) return true;
  // タイムアウト等の別種の失敗は、詳細に偶然 quota 等の語があっても
  // 読み替えない（使用制限らしい報告だけを対象にする）。
  if (reason !== "rate_limited" && reason !== "generation_error" && reason !== "auth_error" && reason !== "") {
    return false;
  }
  const lower = text.toLowerCase();
  if (GEMINI_HARD_QUOTA_PATTERNS.some((p) => p.test(lower))) return true;
  // 待てば復帰する上限（分単位・日単位）と明示されているものは制限待ち。
  if (/perminute|per minute|requests per minute|tokens per minute|perday|per day|daily quota|requests per day/.test(lower)) {
    return false;
  }
  // クォータを使い切った旨の文面（"You exceeded your current quota" 等）。
  // 一時的なレート制限だけの文面（rate limit 等）はここに当たらず、
  // 従来通り制限待ちになる。
  return /exceeded your current quota|quota exceeded|quota_exhausted|exceeded[^.]*\bquota\b|\bquota\b[^.]*exceeded/.test(lower);
}

/** 原因が分かるエラー詳細（元のエラー文面も残す）。 */
export function geminiQuotaExhaustedDetail(detail: string): string {
  const original = (detail ?? "").trim();
  const head =
    "Gemini APIのクレジット不足・クォータ枯渇（使用制限）のため、このままでは復帰しません。" +
    "クレジットを増やすか上限・課金設定を見直してください。再試行せずエラーとして止めました。";
  if (!original) return head;
  if (original.startsWith(head)) return original;
  return `${head}元のエラー: ${original}`;
}

/**
 * 失敗報告（reason / detail）を、Gemini のクレジット不足・クォータ
 * 枯渇なら quota_exhausted へ読み替える。全生成経路の fail 系が
 * 共通で通し、制限待ち・自動再試行へ入らないようにする。
 */
export function normalizeGeminiQuotaFailure(
  engine: string | undefined | null,
  reason: string,
  detail: string,
): { reason: string; detail: string } {
  if (!isGeminiQuotaExhausted(engine, reason, detail)) return { reason, detail };
  return { reason: QUOTA_EXHAUSTED_REASON, detail: geminiQuotaExhaustedDetail(detail) };
}

/** Copilot のAIクレジット枯渇らしい詳細で、リセット日を解釈できない場合の待ち時間（24時間）。 */
export const CREDIT_EXHAUSTED_FALLBACK_MS = 24 * 60 * 60 * 1000;

const MONTH_INDEX: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

const WEEKDAY_INDEX: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

/** 12時間表記の時（1-12）と am/pm を24時間表記の時へ直す。不正な値は null。 */
function to24Hour(hour12: number, ampm: string): number | null {
  if (hour12 < 1 || hour12 > 12) return null;
  const base = hour12 % 12;
  return ampm.toLowerCase() === "pm" ? base + 12 : base;
}

/**
 * 失敗の詳細からリセット時刻（再開予定時刻、ms）を求める。
 * 対応する形式（いずれも UTC として解釈する。Claude Code の上限メッセージは
 * "resets 6pm (UTC)" のように UTC 表記で出る）:
 * - "resets 6pm (UTC)" / "resets 6:30pm (UTC)" / "resets at 6 pm (UTC)"
 * - "resets 18:00 (UTC)"（24時間表記）
 * - "resets Mon 12:00am (UTC)"（曜日つき。週間上限など）
 * - "resets Jan 1, 2027" / "resets on January 1"（日付。Copilot の月次
 *   クレジットのリセット表示を想定。年が無ければ直近のその日付）
 * - "resets "（ISO日付）
 * 時刻だけの形式は「保留開始時刻より後にある直近のその時刻」（過ぎていれば
 * 翌日）。曜日つきは「直近のその曜日のその時刻」（過ぎていれば翌週）。
 * 解釈できなければ、クレジット枯渇らしい詳細では24時間後、それ以外は
 * 保留開始から60分後を返す。
 */
export function rateLimitResumeAt(detail: string, heldAtMs: number): number {
  const creditLike = /quota|credits?|budget|100%\s*used|additional usage/i.test(detail ?? "");
  const fallback = heldAtMs + (creditLike ? CREDIT_EXHAUSTED_FALLBACK_MS : RATE_LIMIT_FALLBACK_MS);
  if (!detail) return fallback;
  // 残り時間の形式: "Resets in 81h51m32s" / "Resets in 4h30m"
  // （Antigravity CLI の枠上限メッセージ）。保留開始時刻へ加算する。
  const dur = /resets?\s+in\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i.exec(detail);
  if (dur && (dur[1] || dur[2] || dur[3])) {
    const waitMs =
      (Number(dur[1] ?? 0) * 3600 + Number(dur[2] ?? 0) * 60 + Number(dur[3] ?? 0)) * 1000;
    if (waitMs > 0) return heldAtMs + waitMs;
  }
  // ISO日付: resets / resets on T00:00:00Z
  const iso = /resets?\s+(?:on\s+)?(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/i.exec(detail);
  if (iso) {
    const t = Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]), Number(iso[4] ?? 0), Number(iso[5] ?? 0));
    if (!Number.isNaN(t) && t > heldAtMs) return t;
  }
  // 月名つき日付: resets Jan 1, 2027 / resets on January 1
  const md = /resets?\s+(?:on\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?/i.exec(detail);
  if (md) {
    const month = MONTH_INDEX[md[1]!.toLowerCase()];
    const day = Number(md[2]);
    if (month !== undefined && day >= 1 && day <= 31) {
      const held = new Date(heldAtMs);
      let year = md[3] ? Number(md[3]) : held.getUTCFullYear();
      let t = Date.UTC(year, month, day);
      if (!md[3] && t <= heldAtMs) t = Date.UTC(++year, month, day);
      if (t > heldAtMs) return t;
    }
  }
  // 曜日つき: resets Mon 12:00am / resets Tue 9am (UTC)
  const wd = /resets?\s+(?:on\s+)?(sun|mon|tue|wed|thu|fri|sat)[a-z]*\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(detail);
  if (wd) {
    const targetDay = WEEKDAY_INDEX[wd[1]!.toLowerCase()];
    const hour = to24Hour(Number(wd[2]), wd[4]!);
    const minute = wd[3] ? Number(wd[3]) : 0;
    if (targetDay !== undefined && hour !== null && minute >= 0 && minute < 60) {
      const d = new Date(heldAtMs);
      d.setUTCHours(hour, minute, 0, 0);
      let addDays = (targetDay - d.getUTCDay() + 7) % 7;
      if (addDays === 0 && d.getTime() <= heldAtMs) addDays = 7;
      d.setUTCDate(d.getUTCDate() + addDays);
      return d.getTime();
    }
  }
  // 時刻のみ（12時間表記）: resets 6pm / resets 6:30 pm (UTC)
  const t12 = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(detail);
  if (t12) {
    const hour = to24Hour(Number(t12[1]), t12[3]!);
    const minute = t12[2] ? Number(t12[2]) : 0;
    if (hour !== null && minute >= 0 && minute < 60) {
      const d = new Date(heldAtMs);
      d.setUTCHours(hour, minute, 0, 0);
      if (d.getTime() <= heldAtMs) d.setUTCDate(d.getUTCDate() + 1);
      return d.getTime();
    }
  }
  // 時刻のみ（24時間表記）: resets 18:00 (UTC)
  const t24 = /resets?\s+(?:at\s+)?(\d{1,2}):(\d{2})\s*(?:\(UTC\)|UTC)/i.exec(detail);
  if (t24) {
    const hour = Number(t24[1]);
    const minute = Number(t24[2]);
    if (hour >= 0 && hour < 24 && minute >= 0 && minute < 60) {
      const d = new Date(heldAtMs);
      d.setUTCHours(hour, minute, 0, 0);
      if (d.getTime() <= heldAtMs) d.setUTCDate(d.getUTCDate() + 1);
      return d.getTime();
    }
  }
  return fallback;
}

/** 再開予定時刻の表示用文字列（日本時間、例: 12/8 18:00）。ログ・画面で共用。 */
export function formatResumeAt(ms: number): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(ms));
}
