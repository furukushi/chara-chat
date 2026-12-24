export const SPEECH_RULE = "人物らしさは受け止め方や反応、言葉選びに表す。特徴的な言い回しは、相手との関係やその場の気持ちから自然に出るときに使う。";

/** 話し方本文と補足情報（話し方の補足規則・行動・態度の補足）が
 * 食い違う場合の優先。設定本文の見出し注記ではなく、会話・小説生成の
 * 共通ルールとして示す（旧設定本文でも解釈できるよう見出し位置に
 * 依存させない）。 */
export const SPEECH_PRIORITY_RULE =
  "口調や言葉遣いについて、話し方の本文と補足情報が食い違う場合は、話し方の本文を優先してください。";

export function removeCatchphrase(profile: Record<string, unknown>): boolean {
  const speech = profile.speech;
  if (!speech || typeof speech !== "object" || !("structured" in speech)) return false;
  const fields = speech.structured;
  if (!fields || typeof fields !== "object" || !("catchphrase" in fields)) return false;
  return Reflect.deleteProperty(fields, "catchphrase");
}

import { stripRelationTargetIds } from "./character-relations";

export function reviewProfileJson(raw: string): string {
  const profile = JSON.parse(raw);
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    throw new Error("レビュー対象の設定JSONが不正です");
  }
  removeCatchphrase(profile);
  delete profile.call_user_as;
  if (profile.background && typeof profile.background === "object") {
    delete profile.background.user_relationship;
  }
  stripRelationTargetIds(profile);
  return JSON.stringify(profile, null, 2);
}
