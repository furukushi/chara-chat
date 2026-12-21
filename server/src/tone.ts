// トーン: グループチャットのシリアス⇔コメディを 1〜5 で
// 調整する第2のゲージ。友好度（friendliness.ts）とは完全に独立した別軸で、
// 片方を変えても、もう片方には一切影響しない。設計・仕組みは友好度と対称:
//
// - グループ全体のレベルは groups.tone_level（既定 3 = ふつう）。
// - メンバー別の上書きは group_members.tone_override（1〜5 / null=未設定）。
// - 実効レベル = 上書き ?? 全体レベル。
// - 対象はグループチャットのみ。1対1チャットの生成には一切含めない。

export const TONE_LABELS: Record<number, string> = {
  1: "シリアス",
  2: "ややシリアス",
  3: "ふつう",
  4: "ややコメディ",
  5: "コメディ",
};

export const TONE_DESCRIPTIONS: Record<number, string> = {
  1: "普段は陽気でも、冗談を控えて真剣に振る舞い、重みと緊張感を保つ",
  2: "本人らしい落ち着きと真剣さを少し強める",
  4: "本人らしい軽口やユーモアを交える",
  5: "普段は真面目でも、ボケやツッコミ、誇張や間で積極的に笑いを生む",
};

/** 値がトーンレベル（1〜5の整数）かどうか。 */
export function isToneLevel(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 5;
}

/** 実効レベル: メンバー別上書きがあればそれ、無ければ全体レベル。範囲外の値は 3 へ寄せる。 */
export function effectiveTone(override: number | null | undefined, groupLevel: number): number {
  if (isToneLevel(override)) return override;
  return isToneLevel(groupLevel) ? groupLevel : 3;
}
