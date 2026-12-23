// 小説本文の改行時の空きの表示方法。生成するAIによって、段落の
// 改行ごとに空行を入れる場合と入れない場合があるため、表示側で
// そろえられるようにする。本文データ自体は変えない。
//
// - as_is: そのまま表示する
// - spaced: 空行が無い改行には空行を1行入れる（既に1行空いている
//   改行はそのまま。空行を重ねない）
// - compact: 空行が1行ある改行は詰める（空行が無い改行はそのまま）
//
// 原文で2行以上空いている所（シーンの境目など）は、どの方法でも
// そのままにする。

export type ReaderBlankLineMode = "as_is" | "spaced" | "compact";

/** 直前の空行数 blank を、表示方法に合わせて調整する。 */
export function adjustedBlankBefore(
  blank: number,
  mode: ReaderBlankLineMode,
): number {
  if (blank >= 2) return blank;
  if (mode === "spaced") return Math.max(blank, 1);
  if (mode === "compact") return 0;
  return blank;
}
