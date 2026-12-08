// ------------------------------------------------------- 使用量上限の制限待ち（rate_wait、2026-12-08）
//
// Claude の使用量上限（rate_limited）で失敗した仕事は、auth_error の
// ログイン待ち（auth_wait）と同様に失敗として確定させず、状態 rate_wait
// （制限待ち）でキューに残す。再開予定時刻は、失敗の詳細（detail）に
// 含まれるリセット時刻（例: "You've hit your 5-hour limit · resets 6pm
// (UTC)"）を解釈できればその時刻、解釈できなければ保留開始から60分後。
// 見張り（runSignalAll／小説の仕事取得）が再開予定時刻を過ぎた制限待ちを
// pending へ戻し、自動で再開する。再開後に再び rate_limited になれば
// 再度制限待ちに入る（回数上限なし）。制限待ちは通常の自動再試行の
// 回数（小説のシーン試行回数など）には数えない（保留は失敗確定の経路を
// 通らないため、試行回数を増やす処理自体が呼ばれない）。

/** リセット時刻を解釈できない場合の再開までの待ち時間（60分）。 */
export const RATE_LIMIT_FALLBACK_MS = 60 * 60 * 1000;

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
 * 時刻だけの形式は「保留開始時刻より後にある直近のその時刻」（過ぎていれば
 * 翌日）。曜日つきは「直近のその曜日のその時刻」（過ぎていれば翌週）。
 * 解釈できなければ保留開始から60分後を返す。
 */
export function rateLimitResumeAt(detail: string, heldAtMs: number): number {
  const fallback = heldAtMs + RATE_LIMIT_FALLBACK_MS;
  if (!detail) return fallback;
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
