import assert from "node:assert/strict";
import test from "node:test";
import { adjustedBlankBefore } from "../client/src/reader-blank-lines";

// 小説本文の改行時の空きの表示方法。空行なし／1行／2行以上を、
// そのまま・一行空ける・詰めるの3方法でどう表示するかを確認する。
// 2行以上空いている所はどの方法でも変えない。

test("そのままは空行数を変えない", () => {
  assert.equal(adjustedBlankBefore(0, "as_is"), 0);
  assert.equal(adjustedBlankBefore(1, "as_is"), 1);
  assert.equal(adjustedBlankBefore(2, "as_is"), 2);
  assert.equal(adjustedBlankBefore(3, "as_is"), 3);
});

test("一行空けるは空行なしの改行にだけ空行を入れる", () => {
  assert.equal(adjustedBlankBefore(0, "spaced"), 1);
  // 既に1行空いている改行へ重ねない（AIごとの違いをそろえるため）。
  assert.equal(adjustedBlankBefore(1, "spaced"), 1);
  assert.equal(adjustedBlankBefore(2, "spaced"), 2);
  assert.equal(adjustedBlankBefore(3, "spaced"), 3);
});

test("詰めるは1行の空行だけを取り除く", () => {
  assert.equal(adjustedBlankBefore(0, "compact"), 0);
  assert.equal(adjustedBlankBefore(1, "compact"), 0);
  assert.equal(adjustedBlankBefore(2, "compact"), 2);
  assert.equal(adjustedBlankBefore(3, "compact"), 3);
});
