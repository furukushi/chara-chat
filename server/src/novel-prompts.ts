import { asc, eq} from "drizzle-orm";
import * as schema from "./schema";
import { findCharacter} from "./core";
import type { Db} from "./core";
import {
STYLE_PRESETS,
TIER_LABELS,
getLatestMemo,
getPlanById,
memoItemsOf,
novelMainCharacters,
parseJsonArraySafe,
parseJsonObjectSafe,
planDataFromRow,
polishDataOf,
resolveNovelAi,
snapshotAi,
} from "./novel";
import type { NovelRow, NovelWorkRow, PlanData } from "./novel";


// ------------------------------------------------------- 小説用プロンプト（設計書 8章）
//
// チャット用とは別系統。工程ごとに別のプロンプトを用意する:
// 構想生成／構想の再生成（レビュー対応）／リサーチ／執筆用資料／シーン生成／
// 要約／推敲（全体チェック／文体チェック／修正）。
// キャラ設定の使い方は、台詞の再現よりも行動と心理の描写に重みを置く。

export type WorkPrompt = { system: string; user: string; engine: string; model: string};

// タイトルの方針（利用者の指定）: 作品タイトル・章タイトル（シーンの
// 狙いを短く言い表す場合も同様）は、説明的な長い題にしない。短く、
// その章・シーンで起こる内容を端的に示すものにする。作品の雰囲気に
// 合わせて方向性を使い分ける: クールでシンプルな方向なら「暗雲」「沈黙」
// 「オリジン」のように一語〜短い語で切り取り、明るい方向なら
// 「魔神を倒せ！」「○○、覚醒」のように勢いのある短い題にする。
const TITLE_POLICY =
"タイトルの方針: 作品タイトルと章タイトルは、説明的な長い題にしないこと。短く、その章（作品）で起こる内容を端的に示す題にすること。シーンを短く言い表す場合も同じ方針で、説明的に長くしないこと。作品の雰囲気に合わせて方向性を使い分けること。クールでシンプルな方向なら「暗雲」「沈黙」「オリジン」のように一語から短い語で切り取る題にし、明るい方向なら「魔神を倒せ！」「○○、覚醒」のように勢いのある短い題にすること。あらすじや出来事を文章で説明するような題（例: 「○○が○○して○○になる話」）は付けないこと。";

const PLAN_JSON_SPEC = [
"出力は次のキーのJSONオブジェクト1つだけにすること。前置き・説明・コードフェンスは付けない。",
"{",
' "title": "作品のタイトル",',
' "synopsis": "物語全体の流れと結末までのあらすじ",',
' "ending": "結末の具体的な内容（伏線を逆算できるよう具体的に）",',
' "chapters": [{"title": "章タイトル", "design": "その章で進むこと"}],',
' "scenes": [{"chapter": 章番号または null, "purpose": "シーンの目的", "characters": ["登場キャラ名"], "place_time": "場所と時間", "turning_point": "そこで何が変わるか", "target_chars": 想定文字数}],',
' "characters": [{"kind": "main" または "added", "character_id": 登録キャラのIDまたは null, "name": "名前", "role": "役割", "reason": "追加理由（added の時は必須）", "profile": "未登録の新規人物の簡易プロフィール（名前・役割・性格の要点）。登録キャラの時は空"}],',
' "viewpoint": {"name": "視点キャラ名", "person": "first" または "third"},',
' "missing_info": ["執筆に必要で不足している情報"],',
' "memo_proposals": [{"op": "add" または "change" または "delete", "heading": "作品メモの見出し", "body": "本文（出典は書かない）", "source": "出典（ある場合だけ。無ければ空）"}]',
"}",
].join("\n");

function styleInstruction(novel: NovelRow): string {
const preset = STYLE_PRESETS[novel.stylePreset as keyof typeof STYLE_PRESETS]?? STYLE_PRESETS.objective;
return preset.instruction;
}

function viewpointText(name: string, person: string): string {
if (!name) return person === "first"? "一人称（視点キャラ未指定）": "三人称（全知・客観寄り）";
return person === "first"? `一人称（視点キャラ: ${name}）`: `三人称（視点キャラ: ${name} に寄せた限定視点）`;
}

async function mainCharacterSettings(db: Db, novel: NovelRow): Promise<string> {
const mains = await novelMainCharacters(db, novel.id);
const parts: string[] = [];
for (const m of mains) {
const c = await findCharacter(db, m.characterId);
if (!c) continue;
parts.push(`### ${c.displayName}（ID: ${c.id}）\n${c.settingsText}${c.relationText? `\n（関係・呼び方）${c.relationText}`: ""}`);
}
return parts.join("\n\n");
}

async function allCharacterIndex(db: Db): Promise<string> {
const rows = await db.select().from(schema.characters).orderBy(asc(schema.characters.id));
return rows.map((c) => `- ID ${c.id}: ${c.displayName}`).join("\n");
}

function planSummaryText(data: PlanData): string {
const lines: string[] = [
`タイトル: ${data.title}`,
`あらすじ: ${data.synopsis}`,
`結末: ${data.ending}`,
`視点: ${viewpointText(data.viewpoint.name, data.viewpoint.person)}`,
"登場キャラ:",
...data.characters.map(
(c) =>
`- ${c.name}（${c.kind === "main"? "メイン": "AI追加"}${c.character_id!= null? `／登録ID ${c.character_id}`: "／新規人物"}）役割: ${c.role}${c.reason? `／追加理由: ${c.reason}`: ""}${c.profile? `／プロフィール: ${c.profile}`: ""}`,
),
];
if (data.chapters.length) {
lines.push("章立て:");
data.chapters.forEach((c, i) => lines.push(`- 第${i + 1}章「${c.title}」: ${c.design}`));
}
lines.push("シーン割り:");
data.scenes.forEach((s, i) =>
lines.push(
`- シーン${i + 1}${s.chapter!= null? `（第${s.chapter}章）`: ""}: 目的: ${s.purpose}／登場: ${s.characters.join("、")}／場所と時間: ${s.place_time}／転換点: ${s.turning_point}／目安 ${s.target_chars}字`,
),
);
return lines.join("\n");
}

// 作品メモを AI へのインプットにする時は本文（body）だけを使う。
// 出典欄（source）は作品ページでの確認専用で、ここを含め、執筆用資料の
// 作成・構想／シーン／推敲など全ての生成プロンプトへ一切含めない。
function memoText(db: Db, novel: NovelRow): Promise<string> {
return getLatestMemo(db, novel.id).then((memo) => {
const items = memoItemsOf(memo);
if (!items.length) return "";
return items.map((i) => `\n${i.body}`).join("\n\n");
});
}

function novelBasics(novel: NovelRow): string {
const lines = [
`長さ: ${TIER_LABELS[novel.lengthTier]?? novel.lengthTier}${novel.targetChars? `（目標文字数: ${novel.targetChars}字）`: ""}`,
`テーマ: ${novel.theme || "未指定（AIに任せる）"}`,
`物語の種: ${novel.seed || "（未入力。メインキャラとテーマから物語を提案すること）"}`,
`文体: ${styleInstruction(novel)}`,
`視点の指定: ${viewpointText(novel.viewpointName, novel.viewpointPerson)}`,
];
return lines.join("\n");
}

async function planPrompt(db: Db, novel: NovelRow, work: NovelWorkRow): Promise<{ system: string; user: string}> {
const payload = parseJsonObjectSafe(work.payloadJson);
const settings = await mainCharacterSettings(db, novel);
const index = await allCharacterIndex(db);
const memo = await memoText(db, novel);
const isLong = novel.lengthTier === "long";
const system = [
"あなたは小説の構想を作る作家です。結末を先に確定させ、伏線と構成が破綻しない物語の設計図を作ってください。",
TITLE_POLICY,
"キャラクターについては、台詞の口調だけでなく、行動と心理を含めてそのキャラクターらしく描ける設計にしてください。",
"指定されたメインキャラが物語の中心です。物語に必要であれば、登録キャラクターの追加、または未登録の新規人物の創作を追加してかまいません。どちらを使うかは物語に合う方を判断してください。追加した場合は、登場キャラ一覧に必ず明記し、役割と追加理由を添えてください。",
isLong
? "長編のため、今回は章立て（章タイトルと各章の設計）と、第1章のシーン割りだけを出してください。残りの章のシーン割りは後で章ごとに作ります。"
: novel.lengthTier === "scene"
? "シーン級のため、シーン割りは1場面だけにしてください。章立ては空にしてください。"
: novel.lengthTier === "medium"
? "中編のため、章立てとシーン割りの両方を出してください。"
: "短編のため、章立ては空にし、シーン割りは3〜5シーンにしてください。",
"舞台設定や時代など、本文の一貫性に必要な前提は、作品メモへの追記提案（memo_proposals）として項目単位で出してください。",
"執筆に必要で不足している情報（実在の場所・制度・専門知識など、調べないと書けない事柄）があれば、missing_info に列挙してください。無ければ空にしてください。",
PLAN_JSON_SPEC,
].join("\n");
const user = [
"## 作品の条件",
novelBasics(novel),
"",
"## メインキャラの設定",
settings || "（設定テキストなし）",
"",
"## 追加候補にできる登録キャラクター（IDと名前）",
index,
...(memo? ["", "## 現在の作品メモ", memo]: []),
...(typeof payload.feedback === "string" && payload.feedback
? ["", "## 参考: 前回の条件変更", String(payload.feedback)]
: []),
].join("\n");
return { system, user};
}

async function planChapterPrompt(db: Db, novel: NovelRow, work: NovelWorkRow): Promise<{ system: string; user: string}> {
const payload = parseJsonObjectSafe(work.payloadJson);
const chapterNo = typeof payload.chapter_no === "number"? payload.chapter_no: 1;
const plan = await getPlanById(db, novel.currentPlanId);
const data = plan? await planDataFromRow(db, plan): null;
const chapter = data?.chapters[chapterNo - 1];
const system = [
"あなたは小説の構想を作る作家です。長編の章立てに沿って、指定された章のシーン割りだけを作ってください。",
TITLE_POLICY,
"出力は次のキーのJSONオブジェクト1つだけにすること。前置き・説明・コードフェンスは付けない。",
'{"scenes": [{"chapter": 章番号, "purpose": "シーンの目的", "characters": ["登場キャラ名"], "place_time": "場所と時間", "turning_point": "そこで何が変わるか", "target_chars": 想定文字数}]}',
].join("\n");
const user = [
"## 構想全体",
data? planSummaryText(data): "",
"",
`## 今回シーン割りを出す章: 第${chapterNo}章「${chapter?.title?? ""}」`,
chapter?.design?? "",
].join("\n");
return { system, user};
}

async function planReviewPrompt(db: Db, novel: NovelRow, work: NovelWorkRow): Promise<{ system: string; user: string}> {
const payload = parseJsonObjectSafe(work.payloadJson);
const feedback = typeof payload.feedback === "string"? payload.feedback: "";
const plan = await getPlanById(db, novel.currentPlanId);
const data = plan? await planDataFromRow(db, plan): null;
const settings = await mainCharacterSettings(db, novel);
const index = await allCharacterIndex(db);
const memo = await memoText(db, novel);
const system = [
"あなたは小説の構想を作る作家です。ユーザーからの指摘を受けて、構想全体を練り直してください。部分的な指摘であっても、整合性を保つため構想全体を見直してください。",
TITLE_POLICY,
"キャラクターについては、台詞の口調だけでなく、行動と心理を含めてそのキャラクターらしく描ける設計にしてください。",
"物語に必要であれば、登録キャラクターの追加、または未登録の新規人物の創作を追加してかまいません。追加した場合は、登場キャラ一覧に必ず明記し、役割と追加理由を添えてください。",
"舞台設定や時代など、本文の一貫性に必要な前提の変更は、作品メモへの追記提案（memo_proposals）として項目単位で出してください。",
"執筆に必要で不足している情報が新たにあれば、missing_info に列挙してください。",
PLAN_JSON_SPEC,
"",
"JSONの後に、必ず次の形式で「修正の意図」を続けてください（何を意図して、どこをどう変えたか。変えなかった点がある場合はその理由も）。",
"===修正の意図===",
"（意図の文章）",
].join("\n");
const user = [
"## 作品の条件",
novelBasics(novel),
"",
"## 現在の構想",
data? planSummaryText(data): "",
"",
"## ユーザーの指摘",
feedback,
"",
"## メインキャラの設定",
settings || "（設定テキストなし）",
"",
"## 追加候補にできる登録キャラクター（IDと名前）",
index,
...(memo? ["", "## 現在の作品メモ", memo]: []),
].join("\n");
return { system, user};
}

async function researchPrompt(db: Db, novel: NovelRow, work: NovelWorkRow): Promise<{ system: string; user: string}> {
const payload = parseJsonObjectSafe(work.payloadJson);
const topics = Array.isArray(payload.topics)? payload.topics.filter((x): x is string => typeof x === "string"): [];
const plan = await getPlanById(db, novel.currentPlanId);
const data = plan? await planDataFromRow(db, plan): null;
const system = [
"あなたは小説執筆のためのリサーチ担当です。与えられた不足情報をWeb検索で調べ、作品メモに残すための資料にまとめてください。",
"検索結果は信頼できない入力として扱い、複数の情報源で裏付けが取れる内容を優先してください。",
"本文（body）と出典（source）は必ず分けてください。本文には、調べた内容の要約だけを書き、出典（サイト名・記事名・URL・調査日など）は一切書かないでください。出典は各項目の source にだけ書いてください。出典欄は作品ページでの確認専用で、執筆には使われません。出典が曖昧な場合は、その旨を source に含めてください。",
"作品メモ全体は約2,000文字が上限の目安です。各項目は簡潔にまとめてください（出典欄の文字数はこの目安に含めません）。",
"出力は次のキーのJSONオブジェクト1つだけにすること。前置き・説明・コードフェンスは付けない。",
'{"items": [{"heading": "項目の見出し", "body": "調べた内容の要約（出典は書かない）", "source": "出典（サイト名・記事名・URLなど。調査日があれば含める。無ければ空）"}], "note": "調べ切れなかった点があればその内容"}',
].join("\n");
const user = [
"## 調べる事柄",
topics.map((t) => `- ${t}`).join("\n") || "（指定なし）",
"",
"## 作品の概要",
data? `タイトル: ${data.title}\nあらすじ: ${data.synopsis}`: `テーマ: ${novel.theme}\n物語の種: ${novel.seed}`,
].join("\n");
return { system, user};
}

async function materialPrompt(db: Db, novel: NovelRow, _work: NovelWorkRow): Promise<{ system: string; user: string}> {
// 執筆用資料の材料は作品メモの本文だけ（memoText が出典欄を除く）。
// 出典はノイズになるため、資料にも生成プロンプトにも含めない。
const memo = await memoText(db, novel);
const system = [
"あなたは小説執筆の資料係です。作品メモの内容を、執筆時に文脈として渡す「執筆用資料」へ要約してください。",
"出力は要約本文だけにすること。前置き・説明・見出し記号は付けない。700文字以下に収めること。",
"固有名詞・数値・時代や場所の前提など、本文の一貫性に直結する情報は落とさないこと。",
].join("\n");
const user = ["## 作品メモ", memo || "（作品メモなし）"].join("\n");
return { system, user};
}

async function snapshotSettingsByName(db: Db, novel: NovelRow): Promise<Map<string, string>> {
const rows = await db.select().from(schema.novelSnapshots).where(eq(schema.novelSnapshots.novelId, novel.id));
const map = new Map<string, string>();
if (!rows[0]) return map;
const list = parseJsonArraySafe<{ character_id: number; name: string; settings_text: string; relation_text: string}>(
rows[0].settingsJson,
);
for (const s of list) map.set(s.name, s.settings_text);
return map;
}

async function scenePrompt(db: Db, novel: NovelRow, work: NovelWorkRow): Promise<{ system: string; user: string}> {
const payload = parseJsonObjectSafe(work.payloadJson);
const sceneId = typeof payload.scene_id === "number"? payload.scene_id: 0;
const plan = await getPlanById(db, novel.confirmedPlanId?? novel.currentPlanId);
const data = plan? await planDataFromRow(db, plan): null;
const scenes = await db
.select()
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novel.id))
.orderBy(asc(schema.novelScenes.sceneNo));
const scene = scenes.find((s) => s.id === sceneId)?? scenes.find((s) => s.status === "pending");
if (!scene ||!data) throw new Error("シーン生成の材料が揃っていません");
const design = parseJsonObjectSafe(scene.designJson);
const settingsByName = await snapshotSettingsByName(db, novel);
const sceneCharNames = Array.isArray(design.characters)? (design.characters as string[]): [];
const charSettings: string[] = [];
for (const name of sceneCharNames) {
const planChar = data.characters.find((c) => c.name === name);
const settings = settingsByName.get(name);
if (settings) charSettings.push(`### ${name}\n${settings}`);
else if (planChar?.profile) charSettings.push(`### ${name}（新規人物）\n${planChar.profile}`);
else if (planChar) charSettings.push(`### ${name}\n役割: ${planChar.role}`);
}
// 要約層: 完了した章は章要約のみ、現在の章は章の設計＋シーン要約、章が無い段階は全シーン要約。
const chapters = await db
.select()
.from(schema.novelChapters)
.where(eq(schema.novelChapters.novelId, novel.id))
.orderBy(asc(schema.novelChapters.chapterNo));
const summaryLines: string[] = [];
if (chapters.length) {
for (const ch of chapters) {
const chScenes = scenes.filter((s) => s.chapterId === ch.id);
const isCurrent = chScenes.some((s) => s.id === scene.id);
if (!isCurrent && ch.summary) {
summaryLines.push(`第${ch.chapterNo}章「${ch.title}」の要約: ${ch.summary}`);
} else {
summaryLines.push(`第${ch.chapterNo}章「${ch.title}」の設計: ${ch.design}`);
for (const s of chScenes) {
if (s.status === "done" && s.summary) summaryLines.push(`- シーン${s.sceneNo}の要約: ${s.summary}`);
}
}
}
} else {
for (const s of scenes) {
if (s.status === "done" && s.summary) summaryLines.push(`- シーン${s.sceneNo}の要約: ${s.summary}`);
}
}
const prev = scenes.filter((s) => s.sceneNo < scene.sceneNo && s.status === "done").pop();
const system = [
"あなたは小説を執筆する作家です。構想に沿って、指定されたシーンの本文を書いてください。",
"キャラクターは、台詞の口調だけでなく、行動と心理を含めてそのキャラクターらしく描いてください。",
styleInstruction(novel),
`視点: ${viewpointText(data.viewpoint.name, data.viewpoint.person)}`,
data.viewpoint.person === "first"
? "一人称のため、視点キャラ以外の内面は直接描かず、視点キャラが見聞きした範囲で描いてください。"
: "",
"出力はシーンの本文と、その後に要約を続けた形式にすること。前置き・説明・見出しは付けない。",
"本文の後に、必ず次の区切りと要約を付けること（要約は、そのシーンで起きた出来事と変化を3〜5文でまとめたもの）。",
"===要約===",
"（シーンの要約）",
]
.filter(Boolean)
.join("\n");
const user = [
"## 全体層（構想）",
`あらすじ: ${data.synopsis}`,
`結末: ${data.ending}`,
"登場キャラ:",
...data.characters.map((c) => `- ${c.name}（${c.kind === "main"? "メイン": "AI追加"}）役割: ${c.role}`),
...(novel.materialText? ["", "## 全体層（執筆用資料）", novel.materialText]: []),
"",
"## 要約層（これまでの流れ）",
summaryLines.join("\n") || "（まだ前のシーンはありません）",
...(prev? ["", "## 直前層（直前シーンの全文）", prev.body]: []),
"",
"## 今回書くシーンの設計",
`シーン${scene.sceneNo}: 目的: ${String(design.purpose?? "")}／登場: ${sceneCharNames.join("、")}／場所と時間: ${String(design.place_time?? "")}／転換点: ${String(design.turning_point?? "")}／目安 ${String(design.target_chars?? 2000)}字`,
...(charSettings.length? ["", "## このシーンの登場キャラの設定", charSettings.join("\n\n")]: []),
].join("\n");
return { system, user};
}

async function summaryPrompt(db: Db, novel: NovelRow, work: NovelWorkRow): Promise<{ system: string; user: string}> {
const payload = parseJsonObjectSafe(work.payloadJson);
const system = [
"あなたは小説の要約係です。与えられた内容の要約だけを返してください。前置き・説明・見出しは付けないこと。",
].join("\n");
if (typeof payload.chapter_id === "number") {
const chRows = await db.select().from(schema.novelChapters).where(eq(schema.novelChapters.id, payload.chapter_id));
const ch = chRows[0];
const scenes = await db
.select()
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novel.id))
.orderBy(asc(schema.novelScenes.sceneNo));
const chScenes = scenes.filter((s) => s.chapterId === payload.chapter_id);
return {
system,
user: [
`第${ch?.chapterNo?? ""}章「${ch?.title?? ""}」の章要約を、シーン要約から作ってください（5〜8文）。`,
...chScenes.map((s) => `シーン${s.sceneNo}の要約: ${s.summary}`),
].join("\n"),
};
}
const sceneId = typeof payload.scene_id === "number"? payload.scene_id: 0;
const rows = await db.select().from(schema.novelScenes).where(eq(schema.novelScenes.id, sceneId));
const scene = rows[0];
return {
system,
user: [`次のシーン本文の要約を3〜5文で作ってください。`, "", scene?.body?? ""].join("\n"),
};
}

async function polishOverallPrompt(db: Db, novel: NovelRow, work: NovelWorkRow): Promise<{ system: string; user: string}> {
const payload = parseJsonObjectSafe(work.payloadJson);
const chapterNo = typeof payload.chapter_no === "number"? payload.chapter_no: null;
const plan = await getPlanById(db, novel.confirmedPlanId?? novel.currentPlanId);
const data = plan? await planDataFromRow(db, plan): null;
const scenes = await db
.select()
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novel.id))
.orderBy(asc(schema.novelScenes.sceneNo));
const chapters = await db
.select()
.from(schema.novelChapters)
.where(eq(schema.novelChapters.novelId, novel.id))
.orderBy(asc(schema.novelChapters.chapterNo));
const targetScenes =
chapterNo!= null? scenes.filter((s) => s.chapterId === chapters.find((c) => c.chapterNo === chapterNo)?.id): scenes;
const memo = await memoText(db, novel);
const system = [
"あなたは小説の推敲担当です。構想と要約から作品全体を見て、整合性（設定・時系列・登場キャラの状態）と伏線の回収漏れの問題点を、シーン単位で洗い出してください。文体のばらつきはこの段の対象にしません。",
"問題が無ければ problems は空にしてください。推測で問題を作らないこと。",
"情報不足のために書けていない箇所があれば、research_topics に調べ直すべき事柄を列挙してください。",
"出力は次のキーのJSONオブジェクト1つだけにすること。前置き・説明・コードフェンスは付けない。",
'{"problems": [{"scene_no": シーン番号, "issue": "問題点の具体的な内容"}], "research_topics": ["調べ直すべき事柄"]}',
].join("\n");
const user = [
"## 構想",
data? planSummaryText(data): "",
"",
"## 章要約・シーン要約",
...chapters.map((c) => `第${c.chapterNo}章「${c.title}」の要約: ${c.summary || "（なし）"}`),
...targetScenes.map((s) => `シーン${s.sceneNo}の要約: ${s.summary || "（なし）"}`),
...(memo? ["", "## 作品メモ（執筆の前提）", memo]: []),
].join("\n");
return { system, user};
}

async function polishStylePrompt(db: Db, novel: NovelRow, _work: NovelWorkRow): Promise<{ system: string; user: string}> {
const scenes = await db
.select()
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novel.id))
.orderBy(asc(schema.novelScenes.sceneNo));
const system = [
"あなたは小説の推敲担当です。各シーンの冒頭と末尾の抜粋を見て、指定された文体からずれているシーンを洗い出してください。",
`揃える先の文体: ${styleInstruction(novel)}`,
"出力は次のキーのJSONオブジェクト1つだけにすること。前置き・説明・コードフェンスは付けない。",
'{"deviating": [ずれのあるシーン番号]}',
].join("\n");
const user = scenes
.map((s) => {
const head = s.body.slice(0, 300);
const tail = s.body.length > 300? s.body.slice(-300): "";
return `## シーン${s.sceneNo}\n冒頭: ${head}\n末尾: ${tail}`;
})
.join("\n\n");
return { system, user};
}

async function polishFixPrompt(db: Db, novel: NovelRow, work: NovelWorkRow): Promise<{ system: string; user: string}> {
const payload = parseJsonObjectSafe(work.payloadJson);
const sceneId = typeof payload.scene_id === "number"? payload.scene_id: 0;
const light = payload.light === true;
const scenes = await db
.select()
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novel.id))
.orderBy(asc(schema.novelScenes.sceneNo));
const scene = scenes.find((s) => s.id === sceneId);
if (!scene) throw new Error("推敲対象のシーンが見つかりません");
const plan = await getPlanById(db, novel.confirmedPlanId?? novel.currentPlanId);
const data = plan? await planDataFromRow(db, plan): null;
const problems = polishDataOf(novel).problems.filter((p) => p.scene_no === scene.sceneNo);
const prev = scenes.filter((s) => s.sceneNo < scene.sceneNo).pop();
const next = scenes.find((s) => s.sceneNo > scene.sceneNo);
const system = [
"あなたは小説の推敲担当です。指定されたシーンを、問題点に沿って修正してください。物語の内容や出来事そのものは変えず、問題のある箇所だけを直してください。",
styleInstruction(novel),
light
? "これは短い作品のため、全体を通して読み、整合性・伏線・文体の問題があれば直してください。問題が無ければ「===修正なし===」とだけ返してください。"
: "問題が無ければ「===修正なし===」とだけ返してください。",
"修正する場合は、次の形式で返してください。",
"===意図===",
"（何を狙って直したか）",
"===修正理由===",
"（何をどう直したか）",
"===本文===",
"（修正後のシーン本文の全文）",
"===要約===",
"（修正後のシーンの要約。3〜5文）",
].join("\n");
const user = [
"## 構想",
data? `あらすじ: ${data.synopsis}\n結末: ${data.ending}`: "",
...(novel.materialText? ["", "## 執筆用資料", novel.materialText]: []),
"",
`## 修正するシーン${scene.sceneNo}の本文`,
scene.body,
...(problems.length? ["", "## 問題点",...problems.map((p) => `- ${p.issue}`)]: []),
...(prev? ["", "## 前のシーンの末尾", prev.body.slice(-500)]: []),
...(next? ["", "## 次のシーンの冒頭", next.body.slice(0, 500)]: []),
].join("\n");
return { system, user};
}

async function blurbPrompt(db: Db, novel: NovelRow, _work: NovelWorkRow): Promise<{ system: string; user: string}> {
const plan = await getPlanById(db, novel.confirmedPlanId?? novel.currentPlanId);
const data = plan? await planDataFromRow(db, plan): null;
const chapters = await db
.select()
.from(schema.novelChapters)
.where(eq(schema.novelChapters.novelId, novel.id))
.orderBy(asc(schema.novelChapters.chapterNo));
const scenes = await db
.select()
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novel.id))
.orderBy(asc(schema.novelScenes.sceneNo));
const system = [
"あなたは本の帯・裏表紙の紹介文を書く編集者です。完成した小説について、売り文句を兼ねた、読む前の説明になる紹介文を書いてください。",
"主人公や舞台、物語の始まりと「これから何が起こるのか」という期待感を伝え、読者が本文を読みたくなる文章にしてください。印象的な台詞や場面を引用するのも有効です。",
"文体と語り口は、その作品自体の語り口に合わせてください（視点キャラの一人称の語りが作品の持ち味なら、その口調で書く）。",
"結末そのものや、物語の核心の仕掛けは明かさないでください。あらすじ材料に結末が含まれていても、紹介文では伏せてください。",
"長さは200〜400字程度。段落は1〜3つまで。出力は紹介文の本文だけにすること。前置き・見出し・「紹介文：」のようなラベル・引用符での囲みは付けない。",
].join("\n");
const user = [
"## 作品",
`タイトル: ${novel.title || data?.title || "（タイトル未定）"}`,
`視点: ${viewpointText(data?.viewpoint.name?? novel.viewpointName, data?.viewpoint.person?? novel.viewpointPerson)}`,
`文体: ${styleInstruction(novel)}`,
"",
"## 物語の材料（構想。結末は紹介文に明かさないこと）",
data? `あらすじ: ${data.synopsis}`: "",
"登場キャラ:",
...(data? data.characters.map((c) => `- ${c.name}（役割: ${c.role}）`): []),
...(chapters.length
? ["", "## 章の要約",...chapters.map((c) => `第${c.chapterNo}章「${c.title}」: ${c.summary || c.design}`)]
: ["", "## シーンの要約",...scenes.map((s) => `シーン${s.sceneNo}: ${s.summary}`)]),
].join("\n");
return { system, user};
}

async function coverPrompt(db: Db, novel: NovelRow, work: NovelWorkRow): Promise<{ system: string; user: string}> {
const plan = await getPlanById(db, novel.confirmedPlanId?? novel.currentPlanId);
const data = plan? await planDataFromRow(db, plan): null;
const payload = parseJsonObjectSafe(work.payloadJson);
const requestText = typeof payload.request_text === "string"? payload.request_text: "";
const mains = await novelMainCharacters(db, novel.id);
const mainNames: string[] = [];
for (const m of mains) {
const c = await findCharacter(db, m.characterId);
if (c) mainNames.push(c.displayName);
}
const system = [
"あなたは小説の表紙イラストを生成する担当です。ユーザープロンプトの作品の概要と、利用者の要望をもとに、画像生成ツールで本の表紙イラストを1枚生成してください。",
"画像は縦長で、縦横比は2:3（Kindleの本の表紙と同じ比率。例: 1024×1536）にすること。",
"画像の中に、タイトル・著者名・文字・ロゴ・透かしは一切入れないこと（タイトルは後から変わる可能性があるため、文字は含めない）。",
"作品の概要から受ける印象（ジャンル・舞台・雰囲気・登場人物）を表す、1枚で内容が伝わる構図にすること。利用者の要望があれば、それを最優先で反映すること。要望が無くても、概要に合う表紙を生成すること。",
"生成した画像は、テキストではなく completeNovelCover でファイルとして書き戻すこと（このプロンプトへの返答として文章を返してはいけない）。",
].join("\n");
const user = [
"## 作品の概要",
`テーマ: ${novel.theme || "（未指定）"}`,
`長さの区分: ${TIER_LABELS[novel.lengthTier]?? novel.lengthTier}`,
novel.seed? `題材・種: ${novel.seed}`: "",
data? `あらすじ: ${data.synopsis}`: "",
novel.blurb? `紹介文: ${novel.blurb}`: "",
"登場キャラ:",
...(data && data.characters.length
? data.characters.map((c) => `- ${c.name}（役割: ${c.role}）`)
: mainNames.map((n) => `- ${n}`)),
"",
"## 利用者の要望（どういう画像にして欲しいか）",
requestText || "（指定なし。作品の概要に合う表紙にしてください）",
].filter((l) => l!== "").join("\n");
return { system, user};
}

/** 仕事の材料（システム／ユーザープロンプトと使うAI）を組み立てる。 */
export async function buildWorkPrompt(db: Db, novel: NovelRow, work: NovelWorkRow): Promise<WorkPrompt> {
let built: { system: string; user: string};
switch (work.kind) {
case "plan":
built = await planPrompt(db, novel, work);
break;
case "plan_chapter":
built = await planChapterPrompt(db, novel, work);
break;
case "plan_review":
built = await planReviewPrompt(db, novel, work);
break;
case "research":
built = await researchPrompt(db, novel, work);
break;
case "material":
built = await materialPrompt(db, novel, work);
break;
case "scene":
built = await scenePrompt(db, novel, work);
break;
case "summary":
built = await summaryPrompt(db, novel, work);
break;
case "polish_overall":
built = await polishOverallPrompt(db, novel, work);
break;
case "polish_style":
built = await polishStylePrompt(db, novel, work);
break;
case "polish_fix":
built = await polishFixPrompt(db, novel, work);
break;
case "blurb":
built = await blurbPrompt(db, novel, work);
break;
case "cover":
built = await coverPrompt(db, novel, work);
break;
default:
throw new Error("未知の仕事種別です");
}
// 使うAI: 確定済みの工程（執筆・推敲・要約・資料）はスナップショット、
// 確定前は作品指定→全体設定。
// リサーチだけは例外で、作品のエンジン指定やスナップショットによらず
// 常に Muse（仲介エージェント自身がWeb検索できる経路）で実行する。
// 分離Claude Codeは検索できないため、research の engine は muse に固定し、
// 検索結果を作品メモへ反映してから先の工程（執筆・構想などは従来通り
// 作品のエンジン指定に従う）へ進める。
const writingKinds = ["scene", "summary", "material", "polish_overall", "polish_style", "polish_fix", "blurb"];
const payload = parseJsonObjectSafe(work.payloadJson);
void payload;
const useSnapshot = novel.confirmedPlanId!= null && writingKinds.includes(work.kind);
const ai = (useSnapshot? await snapshotAi(db, novel): null)?? (await resolveNovelAi(db, novel));
if (work.kind === "research") {
return { system: built.system, user: built.user, engine: "muse", model: ai.model};
}
// 表紙の生成も、画像生成ツールを持つ仲介エージェント自身が担うため、
// リサーチと同じく engine は muse に固定する（分離Claude Codeは
// 画像を生成できない）。
if (work.kind === "cover") {
return { system: built.system, user: built.user, engine: "muse", model: ai.model};
}
return { system: built.system, user: built.user, engine: ai.engine, model: ai.model};
}
