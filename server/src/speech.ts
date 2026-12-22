export const SPEECH_RULE = "人物らしさは受け止め方や反応、言葉選びに表す。特徴的な言い回しは、相手との関係やその場の気持ちから自然に出るときに使う。";

export function removeCatchphrase(profile: Record<string, unknown>): boolean {
  const speech = profile.speech;
  if (!speech || typeof speech !== "object" || !("structured" in speech)) return false;
  const fields = speech.structured;
  if (!fields || typeof fields !== "object" || !("catchphrase" in fields)) return false;
  return Reflect.deleteProperty(fields, "catchphrase");
}

export function reviewProfileJson(raw: string): string {
  if (!raw.includes("catchphrase")) return raw;
  try {
    const profile = JSON.parse(raw);
    return removeCatchphrase(profile) ? JSON.stringify(profile, null, 2) : raw;
  } catch {
    return raw;
  }
}
