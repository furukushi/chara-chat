// 一覧上部の「レビュー中」セルの種別判定と重複回避。
// 進行中のレビュー（発言・設定全体・小説・再レビュー・指示書に沿って
// 整理）は、同じキャラ・同じ種別で重なっていても同じ文面のセルを
// 並べず1つだけ出す。ログイン待ち・制限待ちのものがあれば、理由が
// 見えるようそちらを優先する（待ち同士では古い方を残す）。

export type ProcessingReview = {
  id: number;
  character_id: number;
  character_name: string;
  review_kind: string;
  target_kind: string;
  status: string;
};

/** セルの文面を決める種別。整理・再レビューは review_kind、
 * 通常レビューは対象（設定全体／小説／発言）で分ける。 */
export type ProcessingReviewCategory = "tidy" | "rereview" | "settings" | "novel" | "review";

export function processingReviewCategory(r: ProcessingReview): ProcessingReviewCategory {
  if (r.review_kind === "tidy") return "tidy";
  if (r.review_kind === "rereview") return "rereview";
  if (r.target_kind === "settings") return "settings";
  if (r.target_kind === "novel") return "novel";
  return "review";
}

function isWait(status: string): boolean {
  return status === "auth_wait" || status === "rate_wait";
}

/** 古い順の進行中レビューから、セルに出す分だけへ絞る。
 * 並びは最初に現れた位置のまま（待ち優先で中身だけ差し替える）。 */
export function dedupeProcessingReviews(rows: ProcessingReview[]): ProcessingReview[] {
  const byKey = new Map<string, ProcessingReview>();
  for (const r of rows) {
    const key = `${r.character_id}:${processingReviewCategory(r)}`;
    const existing = byKey.get(key);
    if (!existing || (!isWait(existing.status) && isWait(r.status))) {
      byKey.set(key, r);
    }
  }
  return [...byKey.values()];
}
