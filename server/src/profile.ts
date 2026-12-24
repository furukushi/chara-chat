import { flavorLevelOf, traitFrequencyOf } from "./trait-frequency";
import * as schema from "./schema";
import { objVal, strVal, parseJsonRecord } from "./core";
import type { CharacterRow, Db } from "./core";

export { parseJsonRecord };


// ------------------------------------------------------- profile conversion

export type ProfileParts = { name: string; settingsText: string; relationText: string; sourceProfileId: string | null; sourceUpdatedAt: string | null; themeColor: string};

/** テーマカラー（アバターの枠色）の正規化。#rrggbb の時だけ小文字で返し、それ以外は空。 */
export function normalizeThemeColor(value: unknown): string {
  if (typeof value !== "string") return "";
  const v = value.trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(v) ? v : "";
}

/**
 * 画像から抽出した外見要点に埋め込んだテーマカラー候補を取り出す
 * （自動作成の画像読み取りが「テーマカラー候補: #rrggbb」の形で付ける）。
 */
export function themeColorCandidateFromAppearance(appearance: string): string {
  const m = appearance.match(/テーマカラー候補:\s*(#[0-9a-fA-F]{6})/);
  return m ? normalizeThemeColor(m[1]) : "";
}

/** 関係・呼び方（background.user_relationship / call_user_as）は
 * アバター管理の項目で、このアプリでは表示・編集・生成に使わない
 * （グループ等の会話の仕組みに合わないため項目ごと外した）。
 * ただしアバター管理との互換のため、保持JSON内の既存値は壊さず残し、
 * 書き出しでもそのまま出す（speech.tuning と同じ扱い）。
 * relationText はその互換保持用に保持JSONから組み立てて保存する値で、
 * 生成・表示には渡さない。書き出しフォールバック（保持JSONが無い
 * キャラ）で関係・呼び方を復元するために使う。
 * 下の見出し・適用指示は、関係ブロックを含んでいた頃の凍結
 * プロンプトを再生成で切り出すためだけに残す（regen.ts）。 */
export const RELATION_BLOCK_HEADING = "--- 利用者との関係・呼び方 ---";
export const RELATION_BLOCK_OLD_HEADING = "--- 対話相手との関係・呼び方（この相手にだけ適用する） ---";
export const RELATION_APPLICATION_LINES = [
  "以下は利用者に対してのみ適用してください。",
  "利用者の呼び方が指定されている場合は、一般的な二人称より優先してください。",
] as const;

function section(title: string, body: unknown): string | null {
if (body == null) return null;
const s = String(body).trim();
if (!s) return null;
return `「${title}」\n${s}`;
}

/**外見の
 * 正本はこの欄で、人物設定（background.text）冒頭の外見要点1文とは
 * 重複させない（指示書 settings-guide.ts 参照）。細部まで伝える
 * 必要が無ければ書かない／空にする事で調整できるよう、書かれた
 * 要素はそのまま渡し、空の要素（項目名か内容が空）は出さない。
 */
export function appearanceElements(profile: Record<string, unknown>): { key: string; value: string }[] {
const elements = objVal(objVal(profile["image_base"])["elements"]);
return Object.entries(elements)
.map(([key, value]) => ({ key: key.trim(), value: strVal(value).trim() }))
.filter((e) => e.key !== "" && e.value !== "");
}

/** avatar-profile v1.0 JSON → 設定本文＋関係・呼び方。
 * 節の見出しはフォーム表示名と統一し、順序は 名前 → 人物概要 →
 * 演じる時期・状況 → 人物設定 → 過去の出来事・思い出 → 外見の特徴 →
 * 話し方（一人称・一般的な二人称・本文・補足規則） →
 * 挨拶の例 → 反応・振る舞いの特徴 → 行動・態度の補足。
 * 利用者との関係・呼び方は設定本文に入れず relationText として分ける
 * （アバター管理互換の保持用。生成・表示には使わない）。
 * JSONキーは avatar-profile 互換のため変更しない。空の節は出さない。 */
export function profileToParts(profile: Record<string, unknown>): ProfileParts {
if (!profile || profile["format"]!== "avatar-profile") {
throw new Error("avatar-profile 形式ではないJSONです（アバター総合管理アプリの書き出しを使ってください）");
}
const bg = objVal(profile["background"]);
const parts: (string | null)[] = [];
parts.push(section("名前", profile["name"]));
parts.push(section("人物概要", profile["summary"]));
// 演じる時期・状況: portrayal_focus_status が "failed" の時は、資料に
// 当たる部分が無いと判定済みで指定は無効のため、含めない。
// 適用指示は編集者向けの括弧注記ではなく通常の文として添える。
const portrayalFocus = strVal(bg["portrayal_focus"]).trim();
if (portrayalFocus && strVal(bg["portrayal_focus_status"])!== "failed") {
parts.push(
`「演じる時期・状況」\n${portrayalFocus}\nこの時期・状況を前提に、知識、口調、態度、振る舞いを合わせてください。`,
);
}
const bgText = strVal(bg["text"]);
parts.push(section("人物設定", bgText? bgText.slice(0, 4000): ""));
parts.push(section("過去の出来事・思い出", profile["avatar_memory"]));
const appearance = appearanceElements(profile);
if (appearance.length) {
parts.push(`「外見の特徴」\n${appearance.map((e) => `${e.key}: ${e.value}`).join("\n")}`);
}
// background.link_summary は参考リンクのまとめ（アバター管理側で
// リンクから作られるメモ）であり、人物設定の補足ではないため
// 生成本文には入れない。保持JSON内の既存値はそのまま残し、
// フォームの表示・参考資料で確認・編集できる。
const relationParts: (string | null)[] = [];
relationParts.push(section("利用者との関係", bg["user_relationship"]));
relationParts.push(section("利用者の呼び方", profile["call_user_as"]));
// 話し方は1節にまとめ、一人称・一般的な二人称・本文・補足規則の順に
// 置く。本文にはラベルを付けない。話し方チューニング（speech.tuning）は
// このアプリでは使わない。保持JSON内の値は壊さず残すが、表示・生成の
// どちらにも出さない。
const speech = objVal(profile["speech"]);
const st = objVal(speech["structured"]);
const personLines = [
strVal(st["first_person"]).trim()? `一人称: ${strVal(st["first_person"]).trim()}`: null,
strVal(st["second_person"]).trim()? `一般的な二人称: ${strVal(st["second_person"]).trim()}`: null,
].filter(Boolean);
const speechBody = strVal(speech["style"]).trim();
const speechMemo = strVal(st["memo"]).trim();
const speechParts = [
personLines.length? personLines.join("\n"): null,
speechBody || null,
speechMemo? `話し方の補足規則: ${speechMemo}`: null,
].filter(Boolean);
if (speechParts.length) parts.push(`「話し方」\n${speechParts.join("\n\n")}`);
parts.push(section("挨拶の例", profile["greeting"]));
const flavor = objVal(profile["flavor"]);
const flavorLevel = flavorLevelOf(flavor);
const traitsRaw = Array.isArray(flavor["traits"])? flavor["traits"]: [];
const traits = traitsRaw
.map((t) => objVal(t))
.filter((t) => t["enabled"]!== false)
.map((t) => {
const eff = traitFrequencyOf(t, flavorLevel) ?? flavorLevel;
const ex = (Array.isArray(t["examples"])? t["examples"]: []).filter((e): e is string => typeof e === "string" &&!!e);
const scenes = (Array.isArray(t["scenes"])? t["scenes"]: []).filter((e): e is string => typeof e === "string" &&!!e);
const meta = [`頻度: ${eff}/5`, ...(scenes.length? [`出る場面: ${scenes.join("・")}`]: [])].join("、");
const label = strVal(t["label"]).trim();
return { eff, line: label? `- ${label}（${meta}）${ex.length? `（発話例: ${ex.map((e) => `「${e}」`).join(" ")}）`: ""}`: "" };
})
// 実効頻度 0 は無効同然として除外する。ラベルが空の項目も除外する。
.filter((t) => t.eff > 0 && t.line!== "")
.map((t) => t.line);
if (traits.length) {
parts.push(
`「反応・振る舞いの特徴」\n頻度は0〜5で、数値が大きいほどよく表れます。出る場面が指定されている特徴は、その場面で特に表れます。\n${traits.join("\n")}`,
);
}
// 行動・態度の補足（background.video_notes、段階統合中）: 既存データが
// ある場合のみ、反応・振る舞いの特徴の直後に出す。話し方との競合時の
// 優先は会話・小説生成の共通ルールで示す（見出しに注記は付けない）。
// 内部キー video_notes は互換のため据え置き。
parts.push(section("行動・態度の補足", bg["video_notes"]));
const settingsText = parts.filter(Boolean).join("\n\n");
if (!settingsText) throw new Error("プロフィールから設定テキストを構築できませんでした");
const name = strVal(profile["name"]).trim() || "名称なし";
return {
name,
settingsText,
relationText: relationParts.filter(Boolean).join("\n\n"),
sourceProfileId: typeof profile["id"] === "string" && profile["id"]? (profile["id"] as string): null,
sourceUpdatedAt: typeof profile["updated_at"] === "string" && profile["updated_at"]? (profile["updated_at"] as string): null,
themeColor: strVal(profile["theme_color"]),
};
}

/**
 * 保持JSONが無いキャラの書き出し用に、現在の設定から avatar-profile 形式の
 * JSONを組み立てる（exportCharactersData のフォールバック）。設定本文は
 * background.text へ入れ、関係・呼び方は保持している relationText を
 * 「利用者との関係」「利用者の呼び方」の節へ分解して入れる。旧見出し
 * （「対話相手との関係」「対話相手の呼び方」）の relationText も読む
 * （保持JSONが無く組み直されていないキャラ用）。呼び方だけ・関係だけの
 * 場合にも対応し、分解できない場合は関係欄へそのまま入れる
 * （解析できなかった既存文を空で上書きしない）。
 */
export function buildExportProfileJson(c: CharacterRow): string {
  let userRelationship = "";
  let callUserAs: string | null = null;
  const rel = c.relationText.replace(/\r\n?/g, "\n").trim();
  if (rel) {
    const relHeads = ["「利用者との関係」", "「対話相手との関係」"];
    const callHeads = ["「利用者の呼び方」", "「対話相手の呼び方」"];
    const relHead = relHeads.find((h) => rel.startsWith(h));
    const callHead = callHeads.find((h) => rel.includes(h));
    const callIdx = callHead ? rel.indexOf(callHead) : -1;
    if (relHead) {
      userRelationship = (callIdx >= 0 ? rel.slice(relHead.length, callIdx) : rel.slice(relHead.length)).trim();
      if (callHead && callIdx >= 0) callUserAs = rel.slice(callIdx + callHead.length).trim() || null;
    } else if (callHead && callIdx === 0) {
      callUserAs = rel.slice(callHead.length).trim() || null;
    } else {
      userRelationship = rel;
    }
  }
  const profile: Record<string, unknown> = {
    format: "avatar-profile",
    format_version: "1.0",
    name: c.name,
    background: {
      text: c.settingsText,
      user_relationship: userRelationship || null,
    },
    call_user_as: callUserAs,
  };
  if (c.themeColor) profile["theme_color"] = c.themeColor;
  return JSON.stringify(profile, null, 2);
}

/**
 * 関係・呼び方の既存値を source から target へそのまま移す
 * （アバター管理互換の保持）。レビュー・作り直しなど、このアプリ側の
 * 操作で既存値が消えたり書き換わったりしないようにするために使う。
 * source にキーが無い場合は target 側もキーごと消す（元の形に戻す）。
 */
export function preserveRelationFields(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): void {
  if ("call_user_as" in source) target["call_user_as"] = source["call_user_as"];
  else delete target["call_user_as"];
  const srcBg = objVal(source["background"]);
  const tgtBgRaw = target["background"];
  const tgtBg =
    tgtBgRaw && typeof tgtBgRaw === "object" && !Array.isArray(tgtBgRaw)
      ? (tgtBgRaw as Record<string, unknown>)
      : {};
  if ("user_relationship" in srcBg) tgtBg["user_relationship"] = srcBg["user_relationship"];
  else delete tgtBg["user_relationship"];
  target["background"] = tgtBg;
}

/**
 * 関係・呼び方を空（null）にする。自動作成など、このアプリで新規に
 * 作る設定にAIが関係・呼び方を書いてきても取り込まないために使う
 * （キーは avatar-profile の形として残す）。
 */
export function clearRelationFields(profile: Record<string, unknown>): void {
  profile["call_user_as"] = null;
  const bgRaw = profile["background"];
  const bg =
    bgRaw && typeof bgRaw === "object" && !Array.isArray(bgRaw)
      ? (bgRaw as Record<string, unknown>)
      : {};
  bg["user_relationship"] = null;
  profile["background"] = bg;
}

/** 表示名をアプリ全体で一意にする（重複時は連番）。 */
export async function uniqueDisplayName(db: Db, base: string, excludeId?: number): Promise<string> {
const rows = await db.select().from(schema.characters);
const taken = new Set(rows.filter((r) => r.id!== excludeId).map((r) => r.displayName));
if (!taken.has(base)) return base;
for (let i = 2; i < 1000; i++) {
const cand = `${base}${i}`;
if (!taken.has(cand)) return cand;
}
return `${base}-${Date.now()}`;
}

/** avatar-profile JSON 文字列を解釈する（形式が avatar-profile でなければ null）。
 * エラー文言は呼び出し側が文脈に合わせて出す（この関数は成否だけを返す）。 */
export function parseAvatarProfile(text: string): Record<string, unknown> | null {
  const rec = parseJsonRecord(text);
  return rec && rec["format"] === "avatar-profile" ? rec : null;
}
