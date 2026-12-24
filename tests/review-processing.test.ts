import assert from "node:assert/strict";
import test from "node:test";
import {
  dedupeProcessingReviews,
  processingReviewCategory,
  type ProcessingReview,
} from "../client/src/review-processing";

// 一覧上部の「レビュー中」セル: 同じキャラ・同じ種別の進行中レビューは
// 1セルにまとめ、種別が違えば分けて出すこと、ログイン待ち・制限待ちの
// 理由が優先されることを確認する。

function row(partial: Partial<ProcessingReview> & { id: number }): ProcessingReview {
  return {
    character_id: 1,
    character_name: "キャラ",
    review_kind: "manual",
    target_kind: "chat",
    status: "processing",
    ...partial,
  };
}

test("種別判定: 整理・再レビュー・設定全体・小説・発言", () => {
  assert.equal(processingReviewCategory(row({ id: 1, review_kind: "tidy", target_kind: "settings" })), "tidy");
  assert.equal(processingReviewCategory(row({ id: 2, review_kind: "rereview" })), "rereview");
  assert.equal(processingReviewCategory(row({ id: 3, target_kind: "settings" })), "settings");
  assert.equal(processingReviewCategory(row({ id: 4, target_kind: "novel" })), "novel");
  assert.equal(processingReviewCategory(row({ id: 5, target_kind: "group" })), "review");
});

test("同じキャラ・同じ種別は1つにまとめ、種別やキャラが違えば分ける", () => {
  const rows = [
    row({ id: 1 }),
    row({ id: 2, status: "pending" }),
    row({ id: 3, target_kind: "settings" }),
    row({ id: 4, review_kind: "tidy", target_kind: "settings" }),
    row({ id: 5, character_id: 2 }),
  ];
  assert.deepEqual(
    dedupeProcessingReviews(rows).map((r) => r.id),
    [1, 3, 4, 5],
  );
});

test("ログイン待ち・制限待ちがあれば理由の見える方を優先する", () => {
  const rows = [
    row({ id: 1, status: "processing" }),
    row({ id: 2, status: "rate_wait" }),
    row({ id: 3, status: "auth_wait" }),
  ];
  // 待ち同士では古い方（制限待ち）を残し、位置は先頭のまま。
  assert.deepEqual(
    dedupeProcessingReviews(rows).map((r) => r.id),
    [2],
  );
});
