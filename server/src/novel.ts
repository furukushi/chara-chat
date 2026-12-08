import { and, asc, eq, inArray} from "drizzle-orm";
import * as schema from "./schema";
import { addAppLog} from "./app-log";
import { findCharacter, JST_OFFSET_MS, jstParts, pad2} from "./core";
import type { Db} from "./core";
import { notifyNovelCompleted, notifyNovelPlanReady} from "./notify";
import { readReplyAiSettings, replyAiLabel} from "./reply-ai";
import type { ReplyAiSettings} from "./reply-ai";
import { rateLimitResumeAt} from "./rate-limit";


// ------------------------------------------------------- 小説機能（設計書 v0.5）の中核
//
// 状態遷移・キュー投入・失敗処理・構想の版管理・作品メモの版管理・確定時の
// 実体化とスナップショット・推敲の進行をここへ寄せる。生成そのものは仲介が
// 行い、結果の取り込みは actions-novel-mediator.ts の completeNovelWork が
// ここで定義した完了ハンドラ（applyWorkResult）を呼ぶ。
//
// キュー規則（設計書 10.3）: 1作品につき未完了の仕事は最大1件。投入は
// enqueueNovelWork が一手に担い、未完了があれば投入しない。

export type NovelRow = typeof schema.novels.$inferSelect;
export type NovelPlanRow = typeof schema.novelPlans.$inferSelect;
export type NovelWorkRow = typeof schema.novelWorkItems.$inferSelect;
export type NovelSceneRow = typeof schema.novelScenes.$inferSelect;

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
instruction: "感情表現を抑え、事実と状況を正確に伝える客観的・説明的な文体で書くこと。出来事の経緯や設定の説明を明快にし、誰の目線にも寄りすぎないこと。",
},
emotional: {
label: "感情的・叙情的",
description: "情景描写と感情の機微を豊かに描く文章。比喩や感覚的な表現が多く、余韻のある読み味になる",
instruction: "情景描写と感情の機微を豊かに描く感情的・叙情的な文体で書くこと。比喩や感覚的な表現を用い、余韻のある読み味にすること。",
},
subjective: {
label: "主観的・一人称的",
description: "視点キャラの内面と感覚に密着した文章。そのキャラがどう感じ、どう受け取ったかを中心に進む",
// 文体指示の書き換え（2026-12-07、Claude レビューの修正文案）: 内面・感覚への
// 密着と受け取り方の中心化を求める旧指示が、身体感覚の多用・推測の濁し・
// 意味の解説を誘発していたため、注目と発話へ寄せた文面へ置き換えた。
instruction: "視点キャラの一人称で書くこと。そのキャラの目に何が入り、何に引っかかり、何を言いたくなったかを、そのキャラの口調と偏りのまま書くこと。感情は説明するより、何に注目し何を言うかで滲ませること。",
},
minimal: {
label: "ミニマル・簡素",
description: "短い文で描写を削ぎ落とした文章。説明を最小限にし、行間と余白で見せる",
instruction: "短い文で描写を削ぎ落としたミニマル・簡素な文体で書くこと。説明を最小限にし、行間と余白で見せること。",
},
} as const;
export type StylePresetKey = keyof typeof STYLE_PRESETS;

export const TIER_LABELS: Record<string, string> = {
scene: "シーン級（〜2,000字）",
short: "短編（〜10,000字）",
medium: "中編（〜30,000字）",
long: "長編（30,000字～ シーン別構想）",
};

export const WORK_KIND_LABELS: Record<string, string> = {
plan: "構想生成",
plan_chapter: "構想生成（章別シーン割り）",
plan_review: "構想の再生成",
research: "リサーチ",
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
export type PlanData = {
title: string;
synopsis: string;
ending: string;
chapters: PlanChapter[];
scenes: PlanScene[];
characters: PlanChar[];
viewpoint: { name: string; person: "first" | "third"};
missing_info: string[];
memo_proposals: MemoProposal[];
};

// 作品メモの項目。source は出典欄: 作品ページで確認できるが、執筆用資料の
// 作成や生成プロンプトなど AI へのインプットには一切含めない（本文 body
// だけがインプットになる）。出典が無い項目では空文字列。
export type MemoItem = { id: string; heading: string; body: string; source: string; origin: "plan" | "research" | "user"};

function str(v: unknown): string {
return typeof v === "string"? v: "";
}
function num(v: unknown, fallback: number): number {
return typeof v === "number" && Number.isFinite(v)? v: fallback;
}

/** 生成出力から JSON オブジェクトを取り出す（コードフェンス・前後の文を許容する）。 */
export function parseJsonObject(text: string): Record<string, unknown> {
const cleaned = text.replace(/```(?:json)?/gi, "");
const start = cleaned.indexOf("{");
const end = cleaned.lastIndexOf("}");
if (start < 0 || end <= start) throw new Error("JSONが見つかりませんでした");
const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
if (!parsed || typeof parsed!== "object" || Array.isArray(parsed)) throw new Error("JSONオブジェクトではありません");
return parsed as Record<string, unknown>;
}

function coerceScene(v: unknown): PlanScene {
const o = v && typeof v === "object"? (v as Record<string, unknown>): {};
return {
chapter: typeof o.chapter === "number" && Number.isFinite(o.chapter)? o.chapter: null,
purpose: str(o.purpose),
characters: Array.isArray(o.characters)? o.characters.filter((x): x is string => typeof x === "string"): [],
place_time: str(o.place_time),
turning_point: str(o.turning_point),
target_chars: num(o.target_chars, 2000),
};
}

/** 構想生成の構造化出力を PlanData へ検証・変換する。解釈できない場合は例外。 */
export function parsePlanOutput(text: string): PlanData {
const o = parseJsonObject(text);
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
missing_info: Array.isArray(o.missing_info)? o.missing_info.filter((x): x is string => typeof x === "string"): [],
memo_proposals: proposals.filter((p) => p.heading),
};
if (!data.synopsis &&!data.scenes.length) throw new Error("構想の内容（あらすじ・シーン割り）が空です");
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
scenes: parseJsonArraySafe<PlanScene>(plan.scenesJson),
characters: chars.map((c) => ({
kind: c.kind,
character_id: c.characterId,
name: c.name,
role: c.role,
reason: c.reason,
profile: c.profile,
})),
viewpoint: { name: plan.viewpointName, person: plan.viewpointPerson},
missing_info: parseJsonArraySafe<string>(plan.missingInfoJson),
memo_proposals: [],
};
}

export function parseJsonArraySafe<T>(text: string): T[] {
try {
const v = JSON.parse(text) as unknown;
return Array.isArray(v)? (v as T[]): [];
} catch {
return [];
}
}
export function parseJsonObjectSafe(text: string): Record<string, unknown> {
try {
const v = JSON.parse(text) as unknown;
return v && typeof v === "object" &&!Array.isArray(v)? (v as Record<string, unknown>): {};
} catch {
return {};
}
}

export type PlanDiffEntry = { item: string; change: "追加" | "変更" | "削除"; before: string; after: string};

/** 構想の項目単位差分を機械的に計算する（設計書 9.4: 文章単位の差分は出さない）。 */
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
`${s.purpose}（登場: ${s.characters.join("、")}／場所と時間: ${s.place_time}／転換点: ${s.turning_point}／目安 ${s.target_chars}字）`;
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
 * 対象は、出典を示す括弧書き（「（出典：…）」「（…調査）」や、情報源の
 * 名称だけからなる括弧書き）と、行頭の「出典：…」の行。
 * 切り離した記述は source として返し、本文からは取り除く。
 */
export function splitSourceFromBody(body: string): { body: string; source: string} {
const sources: string[] = [];
let cleaned = body;
// 行頭の「出典：…」の行を切り離す。
cleaned = cleaned
.split("\n")
.filter((line) => {
const t = line.trim();
if (/^出典\s*[:：]/.test(t)) {
sources.push(t);
return false;
}
return true;
})
.join("\n");
// 出典を示す括弧書きを切り離す。括弧の中に別の括弧が入っている場合
// （例: 「（出典：…Wikipedia『天皇賞（春）』ほか…）」）でも途中で切れない
// よう、入れ子の深さを数えて対応する閉じ括弧までを1つの括弧書きとする。
const isSourceParenthetical = (inner: string): boolean => {
const t = inner.trim();
if (t.length > 200) return false;
if (/^出典\s*[:：]/.test(t)) return true;
if (/^\d{4}-\d{2}-\d{2}\s*調査$/.test(t)) return true;
if (!t.includes("。") && /(ニコニコ大百科|ピクシブ百科事典|Wikipedia|netkeiba|Game8|Gamerch|攻略Wiki|大百科)/.test(t)) return true;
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
// 末尾に単独で残った「（2026-12-05調査）」形式は上の正規表現で処理済み。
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
return {
engine: novel.engine === "claude" || novel.engine === "muse"? novel.engine: global.engine,
model:
novel.model === "sonnet" || novel.model === "opus" || novel.model === "haiku" || novel.model === "auto"
? novel.model
: global.model,
};
}

/** 確定済み作品ではスナップショットのAIを使う（設計書 10.7）。 */
export async function snapshotAi(db: Db, novel: NovelRow): Promise<ReplyAiSettings | null> {
const rows = await db.select().from(schema.novelSnapshots).where(eq(schema.novelSnapshots.novelId, novel.id));
const s = rows[0];
if (!s) return null;
return {
engine: s.engine === "claude"? "claude": "muse",
model: (["sonnet", "opus", "haiku", "auto"].includes(s.model)? s.model: "sonnet") as ReplyAiSettings["model"],
};
}

// ------------------------------------------------------- 削除キャラの検出（設計書 10.7）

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
 * 使用量上限の制限待ち（rate_wait、2026-12-08）中の小説の仕事のうち、
 * 再開予定時刻（失敗の詳細のリセット時刻。解釈できなければ保留から
 * 60分後）を過ぎたものを pending へ戻す。signal.ts の見張り
 * （sweepNovels）と仲介の仕事取得（getNovelWorkItems）の両方から呼び、
 * 戻した件数を返す。全工程（構想・リサーチ・資料・シーン・要約・推敲・
 * 紹介文・表紙）共通で、制限待ちは工程ごとの失敗規則（自動再試行の
 * 回数）には数えない。
 */
export async function releaseDueRateHeldNovelWork(db: Db): Promise<number> {
const now = Date.now();
const held = await db
.select()
.from(schema.novelWorkItems)
.where(eq(schema.novelWorkItems.status, "rate_wait"));
let released = 0;
for (const w of held) {
const heldAt = (w.finishedAt ?? w.createdAt).getTime();
if (now < rateLimitResumeAt(w.failDetail, heldAt)) continue;
const res = await db
.update(schema.novelWorkItems)
.set({ status: "pending", startedAt: null})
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
ai: ReplyAiSettings,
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
}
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
viewpointName: data.viewpoint.name || novel.viewpointName,
viewpointPerson: data.viewpoint.person,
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
const patch: Partial<NovelRow> = { currentPlanId: plan.id};
if (data.title && (novel.titleEdited === 0 || opts.allowTitleOverwrite)) {
patch.title = data.title;
if (opts.allowTitleOverwrite) patch.titleEdited = 0;
}
await updateNovel(db, novel.id, patch);
return plan;
}

/** 長編: 章別シーン割りの結果を現在版へ追記する。 */
export async function appendPlanScenes(db: Db, plan: NovelPlanRow, scenes: PlanScene[]) {
const current = parseJsonArraySafe<PlanScene>(plan.scenesJson);
const merged = [...current,...scenes];
await db
.update(schema.novelPlans)
.set({ scenesJson: JSON.stringify(merged)})
.where(eq(schema.novelPlans.id, plan.id));
}

/** 構想が揃った後の進み方: 不足情報があればリサーチへ、無ければレビュー中（または自動確定）へ。
 * リサーチは作品の生成エンジン（Claude / Muse）の指定によらず、常に
 * Muse側（仲介エージェント自身がWeb検索できる経路）で実行する。
 * 分離Claude Codeは検索できないため、エンジンが claude の作品でも
 * リサーチを省略せず、research の仕事を投入する（仕事の engine は
 * buildWorkPrompt が research の時だけ muse に固定する）。
 * 検索が本当に失敗した場合は、finishResearch が作品メモを変更せず、
 * 記録を全体ログにだけ残して先へ進める（非結果をメモ項目にしない、
 * 2026-12-08）。 */
export async function startResearchOrAdvance(db: Db, novel: NovelRow, opts: { phase: "initial" | "revert"}) {
const plan = await getPlanById(db, novel.currentPlanId);
const missing = plan? parseJsonArraySafe<string>(plan.missingInfoJson): [];
if (missing.length) {
await updateNovel(db, novel.id, { status: "researching"});
await enqueueNovelWork(db, novel.id, "research", { topics: missing, phase: opts.phase});
return;
}
await advanceAfterResearch(db, novel);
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
relation_text: row.relationText,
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
for (let i = 0; i < data.scenes.length; i++) {
const s = data.scenes[i]!;
await db.insert(schema.novelScenes).values({
novelId: novel.id,
planId: plan.id,
sceneNo: i + 1,
chapterId: s.chapter!= null? (chapterIdByNo.get(s.chapter)?? null): null,
designJson: JSON.stringify(s),
status: "pending",
});
}
// 作品メモの確定前／確定後分離（2026-12-08）: この時点の最新メモを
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
frozenMemoVersion,
everConfirmed: 1,
status: "writing",
nextRunAt: null,
polishStage: "",
polishData: "{}",
});
const fresh = await getNovelOrThrow(db, novel.id);
await kickWriting(db, fresh);
}

// ------------------------------------------------------- 執筆・推敲の進行

type PolishData = {
problems: { scene_no: number; issue: string}[];
overall_chapters_done: number[];
fix_queue: number[];
research_done: boolean;
// 再推敲（完成後の推敲のやり直し）の時に利用者が入力した指示。初回の
// 推敲では空文字列。各段のプロンプトへ渡し、指示に関わる問題点の
// 洗い出しと修正に使わせる。
user_instruction: string;
// 章を指定した再推敲の対象章番号。0 は作品全体（章を指定しない）。
// 指定がある間は全体チェック・文体チェック・修正の対象をその章の
// シーンだけに絞る。初回の推敲では常に 0。
target_chapter_no: number;
};

export function polishDataOf(novel: NovelRow): PolishData {
const o = parseJsonObjectSafe(novel.polishData);
return {
problems: Array.isArray(o.problems)
? (o.problems as { scene_no: number; issue: string}[]).filter(
(p) => p && typeof p.scene_no === "number" && typeof p.issue === "string",
)
: [],
overall_chapters_done: Array.isArray(o.overall_chapters_done)
? (o.overall_chapters_done as number[]).filter((x) => typeof x === "number")
: [],
fix_queue: Array.isArray(o.fix_queue)? (o.fix_queue as number[]).filter((x) => typeof x === "number"): [],
research_done: o.research_done === true,
user_instruction: typeof o.user_instruction === "string"? o.user_instruction: "",
target_chapter_no:
typeof o.target_chapter_no === "number" && o.target_chapter_no > 0? o.target_chapter_no: 0,
};
}

async function novelScenes(db: Db, novelId: number): Promise<NovelSceneRow[]> {
return db
.select()
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novelId))
.orderBy(asc(schema.novelScenes.sceneNo));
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
// シーン要約の作り直し（本文はあるが要約が無いシーン）。
const needsSummary = scenes.find((s) => s.status === "done" &&!s.summary);
if (needsSummary) {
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
if (chScenes.length && chScenes.every((s) => s.status === "done") &&!ch.summary) {
await enqueueNovelWork(db, novel.id, "summary", { chapter_id: ch.id});
return;
}
}
const allDone = scenes.every((s) => s.status === "done");
if (!allDone) {
// 執筆用資料が古い（作品メモが更新された）場合は、先に作り直す。
const latestMemo = await getLatestMemo(db, novel.id);
if (latestMemo && memoItemsOf(latestMemo).length && latestMemo.version > novel.materialMemoVersion) {
await enqueueNovelWork(db, novel.id, "material", { memo_version: latestMemo.version});
return;
}
const next = scenes.find((s) => s.status === "pending");
if (next) {
await enqueueNovelWork(db, novel.id, "scene", { scene_id: next.id});
}
return;
}
// 全シーン完成 → 推敲。
if (novel.status!== "polishing") {
await updateNovel(db, novel.id, { status: "polishing", nextRunAt: null});
novel = await getNovelOrThrow(db, novel.id);
}
await kickPolish(db, novel, scenes, chapters.length);
}

async function kickPolish(
db: Db,
novel: NovelRow,
scenes: NovelSceneRow[],
chapterCount: number,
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
const chapters = await db
.select()
.from(schema.novelChapters)
.where(eq(schema.novelChapters.novelId, novel.id));
const targetChapter = chapters.find((c) => c.chapterNo === data.target_chapter_no);
if (targetChapter) fixQueue = scenes.filter((s) => s.chapterId === targetChapter.id).map((s) => s.id);
}
}
await updateNovel(db, novel.id, {
polishStage: stage,
polishData: JSON.stringify({...data, fix_queue: fixQueue}),
});
novel = await getNovelOrThrow(db, novel.id);
}
if (stage === "overall") {
const target = data.target_chapter_no;
if (novel.lengthTier === "long" && chapterCount > 1) {
const chapters = await db
.select()
.from(schema.novelChapters)
.where(eq(schema.novelChapters.novelId, novel.id))
.orderBy(asc(schema.novelChapters.chapterNo));
// 章指定がある時は、その章だけを全体チェックの対象にする。
const candidates = target > 0? chapters.filter((c) => c.chapterNo === target): chapters;
const nextChapter = candidates.find((c) =>!data.overall_chapters_done.includes(c.chapterNo));
if (nextChapter) {
await enqueueNovelWork(db, novel.id, "polish_overall", { chapter_no: nextChapter.chapterNo});
return;
}
} else if (target > 0) {
if (!data.overall_chapters_done.includes(target)) {
await enqueueNovelWork(db, novel.id, "polish_overall", { chapter_no: target});
return;
}
} else {
if (!data.overall_chapters_done.includes(0)) {
await enqueueNovelWork(db, novel.id, "polish_overall", { chapter_no: null});
return;
}
}
// 全体チェック完了 → 文体チェックへ。
await updateNovel(db, novel.id, { polishStage: "style"});
await enqueueNovelWork(db, novel.id, "polish_style", {});
return;
}
if (stage === "style") {
await enqueueNovelWork(db, novel.id, "polish_style", {});
return;
}
if (stage === "fix") {
const fresh = polishDataOf(novel);
const nextSceneId = fresh.fix_queue[0];
if (nextSceneId == null) {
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

export async function finishNovel(db: Db, novel: NovelRow) {
await updateNovel(db, novel.id, { status: "done", polishStage: "done", finishedAt: new Date(), nextRunAt: null});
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

// ------------------------------------------------------- 失敗処理（設計書 6章）

/**
* 仕事の失敗を工程ごとの規則で処理する（auth_error は呼び出し側で保留にする）。
* 戻り値は「手動待ち（要対応）になったか」。
*/
export async function handleWorkFailure(
db: Db,
novel: NovelRow,
work: NovelWorkRow,
reason: string,
detail: string,
): Promise<void> {
const payload = parseJsonObjectSafe(work.payloadJson);
const stageLabel = WORK_KIND_LABELS[work.kind]?? work.kind;
switch (work.kind) {
case "plan":
case "plan_chapter": {
await setNovelFail(db, novel.id, "plan", stageLabel, reason, detail, true);
return;
}
case "plan_review": {
await setNovelFail(db, novel.id, "plan_review", stageLabel, reason, detail, true);
return;
}
case "research": {
// リサーチの失敗は不足のまま先へ進める（止まらない）。失敗の記録は
// finishResearch が全体ログにだけ残し、作品メモへは項目を追加しない
// （failureDetail に理由を渡す）。
await finishResearch(db, novel, work, null, "", "", [reason, detail].filter(Boolean).join(": "));
return;
}
case "material":
case "scene":
case "summary": {
const sceneId =
typeof payload.scene_id === "number"
? payload.scene_id
: (await novelScenes(db, novel.id)).find((s) => s.status === "pending")?.id;
let attempts = 0;
if (sceneId!= null) {
const rows = await db.select().from(schema.novelScenes).where(eq(schema.novelScenes.id, sceneId));
if (rows[0]) {
attempts = rows[0].attempts + 1;
await db.update(schema.novelScenes).set({ attempts}).where(eq(schema.novelScenes.id, sceneId));
}
}
const target = sceneId!= null? `シーン（ID ${sceneId}）`: stageLabel;
if (attempts >= 3 || novel.lengthTier === "scene" || novel.intervalKind === "immediate") {
await setNovelFail(db, novel.id, work.kind, target, reason, detail, true);
if (novel.status!== "paused") await updateNovel(db, novel.id, { status: "writing", nextRunAt: null});
return;
}
// 間隔指定: 次回予定を「失敗時刻＋再試行間隔」に更新して自動再試行する。
await setNovelFail(db, novel.id, work.kind, target, reason, detail, false);
await updateNovel(db, novel.id, {
status: "waiting",
nextRunAt: new Date(Date.now() + retryDelayMs(novel)),
});
return;
}
case "polish_overall":
case "polish_style":
case "polish_fix": {
await setNovelFail(db, novel.id, work.kind, stageLabel, reason, detail, true);
return;
}
case "blurb": {
// 紹介文の失敗は作品の完成そのものには影響しない。作品は done のまま、
// 失敗を要対応として残し、再試行（retryNovel）で作り直せるようにする。
await setNovelFail(db, novel.id, "blurb", stageLabel, reason, detail, true);
return;
}
case "cover": {
// 表紙の失敗は本文の生成には影響しない。失敗を要対応として残し、
// 再試行（retryNovel）で同じ要望のまま作り直せるようにする。
await setNovelFail(db, novel.id, "cover", stageLabel, reason, detail, true);
return;
}
}
}

/** リサーチの完了（成功・失敗共通の後処理）。
 * items が null の場合は検索が本当に失敗した（または結果を解釈できなかった）
 * ケースとして扱い、作品メモは変更せず、記録を全体ログ（その回のリサーチ
 * 報告）にだけ残して先へ進める。
 * 「調べられなかった／確認できなかった」という非結果は作品メモの項目に
 * しない（2026-12-08）: 従来は成功時の note が「リサーチで調べ切れなかった
 * 点」、失敗時に「不足情報（未調査）」という項目としてメモに残り、執筆用
 * 資料へ流れ続けていた。note は成功時にメモ版の履歴要約（diffSummary）へ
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
const kept = memoItemsOf(latest).filter((i) => i.origin!== "research");
await createMemoVersion(
db,
novel.id,
[...kept,...items],
"research",
phase === "initial"? "構想の不足情報をWeb検索で調べた": "再リサーチで作品メモを更新した",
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
if (fresh.confirmedPlanId == null) {
// 未確定の作品: 版の復帰・作品メモへの指摘ではレビュー中へ戻し、
// それ以外（初回・再生成に伴うリサーチ）は確定判定へ進む。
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

/** 章別シーン割りの構造化出力（{"scenes": [...]}）を検証・変換する。 */
export function parseSceneListOutput(text: string): PlanScene[] {
const o = parseJsonObject(text);
return (Array.isArray(o.scenes) ? o.scenes : []).map(coerceScene);
}
