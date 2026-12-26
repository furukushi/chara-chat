import { followupChecks, qualityChecks } from "./novel-quality";
import { sameTimeline } from "./novel-continuity";
import { and, asc, eq, inArray } from "drizzle-orm";
import * as schema from "./schema";
import { addAppLog } from "./app-log";
import { findCharacter, JST_OFFSET_MS, jstParts, pad2, strVal, parseJsonArray, parseJsonRecord } from "./core";
import type { Db } from "./core";
import { notifyErrorStopped, notifyNovelCompleted, notifyNovelPlanReady } from "./notify";
import { isReplyEngine, isValidModelName, normalizeReplyAi, readReplyAiSettings, replyAiLabel } from "./reply-ai";
import type { ReplyAiChoice, ReplyAiSettings } from "./reply-ai";
import { rateLimitResumeAt, isGeminiQuotaExhausted, geminiQuotaExhaustedDetail, QUOTA_EXHAUSTED_REASON } from "./rate-limit";
import { elapsedContext, formatFailureLog } from "./failure-detail";
import { JsonFormatError } from "./json-fix";
import { recordAttemptResult } from "./novel-generation";
import { isInputIncompleteText } from "./novel-prompt-budget";


// ------------------------------------------------------- 小説機能の中核
//
// 状態遷移・キュー投入・失敗処理・構想の版管理・作品メモの版管理・確定時の
// 実体化とスナップショット・推敲の進行をここへ寄せる。生成そのものは仲介が
// 行い、結果の取り込みは actions-novel-mediator.ts の completeNovelWork が
// ここで定義した完了ハンドラ（applyWorkResult）を呼ぶ。
//
// キュー規則: 1作品につき未完了の仕事は最大1件。投入は
// enqueueNovelWork が一手に担い、未完了があれば投入しない。

export type NovelRow = typeof schema.novels.$inferSelect;
export type NovelPlanRow = typeof schema.novelPlans.$inferSelect;
export type NovelWorkRow = typeof schema.novelWorkItems.$inferSelect;
export type NovelSceneRow = typeof schema.novelScenes.$inferSelect;
export type NovelChapterRow = typeof schema.novelChapters.$inferSelect;

export const NOVEL_THEMES = [
"",
"王道",
"ファンタジー",
"SF",
"現代ドラマ",
"学園",
"恋愛",
"ミステリー",
"ホラー",
"冒険",
"コメディ",
"歴史・時代物",
"日常・ほのぼの",
] as const;

export const STYLE_PRESETS = {
objective: {
label: "客観的・説明的",
description: "感情表現を抑え、事実と状況を正確に伝える文章。出来事の経緯や設定の説明が明快で、誰の目線にも寄りすぎない",
instruction: "感情表現を抑え、事実と状況を正確に伝える客観的・説明的な文体で書くこと。出来事の経緯や設定の説明を明快にし、指定の視点から把握できる事実を中心に描くこと。",
},
emotional: {
label: "叙情的",
description: "情景描写と感情の機微を豊かに描く文章。比喩や感覚的な表現が多く、余韻のある読み味になる",
instruction: "情景描写と感情の機微を豊かに描く叙情的な文体で書くこと。比喩や感覚的な表現を用い、余韻のある読み味にすること。",
},
subjective: {
label: "主観的・内面的",
description: "視点キャラの内面と感覚に密着した文章。そのキャラがどう感じ、どう受け取ったかを中心に進む",
instruction: "指定された人称のまま視点人物の感覚・思考に密着する。何に気づき、何を見落とし、どう受け取るかにその人物の価値観を映す。何を当然と流し、どこまで考え込み、いつ思考を切り上げて動くかは、本人の性格とその場の関心に合わせる。",
},
minimal: {
label: "ミニマル・簡素",
description: "短い文で描写を削ぎ落とした文章。説明を最小限にし、行間と余白で見せる",
instruction: "短い文で描写を削ぎ落としたミニマル・簡素な文体で書くこと。説明を最小限にし、行間と余白で見せること。",
},
} as const;
export type StylePresetKey = keyof typeof STYLE_PRESETS;

// 新規作成時だけ人称を決める。既存作品やレビューで指定された人称は尊重する。
export function creationPerson(style: StylePresetKey, name: string) {
  if (!name && style === "subjective") throw new Error("主観的な文体には視点キャラを指定してください");
  return name && style !== "objective" ? "first" : "third";
}

const focusedStyles = {
  objective: {
    label: "観察的",
    instruction: "視点人物の目に映る行動や状況を具体的に描き、何に目を留めるかでその人物の心情を伝える。",
  },
  subjective: STYLE_PRESETS.subjective,
  emotional: {
    label: "叙情的",
    instruction: "視点人物の心情を、その人ならではの感覚や比喩、目に映る情景の変化に重ね、余韻を残す。",
  },
  minimal: {
    label: "ミニマル",
    instruction: "視点人物が選ぶ短い言葉と動作で描き、言いよどみや会話の間に心情をにじませる。",
  },
};

export function novelStyle(key: string, name: string) {
  const styles = name ? focusedStyles : STYLE_PRESETS;
  return styles[key as StylePresetKey] ?? styles.objective;
}

export const TIER_LABELS: Record<string, string> = {
scene: "シーン級（〜2,000字）",
short: "短編（〜10,000字）",
medium: "中編（〜30,000字）",
long: "長編（30,000字～ シーン別構想）",
};

export const WORK_KIND_LABELS: Record<string, string> = {
plan: "構想生成",
plan_chapter: "構想生成（章別シーン割り）",
plan_critique: "構想の批評",
style_design: "作品の文体設計",
continuity: "状態記録・整合性検査",
plan_review: "構想の再生成",
research: "リサーチ",
// 表示専用: research のうち構想前の事前リサーチ（payload.phase="pre_plan"）。
pre_research: "事前リサーチ",
material: "執筆用資料の生成",
scene: "シーン生成",
summary: "要約生成",
polish_overall: "推敲（全体チェック）",
polish_style: "推敲（文体チェック）",
polish_fix: "推敲（修正）",
blurb: "紹介文の生成",
cover: "表紙画像の生成",
};

// ------------------------------------------------------- 構想の構造化データ

export type PlanScene = {
chapter: number | null;
purpose: string;
characters: string[];
place_time: string;
turning_point: string;
target_chars: number;
// 作中の内側の欄: シーン生成へ渡すのは設計意図
// （目的・結末・開示の真相など）ではなく、その時点で語り手が信じている
// こと・まだ済んでいない用事・今目の前にあるもの、という作中の事実だけに
// する。その材料を構想のシーン設計に持たせる欄。既存の構想（この欄が
// 無いもの）では空文字列になり、生成プロンプトでは節ごと省略する。
narrator_belief: string;
pending_errand: string;
present_surroundings: string;
timeline?: string;
source_facts?: string;
character_drive: string;
relationship_shift: string;
pace: string;
};
export type PlanChapter = { title: string; design: string};
export type PlanChar = {
kind: "main" | "added";
character_id: number | null;
name: string;
role: string;
reason: string;
profile: string;
};
export type MemoProposal = { op: "add" | "change" | "delete"; heading: string; body: string; source: string};
// 開示時期の設計: 物語の仕組みごとに、
// 語り手がそれを知る時期と、それまで語り手が信じている誤った理解を
// 構想で決める。真相と知る時期は検査側（構想の練り直し・推敲の全体
// チェックなど）だけが持ち、シーン生成へは渡さない。
// シーン生成へは、シーン設計の narrator_belief（その時点で
// 語り手が信じていること）だけが変換形として渡る。
export type PlanDisclosure = {
topic: string;
known_from: string;
false_belief: string;
};
export type PlanData = {
title: string;
synopsis: string;
ending: string;
chapters: PlanChapter[];
scenes: PlanScene[];
characters: PlanChar[];
viewpoint: { name: string; person: "first" | "third"};
// なぜこの話にしたか: AI の思考を利用者が読むための表示専用。
// シーン生成・要約・推敲のプロンプトには渡さない。
reasoning: string;
disclosures: PlanDisclosure[];
missing_info: string[];
memo_proposals: MemoProposal[];
};

// 作品メモの項目。source は出典欄: 作品ページで確認できるが、執筆用資料の
// 作成や生成プロンプトなど AI へのインプットには一切含めない（本文 body
// だけがインプットになる）。出典が無い項目では空文字列。
export type MemoItem = { id: string; heading: string; body: string; source: string; origin: "plan" | "research" | "user"};

const str = strVal;
function num(v: unknown, fallback: number): number {
return typeof v === "number" && Number.isFinite(v)? v: fallback;
}

/** 生成出力から JSON オブジェクトを取り出す（コードフェンス・前後の文を許容する）。
* 解釈できない出力は JsonFormatError（JSON形式の自動修正の対象）にする。 */
export function parseJsonObject(text: string): Record<string, unknown> {
const cleaned = text.replace(/```(?:json)?/gi, "");
const start = cleaned.indexOf("{");
const end = cleaned.lastIndexOf("}");
if (start < 0 || end <= start) throw new JsonFormatError("JSONが見つかりませんでした");
let parsed: unknown;
try {
parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
} catch (e) {
throw new JsonFormatError(`JSONとして解釈できませんでした（${e instanceof Error? e.message: String(e)}）`);
}
if (!parsed || typeof parsed!== "object" || Array.isArray(parsed)) throw new JsonFormatError("JSONオブジェクトではありません");
return parsed as Record<string, unknown>;
}

export function coerceScene(v: unknown): PlanScene {
const o = v && typeof v === "object"? (v as Record<string, unknown>): {};
return {
chapter: typeof o.chapter === "number" && Number.isFinite(o.chapter)? o.chapter: null,
purpose: str(o.purpose),
characters: Array.isArray(o.characters)? o.characters.filter((x): x is string => typeof x === "string"): [],
place_time: str(o.place_time),
turning_point: str(o.turning_point),
target_chars: num(o.target_chars, 2000),
narrator_belief: str(o.narrator_belief),
pending_errand: str(o.pending_errand),
present_surroundings: str(o.present_surroundings),
timeline: str(o.timeline).trim(),
source_facts: str(o.source_facts),
character_drive: str(o.character_drive),
relationship_shift: str(o.relationship_shift),
pace: str(o.pace),
};
}

/** 構想生成の構造化出力を PlanData へ検証・変換する。解釈できない場合は例外。
* 出力仕様（PLAN_JSON_SPEC）の必須キーが欠けている・型が違う出力は
* JsonFormatError にし、JSON形式の自動修正（1回）の対象にする。 */
export function parsePlanOutput(text: string): PlanData {
const o = parseJsonObject(text);
const invalid: string[] = [];
for (const key of ["title", "synopsis", "ending", "reasoning"]) {
if (typeof o[key]!== "string") invalid.push(`${key}（文字列）`);
}
for (const key of ["chapters", "scenes", "characters", "disclosures", "missing_info", "memo_proposals"]) {
if (!Array.isArray(o[key])) invalid.push(`${key}（配列）`);
}
const vpRaw = o.viewpoint;
if (!vpRaw || typeof vpRaw!== "object" || Array.isArray(vpRaw)) {
invalid.push("viewpoint（オブジェクト）");
} else {
const v = vpRaw as Record<string, unknown>;
if (typeof v.name!== "string") invalid.push("viewpoint.name（文字列）");
if (v.person!== "first" && v.person!== "third") invalid.push('viewpoint.person（"first" または "third"）');
}
if (invalid.length) {
throw new JsonFormatError(`必須項目が欠けているか、型が違います: ${invalid.join("、")}`);
}
const vp = o.viewpoint && typeof o.viewpoint === "object"? (o.viewpoint as Record<string, unknown>): {};
const characters: PlanChar[] = (Array.isArray(o.characters)? o.characters: []).map((v) => {
const c = v && typeof v === "object"? (v as Record<string, unknown>): {};
return {
kind: c.kind === "added"? "added": "main",
character_id: typeof c.character_id === "number"? c.character_id: null,
name: str(c.name),
role: str(c.role),
reason: str(c.reason),
profile: str(c.profile),
};
});
const proposals: MemoProposal[] = (Array.isArray(o.memo_proposals)? o.memo_proposals: []).map((v) => {
const p = v && typeof v === "object"? (v as Record<string, unknown>): {};
return {
op: p.op === "change" || p.op === "delete"? p.op: "add",
heading: str(p.heading),
body: str(p.body),
source: str(p.source),
};
});
const data: PlanData = {
title: str(o.title),
synopsis: str(o.synopsis),
ending: str(o.ending),
chapters: (Array.isArray(o.chapters)? o.chapters: []).map((v) => {
const c = v && typeof v === "object"? (v as Record<string, unknown>): {};
return { title: str(c.title), design: str(c.design)};
}),
scenes: (Array.isArray(o.scenes)? o.scenes: []).map(coerceScene),
characters: characters.filter((c) => c.name),
viewpoint: {
name: str(vp.name),
person: vp.person === "first"? "first": "third",
},
reasoning: str(o.reasoning),
disclosures: (Array.isArray(o.disclosures)? o.disclosures: [])
.map((v) => {
const d = v && typeof v === "object"? (v as Record<string, unknown>): {};
return { topic: str(d.topic), known_from: str(d.known_from), false_belief: str(d.false_belief)};
})
.filter((d) => d.topic),
missing_info: Array.isArray(o.missing_info)? o.missing_info.filter((x): x is string => typeof x === "string"): [],
memo_proposals: proposals.filter((p) => p.heading),
};
if (!data.synopsis.trim() || !data.scenes.length || data.scenes.some((scene) => !scene.turning_point.trim())) {
throw new JsonFormatError("構想にはあらすじと、出来事を含むシーンが1件以上必要です");
}
return data;
}

/** 保存済みの構想版（行＋登場キャラ行）を PlanData へ戻す。 */
export async function planDataFromRow(db: Db, plan: NovelPlanRow): Promise<PlanData> {
const chars = await db
.select()
.from(schema.novelPlanCharacters)
.where(eq(schema.novelPlanCharacters.planId, plan.id))
.orderBy(asc(schema.novelPlanCharacters.id));
return {
title: plan.titleDraft,
synopsis: plan.synopsis,
ending: plan.ending,
chapters: parseJsonArraySafe<PlanChapter>(plan.chaptersJson),
// 旧版の構想JSONには作中の内側の欄（narrator_belief 等）が無いため、
// coerceScene で空文字列に寄せてから返す（表示・差分・生成の全経路で
// 欄の有無を気にしなくてよいようにする）。
scenes: parseJsonArraySafe<unknown>(plan.scenesJson).map(coerceScene),
characters: chars.map((c) => ({
kind: c.kind,
character_id: c.characterId,
name: c.name,
role: c.role,
reason: c.reason,
profile: c.profile,
})),
viewpoint: { name: plan.viewpointName, person: plan.viewpointPerson},
reasoning: plan.reasoning,
disclosures: parseJsonArraySafe<PlanDisclosure>(plan.disclosuresJson),
missing_info: parseJsonArraySafe<string>(plan.missingInfoJson),
memo_proposals: [],
};
}

export function parseJsonArraySafe<T>(text: string): T[] {
return parseJsonArray(text, (_x): _x is T => true);
}
export function parseJsonObjectSafe(text: string): Record<string, unknown> {
return parseJsonRecord(text) ?? {};
}

export type PlanDiffEntry = { item: string; change: "追加" | "変更" | "削除"; before: string; after: string};

/** 構想の項目単位差分を機械的に計算する（文章単位の差分は出さない）。 */
export function diffPlans(before: PlanData, after: PlanData): PlanDiffEntry[] {
const diffs: PlanDiffEntry[] = [];
const scalar = (item: string, b: string, a: string) => {
if (b === a) return;
if (!b && a) diffs.push({ item, change: "追加", before: "", after: a});
else if (b &&!a) diffs.push({ item, change: "削除", before: b, after: ""});
else diffs.push({ item, change: "変更", before: b, after: a});
};
scalar("タイトル", before.title, after.title);
scalar("あらすじ", before.synopsis, after.synopsis);
scalar("結末", before.ending, after.ending);
scalar(
"視点",
`${before.viewpoint.name}（${before.viewpoint.person === "first"? "一人称": "三人称"}）`,
`${after.viewpoint.name}（${after.viewpoint.person === "first"? "一人称": "三人称"}）`,
);
scalar("なぜこの話にしたか", before.reasoning, after.reasoning);
const disclosureText = (d: PlanDisclosure) =>
`${d.topic}（語り手が知る時期: ${d.known_from}／それまでの誤った理解: ${d.false_belief}）`;
const maxDi = Math.max(before.disclosures.length, after.disclosures.length);
for (let i = 0; i < maxDi; i++) {
const b = before.disclosures[i];
const a = after.disclosures[i];
if (b && a) scalar(`開示の設計${i + 1}`, disclosureText(b), disclosureText(a));
else if (a) diffs.push({ item: `開示の設計${i + 1}`, change: "追加", before: "", after: disclosureText(a)});
else if (b) diffs.push({ item: `開示の設計${i + 1}`, change: "削除", before: disclosureText(b), after: ""});
}
const chapterText = (c: PlanChapter) => `${c.title}: ${c.design}`;
const maxCh = Math.max(before.chapters.length, after.chapters.length);
for (let i = 0; i < maxCh; i++) {
const b = before.chapters[i];
const a = after.chapters[i];
if (b && a) scalar(`章立て 第${i + 1}章`, chapterText(b), chapterText(a));
else if (a) diffs.push({ item: `章立て 第${i + 1}章`, change: "追加", before: "", after: chapterText(a)});
else if (b) diffs.push({ item: `章立て 第${i + 1}章`, change: "削除", before: chapterText(b), after: ""});
}
const sceneText = (s: PlanScene) =>
`${s.purpose}（${s.timeline || "W1"}／採用資料: ${s.source_facts || "なし"}／登場: ${s.characters.join("、")}／場所と時間: ${s.place_time}／転換点: ${s.turning_point}／目安 ${s.target_chars}字${s.narrator_belief? `／語り手が信じていること: ${s.narrator_belief}`: ""}${s.pending_errand? `／まだ済んでいない用事: ${s.pending_errand}`: ""}${s.character_drive ? `／動機・葛藤: ${s.character_drive}` : ""}${s.relationship_shift ? `／関係の変化: ${s.relationship_shift}` : ""}${s.pace ? `／緩急: ${s.pace}` : ""}${s.present_surroundings? `／今、目の前にあるもの: ${s.present_surroundings}`: ""}）`;
const maxSc = Math.max(before.scenes.length, after.scenes.length);
for (let i = 0; i < maxSc; i++) {
const b = before.scenes[i];
const a = after.scenes[i];
if (b && a) scalar(`シーン${i + 1}`, sceneText(b), sceneText(a));
else if (a) diffs.push({ item: `シーン${i + 1}`, change: "追加", before: "", after: sceneText(a)});
else if (b) diffs.push({ item: `シーン${i + 1}`, change: "削除", before: sceneText(b), after: ""});
}
const charText = (c: PlanChar) =>
`${c.name}（${c.kind === "main"? "メイン": "AI追加"}／役割: ${c.role}${c.reason? `／追加理由: ${c.reason}`: ""}）`;
const bNames = new Map(before.characters.map((c) => [c.name, c]));
const aNames = new Map(after.characters.map((c) => [c.name, c]));
for (const [name, a] of aNames) {
const b = bNames.get(name);
if (!b) diffs.push({ item: `登場キャラ ${name}`, change: "追加", before: "", after: charText(a)});
else if (charText(b)!== charText(a)) diffs.push({ item: `登場キャラ ${name}`, change: "変更", before: charText(b), after: charText(a)});
}
for (const [name, b] of bNames) {
if (!aNames.has(name)) diffs.push({ item: `登場キャラ ${name}`, change: "削除", before: charText(b), after: ""});
}
const bMissing = before.missing_info.join("\n");
const aMissing = after.missing_info.join("\n");
if (bMissing!== aMissing) scalar("不足情報", bMissing, aMissing);
return diffs;
}

// ------------------------------------------------------- 基本取得

export async function getNovelOrThrow(db: Db, novelId: number): Promise<NovelRow> {
const rows = await db.select().from(schema.novels).where(eq(schema.novels.id, novelId));
const n = rows[0];
if (!n) throw new Error("作品が見つかりません");
return n;
}

export async function getPlanById(db: Db, planId: number | null): Promise<NovelPlanRow | null> {
if (planId == null) return null;
const rows = await db.select().from(schema.novelPlans).where(eq(schema.novelPlans.id, planId));
return rows[0]?? null;
}

export async function getLatestMemo(db: Db, novelId: number) {
const rows = await db
.select()
.from(schema.novelMemos)
.where(eq(schema.novelMemos.novelId, novelId))
.orderBy(asc(schema.novelMemos.version));
return rows[rows.length - 1]?? null;
}

/** 指定した版番号の作品メモを返す（無ければ null）。 */
export async function getMemoByVersion(db: Db, novelId: number, version: number) {
const rows = await db
.select()
.from(schema.novelMemos)
.where(and(eq(schema.novelMemos.novelId, novelId), eq(schema.novelMemos.version, version)));
return rows[0]?? null;
}

/**
 * 確定前メモ（確定時に凍結したメモ）の項目を返す。未凍結の作品では null。
 * 凍結版番号が 0（確定時点でメモが無かった）や該当版が無い場合は空配列。
 * 確定前メモは表示（「確定時のメモ」）と複製の引き継ぎ専用で、生成・
 * 執筆用資料などの参照には使わない（それらは最新版＝確定後メモを使う）。
 */
export async function frozenMemoItems(db: Db, novel: NovelRow): Promise<MemoItem[] | null> {
if (novel.frozenMemoVersion == null) return null;
if (novel.frozenMemoVersion <= 0) return [];
const row = await getMemoByVersion(db, novel.id, novel.frozenMemoVersion);
return memoItemsOf(row);
}

export function memoItemsOf(memo: { itemsJson: string} | null): MemoItem[] {
if (!memo) return [];
return parseJsonArraySafe<MemoItem>(memo.itemsJson)
.filter((i) => i && typeof i.heading === "string" && typeof i.body === "string")
.map((i) => ({...i, source: typeof i.source === "string"? i.source: ""}));
}

/**
 * 本文に併記された出典の記述を本文から切り離す（既存データの移行と、
 * リサーチ結果が本文へ出典を混ぜて返してきた場合の防御に使う）。
 * 対象は、出典である根拠が明確なものだけに限る: 「出典：」等の明示
 * ラベル、明確なURL、日付付きの調査表記（「（日付＋調査）」形式）と、
 * 行頭の「出典：…」の行。
 * 英数字だけの括弧書き（例:「合言葉（OPEN）を覚える。」）や、「調査」を
 * 含むだけの括弧書き（例:「彼は隊長（調査担当）だ。」）は通常の文章
 * として残す。情報源名だけの括弧書きも、ラベル・URL・日付が無ければ
 * 出典とはみなさない（誤って本文を削るより、出典が本文に残る方を選ぶ）。
 * 切り離した記述は source として返し、本文からは取り除く。
 */
export function splitSourceFromBody(body: string): { body: string; source: string} {
const sources: string[] = [];
let cleaned = body;
// 行頭の「出典：…」等の行を切り離す。
cleaned = cleaned
.split("\n")
.filter((line) => {
const t = line.trim();
if (/^(出典|情報源|参照元|引用元|参考資料|ソース)\s*[:：]/.test(t)) {
sources.push(t);
return false;
}
return true;
})
.join("\n");
// 出典を示す括弧書きを切り離す。括弧の中に別の括弧が入っている場合
// （例: 「（出典：…情報源名『項目名（補足）』ほか…）」）でも途中で切れない
// よう、入れ子の深さを数えて対応する閉じ括弧までを1つの括弧書きとする。
const isSourceParenthetical = (inner: string): boolean => {
const t = inner.trim();
if (t.length > 200) return false;
// 明示ラベル（「（出典：…）」「（情報源：…）」「（調査日：…）」等）。
if (/^(出典|情報源|参照元|引用元|参考資料|ソース|調査日|閲覧日|確認日)\s*[:：]/.test(t)) return true;
// 明確なURL（括弧書きの先頭、または空白の後にURLがあるもの）。
// 文章の途中にURLが埋め込まれただけの括弧書きは通常の文章として残す。
if (!t.includes("。") && /(^|[\s　])https?:\/\/[^\s）]+/.test(t)) return true;
// 日付付きの調査・確認・閲覧表記（「（日付＋調査）」
// 「（年月日＋調査時点）」「（調査：日付）」形式）。
// 「調査」を含むだけ（「（調査担当）」等）は対象にしない。
const date = "(?:\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}|\\d{4}年\\d{1,2}月\\d{1,2}日)";
if (new RegExp(`${date}\\s*(?:調査|確認|閲覧)(?:時点|日)?(?=$|[、，,・／/\\s　])`).test(t)) return true;
if (new RegExp(`^(?:調査|確認|閲覧)\\s*[:：]\\s*${date}`).test(t)) return true;
return false;
};
{
let out = "";
let i = 0;
while (i < cleaned.length) {
if (cleaned[i] !== "（") {
out += cleaned[i];
i++;
continue;
}
let depth = 1;
let j = i + 1;
while (j < cleaned.length && depth > 0) {
if (cleaned[j] === "（") depth++;
else if (cleaned[j] === "）") depth--;
j++;
}
if (depth !== 0) {
out += cleaned[i];
i++;
continue;
}
const inner = cleaned.slice(i + 1, j - 1);
if (isSourceParenthetical(inner)) {
sources.push(inner.trim());
i = j;
continue;
}
out += cleaned.slice(i, j);
i = j;
}
cleaned = out;
}
// 取り除いた跡の体裁を整える（句読点前の空白・空行の連続を除く）。
cleaned = cleaned
.replace(/[ \t]+([。、])/g, "$1")
.replace(/\n{3,}/g, "\n\n")
.trim();
return { body: cleaned, source: sources.join("／")};
}

export async function novelMainCharacters(db: Db, novelId: number) {
return db
.select()
.from(schema.novelMainCharacters)
.where(eq(schema.novelMainCharacters.novelId, novelId))
.orderBy(asc(schema.novelMainCharacters.sortOrder));
}

/** 作品で使うAI（作品指定があればそれ、無ければ全体設定）。 */
export async function resolveNovelAi(db: Db, novel: NovelRow): Promise<ReplyAiSettings> {
const global = await readReplyAiSettings(db);
// 作品指定のエンジンがあればそれを使い、モデルは作品指定（自由入力の
// モデル名を含む）があればそれ、無ければ全体設定のそのエンジン用
// モデルを使う。
// エンジン指定が無い作品は全体設定をそのまま使う（作品の model 列は
// エンジン指定とセットでのみ意味を持つ）。
if (!isReplyEngine(novel.engine)) return global;
const engine = novel.engine;
const model = isValidModelName(novel.model)
? novel.model
: engine === "copilot"
? global.copilotModel
: engine === "codex"
? global.codexModel
: engine === "gemini"
? global.geminiModel
: engine === "antigravity"
? global.antigravityModel
: global.claudeModel;
return { engine, model, claudeModel: global.claudeModel, copilotModel: global.copilotModel, codexModel: global.codexModel, geminiModel: global.geminiModel, antigravityModel: global.antigravityModel };
}

/** 確定済み作品ではスナップショットのAIを使う。 */
export async function snapshotAi(db: Db, novel: NovelRow): Promise<ReplyAiChoice | null> {
const rows = await db.select().from(schema.novelSnapshots).where(eq(schema.novelSnapshots.novelId, novel.id));
const s = rows[0];
if (!s) return null;
return normalizeReplyAi(s.engine, s.model);
}

// ------------------------------------------------------- 削除キャラの検出

/**
* 確定前に削除された登録キャラ（メイン／AI追加）を検出する。
* 確定済みの作品はスナップショットで生成を続けられるため対象外。
*/
export async function missingCharacters(
db: Db,
novel: NovelRow,
): Promise<{ character_id: number; name: string; kind: "main" | "added"}[]> {
if (novel.confirmedPlanId!= null) return [];
const out: { character_id: number; name: string; kind: "main" | "added"}[] = [];
const mains = await novelMainCharacters(db, novel.id);
for (const m of mains) {
const c = await findCharacter(db, m.characterId);
if (!c) out.push({ character_id: m.characterId, name: `（削除済みのキャラクター #${m.characterId}）`, kind: "main"});
}
const plan = await getPlanById(db, novel.currentPlanId);
if (plan) {
const chars = await db.select().from(schema.novelPlanCharacters).where(eq(schema.novelPlanCharacters.planId, plan.id));
for (const c of chars) {
if (c.characterId == null) continue;
if (out.some((x) => x.character_id === c.characterId)) continue;
const found = await findCharacter(db, c.characterId);
if (!found) out.push({ character_id: c.characterId, name: c.name, kind: "added"});
}
}
return out;
}

// ------------------------------------------------------- キュー

export async function unfinishedWork(db: Db, novelId: number): Promise<NovelWorkRow | null> {
const rows = await db
.select()
.from(schema.novelWorkItems)
.where(
and(
eq(schema.novelWorkItems.novelId, novelId),
inArray(schema.novelWorkItems.status, ["pending", "processing", "auth_wait", "rate_wait"]),
),
)
.orderBy(asc(schema.novelWorkItems.id));
return rows[0]?? null;
}

/**
 * 使用量上限の制限待ち（rate_wait）中の小説の仕事のうち、
 * 再開予定時刻（失敗の詳細のリセット時刻。解釈できなければ保留から
 * 60分後）を過ぎたものを pending へ戻す。signal.ts の見張り
 * （sweepNovels）と仲介の仕事取得（getNovelWorkItems）の両方から呼び、
 * 戻した件数を返す。全工程（構想・リサーチ・資料・シーン・要約・推敲・
 * 紹介文・表紙）共通で、制限待ちは工程ごとの失敗規則（自動再試行の
 * 回数）には数えない。ただし Gemini のクレジット不足・クォータ枯渇
 * （待っても復帰しない使用制限）で制限待ちに入っている仕事は、
 * 再開予定を待たず quota_exhausted のエラーとして要対応で止める
 * （確定させた件数も戻り値に含める。画面更新の判定用）。
 */
export async function releaseDueRateHeldNovelWork(db: Db): Promise<number> {
const now = Date.now();
const held = await db
.select()
.from(schema.novelWorkItems)
.where(eq(schema.novelWorkItems.status, "rate_wait"));
let released = 0;
for (const w of held) {
if (isGeminiQuotaExhausted(w.failEngine, w.failReason || "rate_limited", w.failDetail)) {
const detail = geminiQuotaExhaustedDetail(w.failDetail);
const claimed = await db
.update(schema.novelWorkItems)
.set({ status: "failed", failReason: QUOTA_EXHAUSTED_REASON, failDetail: detail, failEngine: "gemini", finishedAt: new Date(now) })
.where(and(eq(schema.novelWorkItems.id, w.id), eq(schema.novelWorkItems.status, "rate_wait")))
.returning({ id: schema.novelWorkItems.id});
if (!claimed.length) continue;
await recordAttemptResult(db, w, "failed", `${QUOTA_EXHAUSTED_REASON}: ${detail}`);
await appendNovelWorkLog(
db,
w,
"失敗",
formatFailureLog({
reason: QUOTA_EXHAUSTED_REASON,
engine: "gemini",
detail,
context: novelFailureContext(w),
note: "制限待ちにしていた使用制限が、クレジットを増やすか上限・課金設定を見直さない限り復帰しない種類のため、再試行せずエラーとして止めました。",
}),
);
const novelRows = await db.select().from(schema.novels).where(eq(schema.novels.id, w.novelId));
if (novelRows[0]) await handleWorkFailure(db, novelRows[0], w, QUOTA_EXHAUSTED_REASON, detail);
released += 1;
continue;
}
const heldAt = (w.finishedAt ?? w.createdAt).getTime();
if (now < rateLimitResumeAt(w.failDetail, heldAt)) continue;
const res = await db
.update(schema.novelWorkItems)
.set({ status: "pending", startedAt: null, kickCount: 0, lastKickAt: new Date(now), failEngine: "" })
.where(and(eq(schema.novelWorkItems.id, w.id), eq(schema.novelWorkItems.status, "rate_wait")))
.returning({ id: schema.novelWorkItems.id});
released += res.length;
}
return released;
}

/** 仕事を1件だけ投入する。未完了の仕事が既にあれば投入せず null を返す。 */
export async function enqueueNovelWork(
db: Db,
novelId: number,
kind: NovelWorkRow["kind"],
payload: Record<string, unknown>,
): Promise<number | null> {
if (await unfinishedWork(db, novelId)) return null;
const ins = await db
.insert(schema.novelWorkItems)
.values({ novelId, kind, payloadJson: JSON.stringify(payload), status: "pending"})
.returning({ id: schema.novelWorkItems.id});
return ins[0]!.id;
}

/** 未完了の仕事を取り消す（処理中のものは書き戻しが受理されなくなる）。 */
export async function cancelUnfinishedWork(db: Db, novelId: number) {
await db
.update(schema.novelWorkItems)
.set({ status: "cancelled", finishedAt: new Date()})
.where(
and(
eq(schema.novelWorkItems.novelId, novelId),
inArray(schema.novelWorkItems.status, ["pending", "processing", "auth_wait", "rate_wait"]),
),
);
}

// ------------------------------------------------------- 全体ログ

/** 小説の生成ログ（プロンプト）を仕事単位で1回だけ記録する。 */
export async function ensureNovelWorkLog(
db: Db,
novel: NovelRow,
work: NovelWorkRow,
ai: ReplyAiChoice,
systemPrompt: string,
userPrompt: string,
) {
const existing = await db
.select()
.from(schema.appLogs)
.where(
and(
eq(schema.appLogs.kind, "novel"),
eq(schema.appLogs.relatedType, "novel_work"),
eq(schema.appLogs.relatedId, work.id),
),
);
if (existing.length) return;
await addAppLog(
db,
"novel",
`小説: 「${novel.title || "（タイトル未定）"}」${WORK_KIND_LABELS[work.kind]?? work.kind}【${replyAiLabel(ai)}】`,
`--- システムプロンプト ---\n${systemPrompt}\n\n--- ユーザープロンプト ---\n${userPrompt}`,
"novel_work",
work.id,
);
}

/** 小説生成失敗の切り分け文脈（全体ログ用）。 */
export function novelFailureContext(work: NovelWorkRow): string[] {
  return [
    `対象: work_id=${work.id}（novel_id=${work.novelId}、工程: ${work.kind}、失敗前の状態: ${work.status}）`,
    elapsedContext("投入時刻", work.createdAt),
    elapsedContext("開始時刻", work.startedAt),
    `仲介の叩き直し回数: ${work.kickCount}`,
  ];
}

/** 小説の生成ログへ追記する（生レスポンス／失敗理由）。 */
export async function appendNovelWorkLog(db: Db, work: NovelWorkRow, sectionTitle: string, text: string) {
const rows = await db
.select()
.from(schema.appLogs)
.where(
and(
eq(schema.appLogs.kind, "novel"),
eq(schema.appLogs.relatedType, "novel_work"),
eq(schema.appLogs.relatedId, work.id),
),
);
const log = rows[rows.length - 1];
if (log) {
await db
.update(schema.appLogs)
.set({ body: `${log.body}\n\n--- ${sectionTitle} ---\n${text}`})
.where(eq(schema.appLogs.id, log.id));
return;
}
// プロンプトのログが無い（保持上限で消えた等）場合も、追記内容だけは
// 全体ログに残す（JSON形式の修正指示の記録を落とさないため）。
const novelRows = await db.select().from(schema.novels).where(eq(schema.novels.id, work.novelId));
const novel = novelRows[0];
await addAppLog(
db,
"novel",
`小説: 「${novel?.title || "（タイトル未定）"}」${WORK_KIND_LABELS[work.kind]?? work.kind}`,
`--- ${sectionTitle} ---\n${text}`,
"novel_work",
work.id,
);
}

/** 仕事のプロンプト記録（全体ログ本文）を返す。版・シーン行の prompt_text 用。 */
export async function novelWorkPromptText(db: Db, workId: number): Promise<string> {
const rows = await db
.select()
.from(schema.appLogs)
.where(
and(
eq(schema.appLogs.kind, "novel"),
eq(schema.appLogs.relatedType, "novel_work"),
eq(schema.appLogs.relatedId, workId),
),
);
return rows[rows.length - 1]?.body?? "";
}

// ------------------------------------------------------- 失敗の記録

export async function setNovelFail(
db: Db,
novelId: number,
stage: string,
target: string,
reason: string,
detail: string,
needsAttention: boolean,
) {
// 要対応（needsAttention）への遷移は、自動再生成・JSON形式の自動修正を
// 使い切って止まった状態。遷移した時だけ全体設定「エラーが出た時に
// Museに通知する」（既定 ON）に従って通知する。再試行待ち
// （needsAttention=false）や、既に要対応のままの再記録では通知しない。
const before = needsAttention
? (await db.select().from(schema.novels).where(eq(schema.novels.id, novelId)))[0]
: undefined;
await db
.update(schema.novels)
.set({
failStage: stage,
failTarget: target,
failReason: reason,
failDetail: detail.slice(0, 4000),
needsAttention: needsAttention? 1: 0,
updatedAt: new Date(),
})
.where(eq(schema.novels.id, novelId));
if (before && before.needsAttention !== 1) {
const stageLabel = WORK_KIND_LABELS[stage];
const what =
stage === "character_deleted"
? `小説「${before.title || "（タイトル未定）"}」の構想確定（削除されたキャラ: ${target}）`
: `小説「${before.title || "（タイトル未定）"}」の${stageLabel ?? target}${stageLabel && target && target !== stageLabel ? `（${target}）` : ""}`;
await notifyErrorStopped(db, {
key: `novel-attention:${novelId}:${stage}:${reason}:${before.updatedAt.getTime()}`,
what,
reason,
detail,
hint: "要対応の状態で止まっています。アプリの作品ページから再試行できます。",
});
}
}

export async function clearNovelFail(db: Db, novelId: number) {
await db
.update(schema.novels)
.set({ failStage: "", failTarget: "", failReason: "", failDetail: "", needsAttention: 0, updatedAt: new Date()})
.where(eq(schema.novels.id, novelId));
}

export async function updateNovel(db: Db, novelId: number, patch: Partial<NovelRow>) {
await db
.update(schema.novels)
.set({...patch, updatedAt: new Date()})
.where(eq(schema.novels.id, novelId));
}

// ------------------------------------------------------- 生成間隔

/** 次回生成予定時刻を計算する（起点は前回生成の完了時刻）。 */
export function computeNextRunAt(novel: NovelRow, fromMs: number): number | null {
if (novel.lengthTier === "scene" || novel.intervalKind === "immediate") return null;
if (novel.intervalKind === "minutes") {
return fromMs + (novel.intervalMinutes?? 60) * 60 * 1000;
}
// weekly: 指定曜日・時刻（JST）のうち起点より後で最も近いもの。
const weekdays = parseJsonArraySafe<number>(novel.weeklyWeekdays).filter((d) => d >= 0 && d <= 6);
const m = /^(\d{1,2}):(\d{2})$/.exec(novel.weeklyTime);
if (!weekdays.length ||!m) return fromMs + 7 * 24 * 60 * 60 * 1000;
const hh = Number(m[1]);
const mm = Number(m[2]);
const base = jstParts(fromMs);
for (let add = 0; add <= 8; add++) {
const dayMs = Date.UTC(base.year, base.month - 1, base.day + add, hh, mm) - JST_OFFSET_MS;
if (dayMs <= fromMs) continue;
const wd = new Date(dayMs + JST_OFFSET_MS).getUTCDay();
if (weekdays.includes(wd)) return dayMs;
}
return fromMs + 7 * 24 * 60 * 60 * 1000;
}

/** 失敗時の再試行間隔（作品の生成間隔と1日のうち短い方）。 */
export function retryDelayMs(novel: NovelRow): number {
const day = 24 * 60 * 60 * 1000;
if (novel.intervalKind === "minutes") return Math.min((novel.intervalMinutes?? 60) * 60 * 1000, day);
return day;
}

export function nextRunLabel(novel: NovelRow): string {
if (!novel.nextRunAt) return "";
const p = jstParts(novel.nextRunAt.getTime());
return `${p.month}/${p.day} ${pad2(p.hours)}:${pad2(p.minutes)}`;
}

// ------------------------------------------------------- 作品メモ

let memoItemSeq = 0;
export function newMemoItemId(): string {
memoItemSeq += 1;
return `m${Date.now().toString(36)}${memoItemSeq}`;
}

/** 構想の追記提案を作品メモへ取り込む（ユーザーが直接編集した項目とリサーチ由来の項目は上書きしない）。 */
export function applyMemoProposals(items: MemoItem[], proposals: MemoProposal[]): { items: MemoItem[]; changed: string[]} {
const next = [...items];
const changed: string[] = [];
for (const p of proposals) {
const idx = next.findIndex((i) => i.heading === p.heading);
if (p.op === "add") {
if (idx >= 0) continue;
next.push({ id: newMemoItemId(), heading: p.heading, body: p.body, source: p.source, origin: "plan"});
changed.push(`追加: ${p.heading}`);
} else if (p.op === "change") {
if (idx < 0) continue;
const cur = next[idx]!;
if (cur.origin!== "plan") continue;
next[idx] = {...cur, body: p.body, source: p.source? p.source: cur.source};
changed.push(`変更: ${p.heading}`);
} else {
if (idx < 0) continue;
const cur = next[idx]!;
if (cur.origin!== "plan") continue;
next.splice(idx, 1);
changed.push(`削除: ${p.heading}`);
}
}
return { items: next, changed};
}

/** 作品メモの新しい版を作る。変更が無ければ null。
 * force=true の時は内容が最新版と同じでも新しい版を作る（構想確定時の
 * 確定後メモへの複製で使う: 内容が同一でも「確定後の初版」として版を
 * 分ける必要があるため）。 */
export async function createMemoVersion(
db: Db,
novelId: number,
items: MemoItem[],
changeKind: "plan" | "research" | "review" | "user" | "revert" | "confirm",
intent: string,
diffSummary: string,
promptText = "",
rawResponse = "",
force = false,
): Promise<number | null> {
const latest = await getLatestMemo(db, novelId);
const latestItems = memoItemsOf(latest);
if (!force && JSON.stringify(latestItems) === JSON.stringify(items) && latest) return latest.version;
const version = (latest?.version?? 0) + 1;
await db.insert(schema.novelMemos).values({
novelId,
version,
itemsJson: JSON.stringify(items),
changeKind,
intent,
diffSummary,
promptText,
rawResponse,
});
return version;
}

// ------------------------------------------------------- 構想の保存と確定

/** 構想の新しい版を保存し、作品の現在版にする。タイトル・作品メモ提案も反映する。 */
export async function savePlanVersion(
db: Db,
novel: NovelRow,
data: PlanData,
work: NovelWorkRow,
opts: { allowTitleOverwrite: boolean},
): Promise<NovelPlanRow> {
const existing = await db
.select({ version: schema.novelPlans.version})
.from(schema.novelPlans)
.where(eq(schema.novelPlans.novelId, novel.id))
.orderBy(asc(schema.novelPlans.version));
const version = (existing[existing.length - 1]?.version?? 0) + 1;
// 作品メモへの追記提案を取り込む（正本は作品メモ側）。
let memoVersion = (await getLatestMemo(db, novel.id))?.version?? 0;
if (data.memo_proposals.length) {
const latest = await getLatestMemo(db, novel.id);
const { items, changed} = applyMemoProposals(memoItemsOf(latest), data.memo_proposals);
if (changed.length) {
memoVersion =
(await createMemoVersion(db, novel.id, items, "plan", "構想生成・再生成に伴う作品メモへの追記提案", changed.join("／")))??
memoVersion;
}
}
const promptText = await novelWorkPromptText(db, work.id);
const ins = await db
.insert(schema.novelPlans)
.values({
novelId: novel.id,
version,
titleDraft: data.title,
synopsis: data.synopsis,
ending: data.ending,
chaptersJson: JSON.stringify(data.chapters),
scenesJson: JSON.stringify(data.scenes),
viewpointName: data.viewpoint.name,
viewpointPerson: data.viewpoint.person,
reasoning: data.reasoning,
disclosuresJson: JSON.stringify(data.disclosures),
missingInfoJson: JSON.stringify(data.missing_info),
memoVersionApplied: memoVersion,
promptText,
rawResponse: "",
})
.returning();
const plan = ins[0]!;
for (const c of data.characters) {
await db.insert(schema.novelPlanCharacters).values({
planId: plan.id,
kind: c.kind,
characterId: c.character_id,
name: c.name,
role: c.role,
reason: c.reason,
profile: c.profile,
});
}
const patch: Partial<NovelRow> = { currentPlanId: plan.id, viewpointName: plan.viewpointName, viewpointPerson: plan.viewpointPerson };
if (data.title && (novel.titleEdited === 0 || opts.allowTitleOverwrite)) {
patch.title = data.title;
if (opts.allowTitleOverwrite) patch.titleEdited = 0;
}
await updateNovel(db, novel.id, patch);
return plan;
}

// 長編の初回だけは、後続章の詳細を plan_chapter で補う。
export function validateSceneCoverage(data: PlanData, tier: string, initial = false) {
const count = data.chapters.length;
if (tier === "scene" && data.scenes.length !== 1) throw new JsonFormatError("シーン級は1場面にしてください");
if ((tier === "long" || tier === "medium") && !count) throw new JsonFormatError("中長編の章立てがありません");
let last = 0;
for (const scene of data.scenes) {
  const n = scene.chapter;
  if (!count && n == null) continue;
  if (n == null || !Number.isInteger(n) || n < 1 || n > count || n < last || n > last + 1) {
    throw new JsonFormatError("シーンの章番号は第1章から章立て順に、抜けなく指定してください");
  }
  last = n;
}
if (!data.scenes.length || (last < count && !(initial && tier === "long"))) {
  throw new JsonFormatError("全章にシーン割りが必要です");
}
}

export async function appendPlanScenes(db: Db, plan: NovelPlanRow, scenes: PlanScene[]) {
const current = parseJsonArraySafe<unknown>(plan.scenesJson).map(coerceScene);
const merged = [...current,...scenes];
await db
.update(schema.novelPlans)
.set({ scenesJson: JSON.stringify(merged)})
.where(eq(schema.novelPlans.id, plan.id));
}

/**
 * 構想生成の前段（事前リサーチ）: テーマ・物語の種・メインキャラ設定から、
 * 物語の前提を左右する現実の事実を先にWeb検索で調べ、結果を作品メモへ
 * 入れてから構想生成（plan）へ進む二段構えの前段。構想後の不足情報
 * リサーチ（startResearchOrAdvance）と構想批評は後段として残す。
 * 検索の実行エンジンは resolveWorkAi が決める: Web検索が可能なエンジン
 * （Muse / Antigravity CLI / Claude / Codex CLI / Gemini）は
 * そのエンジン自身に検索を
 * 有効化して実行し、検索できない GitHub Copilot の時だけ仲介（muse）へ
 * 振り替える。検索が失敗しても止まらず、finishResearch がメモを変更
 * せずに構想生成へ進める。投入できたら true（未完了の仕事があって
 * 投入できなければ false で、状態も変えない）。
 */
export async function startPreResearch(db: Db, novelId: number): Promise<boolean> {
const id = await enqueueNovelWork(db, novelId, "research", { topics: [], phase: "pre_plan" });
if (id == null) return false;
// 条件を変えたときは旧調査を履歴にだけ残す。検索が失敗しても旧条件を復活させない。
const previous = memoItemsOf(await getLatestMemo(db, novelId));
if (previous.some(i => i.origin === "research")) {
await createMemoVersion(db, novelId, previous.filter(i => i.origin !== "research"), "research",
"条件変更に伴う再調査", "前の条件の調査結果を履歴に移した");
}
await updateNovel(db, novelId, { status: "researching" });
return true;
}

/** 構想が揃った後の進み方: 不足情報があればリサーチへ、無ければレビュー中（または自動確定）へ。
 * リサーチの実行エンジンは事前リサーチと同じ判定（resolveWorkAi）で、
 * Web検索が可能なエンジンならそのエンジンに検索を有効化して実行し、
 * GitHub Copilot の時だけ仲介（muse）が検索する。
 * 検索が本当に失敗した場合は、finishResearch が作品メモを変更せず、
 * 記録を全体ログにだけ残して先へ進める
 * （非結果をメモ項目にしない）。 */
export async function startResearchOrAdvance(db: Db, novel: NovelRow, opts: { phase: "initial" | "draft" | "revert"}) {
const plan = await getPlanById(db, novel.currentPlanId);
const missing = plan? parseJsonArraySafe<string>(plan.missingInfoJson): [];
if (missing.length) {
await updateNovel(db, novel.id, { status: "researching"});
await enqueueNovelWork(db, novel.id, "research", { topics: missing, phase: opts.phase});
return;
}
if (opts.phase === "draft") await enqueueNovelWork(db, novel.id, "plan_critique", {});
else await advanceAfterResearch(db, novel);
}

/** リサーチ完了後の進み方: 初回かつスキップ設定なら自動確定、それ以外はレビュー中。 */
export async function advanceAfterResearch(db: Db, novel: NovelRow) {
const fresh = await getNovelOrThrow(db, novel.id);
if (fresh.status === "paused" || fresh.status === "done") return;
const canAutoConfirm = fresh.skipReview === 1 && fresh.everConfirmed === 0 && fresh.autoConfirmDisabled === 0;
if (canAutoConfirm) {
await confirmPlan(db, fresh);
return;
}
await updateNovel(db, novel.id, { status: "reviewing"});
if (fresh.skipReview === 0) {
await notifyNovelPlanReady(db, fresh.id, fresh.title || "（タイトル未定）");
}
}

/** 構想を確定する: スナップショットを取り、章・シーンを実体化して執筆を開始する。 */
export async function confirmPlan(db: Db, novel: NovelRow): Promise<void> {
const missing = await missingCharacters(db, novel);
if (missing.length) {
await setNovelFail(
db,
novel.id,
"character_deleted",
missing.map((m) => m.name).join("、"),
"character_deleted",
"確定前にキャラクターが削除されたため停止しています。作品の設定から該当キャラを外す／差し替えてください。",
true,
);
return;
}
const plan = await getPlanById(db, novel.currentPlanId);
if (!plan) throw new Error("確定できる構想がありません");
const data = await planDataFromRow(db, plan);
validateSceneCoverage(data, novel.lengthTier);
// 生成条件スナップショット: 登場する登録キャラ全員の設定とAI指定。
const ai = await resolveNovelAi(db, novel);
const settings: { character_id: number; name: string; settings_text: string; relation_text: string}[] = [];
const seen = new Set<number>();
for (const c of data.characters) {
if (c.character_id == null || seen.has(c.character_id)) continue;
seen.add(c.character_id);
const row = await findCharacter(db, c.character_id);
if (row) {
settings.push({
character_id: row.id,
name: row.displayName,
settings_text: row.settingsText,
relation_text: "", // 関係・呼び方は生成に使わない（旧スナップショットの形だけ残す）
});
}
}
await db
.insert(schema.novelSnapshots)
.values({ novelId: novel.id, settingsJson: JSON.stringify(settings), engine: ai.engine, model: ai.model})
.onConflictDoUpdate({
target: schema.novelSnapshots.novelId,
set: { settingsJson: JSON.stringify(settings), engine: ai.engine, model: ai.model, createdAt: new Date()},
});
// 章・シーンの実体化。
await db.delete(schema.novelChapters).where(eq(schema.novelChapters.novelId, novel.id));
await db.delete(schema.novelScenes).where(eq(schema.novelScenes.novelId, novel.id));
const chapterIdByNo = new Map<number, number>();
for (let i = 0; i < data.chapters.length; i++) {
const ch = data.chapters[i]!;
const ins = await db
.insert(schema.novelChapters)
.values({ novelId: novel.id, planId: plan.id, chapterNo: i + 1, title: ch.title, design: ch.design})
.returning({ id: schema.novelChapters.id});
chapterIdByNo.set(i + 1, ins[0]!.id);
}
if (data.scenes.length > 0) {
const sceneStmts = data.scenes.map((s, i) =>
db.insert(schema.novelScenes).values({
novelId: novel.id,
planId: plan.id,
sceneNo: i + 1,
chapterId: s.chapter!= null? (chapterIdByNo.get(s.chapter)?? null): null,
designJson: JSON.stringify(s),
status: "pending",
}),
);
const [firstSceneStmt, ...restSceneStmts] = sceneStmts;
if (firstSceneStmt) await db.batch([firstSceneStmt, ...restSceneStmts]);
}
// 作品メモの確定前／確定後分離: この時点の最新メモを
// 確定前メモとして凍結し（版番号を frozen_memo_version に記録。以後その
// 版は上書きしない）、全内容をコピーした新しい版を確定後メモとして作る。
// 以後の生成・執筆用資料・表示編集・リサーチ追記は全て最新版（確定後
// メモ）に対して行い、確定前メモは参照にも使わない。既に凍結済みの
// 作品（通常は起きない）では凍結し直さない。
let frozenMemoVersion = novel.frozenMemoVersion;
if (frozenMemoVersion == null) {
const latestMemo = await getLatestMemo(db, novel.id);
frozenMemoVersion = latestMemo?.version?? 0;
if (latestMemo) {
await createMemoVersion(
db,
novel.id,
memoItemsOf(latestMemo),
"confirm",
"構想確定: 確定時のメモを凍結し、確定後メモとして複製した",
"",
"",
"",
true,
);
}
}
await clearNovelFail(db, novel.id);
await updateNovel(db, novel.id, {
confirmedPlanId: plan.id,
styleDesign: "",
frozenMemoVersion,
everConfirmed: 1,
status: "writing",
nextRunAt: null,
polishStage: "",
polishData: "{}",
});
await enqueueNovelWork(db, novel.id, "style_design", {});
}

// ------------------------------------------------------- 執筆・推敲の進行

type PolishData = {
problems: { scene_no: number; issue: string}[];
research_topics: string[];
overall_until: number;
style_until: number;
fix_queue: number[];
rechecked: boolean;
changed_from: number;
research_done: boolean;
// 再推敲（完成後の推敲のやり直し）の時に利用者が入力した指示。初回の
// 推敲では空文字列。各段のプロンプトへ渡し、指示に関わる問題点の
// 洗い出しと修正に使わせる。
user_instruction: string;
// 章を指定した再推敲の対象章番号。0 は作品全体（章を指定しない）。
// 指定がある間は全体チェック・文体チェック・修正の対象をその章の
// シーンだけに絞る。初回の推敲では常に 0。
target_chapter_no: number;
// 入力切り詰め等で未点検になったシーンの全体チェック再点検予約。
// 全体チェックを一巡した後（文体チェックの前）に、ここに残った
// シーンを改めて全体チェックする。再点検が済んだ分は取り除く。
recheck_overall_scene_nos: number[];
// 利用者がスキップした全体チェック／文体チェックのシーン範囲。
// 後から再点検を予約（requestPolishRecheck）したり、章を指定した
// 再推敲でやり直せるよう記録として残す。
skipped_overall_scene_nos: number[];
skipped_style_scene_nos: number[];
};

export function polishDataOf(novel: NovelRow): PolishData {
const o = parseJsonObjectSafe(novel.polishData);
return {
problems: Array.isArray(o.problems)
? (o.problems as { scene_no: number; issue: string}[]).filter(
(p) => p && typeof p.scene_no === "number" && typeof p.issue === "string",
)
: [],
overall_until: typeof o.overall_until === "number" ? o.overall_until : 0,
style_until: typeof o.style_until === "number" ? o.style_until : 0,
research_topics: Array.isArray(o.research_topics) ? o.research_topics.filter((v): v is string => typeof v === "string") : [],
rechecked: o.rechecked === true,
changed_from: typeof o.changed_from === "number" ? o.changed_from : 0,
fix_queue: Array.isArray(o.fix_queue)? (o.fix_queue as number[]).filter((x) => typeof x === "number"): [],
research_done: o.research_done === true,
user_instruction: typeof o.user_instruction === "string"? o.user_instruction: "",
target_chapter_no:
typeof o.target_chapter_no === "number" && o.target_chapter_no > 0? o.target_chapter_no: 0,
recheck_overall_scene_nos: sceneNoList(o.recheck_overall_scene_nos),
skipped_overall_scene_nos: sceneNoList(o.skipped_overall_scene_nos),
skipped_style_scene_nos: sceneNoList(o.skipped_style_scene_nos),
};
}

function sceneNoList(v: unknown): number[] {
return Array.isArray(v)
? [...new Set(v.filter(
    (x): x is number => typeof x === "number" && Number.isInteger(x) && x > 0,
  ))].sort((a, b) => a - b)
: [];
}

export async function novelScenes(db: Db, novelId: number): Promise<NovelSceneRow[]> {
return db
.select()
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novelId))
.orderBy(asc(schema.novelScenes.sceneNo));
}

/**
 * 次に生成するシーンのまとまり。
 * 未執筆の連続するシーンを、同じ章の中で最大3シーンまで1回の生成で書く。
 * 章の残りが4シーンの場合は2＋2に分け、残りが1シーンの場合だけ
 * 1シーンで生成する（章をまたがない）。章が無い作品（短編・シーン級）は
 * 全体を1つのまとまりの母集団として同じ規則を適用する。
 * まとまりは1件の仕事（kind=scene、payload の scene_ids）として扱い、
 * 保存・要約はシーンごとに行う。
 */
export function nextSceneBatch(scenes: NovelSceneRow[]): NovelSceneRow[] {
const firstIdx = scenes.findIndex((s) => s.status === "pending");
if (firstIdx < 0) return [];
const first = scenes[firstIdx]!;
// 同じ章で連続する未執筆シーンの並び（章の残り）。
const run: NovelSceneRow[] = [];
for (let i = firstIdx; i < scenes.length; i++) {
const s = scenes[i]!;
if (s.status !== "pending" || s.chapterId !== first.chapterId || !sameTimeline(first, s)) break;
run.push(s);
}
const take = run.length === 4 ? 2 : Math.min(3, run.length);
return run.slice(0, take);
}

/** シーン番号の範囲表記（キュー表示・失敗対象の表示用）。 */
export function sceneRangeLabel(sceneNos: number[]): string {
if (!sceneNos.length) return "";
const first = sceneNos[0]!;
const last = sceneNos[sceneNos.length - 1]!;
return first === last ? `シーン${first}` : `シーン${first}〜${last}`;
}

/**
* 執筆・推敲の次の仕事を投入する中心関数。未完了の仕事がある間・一時停止中・
* 完成済み・手動待ちの間は何もしない。優先順位は
* シーン要約の作り直し → 章要約 → 執筆用資料 → 次のシーン → 推敲の各段。
*/
export async function kickWriting(db: Db, novel: NovelRow): Promise<void> {
if (novel.status === "paused" || novel.status === "done") return;
if (novel.confirmedPlanId == null) return;
if (novel.needsAttention === 1) return;
if (await unfinishedWork(db, novel.id)) return;
const scenes = await novelScenes(db, novel.id);
if (!scenes.length) return;
const allDone = scenes.every((s) => s.status === "done");
// 後続の執筆がなければ最終分の整合性検査・要約も不要。明示的な再推敲は
// polishing で開始するため、設定にかかわらず通常の検査から進める。
if (allDone && novel.skipPolish === 1 && novel.status !== "polishing" && !novel.polishStage) {
  await finishNovel(db, novel);
  return;
}
// 推敲による変更は最後の修正が済んでから、影響範囲を順に再検査する。
const fixing = novel.polishStage === "fix" && polishDataOf(novel).fix_queue.length > 0;
const unchecked = scenes.filter(s => s.status === "done" && !s.continuityJson);
if (!fixing && unchecked.length) {
const batch = nextPolishBatch(unchecked);
await enqueueNovelWork(db, novel.id, "continuity", { scene_ids: batch.map(s => s.id), scene_nos: batch.map(s => s.sceneNo) });
return;
}
// シーン要約の作り直し（本文はあるが要約が無いシーン）。
const needsSummary = scenes.find((s) => s.status === "done" &&!s.summary);
if (!fixing && needsSummary) {
await enqueueNovelWork(db, novel.id, "summary", { scene_id: needsSummary.id});
return;
}
// 章要約（章の全シーンが終わっていて要約が無い最初の章）。
const chapters = await db
.select()
.from(schema.novelChapters)
.where(eq(schema.novelChapters.novelId, novel.id))
.orderBy(asc(schema.novelChapters.chapterNo));
for (const ch of chapters) {
const chScenes = scenes.filter((s) => s.chapterId === ch.id);
if (!fixing && chScenes.length && chScenes.every((s) => s.status === "done") &&!ch.summary) {
await enqueueNovelWork(db, novel.id, "summary", { chapter_id: ch.id});
return;
}
}
if (!allDone) {
// 執筆用資料が古い（作品メモが更新された）場合は、先に作り直す。
const latestMemo = await getLatestMemo(db, novel.id);
if (latestMemo && memoItemsOf(latestMemo).length && latestMemo.version > novel.materialMemoVersion) {
await enqueueNovelWork(db, novel.id, "material", { memo_version: latestMemo.version});
return;
}
const batch = nextSceneBatch(scenes);
if (batch.length) {
await enqueueNovelWork(db, novel.id, "scene", {
scene_id: batch[0]!.id,
scene_ids: batch.map((s) => s.id),
scene_nos: batch.map((s) => s.sceneNo),
});
}
return;
}
// 全シーン完成 → 推敲。
if (novel.status!== "polishing") {
await updateNovel(db, novel.id, { status: "polishing", nextRunAt: null});
novel = await getNovelOrThrow(db, novel.id);
}
await kickPolish(db, novel, scenes, chapters);
}

export function nextPolishBatch(remaining: NovelSceneRow[]): NovelSceneRow[] {
  const batch: NovelSceneRow[] = [];
  let chars = 0;
  for (const scene of remaining) {
    if (batch.length && (scene.chapterId !== batch[0]!.chapterId || !sameTimeline(batch[0]!, scene) || chars + scene.body.length > 12000 || batch.length >= 3)) break;
    batch.push(scene);
    chars += scene.body.length;
  }
  return batch;
}

async function kickPolish(
db: Db,
novel: NovelRow,
scenes: NovelSceneRow[],
chapters: NovelChapterRow[],
): Promise<void> {
const data = polishDataOf(novel);
let stage = novel.polishStage;
if (!stage) {
// シーン級は軽量版（全体チェック・文体チェックを省き、本文への修正のみ）。
stage = novel.lengthTier === "scene"? "fix": "overall";
let fixQueue = data.fix_queue;
if (novel.lengthTier === "scene") {
fixQueue = scenes.map((s) => s.id);
// 章を指定した再推敲では、その章のシーンだけを修正対象にする。
if (data.target_chapter_no > 0) {
const targetChapter = chapters.find((c) => c.chapterNo === data.target_chapter_no);
if (targetChapter) fixQueue = scenes.filter((s) => s.chapterId === targetChapter.id).map((s) => s.id);
}
}
await updateNovel(db, novel.id, {
polishStage: stage,
polishData: JSON.stringify({...data, fix_queue: fixQueue,
  problems: stage === "fix" ? [...data.problems, ...qualityChecks(scenes.filter(s => fixQueue.includes(s.id)))] : data.problems }),
});
novel = await getNovelOrThrow(db, novel.id);
}
if (stage === "overall" || stage === "style") {
  const target = data.target_chapter_no;
  const selected = target ? chapters.find((c) => c.chapterNo === target) : null;
  if (target && !selected) throw new Error("推敲対象の章がありません");
  const scope = selected ? scenes.filter((s) => s.chapterId === selected.id) : scenes;
  // 再点検予約（入力切り詰めで未点検になったシーン）: 全体チェックを
  // 一巡した後、文体チェックへ進む前に改めて全体チェックする。
  // 文体チェックの途中で予約された場合も、先に再点検を済ませる
  // （文体チェックは style_until から再開する）。
  const recheckScenes = scope.filter((s) => data.recheck_overall_scene_nos.includes(s.sceneNo));
  const overallRemaining = scope.filter((s) => s.sceneNo > data.overall_until);
  if (recheckScenes.length && (stage === "style" || !overallRemaining.length)) {
    const batch = nextPolishBatch(recheckScenes);
    const chapter = chapters.find((c) => c.id === batch[0]!.chapterId);
    if (stage !== "overall") await updateNovel(db, novel.id, { polishStage: "overall" });
    await enqueueNovelWork(db, novel.id, "polish_overall", {
      chapter_no: chapter?.chapterNo ?? null,
      scene_nos: batch.map((s) => s.sceneNo),
      recheck: true,
    });
    return;
  }
  // 全文を一度に送らず、章内で最大3シーンずつ読む。進捗は既存の推敲データに保存。
  for (const pass of ["overall", "style"] as const) {
    if (stage === "style" && pass === "overall") continue;
    const until = pass === "overall" ? data.overall_until : data.style_until;
    const remaining = scope.filter((s) => s.sceneNo > until);
    const first = remaining[0];
    if (!first) {
      // 後半で出た調査依頼もまとめ、文体チェックに移る前に一度だけ調べる。
      if (pass === "overall" && !data.research_done && data.research_topics.length) {
        await updateNovel(db, novel.id, { polishData: JSON.stringify({ ...data, research_done: true }) });
        await enqueueNovelWork(db, novel.id, "research", { topics: data.research_topics, phase: "polish" });
        return;
      }
      continue;
    }
    const batch = nextPolishBatch(remaining);
    const chapter = chapters.find((c) => c.id === first.chapterId);
    if (stage !== pass) await updateNovel(db, novel.id, { polishStage: pass });
    await enqueueNovelWork(db, novel.id, pass === "overall" ? "polish_overall" : "polish_style", {
      chapter_no: chapter?.chapterNo ?? null,
      scene_nos: batch.map((s) => s.sceneNo),
    });
    return;
  }
  // continuityCandidates は polish_overall で照合・選別済みのため、ここでは分量チェックのみ合流させる。
  const problems = [...data.problems, ...qualityChecks(scope, false, { includeContinuity: false })];
  const fix_queue = scope.filter((s) => problems.some((p) => p.scene_no === s.sceneNo)).map((s) => s.id);
  await updateNovel(db, novel.id, { polishStage: "fix", polishData: JSON.stringify({ ...data, problems, fix_queue }) });
  novel = await getNovelOrThrow(db, novel.id);
  stage = "fix";
}
if (stage === "fix") {
const fresh = polishDataOf(novel);
const nextSceneId = fresh.fix_queue[0];
if (nextSceneId == null) {
  // 本文変更後に再検査した候補だけをもう一巡。章指定を保ち、古い指摘は再適用しない。
  const problems = followupChecks(scenes, fresh, chapters);
  if (problems.length) {
    const fix_queue = scenes.filter(s => problems.some(p => p.scene_no === s.sceneNo)).map(s => s.id);
    await updateNovel(db, novel.id, { polishData: JSON.stringify({ ...fresh, problems, fix_queue, rechecked: true }) });
    return kickWriting(db, await getNovelOrThrow(db, novel.id));
  }
// 推敲の完了時には、修正段で保存し直されなかったシーンも含め、
// 全シーンの本文から字下げを機械的に除去してから完成にする
// （stripAllSceneIndents のコメント参照）。
await finishNovel(db, novel);
return;
}
await enqueueNovelWork(db, novel.id, "polish_fix", {
scene_id: nextSceneId,
light: novel.lengthTier === "scene",
});
return;
}
if (stage === "done") return;
}

/**
 * 段落頭の全角スペース（字下げ）を機械的に除去する。
 * 字下げへの対処は生成・推敲のプロンプトではなくこの機械処理で行う方針の
 * ため、プロンプトには字下げに関する文言を一切入れない。行頭の全角スペース
 * （U+3000）の連続だけを対象にし、行頭以外の全角スペースや半角スペースには
 * 触らない。本文を保存する経路（推敲の修正段・推敲完了時の一括除去）から
 * 共通で使う。
 */
export function stripParagraphIndents(body: string): string {
return body
.split("\n")
.map((line) => line.replace(/^\u3000+/, ""))
.join("\n");
}

/**
 * 作品の全シーン本文へ stripParagraphIndents を適用し、変わったシーンだけ
 * 保存し直す。推敲の修正段が保存するのは修正対象になった
 * シーンだけで、「修正なし」と判定されたシーンや修正キューに入らなかった
 * シーンは保存し直されず、字下げが残り続ける。推敲の完了時に全シーンへ機械的
 * 除去を通すことで、どの経路で推敲が進んでも完了時点で字下げが残らない
 * ようにする。本文以外の項目（要約・状態など）には触らない。
 */
export async function stripAllSceneIndents(db: Db, novelId: number): Promise<void> {
const scenes = await novelScenes(db, novelId);
for (const s of scenes) {
if (!s.body) continue;
const stripped = stripParagraphIndents(s.body);
if (stripped !== s.body) {
await db.update(schema.novelScenes).set({ body: stripped }).where(eq(schema.novelScenes.id, s.id));
}
}
}

export async function finishNovel(db: Db, novel: NovelRow) {
await stripAllSceneIndents(db, novel.id);
// 完成通知: メインページの一覧上部に
// 「小説「名前」が完成しました！」を出すための未消去の印を立てる。
// 消すのは、その小説を開いた時（作品ページ・目次・本文のいずれでも）
// と、通知セルの×ボタンを押した時（dismissNovelCompletionNotices）。
// 小説タブを開いただけでは消えない。再推敲で再完成した時も
// 改めて立てる。
await updateNovel(db, novel.id, { status: "done", polishStage: "done", finishedAt: new Date(), nextRunAt: null, completionNotice: 1});
await clearNovelFail(db, novel.id);
await notifyNovelCompleted(db, novel.id, novel.title || "（タイトル未定）");
// 完成したら、本の帯・裏表紙のような紹介文を生成する（作品は done のまま、
// 紹介文の仕事だけが done の作品でも処理される）。再完成（構想に戻して
// 作り直した場合）は本文が変わっているため、紹介文も作り直す。
const fresh = await getNovelOrThrow(db, novel.id);
await enqueueNovelWork(db, fresh.id, "blurb", {});
}

// ------------------------------------------------------- シーン完了後の進み方

/** シーン（または要約・資料）の生成が1つ終わった後の状態遷移。 */
export async function afterSceneProgress(db: Db, novel: NovelRow) {
const fresh = await getNovelOrThrow(db, novel.id);
if (fresh.status === "paused" || fresh.status === "done") return;
const scenes = await novelScenes(db, fresh.id);
const allDone = scenes.length > 0 && scenes.every((s) => s.status === "done");
if (allDone) {
await kickWriting(db, fresh);
return;
}
if (fresh.lengthTier === "scene" || fresh.intervalKind === "immediate") {
await updateNovel(db, fresh.id, { status: "writing", nextRunAt: null});
await kickWriting(db, await getNovelOrThrow(db, fresh.id));
return;
}
const nextAt = computeNextRunAt(fresh, Date.now());
await updateNovel(db, fresh.id, { status: "waiting", nextRunAt: nextAt? new Date(nextAt): null});
}

/**
 * 入力切り詰め等で未点検になったシーンの全体チェック再点検を予約する。
 * 切り詰め申告が混入した問題点は推敲データから取り除く（修正段で
 * 本文を直す材料にしない）。本文自体は変更しない。再点検は全体
 * チェックを一巡した後、文体チェックの前に実行される（kickPolish）。
 * 戻り値は予約したシーン番号。
 */
export async function reservePolishRecheck(
db: Db,
novel: NovelRow,
sceneNos: number[],
reason: string,
): Promise<number[]> {
if (novel.lengthTier === "scene" || !["overall", "style"].includes(novel.polishStage)) {
  throw new Error("全体チェック・文体チェック中の作品だけ再点検を予約できます");
}
const data = polishDataOf(novel);
const scenes = await novelScenes(db, novel.id);
const [chapter] = data.target_chapter_no ? await db.select({ id: schema.novelChapters.id })
  .from(schema.novelChapters).where(and(eq(schema.novelChapters.novelId, novel.id),
    eq(schema.novelChapters.chapterNo, data.target_chapter_no))) : [];
const valid = [...new Set(sceneNos)];
if (!valid.length || valid.some(no => !scenes.some(s => s.sceneNo === no &&
    (!data.target_chapter_no || chapter?.id === s.chapterId)))) {
  throw new Error("推敲の対象範囲に含まれないシーンがあります");
}
valid.sort((a,b) => a - b);
const problems = data.problems.filter(
  (p) => !(valid.includes(p.scene_no) && isInputIncompleteText(p.issue)),
);
const recheck = [...new Set([...data.recheck_overall_scene_nos, ...valid])].sort((a, b) => a - b);
await updateNovel(db, novel.id, {
  polishData: JSON.stringify({
    ...data,
    problems,
    recheck_overall_scene_nos: recheck,
    skipped_overall_scene_nos: data.skipped_overall_scene_nos.filter((no) => !valid.includes(no)),
  }),
});
await db.insert(schema.novelPolishRecords).values({
  novelId: novel.id,
  stage: "overall",
  intent: "全体チェック再点検の予約",
  detail: `シーン${valid.join("、")}を再点検します。理由: ${reason}`,
});
return valid;
}

/** 要約をスキップした印。要約欄に残し、目次でも分かるようにする。
 * 生成プロンプト側では要約として扱わない（novel-prompts.ts）。 */
export const SKIPPED_SUMMARY = "（要約をスキップしました）";

/**
 * スキップしても文章が読める工程。推敲・整合性検査・要約・執筆用
 * 資料・構想批評・文体設計・紹介文・表紙は、無くても本文は読める。
 * 本文生成（scene）・構想生成（plan / plan_chapter）・構想の
 * 練り直し（plan_review）は成果物そのもののため付けない。
 * リサーチは失敗しても自動で先へ進むため対象外。
 */
export const SKIPPABLE_NOVEL_STAGES = new Set([
  "polish_overall",
  "polish_style",
  "polish_fix",
  "continuity",
  "summary",
  "material",
  "plan_critique",
  "style_design",
  "blurb",
  "cover",
]);

/**
 * エラーで止まった（要対応）工程をスキップして先へ進める。
 * スキップした範囲は推敲履歴・全体ログに記録し、推敲の全体／文体
 * チェックはスキップ範囲を推敲データにも残す（後から再点検予約や
 * 章指定の再推敲でやり直せる）。本文は変更しない。
 */
export async function skipNovelStage(db: Db, novel: NovelRow): Promise<{ stage: string; detail: string }> {
const stage = novel.failStage;
if (novel.needsAttention !== 1 || !SKIPPABLE_NOVEL_STAGES.has(stage)) {
  throw new Error("この工程はスキップできません");
}
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です");
const stageLabel = WORK_KIND_LABELS[stage] ?? stage;
const works = await db
  .select()
  .from(schema.novelWorkItems)
  .where(
    and(
      eq(schema.novelWorkItems.novelId, novel.id),
      eq(schema.novelWorkItems.kind, stage as NovelWorkRow["kind"]),
      eq(schema.novelWorkItems.status, "failed"),
    ),
  )
  .orderBy(asc(schema.novelWorkItems.id));
const lastWork = works[works.length - 1];
const payload = lastWork ? parseJsonObjectSafe(lastWork.payloadJson) : {};
const sceneNos = Array.isArray(payload.scene_nos)
  ? payload.scene_nos.filter((n): n is number => typeof n === "number")
  : [];
let detail = `${stageLabel}をスキップしました（理由: ${novel.failReason || "不明"}${novel.failDetail ? `／${novel.failDetail}` : ""}）。`;
await clearNovelFail(db, novel.id);
const data = polishDataOf(novel);
switch (stage) {
  case "polish_overall":
  case "polish_style": {
    const isOverall = stage === "polish_overall";
    const untilKey = isOverall ? "overall_until" : "style_until";
    const skippedKey = isOverall ? "skipped_overall_scene_nos" : "skipped_style_scene_nos";
    const batch = sceneNos.length
      ? sceneNos
      : (await novelScenes(db, novel.id)).filter((s) => s.sceneNo > data[untilKey]).slice(0, 3).map((s) => s.sceneNo);
    await updateNovel(db, novel.id, {
      ...(novel.status === "paused" ? {} : { status: "polishing" }),
      polishData: JSON.stringify({
        ...data,
        [untilKey]: Math.max(data[untilKey], ...batch, 0),
        [skippedKey]: [...new Set([...data[skippedKey], ...batch])].sort((a, b) => a - b),
        // スキップした再点検バッチは予約からも外す（記録はスキップ側に残る）。
        recheck_overall_scene_nos: isOverall && payload.recheck === true
          ? data.recheck_overall_scene_nos.filter((no) => !batch.includes(no))
          : data.recheck_overall_scene_nos,
      }),
    });
    detail = `シーン${batch.join("、")}の${stageLabel}をスキップしました。後から再点検を予約できます。`;
    await db.insert(schema.novelPolishRecords).values({
      novelId: novel.id,
      stage: isOverall ? "overall" : "style",
      chapterNo: typeof payload.chapter_no === "number" ? payload.chapter_no : null,
      intent: `${stageLabel}をスキップ`,
      detail,
    });
    break;
  }
  case "polish_fix": {
    const sceneId = typeof payload.scene_id === "number" ? payload.scene_id : 0;
    const scene = (await novelScenes(db, novel.id)).find((s) => s.id === sceneId);
    await updateNovel(db, novel.id, {
      ...(novel.status === "paused" ? {} : { status: "polishing" }),
      polishData: JSON.stringify({ ...data, fix_queue: data.fix_queue.filter((id) => id !== sceneId) }),
    });
    detail = `シーン${scene?.sceneNo ?? "?"}の修正をスキップしました。本文は変更していません。問題点は推敲履歴に残っています。`;
    await db.insert(schema.novelPolishRecords).values({
      novelId: novel.id,
      stage: "fix",
      sceneId: sceneId || null,
      intent: "修正をスキップ",
      detail,
      beforeBody: scene?.body ?? "",
    });
    break;
  }
  case "continuity": {
    const ids = Array.isArray(payload.scene_ids)
      ? payload.scene_ids.filter((n): n is number => typeof n === "number")
      : [];
    const scenes = await novelScenes(db, novel.id);
    const targets = scenes.filter((s) => ids.includes(s.id));
    for (const s of targets) {
      await db.update(schema.novelScenes).set({
        continuityJson: JSON.stringify({ skipped: true, changes: [], issues: [], corrected_summary: "" }),
      }).where(eq(schema.novelScenes.id, s.id));
    }
    detail = `シーン${targets.map((s) => s.sceneNo).join("、")}の整合性検査をスキップしました。本文が推敲で直されると再検査されます。`;
    break;
  }
  case "summary": {
    if (typeof payload.chapter_id === "number") {
      await db.update(schema.novelChapters).set({ summary: SKIPPED_SUMMARY })
        .where(eq(schema.novelChapters.id, payload.chapter_id));
      detail = "章要約の生成をスキップしました。";
    } else if (typeof payload.scene_id === "number") {
      await db.update(schema.novelScenes).set({ summary: SKIPPED_SUMMARY })
        .where(eq(schema.novelScenes.id, payload.scene_id));
      detail = "シーン要約の生成をスキップしました。";
    }
    break;
  }
  case "material": {
    const latestMemo = await getLatestMemo(db, novel.id);
    await updateNovel(db, novel.id, { materialMemoVersion: latestMemo?.version ?? novel.materialMemoVersion });
    detail = "執筆用資料の作成をスキップしました。作品メモが更新されると改めて作成されます。";
    break;
  }
  case "plan_critique": {
    const plan = await getPlanById(db, novel.currentPlanId);
    if (plan) {
      await db.insert(schema.novelPlanReviews).values({
        novelId: novel.id,
        fromVersion: plan.version,
        feedback: "AIによる構想批評をスキップしました",
        toVersion: plan.version,
        intent: "原案を維持（批評スキップ）",
      });
    }
    detail = "構想批評をスキップし、原案のまま先へ進みます。";
    break;
  }
  case "style_design":
    detail = "文体設計をスキップしました。指定の文体・文体見本で執筆します。";
    break;
  case "blurb":
    detail = "紹介文の生成をスキップしました。作品ページから改めて生成できます。";
    break;
  case "cover":
    detail = "表紙生成をスキップしました。作品ページから改めて依頼できます。";
    break;
}
if (lastWork) await appendNovelWorkLog(db, lastWork, "スキップ", detail);
const fresh = await getNovelOrThrow(db, novel.id);
if (stage === "plan_critique") {
  await advanceAfterResearch(db, fresh);
} else if (stage === "continuity" || stage === "summary") {
  if (fresh.status === "writing" || fresh.status === "waiting") {
    await afterSceneProgress(db, fresh);
  }
} else if (fresh.status === "writing" || fresh.status === "polishing" || fresh.status === "waiting") {
  await kickWriting(db, fresh);
}
return { stage, detail };
}

// ------------------------------------------------------- 失敗処理

/**
* 失敗した工程を自動で再生成する上限。
* 初回の生成が失敗したら、停止（要対応）にする前に最大でこの回数まで
* 自動で再生成する。JSON形式の工程では、再生成のたびに形式違反への
* 修正指示（json_fix）が改めて1回入る（修正指示自体はこの回数に
* 数えない）。ログイン待ち・制限待ちも数えない（呼び出し側で保留に
* なり、ここへは来ない）。上限まで再生成しても失敗したら、従来通り
* 要対応として止まり、手動の再試行（retryNovel）で作り直せる。
*/
export const NOVEL_AUTO_RETRY_MAX = 5;

/** 仕事の payload に保持した自動再生成の回数（未再生成なら 0）。 */
function autoRetryCountOf(payload: Record<string, unknown>): number {
const n = payload.auto_retry;
return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0;
}

/**
* 失敗した仕事を自動再生成として pending へ戻す。payload の json_fix
* （前回出力の修正状態）は落として新規生成からやり直し、再生成の回数を
* payload へ保持する。プロンプトは取得時（getNovelWorkItems）に組み
* 直されるため、材料は最新の状態で生成される。戻り値は再生成の回数。
*/
async function requeueForAutoRetry(
db: Db,
work: NovelWorkRow,
payload: Record<string, unknown>,
retryCount: number,
failReason = "",
failDetail = "",
): Promise<number> {
const rest: Record<string, unknown> = { ...payload };
delete rest.json_fix;
rest.auto_retry = retryCount;
// 同じ条件での再生成は2回まで。3回目以降は前回の失敗理由を材料へ
// 伝え、構造化出力の工程では出力を短く・任意項目を空にするなど
// 段階的に条件を変える（組み立ては novel-prompts.ts の
// buildWorkPrompt が payload.retry_feedback を読んで行う）。
if (retryCount >= 3) {
rest.retry_feedback = {
level: retryCount - 2,
reason: failReason,
detail: failDetail.slice(0, 500),
};
} else {
delete rest.retry_feedback;
}
await db
.update(schema.novelWorkItems)
.set({
status: "pending",
payloadJson: JSON.stringify(rest),
failReason: "",
failDetail: "",
failEngine: "",
kickCount: 0,
lastKickAt: new Date(),
startedAt: null,
finishedAt: null,
})
.where(eq(schema.novelWorkItems.id, work.id));
await appendNovelWorkLog(
db,
work,
`自動再生成（${retryCount}/${NOVEL_AUTO_RETRY_MAX}回目）`,
retryCount >= 3
? `失敗したため、停止せずに自動で再生成します。同じ条件での再生成は2回までとし、今回は前回の失敗理由（${failReason || "不明"}）を伝え、条件を変えて生成します。JSON形式の工程では、再生成の結果が形式違反だった場合に、形式だけを直す修正指示も改めて1回入ります。`
: "失敗したため、停止せずに自動で再生成します。JSON形式の工程では、再生成の結果が形式違反だった場合に、形式だけを直す修正指示も改めて1回入ります。",
);
return retryCount;
}

/**
* 仕事の失敗を工程ごとの規則で処理する（auth_error / rate_limited は
* 呼び出し側で保留にする）。失敗してもすぐには停止せず、最大
* NOVEL_AUTO_RETRY_MAX 回まで自動で再生成する。例外は
* quota_exhausted（Gemini のクレジット不足・クォータ枯渇）で、
* 自動再生成せず要対応として即座に止める。
* 戻り値は、即時の自動再生成を投入した時のその回数（呼び出し側が
* 仲介を即時に蹴るための合図）。間隔指定の遅延再試行・リサーチの
* 先行・上限到達による要対応では null。
*/
export async function handleWorkFailure(
db: Db,
novel: NovelRow,
work: NovelWorkRow,
reason: string,
detail: string,
): Promise<number | null> {
const payload = parseJsonObjectSafe(work.payloadJson);
const stageLabel = WORK_KIND_LABELS[work.kind]?? work.kind;
// Gemini のクレジット不足・クォータ枯渇は、クレジットを増やすか
// 上限・課金設定を見直さない限り復帰しないため、自動再生成も
// リサーチの先行もせず、要対応のエラーとして即座に止める
// （シーンの試行回数も消費しない）。
if (reason === QUOTA_EXHAUSTED_REASON) {
await setNovelFail(db, novel.id, work.kind, stageLabel, reason, detail, true);
return null;
}
// 転送だけの障害では、シーンの試行回数も再生成の予算も消費しない。
if (reason === "transfer_error") {
await setNovelFail(db, novel.id, work.kind, stageLabel, reason, detail, true);
return null;
}
// 入力不備（切り詰め・本文欠落の申告）: プロンプトは上限内に
// トリミング済みのため、同じ申告が2回連続したら再生成・JSON修正
// 指示を行わず即停止し、入力サイズ超過として記録する。1回目は
// 一過性の切り詰めの可能性を考えて1度だけ再生成する。リサーチは
// 従来通り不足のまま先へ進めるため対象外。
const inputIncomplete = reason === "input_incomplete" || isInputIncompleteText(detail);
if (inputIncomplete && work.kind !== "research") {
const streak = (typeof payload.input_incomplete_streak === "number" ? payload.input_incomplete_streak : 0) + 1;
const count = autoRetryCountOf(payload);
if (streak >= 2 || count >= NOVEL_AUTO_RETRY_MAX) {
await setNovelFail(
  db, novel.id, work.kind, stageLabel, "input_too_large",
  `入力サイズ超過（入力不備の申告が${streak}回連続したため再生成を止めました）: ${detail}`,
  true,
);
return null;
}
await setNovelFail(db, novel.id, work.kind, stageLabel, "input_incomplete", detail, false);
// 再生成プロンプトへ申告文自体を埋め込まないよう、詳細は渡さない。
return requeueForAutoRetry(
  db, work, { ...payload, input_incomplete_streak: streak }, count + 1, "input_incomplete", "",
);
}
// 入力不備以外の失敗では連続回数をリセットする。
delete payload.input_incomplete_streak;
// payload の回数で数える工程（構想・推敲・紹介文）共通の判定。
// 上限未満なら失敗を再試行待ちとして記録して同じ仕事を再生成へ戻し、
// 上限に達していたら要対応として止める。
const retryOrStop = async (failStage: string, target: string): Promise<number | null> => {
const count = autoRetryCountOf(payload);
if (count >= NOVEL_AUTO_RETRY_MAX) {
await setNovelFail(db, novel.id, failStage, target, reason, detail, true);
return null;
}
await setNovelFail(db, novel.id, failStage, target, reason, detail, false);
return requeueForAutoRetry(db, work, payload, count + 1, reason, detail);
};
switch (work.kind) {
case "plan":
case "plan_chapter": {
return retryOrStop("plan", stageLabel);
}
case "plan_critique":
case "style_design":
case "continuity":
return retryOrStop(work.kind, stageLabel);
case "plan_review": {
return retryOrStop("plan_review", stageLabel);
}
case "research": {
// リサーチの失敗は不足のまま先へ進める（止まらない）。失敗の記録は
// finishResearch が全体ログにだけ残し、作品メモへは項目を追加しない
// （failureDetail に理由を渡す）。
await finishResearch(db, novel, work, null, "", "", [reason, detail].filter(Boolean).join(": "));
return null;
}
case "summary":
return retryOrStop("summary", stageLabel);
case "material":
case "scene": {
// シーン生成はまとまり全体を1件の仕事として扱う:
// 試行回数はまとまりの全シーンへ同じく加算し、上限判定もまとまり
// 単位で行う。資料の失敗は従来通り対象シーン1件分。回数は
// payload ではなくシーンの attempts で数える（間隔指定の遅延再試行
// では仕事が作り直され、payload の回数が引き継がれないため）。
// attempts は失敗の回数で、再生成は attempts 回目に当たる。
const batchIds = Array.isArray(payload.scene_ids)
? payload.scene_ids.filter((x): x is number => typeof x === "number")
: [];
const sceneIds = batchIds.length
? batchIds
: [
typeof payload.scene_id === "number"
? payload.scene_id
: (await novelScenes(db, novel.id)).find((s) => s.status === "pending")?.id,
].filter((x): x is number => typeof x === "number");
let attempts = 0;
const sceneNos: number[] = [];
for (const sceneId of sceneIds) {
const rows = await db.select().from(schema.novelScenes).where(eq(schema.novelScenes.id, sceneId));
if (rows[0]) {
attempts = Math.max(attempts, rows[0].attempts + 1);
sceneNos.push(rows[0].sceneNo);
await db
.update(schema.novelScenes)
.set({ attempts: rows[0].attempts + 1})
.where(eq(schema.novelScenes.id, sceneId));
}
}
const target = sceneNos.length? sceneRangeLabel(sceneNos): stageLabel;
if (attempts > NOVEL_AUTO_RETRY_MAX) {
// 初回＋自動再生成 NOVEL_AUTO_RETRY_MAX 回まで失敗したので止める。
await setNovelFail(db, novel.id, work.kind, target, reason, detail, true);
if (novel.status!== "paused") await updateNovel(db, novel.id, { status: "writing", nextRunAt: null});
return null;
}
if (novel.lengthTier !== "scene" && novel.intervalKind !== "immediate") {
// 間隔指定: 次回予定を「失敗時刻＋再試行間隔」に更新して自動再試行
// する（従来通り。間隔の pacing を保つため即時には再生成しない）。
await setNovelFail(db, novel.id, work.kind, target, reason, detail, false);
await updateNovel(db, novel.id, {
status: "waiting",
nextRunAt: new Date(Date.now() + retryDelayMs(novel)),
});
return null;
}
// 都度生成・シーン級: 停止せず、同じ仕事を即時に自動再生成へ戻す。
await setNovelFail(db, novel.id, work.kind, target, reason, detail, false);
return requeueForAutoRetry(db, work, payload, attempts, reason, detail);
}
case "polish_overall":
case "polish_style":
case "polish_fix": {
return retryOrStop(work.kind, stageLabel);
}
case "blurb": {
// 紹介文の失敗は作品の完成そのものには影響しない。作品は done の
// まま、自動再生成を上限まで試し、それでも失敗したら要対応として
// 残して再試行（retryNovel）で作り直せるようにする。
return retryOrStop("blurb", stageLabel);
}
case "cover": {
// 表紙の失敗は本文の生成には影響しないが、他の工程と同じく停止
// せず、同じ要望のまま最大5回まで自動で再生成する。それでも
// 失敗したら要対応として残し、再試行（retryNovel）で作り直せる。
return retryOrStop("cover", stageLabel);
}
}
return null;
}

/** リサーチの完了（成功・失敗共通の後処理）。
 * items が null の場合は検索が本当に失敗した（または結果を解釈できなかった）
 * ケースとして扱い、作品メモは変更せず、記録を全体ログ（その回のリサーチ
 * 報告）にだけ残して先へ進める。
 * 「調べられなかった／確認できなかった」という非結果は作品メモの項目に
 * しない: 成功時の note「リサーチで調べ切れなかった点」や、失敗時の
 * 「不足情報（未調査）」をメモ項目に残すと、執筆用資料へ流れ続ける。
 * note は成功時にメモ版の履歴要約（diffSummary）へ
 * 含める形でのみ残す。
 * failureDetail には失敗理由（あれば）を、note には調べ切れなかった点を渡す。 */
export async function finishResearch(
db: Db,
novel: NovelRow,
work: NovelWorkRow,
items: MemoItem[] | null,
promptText: string,
rawResponse: string,
failureDetail = "",
note = "",
) {
const payload = parseJsonObjectSafe(work.payloadJson);
const phase = typeof payload.phase === "string"? payload.phase: "initial";
if (items) {
const latest = await getLatestMemo(db, novel.id);
const previous = memoItemsOf(latest);
const protectedNames = new Set(previous.filter(i => i.origin !== "research").map(i => i.heading.trim()));
const updates = new Map(items.filter(i => !protectedNames.has(i.heading.trim())).map(i => [i.heading.trim(), i]));
items = [...updates.values()];
const kept = previous.filter(i => i.origin !== "research" || (phase !== "pre_plan" && !updates.has(i.heading.trim())));
await createMemoVersion(
db,
novel.id,
[...kept,...items],
"research",
phase === "pre_plan"? "構想前の事前リサーチでWeb検索した": (phase === "initial" || phase === "draft")? "構想の不足情報をWeb検索で調べた": "再リサーチで作品メモを更新した",
[...items.map((i) => `調査: ${i.heading}`), ...(note? [`調べ切れなかった点: ${note}`]: [])].join("／"),
promptText,
rawResponse,
);
} else {
const topics = Array.isArray(payload.topics)? (payload.topics as unknown[]).filter((x): x is string => typeof x === "string"): [];
await appendNovelWorkLog(
db,
work,
"リサーチ未完了",
`リサーチが完了しなかったため、作品メモは変更していません。${failureDetail? `\n理由: ${failureDetail}`: ""}${topics.length? `\n対象:\n${topics.map((x) => `- ${x}`).join("\n")}`: ""}`,
);
}
const fresh = await getNovelOrThrow(db, novel.id);
if (fresh.status === "paused" || fresh.status === "done") return;
if (phase === "pre_plan") {
// 事前リサーチの完了（成功・失敗とも）: 調べた前提を作品メモに入れた
// 状態で構想生成へ進む。失敗時もメモを変更せず構想生成へ進める。
await updateNovel(db, fresh.id, { status: "planning" });
await enqueueNovelWork(db, fresh.id, "plan", {});
return;
}
if (fresh.confirmedPlanId == null) {
// 未確定の作品: 版の復帰・作品メモへの指摘ではレビュー中へ戻し、
// それ以外（初回・再生成に伴うリサーチ）は確定判定へ進む。
if (phase === "draft") {
await updateNovel(db, fresh.id, { status: "planning" });
await enqueueNovelWork(db, fresh.id, "plan_critique", {});
return;
}
if (phase === "revert" || phase === "review_memo") {
await updateNovel(db, fresh.id, { status: "reviewing" });
return;
}
await advanceAfterResearch(db, fresh);
return;
}
// 再リサーチ（執筆中・推敲中）: 次の生成を入れ直す。
await kickWriting(db, fresh);
}

/** 章別シーン割りの構造化出力（{"scenes": [...]}）を検証・変換する。
* scenes が無い・空の出力は JsonFormatError（JSON形式の自動修正の対象）。 */
export function parseSceneListOutput(text: string): PlanScene[] {
const o = parseJsonObject(text);
if (!Array.isArray(o.scenes) || !o.scenes.length) {
throw new JsonFormatError("必須項目 scenes（シーン割りの配列）が欠けているか、空です");
}
const scenes = o.scenes.map(coerceScene);
if (scenes.some((scene) => !scene.turning_point.trim())) throw new JsonFormatError("各シーンの出来事が必要です");
return scenes;
}
