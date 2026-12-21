// 友好度: グループチャットの雰囲気を 1〜5 で調整する設定。
//
// - グループ全体のレベルは groups.friendliness_level（既定 3 = ふつう）。
// - メンバー別の上書きは group_members.friendliness_override（1〜5 / null=未設定）。
// - 実効レベル = 上書き ?? 全体レベル。
// - 対象はグループチャットのみ。1対1チャットの生成には一切含めない。

export const FRIENDLINESS_LABELS: Record<number, string> = {
  1: "殺伐",
  2: "ピリピリ",
  3: "ふつう",
  4: "和やか",
  5: "和気あいあい",
};

export const FRIENDLINESS_DESCRIPTIONS: Record<number, string> = {
  1: "普段は穏やかでも、怒りや敵意を表し、相手の矛盾を辛辣に突いて論破を狙う",
  2: "本人らしい範囲で警戒や苛立ちを示し、皮肉や筋の通った反論で相手を牽制する",
  4: "本人らしい親しみや安心感を示し、柔らかく協力的に接する",
  5: "普段は冷淡でも、自ら距離を縮め、親愛や感謝を素直に示して相手を応援する",
};

/** ゲージ（友好度・トーン共通）のランダム抽選: 1〜5 を一様に振る。
 * グループ作成時のランダム有効（作成時点で振って具体値を保存）と、
 * スケジュールのランダム設定（発火のたびに振り直す）の両方で使う。 */
export function rollGaugeLevel(): number {
  return 1 + Math.floor(Math.random() * 5);
}

/** 値が友好度レベル（1〜5の整数）かどうか。 */
export function isFriendlinessLevel(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 5;
}

/** 実効レベル: メンバー別上書きがあればそれ、無ければ全体レベル。範囲外の値は 3 へ寄せる。 */
export function effectiveFriendliness(override: number | null | undefined, groupLevel: number): number {
  if (isFriendlinessLevel(override)) return override;
  return isFriendlinessLevel(groupLevel) ? groupLevel : 3;
}
