import { defineAction, z} from "@hatch/space-sdk";
import { and, asc, eq, gt } from "drizzle-orm";
import * as schema from "./schema";
import { okResponse} from "./action-shared";
import { addAppLog } from "./app-log";
import { findCharacter, getDb, objRec, strVal} from "./core";
import type { Db} from "./core";
import {
NOVEL_THEMES,
STYLE_PRESETS,
cancelUnfinishedWork,
computeNextRunAt,
clearNovelFail,
confirmPlan,
createMemoVersion,
frozenMemoItems,
diffPlans,
enqueueNovelWork,
getLatestMemo,
getNovelOrThrow,
getPlanById,
kickWriting,
memoItemsOf,
missingCharacters,
newMemoItemId,
novelMainCharacters,
parseJsonArraySafe,
parseJsonObjectSafe,
planDataFromRow,
resolveNovelAi,
splitSourceFromBody,
startResearchOrAdvance,
unfinishedWork,
updateNovel,
} from "./novel";
import type { MemoItem, NovelRow } from "./novel";
import { replyAiLabel } from "./reply-ai";
import { runSignalAll } from "./signal";
import { rateLimitResumeAt } from "./rate-limit";
import { validImageMime } from "./images-fetch";


// ------------------------------------------------------- 小説の利用者向けアクション
//
// 一覧・作成・作品の詳細・構想レビューと版の復帰・確定・作品設定の変更・
// 一時停止と再開・再リサーチ・作品メモの直接編集・「構想に戻す」・
// 完成作品の「執筆前に戻して複製」（duplicateNovelForRewrite）・書き出し・
// 完成作品のJSON書き出し（exportNovelJson）と取り込み（importNovelJson）・
// 完全削除。生成そのものは novel_work_items 経由で仲介が担う。

const novelIdArg = z.number().int().positive();

// 小説JSONの形式識別子。exportNovelJson が書き出し、importNovelJson が
// この接頭辞で小説の書き出しJSONかどうかを判定する。
const NOVEL_JSON_FORMAT = "chara-chat-novel/1.0";

const planDataShape = z.object({
title: z.string(),
synopsis: z.string(),
ending: z.string(),
chapters: z.array(z.object({ title: z.string(), design: z.string()})),
scenes: z.array(
z.object({
chapter: z.number().nullable(),
purpose: z.string(),
characters: z.array(z.string()),
place_time: z.string(),
turning_point: z.string(),
target_chars: z.number(),
}),
),
characters: z.array(
z.object({
kind: z.string(),
character_id: z.number().nullable(),
name: z.string(),
role: z.string(),
reason: z.string(),
profile: z.string(),
exists: z.boolean(),
}),
),
viewpoint: z.object({ name: z.string(), person: z.string()}),
missing_info: z.array(z.string()),
});

async function planOut(db: Db, planId: number | null) {
const plan = await getPlanById(db, planId);
if (!plan) return null;
const data = await planDataFromRow(db, plan);
const characters = [];
for (const c of data.characters) {
characters.push({
kind: c.kind,
character_id: c.character_id,
name: c.name,
role: c.role,
reason: c.reason,
profile: c.profile,
exists: c.character_id == null? true: (await findCharacter(db, c.character_id))!= null,
});
}
return {
id: plan.id,
version: plan.version,
created_at: plan.createdAt.toISOString(),
memo_version_applied: plan.memoVersionApplied,
data: {
title: data.title,
synopsis: data.synopsis,
ending: data.ending,
chapters: data.chapters,
scenes: data.scenes,
characters,
viewpoint: data.viewpoint,
missing_info: data.missing_info,
},
};
}

/**
 * 作品レビューで選べる登場キャラ: その作品に登場する登録キャラだけ。
 * 確定済み構想（無ければ現在の構想）の登場キャラ一覧とメインキャラの
 * 和集合から、登録キャラとして実在するものだけを重複なく返す。
 * この小説限りのキャラ（AI追加の未登録人物）は character_id を持たない
 * ため、ここには入らない（選択肢に出さない）。
 */
async function reviewableCharacters(db: Db, novel: NovelRow) {
  const planId = novel.confirmedPlanId ?? novel.currentPlanId;
  const out: { character_id: number; name: string; kind: string }[] = [];
  const seen = new Set<number>();
  const push = async (characterId: number | null, kind: string) => {
    if (characterId == null || seen.has(characterId)) return;
    const c = await findCharacter(db, characterId);
    if (!c) return;
    seen.add(characterId);
    out.push({ character_id: characterId, name: c.displayName, kind });
  };
  if (planId != null) {
    const chars = await db
      .select()
      .from(schema.novelPlanCharacters)
      .where(eq(schema.novelPlanCharacters.planId, planId))
      .orderBy(asc(schema.novelPlanCharacters.id));
    for (const c of chars) await push(c.characterId, c.kind);
  }
  const mains = await novelMainCharacters(db, novel.id);
  for (const m of mains) await push(m.characterId, "main");
  return out;
}

const intervalShape = {
interval_kind: z.enum(["immediate", "minutes", "weekly"]),
interval_minutes: z.number().int().positive().max(10080).nullable(),
weekly_weekdays: z.array(z.number().int().min(0).max(6)).max(7),
weekly_time: z.string().max(5),
};

function validateInterval(args: {
interval_kind: "immediate" | "minutes" | "weekly";
interval_minutes: number | null;
weekly_weekdays: number[];
weekly_time: string;
}) {
if (args.interval_kind === "minutes" && ![5, 30, 60, 360, 720, 1440].includes(args.interval_minutes?? 0)) {
throw new Error("時間単位の間隔は5分／30分／1時間／6時間／12時間／24時間から選んでください");
}
if (args.interval_kind === "weekly") {
if (!args.weekly_weekdays.length) throw new Error("曜日・時刻指定では曜日を1つ以上選んでください");
if (!/^\d{1,2}:\d{2}$/.test(args.weekly_time)) throw new Error("曜日・時刻指定では時刻を指定してください");
}
}

export const novelActions = {
listNovels: defineAction({
description:
"小説の作品一覧を返します。各作品に状態・進捗（生成済みシーン数／全シーン数）・次回生成予定・お気に入り・要対応や再試行待ちの印が付きます。構想が出来上がって利用者の確認待ちの作品（status=reviewing で未完了の仕事が無く要対応でもない）には awaiting_confirmation が付きます。執筆が始まった作品（構想確定済みで執筆中・推敲中・完成、または一時停止中で生成済みシーンがある）には writing_started が付きます（一覧から目次ページへ直接遷移する判定に使う）。並び替えは作成順（created）／閲覧順（viewed）／名前順（name、タイトルの五十音順）で、sort_dir=desc の時は選んだ並び替えを逆順にします。お気に入りは向きによらず常に前に並びます。",
request: z.object({
sort: z.enum(["created", "viewed", "name"]).default("created"),
sort_dir: z.enum(["asc", "desc"]).default("asc"),
}),
response: z.object({
novels: z.array(
z.object({
id: z.number(),
title: z.string(),
status: z.string(),
length_tier: z.string(),
theme: z.string(),
is_favorite: z.boolean(),
done_scenes: z.number(),
total_scenes: z.number(),
body_chars: z.number(),
next_run_at: z.string().nullable(),
needs_attention: z.boolean(),
retry_wait: z.boolean(),
awaiting_confirmation: z.boolean(),
writing_started: z.boolean(),
work_status: z.string(),
work_resume_at: z.string(),
cover_url: z.string().nullable(),
main_character_names: z.array(z.string()),
created_at: z.string(),
last_viewed_at: z.string().nullable(),
}),
),
}),
async handler(ctx, args) {
const db = getDb(ctx);
const rows = await db.select().from(schema.novels).orderBy(asc(schema.novels.id));
const out = [];
for (const n of rows) {
const scenes = await db
.select({ status: schema.novelScenes.status, body: schema.novelScenes.body })
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, n.id));
const mains = await novelMainCharacters(db, n.id);
const names: string[] = [];
for (const m of mains) {
const c = await findCharacter(db, m.characterId);
names.push(c? c.displayName: "（削除済みのキャラクター）");
}
const work = await unfinishedWork(db, n.id);
out.push({
id: n.id,
title: n.title,
status: n.status,
length_tier: n.lengthTier,
theme: n.theme,
is_favorite: n.isFavorite === 1,
done_scenes: scenes.filter((s) => s.status === "done").length,
total_scenes: scenes.length,
// 本文の実文字数: 生成済みシーンの本文の合計。完成作品の概要で
// 「中編（n文字）」の形で表示するために返す。
body_chars: scenes.filter((s) => s.status === "done").reduce((a, s) => a + (s.body ?? "").length, 0),
next_run_at: n.nextRunAt? n.nextRunAt.toISOString(): null,
needs_attention: n.needsAttention === 1,
retry_wait: n.needsAttention === 0 && n.failStage!== "",
// 確認待ち: 構想が出来上がってレビュー中（reviewing）で、生成中の
// 仕事が無く、要対応でもない時だけ true。生成中（未完了の仕事あり）
// の作品には付けない。
awaiting_confirmation: n.status === "reviewing" && !work && n.needsAttention === 0,
// 執筆開始済み: 構想が確定しているか、執筆待ち以降の状態か、
// 一時停止中で生成済みシーンがある作品。作品画面の writingStarted
// 判定と揃える（「構想に戻す」で確定が解けると未開始に戻る）。
writing_started:
n.confirmedPlanId!= null ||
["waiting", "writing", "polishing", "done"].includes(n.status) ||
(n.status === "paused" && scenes.some((s) => s.status === "done")),
work_status: work? work.status: "",
// 制限待ち（rate_wait）の再開予定時刻。一覧で「制限待ち（◯/◯ ◯:◯◯
// 再開予定）」と示すために返す。それ以外の状態では空。
work_resume_at:
work && work.status === "rate_wait"
? new Date(rateLimitResumeAt(work.failDetail, (work.finishedAt ?? work.createdAt).getTime())).toISOString()
: "",
cover_url: n.coverBlobKey? await ctx.blobs.getUrl(n.coverBlobKey): null,
main_character_names: names,
created_at: n.createdAt.toISOString(),
last_viewed_at: n.lastViewedAt? n.lastViewedAt.toISOString(): null,
_fav: n.isFavorite,
_created: n.createdAt.getTime(),
_viewed: n.lastViewedAt?.getTime()?? 0,
});
}
// 並び替え: まず選んだ並び替えの通常順（作成順・閲覧順は新しい順、
// 名前順はタイトルの五十音順）に並べ、desc の時はその列を逆順にする。
// お気に入りは向きによらず常に前に寄せる（キャラ一覧の sortCharactersBy
// と同じ規則: 並べ替えと向き反転を済ませた列を、お気に入りかどうかで
// 安定分割して前に寄せる）。
out.sort((a, b) => {
if (args.sort === "name") {
const byName = a.title.localeCompare(b.title, "ja");
return byName!== 0? byName: b._created - a._created;
}
if (args.sort === "viewed") return b._viewed - a._viewed || b._created - a._created;
return b._created - a._created;
});
if (args.sort_dir === "desc") out.reverse();
const ordered = [...out.filter((n) => n._fav === 1),...out.filter((n) => n._fav!== 1)];
return { novels: ordered.map(({ _fav, _created, _viewed,...rest}) => rest)};
},
}),

createNovel: defineAction({
description:
"小説を新規作成し、構想生成を開始します。メインキャラは登録キャラクターから最大16人。ゲスト・モブの設定項目はありません。構想レビューのスキップを選んだ場合は、生成間隔の指定が必須です（シーン級は一括生成のため除く）。",
request: z.object({
character_ids: z.array(z.number().int().positive()).min(1).max(16),
length_tier: z.enum(["scene", "short", "medium", "long"]),
target_chars: z.number().int().positive().max(10000000).nullable(),
theme: z.string().max(50),
seed: z.string().trim().max(4000),
style_preset: z.enum(["objective", "emotional", "subjective", "minimal"]),
viewpoint_name: z.string().trim().max(100),
viewpoint_person: z.enum(["first", "third"]),
skip_review: z.boolean(),
engine: z.string().max(20),
model: z.string().max(20),
...intervalShape,
}),
response: z.object({ novel_id: z.number()}),
async handler(ctx, args) {
const db = getDb(ctx);
if (!(NOVEL_THEMES as readonly string[]).includes(args.theme)) throw new Error("テーマの指定が正しくありません");
validateInterval(args);
if (args.skip_review && args.length_tier!== "scene" && args.interval_kind === undefined) {
throw new Error("構想レビューをスキップする場合は生成間隔の指定が必須です");
}
const chars = [];
for (const id of args.character_ids) {
const c = await findCharacter(db, id);
if (!c) throw new Error("選択したキャラクターが見つかりません");
chars.push(c);
}
const viewpointName =
args.viewpoint_name || (args.viewpoint_person === "first"? (chars[0]?.displayName?? ""): (chars[0]?.displayName?? ""));
const ins = await db
.insert(schema.novels)
.values({
title: "",
status: "planning",
lengthTier: args.length_tier,
targetChars: args.target_chars,
theme: args.theme,
seed: args.seed,
stylePreset: args.style_preset,
viewpointName,
viewpointPerson: args.viewpoint_person,
skipReview: args.skip_review? 1: 0,
engine: args.engine === "claude" || args.engine === "muse"? args.engine: "",
model: ["sonnet", "opus", "haiku", "auto"].includes(args.model)? args.model: "",
intervalKind: args.length_tier === "scene"? "immediate": args.interval_kind,
intervalMinutes: args.interval_minutes,
weeklyWeekdays: JSON.stringify(args.weekly_weekdays),
weeklyTime: args.weekly_time,
})
.returning({ id: schema.novels.id});
const novelId = ins[0]!.id;
for (let i = 0; i < args.character_ids.length; i++) {
await db
.insert(schema.novelMainCharacters)
.values({ novelId, characterId: args.character_ids[i]!, sortOrder: i});
}
await enqueueNovelWork(db, novelId, "plan", {});
ctx.invalidateQueries();
return { novel_id: novelId};
},
}),

getNovel: defineAction({
description:
"小説の作品詳細を返します。作品情報（完成時の紹介文 blurb を含む）・現在の構想（版・登場キャラ一覧・シーン割り）・構想の版一覧・レビュー履歴・作品メモ（最新版と履歴）・章とシーン（本文と要約）・推敲履歴・生成条件スナップショット・失敗の記録・削除されたキャラの一覧を含みます。あわせて、完成作品へのレビュー履歴（work_reviews）と、作品レビューで選べる登場登録キャラ（reviewable_characters。この小説限りの未登録キャラは含みません）も返します。開いた作品は閲覧順の並び替えに使うため、最終閲覧時刻を更新します。",
request: z.object({ novel_id: novelIdArg}),
response: z.object({
novel: z.object({
id: z.number(),
title: z.string(),
title_edited: z.boolean(),
status: z.string(),
length_tier: z.string(),
target_chars: z.number().nullable(),
theme: z.string(),
seed: z.string(),
style_preset: z.string(),
style_label: z.string(),
viewpoint_name: z.string(),
viewpoint_person: z.string(),
skip_review: z.boolean(),
ever_confirmed: z.boolean(),
engine: z.string(),
model: z.string(),
interval_kind: z.string(),
interval_minutes: z.number().nullable(),
weekly_weekdays: z.array(z.number()),
weekly_time: z.string(),
next_run_at: z.string().nullable(),
is_favorite: z.boolean(),
fail_stage: z.string(),
fail_target: z.string(),
fail_reason: z.string(),
fail_detail: z.string(),
needs_attention: z.boolean(),
retry_wait: z.boolean(),
polish_stage: z.string(),
material_text: z.string(),
style_sample: z.string(),
blurb: z.string(),
cover_url: z.string().nullable(),
body_chars: z.number(),
last_read_chapter_no: z.number().nullable(),
created_at: z.string(),
finished_at: z.string().nullable(),
}),
main_characters: z.array(z.object({ character_id: z.number(), name: z.string(), exists: z.boolean()})),
missing_characters: z.array(z.object({ character_id: z.number(), name: z.string(), kind: z.string()})),
current_plan: z
.object({
id: z.number(),
version: z.number(),
created_at: z.string(),
memo_version_applied: z.number(),
data: planDataShape,
})
.nullable(),
confirmed_plan_id: z.number().nullable(),
plan_versions: z.array(z.object({ version: z.number(), title: z.string(), created_at: z.string()})),
reviews: z.array(
z.object({
id: z.number(),
kind: z.string(),
from_version: z.number(),
to_version: z.number().nullable(),
feedback: z.string(),
intent: z.string(),
diff: z.array(z.object({ item: z.string(), change: z.string(), before: z.string(), after: z.string()})),
created_at: z.string(),
}),
),
memo: z.object({
version: z.number(),
items: z.array(z.object({ id: z.string(), heading: z.string(), body: z.string(), source: z.string(), origin: z.string()})),
total_chars: z.number(),
}),
// 確定時のメモ（確定前メモの凍結版、読み取り専用）。未確定の作品では null。
frozen_memo: z
.object({
version: z.number(),
items: z.array(z.object({ id: z.string(), heading: z.string(), body: z.string(), source: z.string(), origin: z.string()})),
total_chars: z.number(),
})
.nullable(),
memo_history: z.array(
z.object({ version: z.number(), change_kind: z.string(), intent: z.string(), diff_summary: z.string(), created_at: z.string()}),
),
chapters: z.array(
z.object({ id: z.number(), chapter_no: z.number(), title: z.string(), design: z.string(), summary: z.string()}),
),
scenes: z.array(
z.object({
id: z.number(),
scene_no: z.number(),
chapter_id: z.number().nullable(),
purpose: z.string(),
characters: z.array(z.string()),
place_time: z.string(),
turning_point: z.string(),
target_chars: z.number(),
body: z.string(),
summary: z.string(),
status: z.string(),
attempts: z.number(),
generated_at: z.string().nullable(),
}),
),
polish_records: z.array(
z.object({
id: z.number(),
stage: z.string(),
scene_id: z.number().nullable(),
scene_no: z.number().nullable(),
chapter_no: z.number().nullable(),
intent: z.string(),
detail: z.string(),
before_body: z.string(),
created_at: z.string(),
}),
),
work_reviews: z.array(
z.object({
id: z.number(),
verdict: z.string(),
feedback: z.string(),
character_id: z.number().nullable(),
character_name: z.string(),
scene_id: z.number().nullable(),
scene_no: z.number().nullable(),
linked_review_id: z.number().nullable(),
linked_review_status: z.string(),
linked_review_intent: z.string(),
created_at: z.string(),
}),
),
reviewable_characters: z.array(
z.object({ character_id: z.number(), name: z.string(), kind: z.string()}),
),
work: z
.object({ id: z.number(), kind: z.string(), status: z.string(), created_at: z.string(), resume_at: z.string()})
.nullable(),
snapshot: z.object({ engine_label: z.string(), character_names: z.array(z.string())}).nullable(),
}),
async handler(ctx, args) {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
await updateNovel(db, novel.id, { lastViewedAt: new Date()});
const mains = await novelMainCharacters(db, novel.id);
const mainOut = [];
for (const m of mains) {
const c = await findCharacter(db, m.characterId);
mainOut.push({ character_id: m.characterId, name: c? c.displayName: "（削除済みのキャラクター）", exists:!!c});
}
const missing = await missingCharacters(db, novel);
const currentPlan = await planOut(db, novel.currentPlanId);
const versionRows = await db
.select()
.from(schema.novelPlans)
.where(eq(schema.novelPlans.novelId, novel.id))
.orderBy(asc(schema.novelPlans.version));
const reviewRows = await db
.select()
.from(schema.novelPlanReviews)
.where(eq(schema.novelPlanReviews.novelId, novel.id))
.orderBy(asc(schema.novelPlanReviews.id));
const memo = await getLatestMemo(db, novel.id);
const memoItems = memoItemsOf(memo);
const memoRows = await db
.select()
.from(schema.novelMemos)
.where(eq(schema.novelMemos.novelId, novel.id))
.orderBy(asc(schema.novelMemos.version));
const chapterRows = await db
.select()
.from(schema.novelChapters)
.where(eq(schema.novelChapters.novelId, novel.id))
.orderBy(asc(schema.novelChapters.chapterNo));
const sceneRows = await db
.select()
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novel.id))
.orderBy(asc(schema.novelScenes.sceneNo));
const polishRows = await db
.select()
.from(schema.novelPolishRecords)
.where(eq(schema.novelPolishRecords.novelId, novel.id))
.orderBy(asc(schema.novelPolishRecords.id));
const sceneNoById = new Map(sceneRows.map((s) => [s.id, s.sceneNo]));
const work = await unfinishedWork(db, novel.id);
const snapRows = await db.select().from(schema.novelSnapshots).where(eq(schema.novelSnapshots.novelId, novel.id));
const snap = snapRows[0];
const preset = STYLE_PRESETS[novel.stylePreset as keyof typeof STYLE_PRESETS]?? STYLE_PRESETS.objective;
return {
novel: {
id: novel.id,
title: novel.title,
title_edited: novel.titleEdited === 1,
status: novel.status,
length_tier: novel.lengthTier,
target_chars: novel.targetChars,
theme: novel.theme,
seed: novel.seed,
style_preset: novel.stylePreset,
style_label: preset.label,
viewpoint_name: novel.viewpointName,
viewpoint_person: novel.viewpointPerson,
skip_review: novel.skipReview === 1,
ever_confirmed: novel.everConfirmed === 1,
engine: novel.engine,
model: novel.model,
interval_kind: novel.intervalKind,
interval_minutes: novel.intervalMinutes,
weekly_weekdays: parseJsonArraySafe<number>(novel.weeklyWeekdays),
weekly_time: novel.weeklyTime,
next_run_at: novel.nextRunAt? novel.nextRunAt.toISOString(): null,
is_favorite: novel.isFavorite === 1,
fail_stage: novel.failStage,
fail_target: novel.failTarget,
fail_reason: novel.failReason,
fail_detail: novel.failDetail,
needs_attention: novel.needsAttention === 1,
retry_wait: novel.needsAttention === 0 && novel.failStage!== "",
polish_stage: novel.polishStage,
material_text: novel.materialText,
style_sample: novel.styleSample,
blurb: novel.blurb,
cover_url: novel.coverBlobKey? await ctx.blobs.getUrl(novel.coverBlobKey): null,
// 本文の実文字数: 生成済みシーンの本文の合計。完成作品の概要で
// 「中編（n文字）」の形で表示するために返す。
body_chars: sceneRows.filter((s) => s.status === "done").reduce((a, s) => a + (s.body ?? "").length, 0),
last_read_chapter_no: novel.lastReadChapterNo,
created_at: novel.createdAt.toISOString(),
finished_at: novel.finishedAt? novel.finishedAt.toISOString(): null,
},
main_characters: mainOut,
missing_characters: missing,
current_plan: currentPlan,
confirmed_plan_id: novel.confirmedPlanId,
plan_versions: versionRows.map((v) => ({
version: v.version,
title: v.titleDraft,
created_at: v.createdAt.toISOString(),
})),
reviews: reviewRows.map((r) => ({
id: r.id,
kind: r.kind,
from_version: r.fromVersion,
to_version: r.toVersion,
feedback: r.feedback,
intent: r.intent,
diff: parseJsonArraySafe<{ item: string; change: string; before: string; after: string}>(r.diffJson),
created_at: r.createdAt.toISOString(),
})),
memo: {
version: memo?.version?? 0,
items: memoItems,
total_chars: memoItems.reduce((a, i) => a + i.heading.length + i.body.length, 0),
},
frozen_memo:
novel.frozenMemoVersion == null
? null
: await (async () => {
const items = (await frozenMemoItems(db, novel))?? [];
return {
version: novel.frozenMemoVersion ?? 0,
items,
total_chars: items.reduce((a, i) => a + i.heading.length + i.body.length, 0),
};
})(),
memo_history: memoRows.map((m) => ({
version: m.version,
change_kind: m.changeKind,
intent: m.intent,
diff_summary: m.diffSummary,
created_at: m.createdAt.toISOString(),
})),
chapters: chapterRows.map((c) => ({
id: c.id,
chapter_no: c.chapterNo,
title: c.title,
design: c.design,
summary: c.summary,
})),
scenes: sceneRows.map((s) => {
const d = parseJsonArraySafe<never>(s.designJson);
void d;
const design = JSON.parse(s.designJson || "{}") as Record<string, unknown>;
return {
id: s.id,
scene_no: s.sceneNo,
chapter_id: s.chapterId,
purpose: typeof design.purpose === "string"? design.purpose: "",
characters: Array.isArray(design.characters)? (design.characters as string[]): [],
place_time: typeof design.place_time === "string"? design.place_time: "",
turning_point: typeof design.turning_point === "string"? design.turning_point: "",
target_chars: typeof design.target_chars === "number"? design.target_chars: 0,
body: s.body,
summary: s.summary,
status: s.status,
attempts: s.attempts,
generated_at: s.generatedAt? s.generatedAt.toISOString(): null,
};
}),
polish_records: polishRows.map((r) => ({
id: r.id,
stage: r.stage,
scene_id: r.sceneId,
scene_no: r.sceneId!= null? (sceneNoById.get(r.sceneId)?? null): null,
chapter_no: r.chapterNo,
intent: r.intent,
detail: r.detail,
before_body: r.beforeBody,
created_at: r.createdAt.toISOString(),
})),
work_reviews: await (async () => {
const rows = await db
.select()
.from(schema.novelWorkReviews)
.where(eq(schema.novelWorkReviews.novelId, novel.id))
.orderBy(asc(schema.novelWorkReviews.id));
const out = [];
for (const r of rows) {
let linkedStatus = "";
let linkedIntent = "";
if (r.linkedReviewId != null) {
const lrows = await db.select().from(schema.reviews).where(eq(schema.reviews.id, r.linkedReviewId));
if (lrows[0]) {
linkedStatus = lrows[0].status;
linkedIntent = lrows[0].intent;
}
}
out.push({
id: r.id,
verdict: r.verdict,
feedback: r.feedback,
character_id: r.characterId,
character_name: r.characterName,
scene_id: r.sceneId,
scene_no: r.sceneNo,
linked_review_id: r.linkedReviewId,
linked_review_status: linkedStatus,
linked_review_intent: linkedIntent,
created_at: r.createdAt.toISOString(),
});
}
return out;
})(),
reviewable_characters: await reviewableCharacters(db, novel),
work: work
? {
id: work.id,
kind: work.kind,
status: work.status,
created_at: work.createdAt.toISOString(),
resume_at:
work.status === "rate_wait"
? new Date(rateLimitResumeAt(work.failDetail, (work.finishedAt ?? work.createdAt).getTime())).toISOString()
: "",
}
: null,
snapshot: snap
? {
engine_label: replyAiLabel({
engine: snap.engine === "claude"? "claude": "muse",
model: (["sonnet", "opus", "haiku", "auto"].includes(snap.model)
? snap.model
: "sonnet") as "sonnet" | "opus" | "haiku" | "auto",
}),
character_names: parseJsonArraySafe<{ name: string}>(snap.settingsJson).map((s) => s.name),
}
: null,
};
},
}),

getNovelPlan: defineAction({
description: "小説の構想の指定した版を返します（版の全文表示と、前版との差分の確認用）。差分は項目単位で機械的に計算したものです。",
request: z.object({ novel_id: novelIdArg, version: z.number().int().positive()}),
response: z.object({
plan: z
.object({
id: z.number(),
version: z.number(),
created_at: z.string(),
memo_version_applied: z.number(),
data: planDataShape,
})
.nullable(),
diff_from_previous: z.array(
z.object({ item: z.string(), change: z.string(), before: z.string(), after: z.string()}),
),
}),
async handler(ctx, args) {
const db = getDb(ctx);
await getNovelOrThrow(db, args.novel_id);
const rows = await db
.select()
.from(schema.novelPlans)
.where(and(eq(schema.novelPlans.novelId, args.novel_id), eq(schema.novelPlans.version, args.version)));
const plan = rows[0];
if (!plan) return { plan: null, diff_from_previous: []};
const out = await planOut(db, plan.id);
let diffs: { item: string; change: string; before: string; after: string}[] = [];
if (args.version > 1) {
const prevRows = await db
.select()
.from(schema.novelPlans)
.where(and(eq(schema.novelPlans.novelId, args.novel_id), eq(schema.novelPlans.version, args.version - 1)));
if (prevRows[0]) {
const before = await planDataFromRow(db, prevRows[0]);
const after = await planDataFromRow(db, plan);
diffs = diffPlans(before, after);
}
}
return { plan: out, diff_from_previous: diffs};
},
}),

updateNovelTitle: defineAction({
description: "小説のタイトルを書き直します。書き直したタイトルは、構想の再生成では上書きされません（レビューで明示的に指摘した場合を除く）。",
request: z.object({ novel_id: novelIdArg, title: z.string().trim().min(1).max(200)}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
await getNovelOrThrow(db, args.novel_id);
await updateNovel(db, args.novel_id, { title: args.title, titleEdited: 1});
ctx.invalidateQueries();
return { ok: true};
},
}),

setNovelFavorite: defineAction({
description: "小説のお気に入りを切り替えます。お気に入りの作品は一覧で優先して上に表示され、★が付きます。",
request: z.object({ novel_id: novelIdArg, is_favorite: z.boolean()}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
await getNovelOrThrow(db, args.novel_id);
await updateNovel(db, args.novel_id, { isFavorite: args.is_favorite? 1: 0});
ctx.invalidateQueries();
return { ok: true};
},
}),

markNovelChapterRead: defineAction({
description: "小説の本文ページで開いた章を「最後に読んだ章」として記録します。作品ページの本文欄に最後に開いた章の名前を表示するために使います。章の無い作品では chapter_no に null を渡します。",
request: z.object({ novel_id: novelIdArg, chapter_no: z.number().int().positive().nullable()}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.lastReadChapterNo !== args.chapter_no) {
await updateNovel(db, args.novel_id, { lastReadChapterNo: args.chapter_no});
}
return { ok: true};
},
}),

updateNovelSettings: defineAction({
description:
"小説の作品設定を変更します。生成間隔と文体と文体見本と作品ごとのAI指定は変更できます（間隔は次回予定を変更時刻から数え直し、文体と文体見本は次のシーン生成から反映）。ただし文体見本は、完成した作品では変更できません。長さ・テーマ・物語の種・メインキャラの変更はレビュー中のみで、構想を作り直します。確定前にキャラが削除されて要対応になった作品では、状態によらずメインキャラを外す／差し替えることができ、その場合も構想を作り直します。",
request: z.object({
novel_id: novelIdArg,
interval_kind: z.enum(["immediate", "minutes", "weekly"]).optional(),
interval_minutes: z.number().int().positive().max(10080).nullable().optional(),
weekly_weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
weekly_time: z.string().max(5).optional(),
style_preset: z.enum(["objective", "emotional", "subjective", "minimal"]).optional(),
// 文体見本（P2、2026-12-07）: 構造変更ではないためレビュー中以外でも変更でき、
// 次のシーン生成から反映される。空文字で見本を消せる。
style_sample: z.string().max(20000).optional(),
engine: z.string().max(20).optional(),
model: z.string().max(20).optional(),
length_tier: z.enum(["scene", "short", "medium", "long"]).optional(),
target_chars: z.number().int().positive().max(10000000).nullable().optional(),
theme: z.string().max(50).optional(),
seed: z.string().trim().max(4000).optional(),
character_ids: z.array(z.number().int().positive()).min(1).max(16).optional(),
}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
const work = await unfinishedWork(db, novel.id);
const patch: Partial<NovelRow> = {};
if (args.interval_kind!== undefined) {
const merged = {
interval_kind: args.interval_kind,
interval_minutes: args.interval_minutes!== undefined? args.interval_minutes: novel.intervalMinutes,
weekly_weekdays: args.weekly_weekdays?? parseJsonArraySafe<number>(novel.weeklyWeekdays),
weekly_time: args.weekly_time?? novel.weeklyTime,
};
validateInterval(merged);
patch.intervalKind = merged.interval_kind;
patch.intervalMinutes = merged.interval_minutes;
patch.weeklyWeekdays = JSON.stringify(merged.weekly_weekdays);
patch.weeklyTime = merged.weekly_time;
// 次回予定は変更時刻から数え直す。手動待ちの作品では自動再試行は再開しない。
if (novel.status === "waiting" && novel.needsAttention === 0) {
const probe = {...novel,...patch} as NovelRow;
const next = computeNextRunAt(probe, Date.now());
patch.nextRunAt = next? new Date(next): null;
if (merged.interval_kind === "immediate") patch.status = "writing";
}
}
if (args.style_preset!== undefined) patch.stylePreset = args.style_preset;
if (args.style_sample!== undefined) {
// 文体見本は完成した作品では変更できない（2026-12-08、利用者要望）。
// 設定シート側でも完成時は入力欄を無効化しているが、サーバ側でも
// 現在値と異なる変更を弾く（同値の保存はそのまま通す）。
if (novel.status === "done" && args.style_sample !== novel.styleSample) {
throw new Error("完成した作品では文体見本を変更できません");
}
patch.styleSample = args.style_sample;
}
if (args.engine!== undefined) patch.engine = args.engine === "claude" || args.engine === "muse"? args.engine: "";
if (args.model!== undefined) patch.model = ["sonnet", "opus", "haiku", "auto"].includes(args.model)? args.model: "";
const structuralChange =
args.length_tier!== undefined || args.theme!== undefined || args.seed!== undefined || args.character_ids!== undefined;
if (structuralChange) {
const missing = await missingCharacters(db, novel);
const blockedRecovery = missing.length > 0 && novel.confirmedPlanId == null;
if (novel.status!== "reviewing" &&!blockedRecovery) {
throw new Error("長さ・テーマ・物語の種・メインキャラを変更できるのは、構想のレビュー中だけです");
}
if (work) throw new Error("生成中は変更できません。生成が終わってからお試しください");
if (args.length_tier!== undefined) patch.lengthTier = args.length_tier;
if (args.target_chars!== undefined) patch.targetChars = args.target_chars;
if (args.theme!== undefined) {
if (!(NOVEL_THEMES as readonly string[]).includes(args.theme)) throw new Error("テーマの指定が正しくありません");
patch.theme = args.theme;
}
if (args.seed!== undefined) patch.seed = args.seed;
if (args.character_ids!== undefined) {
for (const id of args.character_ids) {
if (!(await findCharacter(db, id))) throw new Error("選択したキャラクターが見つかりません");
}
await db.delete(schema.novelMainCharacters).where(eq(schema.novelMainCharacters.novelId, novel.id));
for (let i = 0; i < args.character_ids.length; i++) {
await db
.insert(schema.novelMainCharacters)
.values({ novelId: novel.id, characterId: args.character_ids[i]!, sortOrder: i});
}
// 視点キャラがメインキャラから外れたら、既定（先頭）へ戻す。
const first = args.character_ids[0]!;
const firstChar = await findCharacter(db, first);
const currentMains = new Set(args.character_ids);
const viewpointCharExists = [...currentMains].some((id) => id === first);
void viewpointCharExists;
if (firstChar && novel.viewpointName) {
const names = new Map<number, string>();
for (const id of args.character_ids) {
const c = await findCharacter(db, id);
if (c) names.set(id, c.displayName);
}
if (![...names.values()].includes(novel.viewpointName)) {
patch.viewpointName = firstChar.displayName;
}
}
}
// 構想を作り直す。
await cancelUnfinishedWork(db, novel.id);
patch.status = "planning";
patch.currentPlanId = novel.currentPlanId;
await updateNovel(db, novel.id, patch);
await clearNovelFail(db, novel.id);
await enqueueNovelWork(db, novel.id, "plan", {});
ctx.invalidateQueries();
return { ok: true};
}
await updateNovel(db, novel.id, patch);
const fresh = await getNovelOrThrow(db, novel.id);
if (fresh.status === "writing" && args.interval_kind === "immediate") {
await kickWriting(db, fresh);
}
ctx.invalidateQueries();
return { ok: true};
},
}),

submitPlanReview: defineAction({
description:
"構想レビュー: 構想への指摘を送り、AIに構想全体を練り直させます。修正の意図と項目単位の変更差分はレビュー履歴に残ります。再生成の実行中は送信できません。",
request: z.object({ novel_id: novelIdArg, feedback: z.string().trim().min(1).max(4000)}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status!== "reviewing") throw new Error("構想のレビューができる状態ではありません");
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です。終わってから指摘してください");
const plan = await getPlanById(db, novel.currentPlanId);
if (!plan) throw new Error("レビューできる構想がありません");
const ins = await db
.insert(schema.novelPlanReviews)
.values({ novelId: novel.id, kind: "review", fromVersion: plan.version, feedback: args.feedback})
.returning({ id: schema.novelPlanReviews.id});
await enqueueNovelWork(db, novel.id, "plan_review", { feedback: args.feedback, review_id: ins[0]!.id});
ctx.invalidateQueries();
return { ok: true};
},
}),

revertPlanVersion: defineAction({
description:
"構想を前の版へ戻します。復帰の操作自体もレビュー履歴に残し、後の版も履歴からは消しません。戻した版の不足情報については再リサーチを行い、作品メモを追従させます。再生成・リサーチの実行中は戻せません。",
request: z.object({ novel_id: novelIdArg, version: z.number().int().positive()}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status!== "reviewing") throw new Error("構想を戻せる状態ではありません");
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です。終わってからお試しください");
const rows = await db
.select()
.from(schema.novelPlans)
.where(and(eq(schema.novelPlans.novelId, novel.id), eq(schema.novelPlans.version, args.version)));
const target = rows[0];
if (!target) throw new Error("指定した版の構想がありません");
const current = await getPlanById(db, novel.currentPlanId);
await db.insert(schema.novelPlanReviews).values({
novelId: novel.id,
kind: "revert",
fromVersion: current?.version?? target.version,
toVersion: target.version,
feedback: "",
intent: `構想を第${target.version}版へ戻した`,
});
const patch: Partial<NovelRow> = { currentPlanId: target.id, autoConfirmDisabled: 1};
if (novel.titleEdited === 0 && target.titleDraft) patch.title = target.titleDraft;
await updateNovel(db, novel.id, patch);
const fresh = await getNovelOrThrow(db, novel.id);
// 戻した版の不足情報について再リサーチし、作品メモを追従させる。
await startResearchOrAdvance(db, fresh, { phase: "revert"});
ctx.invalidateQueries();
return { ok: true};
},
}),

confirmPlan: defineAction({
description:
"構想を確定します。確定時にキャラクター設定と生成エンジン・モデルをスナップショット保存し、章・シーンを実体化して、初回シーンの生成を直ちに開始します。確定前にメインキャラやAI追加キャラの登録キャラクターが削除されている場合は確定できません。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status!== "reviewing") throw new Error("構想を確定できる状態ではありません");
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です。終わってから確定してください");
const missing = await missingCharacters(db, novel);
if (missing.length) {
throw new Error(
`確定前にキャラクターが削除されています（${missing.map((m) => m.name).join("、")}）。作品の設定から該当キャラを外す／差し替えてください`,
);
}
await confirmPlan(db, novel);
ctx.invalidateQueries();
return { ok: true};
},
}),

pauseNovel: defineAction({
description:
"小説の生成を一時停止します。投入済みで未実行の仕事は取り消し、実行中の生成は完走させて保存した後に止まります。推敲中の一時停止では、推敲の進み具合と修正済みシーンを保持します。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (!["waiting", "writing", "polishing"].includes(novel.status)) {
throw new Error("一時停止できる状態ではありません");
}
const work = await unfinishedWork(db, novel.id);
if (work && work.status!== "processing") {
await db
.update(schema.novelWorkItems)
.set({ status: "cancelled", finishedAt: new Date()})
.where(eq(schema.novelWorkItems.id, work.id));
}
await updateNovel(db, novel.id, { status: "paused", pausedFrom: novel.status, nextRunAt: null});
ctx.invalidateQueries();
return { ok: true};
},
}),

resumeNovel: defineAction({
description:
"一時停止した小説を再開します。次回予定は再開時刻から数え直します（都度生成・推敲は直ちに続きを始めます）。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status!== "paused") throw new Error("一時停止中ではありません");
const from = novel.pausedFrom;
const allDoneCheck = await db
.select({ status: schema.novelScenes.status})
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novel.id));
const allDone = allDoneCheck.length > 0 && allDoneCheck.every((s) => s.status === "done");
if (from === "polishing" || allDone) {
await updateNovel(db, novel.id, { status: "polishing", pausedFrom: ""});
await kickWriting(db, await getNovelOrThrow(db, novel.id));
} else if (novel.intervalKind === "immediate" || novel.lengthTier === "scene") {
await updateNovel(db, novel.id, { status: "writing", pausedFrom: "", nextRunAt: null});
await kickWriting(db, await getNovelOrThrow(db, novel.id));
} else {
const next = computeNextRunAt(novel, Date.now());
await updateNovel(db, novel.id, {
status: "waiting",
pausedFrom: "",
nextRunAt: next? new Date(next): null,
});
}
ctx.invalidateQueries();
return { ok: true};
},
}),

generateNextSceneNow: defineAction({
description:
"次のシーンを今すぐ生成します。その作品の未完了の仕事がキューにある間と、一時停止中は実行できません。生成後は、次回予定をその完了時刻から間隔分を数え直します。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status === "paused") throw new Error("一時停止中です。再開してからお試しください");
if (!["waiting", "writing"].includes(novel.status)) throw new Error("執筆中の作品ではありません");
if (novel.needsAttention === 1) throw new Error("要対応の状態です。先に再試行してください");
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です");
await updateNovel(db, novel.id, { status: "writing", nextRunAt: null});
await kickWriting(db, await getNovelOrThrow(db, novel.id));
ctx.invalidateQueries();
return { ok: true};
},
}),

retryNovel: defineAction({
description:
"失敗して手動待ち（要対応）になった小説の工程を再試行します。試行回数は0に戻します。確定前のキャラ削除による停止は、作品の設定からキャラを外す／差し替えることで復帰します（この再試行では直りません）。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.failStage === "character_deleted") {
throw new Error("削除されたキャラクターが含まれています。作品の設定から該当キャラを外す／差し替えてください");
}
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です");
const stage = novel.failStage;
await clearNovelFail(db, novel.id);
if (stage === "plan" || stage === "plan_chapter") {
await updateNovel(db, novel.id, { status: "planning"});
await enqueueNovelWork(db, novel.id, "plan", {});
} else if (stage === "plan_review") {
const failed = await db
.select()
.from(schema.novelWorkItems)
.where(
and(
eq(schema.novelWorkItems.novelId, novel.id),
eq(schema.novelWorkItems.kind, "plan_review"),
eq(schema.novelWorkItems.status, "failed"),
),
)
.orderBy(asc(schema.novelWorkItems.id));
const last = failed[failed.length - 1];
if (last) {
const payload = JSON.parse(last.payloadJson || "{}") as Record<string, unknown>;
await enqueueNovelWork(db, novel.id, "plan_review", payload);
}
} else if (stage === "scene" || stage === "material" || stage === "summary") {
await db
.update(schema.novelScenes)
.set({ attempts: 0})
.where(and(eq(schema.novelScenes.novelId, novel.id), eq(schema.novelScenes.status, "pending")));
await updateNovel(db, novel.id, { status: "writing", nextRunAt: null});
await kickWriting(db, await getNovelOrThrow(db, novel.id));
} else if (stage.startsWith("polish")) {
await updateNovel(db, novel.id, { status: "polishing"});
await kickWriting(db, await getNovelOrThrow(db, novel.id));
} else if (stage === "blurb") {
// 紹介文の作り直し。作品は完成（done）のまま、紹介文の仕事だけ入れ直す。
await enqueueNovelWork(db, novel.id, "blurb", {});
} else if (stage === "cover") {
// 表紙の作り直し。失敗した仕事の要望文を引き継いで入れ直す。
const failed = await db
.select()
.from(schema.novelWorkItems)
.where(
and(
eq(schema.novelWorkItems.novelId, novel.id),
eq(schema.novelWorkItems.kind, "cover"),
eq(schema.novelWorkItems.status, "failed"),
),
)
.orderBy(asc(schema.novelWorkItems.id));
const last = failed[failed.length - 1];
const payload = last? (JSON.parse(last.payloadJson || "{}") as Record<string, unknown>): {};
await enqueueNovelWork(db, novel.id, "cover", payload);
// 表紙の入れ直しも、投入しただけでは仲介が拾うのは定期 sweep 任せに
// なるため、共通経路で即時に合図する（requestNovelCover と同じ対策。
// 2026-12-06 の表紙放置事象への対策）。
await runSignalAll(ctx, db);
} else {
throw new Error("再試行できる失敗がありません");
}
ctx.invalidateQueries();
return { ok: true};
},
}),

generateBlurb: defineAction({
description:
"完成した作品の紹介文（本の帯・裏表紙のような、売り文句を兼ねた読む前の説明）を生成します。完成時に自動で生成されますが、それより前に完成した作品など、紹介文が未生成の完成作品のために手動で生成を依頼できます。紹介文がある作品・完成していない作品・生成中の作品では実行できません。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status !== "done") throw new Error("完成した作品でだけ紹介文を生成できます");
if (novel.blurb) throw new Error("紹介文は既に生成されています");
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です");
await enqueueNovelWork(db, novel.id, "blurb", {});
ctx.invalidateQueries();
return { ok: true};
},
}),

requestRePolish: defineAction({
description:
"完成した小説について、利用者の指示（直してほしい点）を添えて推敲をもう一度実行します。対象の章（chapter_no）を指定すると、その章だけを推敲の対象にします。指定しない場合は従来通り作品全体が対象です。指示と章の指定は併用でき、どちらか一方だけでも実行できます。作品は推敲中に戻り、推敲の進み具合をリセットして全体チェックからやり直します（シーン級は修正段のみ）。指示は各段の生成に渡され、再推敲の開始・指示・対象の章・各段の結果は推敲履歴に残ります。再推敲が終わると作品は再び完成になり、紹介文も作り直されます。",
request: z.object({
novel_id: novelIdArg,
instruction: z.string().trim().max(2000).default(""),
chapter_no: z.number().int().positive().nullable().default(null),
}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status !== "done") throw new Error("完成した作品でだけ再推敲できます");
if (novel.needsAttention === 1) throw new Error("要対応の状態です。先に再試行してください");
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です。終わってからお試しください");
const instruction = args.instruction.trim();
const chapterNo = args.chapter_no ?? null;
if (!instruction && chapterNo == null) throw new Error("直してほしい点を入力するか、対象の章を選んでください");
if (chapterNo != null) {
const chapters = await db
.select()
.from(schema.novelChapters)
.where(eq(schema.novelChapters.novelId, novel.id));
if (!chapters.some((c) => c.chapterNo === chapterNo)) throw new Error("指定された章が見つかりません");
}
// 再推敲の開始と利用者の指示・対象の章を推敲履歴に残す（stage は履歴
// 表示の分類として全体チェックに寄せる）。
await db.insert(schema.novelPolishRecords).values({
novelId: novel.id,
stage: "overall",
chapterNo,
intent:
chapterNo != null
? instruction
? `再推敲の開始（第${chapterNo}章のみ・利用者の指示）`
: `再推敲の開始（第${chapterNo}章のみ）`
: "再推敲の開始（利用者の指示）",
detail: instruction,
});
await updateNovel(db, novel.id, {
status: "polishing",
polishStage: "",
polishData: JSON.stringify({
problems: [],
overall_chapters_done: [],
fix_queue: [],
research_done: false,
user_instruction: instruction,
target_chapter_no: chapterNo ?? 0,
}),
nextRunAt: null,
});
await kickWriting(db, await getNovelOrThrow(db, novel.id));
// 再推敲の開始も共通経路で即時に合図する（requestNovelCover と同じ対策。
// 投入だけだと定期 sweep 任せになり、開始が遅れて無反応に見える）。
await runSignalAll(ctx, db);
ctx.invalidateQueries();
return { ok: true};
},
}),

setNovelCover: defineAction({
description:
"小説の表紙画像を利用者の画像（base64）で設定します。実体は blobs に保存し、以前の表紙があれば実体ごと差し替えます。一覧（Kindle風の表紙グリッド）と作品ページに即時反映されます。",
request: z.object({
novel_id: novelIdArg,
image_base64: z.string().min(1).max(4_000_000),
image_mime: z.string().trim().min(1).max(100),
}),
response: z.object({ cover_url: z.string().nullable()}),
async handler(ctx, args) {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
const allowed = ["image/png", "image/jpeg", "image/webp"];
if (!allowed.includes(args.image_mime)) throw new Error("対応していない画像形式です（PNG / JPEG / WebP のいずれか）");
const bytes = new Uint8Array(Buffer.from(args.image_base64, "base64"));
if (!bytes.length) throw new Error("画像データを読み取れませんでした");
// 途中で切れた壊れた画像は保存しない（表示が崩れる原因になるため）。
if (validImageMime(bytes) !== args.image_mime) throw new Error("画像データが壊れているため保存できませんでした（もう一度選び直してください）");
const key = `novel-cover/${novel.id}-${Date.now()}`;
await ctx.blobs.put(key, bytes, { contentType: args.image_mime});
if (novel.coverBlobKey) await ctx.blobs.delete(novel.coverBlobKey).catch(() => {});
await updateNovel(db, novel.id, { coverBlobKey: key});
ctx.invalidateQueries();
return { cover_url: await ctx.blobs.getUrl(key)};
},
}),

removeNovelCover: defineAction({
description: "小説の表紙画像を外します（実体も削除します）。一覧では同じ大きさの空の枠に戻ります。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.coverBlobKey) {
await ctx.blobs.delete(novel.coverBlobKey).catch(() => {});
await updateNovel(db, novel.id, { coverBlobKey: null});
}
ctx.invalidateQueries();
return { ok: true};
},
}),

requestNovelCover: defineAction({
description:
"小説の表紙画像の生成をリクエストします。自由記述の要望（request_text、空でも可）と作品の概要（あらすじ・テーマ・登場キャラなど）を材料に、既存の小説生成キュー（kind=cover）へ仕事を入れ、仲介が画像生成で表紙（縦横比2:3、タイトル等の文字なし）を作って設定します。生成中（未完了の仕事がある）作品では実行できません。ログイン切れの時は他の生成と同じくログイン待ちとしてキューに残ります。",
request: z.object({ novel_id: novelIdArg, request_text: z.string().trim().max(1000)}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です。終わってから依頼してください");
await enqueueNovelWork(db, novel.id, "cover", { request_text: args.request_text});
// 投入しただけでは仲介への合図が1分間隔の定期 sweep 任せになり、その
// 通常キックは処理中の仲介タスクへの重複排除で吸収されると、見張りの
// 強制キック（3分経過後）まで pending のまま残ることがある（2026-12-06
// 作品8の表紙 id=232: 作成から開始まで約5分半）。他の生成開始と同じく
// 共通経路（runSignalAll）で即時に合図し、拾われる機会を増やす。
await runSignalAll(ctx, db);
ctx.invalidateQueries();
return { ok: true};
},
}),

reviveStuckNovelPlans: defineAction({
description:
"仲介の指示文の不具合（2026-12-05）で構想生成が開始されないまま pending_timeout で失敗確定した小説を一括で復活させます。対象は status=planning・要対応・失敗工程=plan・失敗理由=pending_timeout で、未完了の仕事が無い作品だけに限ります。失敗記録を消して構想生成の仕事を入れ直し、合図（signalAll と同一経路）で仲介を起動します。対象が無ければ何もしません。",
request: z.object({}),
response: z.object({ revived: z.number()}),
async handler(ctx) {
const db = getDb(ctx);
const rows = await db
.select()
.from(schema.novels)
.where(
and(
eq(schema.novels.status, "planning"),
eq(schema.novels.needsAttention, 1),
eq(schema.novels.failStage, "plan"),
eq(schema.novels.failReason, "pending_timeout"),
),
)
.orderBy(asc(schema.novels.id));
let revived = 0;
for (const novel of rows) {
if (await unfinishedWork(db, novel.id)) continue;
await clearNovelFail(db, novel.id);
await updateNovel(db, novel.id, { status: "planning"});
await enqueueNovelWork(db, novel.id, "plan", {});
revived++;
}
if (revived > 0) {
ctx.invalidateQueries();
await runSignalAll(ctx, db);
}
return { revived};
},
}),

requestReResearch: defineAction({
description:
"作品メモへの指摘として再リサーチを依頼します。AIがWeb検索で調べ直し、作品メモを新しい版に更新します。執筆中の場合は、次のシーンの生成を再リサーチの完了まで待たせます。一時停止中は依頼できません。",
request: z.object({ novel_id: novelIdArg, text: z.string().trim().min(1).max(2000)}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status === "paused") throw new Error("一時停止中は再リサーチを依頼できません。再開してからお試しください");
if (novel.status === "done") throw new Error("完成した作品には再リサーチを依頼できません");
const work = await unfinishedWork(db, novel.id);
if (work && work.status === "processing") throw new Error("生成中です。終わってから依頼してください");
if (work) {
// 未実行の次シーン等の仕事を取り消し、再リサーチを先に入れる。
await db
.update(schema.novelWorkItems)
.set({ status: "cancelled", finishedAt: new Date()})
.where(eq(schema.novelWorkItems.id, work.id));
}
const confirmed = novel.confirmedPlanId!= null;
if (!confirmed) await updateNovel(db, novel.id, { status: "researching"});
await enqueueNovelWork(db, novel.id, "research", {
topics: [args.text],
phase: confirmed? "reresearch": "review_memo",
});
ctx.invalidateQueries();
return { ok: true};
},
}),

editNovelMemo: defineAction({
description:
"作品メモを直接編集します。各項目は本文と出典欄（source）を別々に持ちます。出典欄は作品ページで確認できるだけで、執筆用資料の作成や生成プロンプトなど AI へのインプットには一切含めません。編集内容は作品メモの新しい版として記録され、執筆用資料は次の生成前に作り直されます。見出しが一致する項目は出どころ（リサーチ由来など）を引き継ぎ、新しい見出しは「直接編集」の項目になります。出典欄が送られなかった項目は、見出しが一致する既存項目の出典欄を引き継ぎます。",
request: z.object({
novel_id: novelIdArg,
items: z
.array(
z.object({
heading: z.string().trim().min(1).max(200),
body: z.string().max(4000),
source: z.string().max(4000).optional(),
}),
)
.max(50),
}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (await unfinishedWork(db, novel.id)) {
const work = await unfinishedWork(db, novel.id);
if (work && work.status === "processing") throw new Error("生成中です。終わってから編集してください");
if (work && work.kind === "scene") {
await db
.update(schema.novelWorkItems)
.set({ status: "cancelled", finishedAt: new Date()})
.where(eq(schema.novelWorkItems.id, work.id));
} else if (work) {
throw new Error("生成中です。終わってから編集してください");
}
}
const latest = await getLatestMemo(db, novel.id);
const prev = memoItemsOf(latest);
const items: MemoItem[] = args.items.map((i) => {
const existing = prev.find((p) => p.heading === i.heading);
return {
id: existing?.id?? newMemoItemId(),
heading: i.heading,
body: i.body,
source: i.source!== undefined? i.source: (existing?.source?? ""),
origin: existing? existing.origin: "user",
};
});
await createMemoVersion(db, novel.id, items, "user", "ユーザーが作品メモを直接編集した", "直接編集");
const fresh = await getNovelOrThrow(db, novel.id);
if (fresh.confirmedPlanId!= null && (fresh.status === "writing" || fresh.status === "waiting")) {
await kickWriting(db, fresh);
}
ctx.invalidateQueries();
return { ok: true};
},
}),

migrateNovelMemoSources: defineAction({
description:
"既存データの移行: 作品メモの各項目について、本文に併記されている出典の記述（「（出典：…）」「（…調査）」や情報源の名称だけの括弧書きなど）を本文から取り除き、出典欄（source）へ移した新しい版を作ります。出典欄は AI へのインプットに含めません。移すものが無ければ何もしません（冪等）。小説 id=1「勝者だけが見られる景色」の調査済み4項目の移行に使いますが、他の作品にも同じ規則で適用できます。",
request: z.object({ novel_id: novelIdArg }),
response: z.object({ migrated: z.boolean(), version: z.number(), items_changed: z.number() }),
async handler(ctx, args) {
const db = getDb(ctx);
await getNovelOrThrow(db, args.novel_id);
const latest = await getLatestMemo(db, args.novel_id);
if (!latest) return { migrated: false, version: 0, items_changed: 0 };
const items = memoItemsOf(latest);
let changed = 0;
const changedHeadings: string[] = [];
const next: MemoItem[] = items.map((i) => {
const split = splitSourceFromBody(i.body);
if (!split.source) return i;
changed++;
changedHeadings.push(i.heading);
const mergedSource = [i.source, split.source]
.filter(Boolean)
.filter((s, idx, arr) => arr.indexOf(s) === idx)
.join("／");
return {...i, body: split.body, source: mergedSource};
});
if (!changed) return { migrated: false, version: latest.version, items_changed: 0 };
const version = await createMemoVersion(
db,
args.novel_id,
next,
"research",
"出典を本文から出典欄へ分離した（既存データの移行）",
changedHeadings.map((h) => `出典を分離: ${h}`).join("／"),
);
ctx.invalidateQueries();
return { migrated: true, version: version ?? latest.version, items_changed: changed };
},
}),

returnToPlan: defineAction({
description:
"執筆開始後の作品を「構想に戻す」操作でレビュー中へ戻します。生成済みのシーン・章と章要約・推敲履歴は破棄記録へ保存してから削除します。作品メモは、確定後メモ（確定後に作られた版）を破棄し、確定時に凍結した確定前メモを作業用メモに戻します（再び確定した時点で、その時点の内容で改めて凍結と複製を行います）。生成条件スナップショットは破棄し、確定し直した時に取り直します。実行中の生成がある間は実行できません。完成した作品は戻せません。スキップ設定の作品でも、戻した後は自動確定しません。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status === "done") throw new Error("完成した作品は構想に戻せません");
if (novel.confirmedPlanId == null) throw new Error("まだ構想が確定していません");
const work = await unfinishedWork(db, novel.id);
if (work && work.status === "processing") throw new Error("生成中は構想に戻せません。生成が終わってからお試しください");
await cancelUnfinishedWork(db, novel.id);
const scenes = await db
.select()
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novel.id))
.orderBy(asc(schema.novelScenes.sceneNo));
const chapters = await db.select().from(schema.novelChapters).where(eq(schema.novelChapters.novelId, novel.id));
const polish = await db.select().from(schema.novelPolishRecords).where(eq(schema.novelPolishRecords.novelId, novel.id));
await db.insert(schema.novelDiscards).values({
novelId: novel.id,
kind: "return_to_plan",
discardedJson: JSON.stringify({ scenes, chapters, polish_records: polish}),
sceneCount: scenes.length,
});
await db.delete(schema.novelScenes).where(eq(schema.novelScenes.novelId, novel.id));
await db.delete(schema.novelChapters).where(eq(schema.novelChapters.novelId, novel.id));
await db.delete(schema.novelPolishRecords).where(eq(schema.novelPolishRecords.novelId, novel.id));
await db.delete(schema.novelSnapshots).where(eq(schema.novelSnapshots.novelId, novel.id));
// 作品メモの分離の巻き戻し（2026-12-08）: 確定後メモの版（凍結版より
// 大きい版番号）を全て破棄し、凍結を解除する。これで確定前メモが最新版＝
// 作業用メモに戻る。再確定時は confirmPlan が改めて凍結と複製を行う。
if (novel.frozenMemoVersion != null) {
await db
.delete(schema.novelMemos)
.where(and(eq(schema.novelMemos.novelId, novel.id), gt(schema.novelMemos.version, novel.frozenMemoVersion)));
}
await updateNovel(db, novel.id, {
status: "reviewing",
confirmedPlanId: null,
frozenMemoVersion: null,
autoConfirmDisabled: 1,
polishStage: "",
polishData: "{}",
materialText: "",
materialMemoVersion: 0,
nextRunAt: null,
pausedFrom: "",
});
await clearNovelFail(db, novel.id);
ctx.invalidateQueries();
return { ok: true};
},
}),

duplicateNovelForRewrite: defineAction({
description:
"完成した作品を「執筆前に戻して複製」します。元の作品はそのまま残し、同じ作品をもう1つ作って一覧に加えます。複製側には作品設定（テーマ・長さ・視点・文体・文体見本・生成間隔・AI設定・メインキャラ・物語の種）・構想（全ての版と構想レビュー履歴）・作品メモのうち確定前メモ（確定時に凍結した版までの履歴）を引き継ぎ、確定後メモ・本文（章・シーン）・推敲履歴・紹介文・執筆用資料・確定時の生成条件スナップショット・作品レビューは引き継ぎません。複製側の状態は構想レビュー中（reviewing）で、自動確定はしません。複製側で構想を再確定すると、その時点の最新のキャラ設定でスナップショットを取り直して再生成できます。完成した作品だけが複製できます。",
request: z.object({ novel_id: novelIdArg}),
response: z.object({ novel_id: z.number()}),
async handler(ctx, args) {
const db = getDb(ctx);
const src = await getNovelOrThrow(db, args.novel_id);
if (src.status!== "done") throw new Error("完成した作品だけが複製できます");
const ins = await db
.insert(schema.novels)
.values({
title: src.title,
titleEdited: src.titleEdited,
status: "reviewing",
pausedFrom: "",
lengthTier: src.lengthTier,
targetChars: src.targetChars,
theme: src.theme,
seed: src.seed,
stylePreset: src.stylePreset,
styleSample: src.styleSample,
viewpointName: src.viewpointName,
viewpointPerson: src.viewpointPerson,
skipReview: src.skipReview,
everConfirmed: src.everConfirmed,
// 「構想に戻す」と同じく、複製側は自動確定せずレビュー中で止める。
autoConfirmDisabled: 1,
engine: src.engine,
model: src.model,
intervalKind: src.intervalKind,
intervalMinutes: src.intervalMinutes,
weeklyWeekdays: src.weeklyWeekdays,
weeklyTime: src.weeklyTime,
nextRunAt: null,
currentPlanId: null,
confirmedPlanId: null,
// 執筆後の情報は引き継がない: 執筆用資料・紹介文・推敲の進み具合は空にする。
materialText: "",
materialMemoVersion: 0,
blurb: "",
polishStage: "",
polishData: "{}",
})
.returning({ id: schema.novels.id});
const newId = ins[0]!.id;
// メインキャラ（並び順つき）。
const mains = await db
.select()
.from(schema.novelMainCharacters)
.where(eq(schema.novelMainCharacters.novelId, src.id))
.orderBy(asc(schema.novelMainCharacters.sortOrder));
for (const m of mains) {
await db.insert(schema.novelMainCharacters).values({ novelId: newId, characterId: m.characterId, sortOrder: m.sortOrder});
}
// 構想の全ての版（登場キャラつき）。版番号は元のまま引き継ぐ。
const plans = await db
.select()
.from(schema.novelPlans)
.where(eq(schema.novelPlans.novelId, src.id))
.orderBy(asc(schema.novelPlans.version));
const planIdMap = new Map<number, number>();
for (const p of plans) {
const pins = await db
.insert(schema.novelPlans)
.values({
novelId: newId,
version: p.version,
titleDraft: p.titleDraft,
synopsis: p.synopsis,
ending: p.ending,
chaptersJson: p.chaptersJson,
scenesJson: p.scenesJson,
viewpointName: p.viewpointName,
viewpointPerson: p.viewpointPerson,
missingInfoJson: p.missingInfoJson,
memoVersionApplied: p.memoVersionApplied,
promptText: p.promptText,
rawResponse: p.rawResponse,
createdAt: p.createdAt,
})
.returning({ id: schema.novelPlans.id});
const newPlanId = pins[0]!.id;
planIdMap.set(p.id, newPlanId);
const pcs = await db
.select()
.from(schema.novelPlanCharacters)
.where(eq(schema.novelPlanCharacters.planId, p.id))
.orderBy(asc(schema.novelPlanCharacters.id));
for (const c of pcs) {
await db.insert(schema.novelPlanCharacters).values({
planId: newPlanId,
kind: c.kind,
characterId: c.characterId,
name: c.name,
role: c.role,
reason: c.reason,
profile: c.profile,
});
}
}
// 構想レビューの履歴（版番号で記録されているため、そのまま引き継げる）。
const planReviews = await db
.select()
.from(schema.novelPlanReviews)
.where(eq(schema.novelPlanReviews.novelId, src.id))
.orderBy(asc(schema.novelPlanReviews.id));
for (const r of planReviews) {
await db.insert(schema.novelPlanReviews).values({
novelId: newId,
kind: r.kind,
fromVersion: r.fromVersion,
toVersion: r.toVersion,
feedback: r.feedback,
intent: r.intent,
diffJson: r.diffJson,
createdAt: r.createdAt,
});
}
// 作品メモは確定前メモだけを引き継ぐ（2026-12-08）: 凍結した版までの
// 履歴を複製側の（確定前の、編集可能な）作品メモとし、確定後メモは
// 引き継がない。凍結情報が無い作品（移行前のデータ等）では従来通り
// 全ての版を引き継ぐ。
const memos = (
await db
.select()
.from(schema.novelMemos)
.where(eq(schema.novelMemos.novelId, src.id))
.orderBy(asc(schema.novelMemos.version))
).filter((m) => src.frozenMemoVersion == null || m.version <= src.frozenMemoVersion);
for (const m of memos) {
await db.insert(schema.novelMemos).values({
novelId: newId,
version: m.version,
itemsJson: m.itemsJson,
changeKind: m.changeKind,
intent: m.intent,
diffSummary: m.diffSummary,
promptText: m.promptText,
rawResponse: m.rawResponse,
createdAt: m.createdAt,
});
}
// 現在の構想を複製側の対応する版へ付け替える（無ければ最新の版）。
const mappedCurrent = src.currentPlanId!= null? (planIdMap.get(src.currentPlanId)?? null): null;
const lastPlan = plans[plans.length - 1];
const fallbackCurrent = lastPlan? (planIdMap.get(lastPlan.id)?? null): null;
await updateNovel(db, newId, { currentPlanId: mappedCurrent?? fallbackCurrent});
await addAppLog(
db,
"novel",
`小説を複製: 「${src.title || "（タイトル未定）"}」`,
"完成作品を執筆前に戻して複製した。作品設定・構想・作品メモ（確定前メモのみ。確定後メモは引き継がない）は引き継ぎ、本文・推敲履歴・紹介文・執筆用資料・生成条件スナップショットは引き継がず、構想レビュー中の状態にした。元の作品はそのまま残した。",
"novel",
newId,
);
ctx.invalidateQueries();
return { novel_id: newId};
},
}),

exportNovel: defineAction({
description:
"完成した作品（または執筆途中の作品）をファイル出力用のテキストで返します。形式は txt / md で、タイトルと本文、シーン区切りは見出しとして残します。",
request: z.object({ novel_id: novelIdArg, format: z.enum(["txt", "md"])}),
response: z.object({ filename: z.string(), content: z.string()}),
async handler(ctx, args) {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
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
const done = scenes.filter((s) => s.status === "done");
const md = args.format === "md";
const parts: string[] = [];
parts.push(md? `# ${novel.title}`: novel.title);
parts.push("");
const chapterTitle = new Map(chapters.map((c) => [c.id, c]));
let lastChapterId: number | null = null;
for (const s of done) {
if (s.chapterId!= null && s.chapterId!== lastChapterId) {
const ch = chapterTitle.get(s.chapterId);
if (ch) {
parts.push(md? `## 第${ch.chapterNo}章 ${ch.title}`: `第${ch.chapterNo}章 ${ch.title}`);
parts.push("");
}
lastChapterId = s.chapterId;
}
parts.push(md? `### シーン${s.sceneNo}`: ``);
parts.push("");
parts.push(s.body);
parts.push("");
}
const safeTitle = (novel.title || "無題").replace(/[\\/:*?"<>|]/g, "_");
return { filename: `${safeTitle}.${args.format}`, content: parts.join("\n")};
},
}),

exportNovelJson: defineAction({
description:
"完成した作品を、設定・構想・作品メモ（出典欄を含む。確定後メモは memo、確定時に凍結した確定前メモは memo_pre として区別して保持）・紹介文・本文全文（章・シーン構成と本文・要約）をすべて含むJSON（形式識別子 chara-chat-novel/1.0）で返します。ファイル出力用で、importNovelJson でそのまま取り込んで作品を再現できます。完成した作品だけが出力できます。表紙画像の実体はサーバからは読み出せない（blobs に読み取りAPIが無い）ため、表紙が設定されている作品では cover_url（表紙画像のURL）もあわせて返します。画面側はこのURLから画像を取得して base64 化し、JSON の cover フィールド（mime / data_base64）へ埋め込んでから保存します。表紙が無い作品では cover_url は null で、JSON に cover は含まれません。",
request: z.object({ novel_id: novelIdArg}),
response: z.object({ filename: z.string(), content: z.string(), cover_url: z.string().nullable()}),
async handler(ctx, args) {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status!== "done") throw new Error("JSONで出力できるのは完成した作品だけです");
const planId = novel.confirmedPlanId ?? novel.currentPlanId;
const plan = await getPlanById(db, planId);
const planData = plan ? await planDataFromRow(db, plan) : null;
const mains = await novelMainCharacters(db, novel.id);
const mainOut = [];
for (const m of mains) {
const c = await findCharacter(db, m.characterId);
mainOut.push({ character_id: m.characterId, name: c ? c.displayName : "" });
}
const memo = await getLatestMemo(db, novel.id);
const memoItems = memoItemsOf(memo);
// 確定前メモ（凍結版）。未確定の作品では null（書き出しは完成作品のみ
// なので通常は必ず存在する）。
const frozenItems = await frozenMemoItems(db, novel);
const chapterRows = await db
.select()
.from(schema.novelChapters)
.where(eq(schema.novelChapters.novelId, novel.id))
.orderBy(asc(schema.novelChapters.chapterNo));
const chapterNoById = new Map(chapterRows.map((c) => [c.id, c.chapterNo]));
const sceneRows = await db
.select()
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novel.id))
.orderBy(asc(schema.novelScenes.sceneNo));
const payload = {
format: NOVEL_JSON_FORMAT,
exported_at: new Date().toISOString(),
novel: {
title: novel.title,
length_tier: novel.lengthTier,
target_chars: novel.targetChars,
theme: novel.theme,
seed: novel.seed,
style_preset: novel.stylePreset,
viewpoint_name: novel.viewpointName,
viewpoint_person: novel.viewpointPerson,
skip_review: novel.skipReview === 1,
engine: novel.engine,
model: novel.model,
interval_kind: novel.intervalKind,
interval_minutes: novel.intervalMinutes,
weekly_weekdays: parseJsonArraySafe<number>(novel.weeklyWeekdays),
weekly_time: novel.weeklyTime,
blurb: novel.blurb,
material_text: novel.materialText,
style_sample: novel.styleSample,
finished_at: novel.finishedAt ? novel.finishedAt.toISOString() : null,
},
main_characters: mainOut,
plan: planData
? {
title: planData.title,
synopsis: planData.synopsis,
ending: planData.ending,
chapters: planData.chapters,
scenes: planData.scenes,
characters: planData.characters,
viewpoint: planData.viewpoint,
missing_info: planData.missing_info,
}
: null,
// memo は確定後メモ（現在の作業用メモ）、memo_pre は確定前メモ
// （確定時に凍結した版）。取り込み側はこの区別を保って復元する。
memo: {
items: memoItems.map((i) => ({ heading: i.heading, body: i.body, source: i.source, origin: i.origin })),
},
memo_pre: frozenItems
? { items: frozenItems.map((i) => ({ heading: i.heading, body: i.body, source: i.source, origin: i.origin }))}
: null,
chapters: chapterRows.map((c) => ({
chapter_no: c.chapterNo,
title: c.title,
design: c.design,
summary: c.summary,
})),
scenes: sceneRows.map((s) => {
const design = parseJsonObjectSafe(s.designJson);
return {
scene_no: s.sceneNo,
chapter_no: s.chapterId != null ? (chapterNoById.get(s.chapterId) ?? null) : null,
purpose: typeof design.purpose === "string" ? design.purpose : "",
characters: Array.isArray(design.characters) ? (design.characters as string[]) : [],
place_time: typeof design.place_time === "string" ? design.place_time : "",
turning_point: typeof design.turning_point === "string" ? design.turning_point : "",
target_chars: typeof design.target_chars === "number" ? design.target_chars : 0,
body: s.body,
summary: s.summary,
status: s.status,
};
}),
};
const safeTitle = (novel.title || "無題").replace(/[\\/:*?"<>|]/g, "_");
return {
filename: `${safeTitle}.json`,
content: JSON.stringify(payload, null, 2),
// 表紙の実体は画面側がこのURLから取得してJSONへ埋め込む（上記の説明参照）。
cover_url: novel.coverBlobKey? await ctx.blobs.getUrl(novel.coverBlobKey).catch(() => null): null,
};
},
}),

importNovelJson: defineAction({
description:
"exportNovelJson が出力した小説JSON（形式識別子 chara-chat-novel/1.0）を取り込み、完成済みの作品として再現します。作品設定・構想・作品メモ（出典欄を含む。確定前メモ memo_pre と確定後メモ memo の区別も保ち、確定前メモは凍結した状態で復元する。区別の無い旧形式では現在のメモを両方に設定する）・紹介文・本文全文（章・シーン構成と本文・要約）を復元し、本文・目次・紹介文・メモまで読める状態にします。JSON に表紙画像（cover: { mime, data_base64 }。data URL形式や base64 / image_mime キーでも可）が含まれていれば、検証を通った場合に表紙もそのまま復元します。表紙データが壊れている場合は表紙なしで取り込みます（作品自体の取り込みは失敗させません）。メインキャラと構想の登場キャラは登録キャラと対応付けます（書き出し時のIDが実在し名前も一致する場合にそのIDで、そうでなければ名前の完全一致で照合）。対応付けられなかった登録キャラは unmatched_characters に名前を返し、その作品限りの登場人物として（登録キャラとは紐付けずに）残します。",
request: z.object({ json: z.string().min(1).max(30_000_000) }),
response: z.object({
novel_id: z.number(),
title: z.string(),
unmatched_characters: z.array(z.string()),
}),
async handler(ctx, args) {
const db = getDb(ctx);
let parsed: unknown;
try {
parsed = JSON.parse(args.json) as unknown;
} catch {
throw new Error("JSONとして読み取れませんでした");
}
const root = objRec(parsed);
const format = strVal(root.format);
if (!format.startsWith("chara-chat-novel/")) {
throw new Error("小説の書き出しJSONではありません（形式が違います）");
}
const n = objRec(root.novel);
const planIn = objRec(root.plan);
const scenesIn = (Array.isArray(root.scenes) ? root.scenes : []).map((v) => objRec(v));
if (scenesIn.length === 0) throw new Error("本文（シーン）が含まれていないため取り込めません");
const chaptersIn = (Array.isArray(root.chapters) ? root.chapters : []).map((v) => objRec(v));
const title = strVal(n.title) || strVal(planIn.title);
// ---- キャラ照合（ID＋名前一致 → 名前完全一致の順。当てはまらない場合は
// 別人のIDへ誤って紐付けないよう、対応付けなしにする）。
const matchCache = new Map<string, number | null>();
const matchCharacter = async (exportedId: unknown, name: string): Promise<number | null> => {
const key = `${typeof exportedId === "number" ? exportedId : ""}|${name}`;
const cached = matchCache.get(key);
if (cached !== undefined) return cached;
let result: number | null = null;
if (typeof exportedId === "number" && Number.isInteger(exportedId) && exportedId > 0) {
const byId = await findCharacter(db, exportedId);
if (byId && byId.displayName === name) result = byId.id;
}
if (result == null && name) {
const rows = await db
.select()
.from(schema.characters)
.where(eq(schema.characters.displayName, name))
.orderBy(asc(schema.characters.id));
if (rows[0]) result = rows[0].id;
}
matchCache.set(key, result);
return result;
};
const unmatched: string[] = [];
const noteUnmatched = (name: string) => {
if (name && !unmatched.includes(name)) unmatched.push(name);
};
// ---- 構想の登場キャラ（照合済みIDで組み直す）
type ImportedChar = {
kind: "main" | "added";
character_id: number | null;
name: string;
role: string;
reason: string;
profile: string;
};
const planCharsIn = (Array.isArray(planIn.characters) ? planIn.characters : []).map((v) => objRec(v));
const planChars: ImportedChar[] = [];
for (const c of planCharsIn) {
const name = strVal(c.name);
if (!name) continue;
const exportedId = c.character_id;
let matched: number | null = null;
if (exportedId != null) {
matched = await matchCharacter(exportedId, name);
if (matched == null) noteUnmatched(name);
}
planChars.push({
kind: c.kind === "added" ? "added" : "main",
character_id: matched,
name,
role: strVal(c.role),
reason: strVal(c.reason),
profile: strVal(c.profile),
});
}
// ---- メインキャラ（照合できたものだけ登録する）
const mainsIn = (Array.isArray(root.main_characters) ? root.main_characters : []).map((v) => objRec(v));
const mainIds: number[] = [];
for (const m of mainsIn) {
const name = strVal(m.name);
const matched = await matchCharacter(m.character_id, name);
if (matched == null) {
noteUnmatched(name);
continue;
}
if (!mainIds.includes(matched)) mainIds.push(matched);
}
// メインキャラがJSONに無い場合は、構想のメインキャラから補う。
if (mainIds.length === 0) {
for (const c of planChars) {
if (c.kind === "main" && c.character_id != null && !mainIds.includes(c.character_id)) {
mainIds.push(c.character_id);
}
}
}
// ---- 作品本体
const lengthTier = (["scene", "short", "medium", "long"] as const).includes(
strVal(n.length_tier) as "scene",
)
? (strVal(n.length_tier) as "scene" | "short" | "medium" | "long")
: "short";
const stylePreset = (Object.keys(STYLE_PRESETS) as string[]).includes(strVal(n.style_preset))
? strVal(n.style_preset)
: "objective";
const viewpointIn = objRec(planIn.viewpoint);
const viewpointPerson =
strVal(n.viewpoint_person) === "first" || strVal(viewpointIn.person) === "first" ? "first" : "third";
const intervalKind = (["immediate", "minutes", "weekly"] as const).includes(
strVal(n.interval_kind) as "immediate",
)
? (strVal(n.interval_kind) as "immediate" | "minutes" | "weekly")
: "immediate";
const weeklyWeekdays = (Array.isArray(n.weekly_weekdays) ? n.weekly_weekdays : []).filter(
(x): x is number => typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 6,
);
const finishedAtRaw = strVal(n.finished_at);
const finishedAt = finishedAtRaw ? new Date(finishedAtRaw) : new Date();
const ins = await db
.insert(schema.novels)
.values({
title,
titleEdited: 1,
status: "done",
lengthTier,
targetChars:
typeof n.target_chars === "number" && Number.isInteger(n.target_chars) && n.target_chars > 0
? n.target_chars
: null,
theme: strVal(n.theme),
seed: strVal(n.seed),
stylePreset,
viewpointName: strVal(n.viewpoint_name) || strVal(viewpointIn.name),
viewpointPerson,
skipReview: n.skip_review === true ? 1 : 0,
everConfirmed: 1,
engine: n.engine === "claude" || n.engine === "muse" ? strVal(n.engine) : "",
model: ["sonnet", "opus", "haiku", "auto"].includes(strVal(n.model)) ? strVal(n.model) : "",
intervalKind,
intervalMinutes:
typeof n.interval_minutes === "number" && Number.isInteger(n.interval_minutes) && n.interval_minutes > 0
? n.interval_minutes
: null,
weeklyWeekdays: JSON.stringify(weeklyWeekdays),
weeklyTime: strVal(n.weekly_time),
blurb: strVal(n.blurb),
materialText: strVal(n.material_text),
styleSample: strVal(n.style_sample),
polishStage: "done",
finishedAt: Number.isNaN(finishedAt.getTime()) ? new Date() : finishedAt,
})
.returning({ id: schema.novels.id });
const novelId = ins[0]!.id;
for (let i = 0; i < mainIds.length; i++) {
await db
.insert(schema.novelMainCharacters)
.values({ novelId, characterId: mainIds[i]!, sortOrder: i });
}
// ---- 作品メモ（出典欄を含む。確定前メモ memo_pre と確定後メモ memo を
// 区別して復元する: 確定前メモを先に版として作って凍結し、確定後メモを
// その次の版＝作業用メモにする。memo_pre が無い旧形式のJSONでは、
// 確定後メモの内容をそのまま確定前メモとしても設定する（両方に設定）。
const toMemoItems = (raw: Record<string, unknown>[]): MemoItem[] =>
raw
.filter((i) => strVal(i.heading) || strVal(i.body))
.map((i) => ({
id: newMemoItemId(),
heading: strVal(i.heading),
body: strVal(i.body),
source: strVal(i.source),
origin: (["plan", "research", "user"] as const).includes(strVal(i.origin) as "plan")
? (strVal(i.origin) as MemoItem["origin"])
: "user",
}));
const memoIn = objRec(root.memo);
const memoItemsIn = toMemoItems((Array.isArray(memoIn.items) ? memoIn.items : []).map((v) => objRec(v)));
const memoPreIn = objRec(root.memo_pre);
const memoPreItemsIn = toMemoItems(
(Array.isArray(memoPreIn.items) ? memoPreIn.items : []).map((v) => objRec(v)),
);
let preMemoVersion = 0;
let memoVersion = 0;
let frozenMemoVersion = 0;
if (memoPreItemsIn.length) {
preMemoVersion =
(await createMemoVersion(db, novelId, memoPreItemsIn, "user", "JSONから取り込んだ（確定前メモ）", "")) ?? 0;
frozenMemoVersion = preMemoVersion;
}
if (memoItemsIn.length) {
memoVersion =
(await createMemoVersion(db, novelId, memoItemsIn, "user", "JSONから取り込んだ", "")) ?? 0;
if (!memoPreItemsIn.length) {
// 旧形式（確定前メモの区別が無い）: 現在のメモを両方に設定する。
preMemoVersion = memoVersion;
frozenMemoVersion = memoVersion;
}
} else if (memoPreItemsIn.length) {
memoVersion = preMemoVersion;
}
// ---- 構想（1版として復元し、現在版かつ確定済みにする）
const planChapters = (Array.isArray(planIn.chapters) ? planIn.chapters : []).map((v) => {
const c = objRec(v);
return { title: strVal(c.title), design: strVal(c.design) };
});
const planScenes = (Array.isArray(planIn.scenes) ? planIn.scenes : []).map((v) => {
const s = objRec(v);
return {
chapter: typeof s.chapter === "number" && Number.isInteger(s.chapter) ? s.chapter : null,
purpose: strVal(s.purpose),
characters: (Array.isArray(s.characters) ? s.characters : []).filter(
(x): x is string => typeof x === "string",
),
place_time: strVal(s.place_time),
turning_point: strVal(s.turning_point),
target_chars: typeof s.target_chars === "number" ? s.target_chars : 0,
};
});
// 構想がJSONに無い・空の場合は、章・シーンの実体から最小限の構想を補う。
const effChapters =
planChapters.length > 0
? planChapters
: chaptersIn.map((c) => ({ title: strVal(c.title), design: strVal(c.design) }));
const effScenes =
planScenes.length > 0
? planScenes
: scenesIn.map((s) => ({
chapter: typeof s.chapter_no === "number" ? s.chapter_no : null,
purpose: strVal(s.purpose),
characters: (Array.isArray(s.characters) ? s.characters : []).filter(
(x): x is string => typeof x === "string",
),
place_time: strVal(s.place_time),
turning_point: strVal(s.turning_point),
target_chars: typeof s.target_chars === "number" ? s.target_chars : 0,
}));
let effChars: ImportedChar[] = planChars;
if (effChars.length === 0) {
effChars = [];
for (const id of mainIds) {
const row = await findCharacter(db, id);
effChars.push({
kind: "main",
character_id: id,
name: row ? row.displayName : "",
role: "",
reason: "",
profile: "",
});
}
}
const planIns = await db
.insert(schema.novelPlans)
.values({
novelId,
version: 1,
titleDraft: strVal(planIn.title) || title,
synopsis: strVal(planIn.synopsis),
ending: strVal(planIn.ending),
chaptersJson: JSON.stringify(effChapters),
scenesJson: JSON.stringify(effScenes),
viewpointName: strVal(n.viewpoint_name) || strVal(viewpointIn.name),
viewpointPerson,
missingInfoJson: JSON.stringify(
(Array.isArray(planIn.missing_info) ? planIn.missing_info : []).filter(
(x): x is string => typeof x === "string",
),
),
// 確定時に適用されたメモの版は、復元した確定前メモの版を指す。
memoVersionApplied: preMemoVersion,
})
.returning({ id: schema.novelPlans.id });
const planId = planIns[0]!.id;
for (const c of effChars) {
await db.insert(schema.novelPlanCharacters).values({
planId,
kind: c.kind,
characterId: c.character_id,
name: c.name,
role: c.role,
reason: c.reason,
profile: c.profile,
});
}
await updateNovel(db, novelId, { currentPlanId: planId, confirmedPlanId: planId, frozenMemoVersion });
// ---- 章・シーンの実体化（本文・要約つき）
const chapterIdByNo = new Map<number, number>();
for (const c of chaptersIn) {
const no = typeof c.chapter_no === "number" && Number.isInteger(c.chapter_no) ? c.chapter_no : chapterIdByNo.size + 1;
const cins = await db
.insert(schema.novelChapters)
.values({
novelId,
planId,
chapterNo: no,
title: strVal(c.title),
design: strVal(c.design),
summary: strVal(c.summary),
})
.returning({ id: schema.novelChapters.id });
chapterIdByNo.set(no, cins[0]!.id);
}
for (let i = 0; i < scenesIn.length; i++) {
const s = scenesIn[i]!;
const sceneNo = typeof s.scene_no === "number" && Number.isInteger(s.scene_no) ? s.scene_no : i + 1;
const chapterNo = typeof s.chapter_no === "number" ? s.chapter_no : null;
const body = strVal(s.body);
const design = {
chapter: chapterNo,
purpose: strVal(s.purpose),
characters: (Array.isArray(s.characters) ? s.characters : []).filter(
(x): x is string => typeof x === "string",
),
place_time: strVal(s.place_time),
turning_point: strVal(s.turning_point),
target_chars: typeof s.target_chars === "number" ? s.target_chars : 0,
};
await db.insert(schema.novelScenes).values({
novelId,
planId,
sceneNo,
chapterId: chapterNo != null ? (chapterIdByNo.get(chapterNo) ?? null) : null,
designJson: JSON.stringify(design),
body,
summary: strVal(s.summary),
memoVersion,
stylePreset,
status: s.status === "pending" && !body ? "pending" : "done",
generatedAt: body ? new Date() : null,
});
}
// ---- 生成条件スナップショット（確定時と同じ形で取り直す）
const novelRow = await getNovelOrThrow(db, novelId);
const ai = await resolveNovelAi(db, novelRow);
const settings: { character_id: number; name: string; settings_text: string; relation_text: string }[] = [];
const seen = new Set<number>();
for (const c of effChars) {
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
await db.insert(schema.novelSnapshots).values({
novelId,
settingsJson: JSON.stringify(settings),
engine: ai.engine,
model: ai.model,
});
// ---- 表紙画像（JSON の cover フィールドに base64 で含まれていれば復元する。
// 形式が対応外・データが壊れている場合は表紙なしで取り込む）。
let coverRestored = false;
{
const coverIn = objRec(root.cover);
let coverB64 = strVal(coverIn.data_base64) || strVal(coverIn.base64);
let coverMime = strVal(coverIn.mime) || strVal(coverIn.image_mime);
const dataUrl = /^data:([^;,]+);base64,([\s\S]*)$/.exec(coverB64);
if (dataUrl) {
if (!coverMime) coverMime = dataUrl[1]!;
coverB64 = dataUrl[2]!;
}
if (coverB64 && ["image/png", "image/jpeg", "image/webp"].includes(coverMime)) {
const bytes = new Uint8Array(Buffer.from(coverB64, "base64"));
if (bytes.length && validImageMime(bytes) === coverMime) {
const key = `novel-cover/${novelId}-${Date.now()}`;
await ctx.blobs.put(key, bytes, { contentType: coverMime});
await updateNovel(db, novelId, { coverBlobKey: key});
coverRestored = true;
}
}
}
await addAppLog(
db,
"novel",
`小説を取り込み: 「${title || "（タイトル未定）"}」`,
unmatched.length
? `書き出しJSONから完成作品として取り込んだ。対応付けられなかった登録キャラ: ${unmatched.join("、")}（この小説限りの登場人物として残した）${coverRestored? "表紙画像も復元した。": ""}`
: `書き出しJSONから完成作品として取り込んだ。${coverRestored? "表紙画像も復元した。": ""}`,
"novel",
novelId,
);
ctx.invalidateQueries();
return { novel_id: novelId, title, unmatched_characters: unmatched };
},
}),

submitNovelReview: defineAction({
description:
"完成した小説作品へのレビューを登録します。グッド／バッドの二択とレビュー内容（feedback、必須）を受け取ります。あわせて、どのシーンへの指摘か（scene_id、任意）も受け取ります。未選択は作品全体への指摘です。選んだシーンは作品レビュー記録に scene_id / scene_no として残し、履歴表示でも分かるようにします。グッドは作品レビュー履歴に記録するだけです。バッドで登場キャラ（character_id）を選んだ場合は、そのキャラの設定に対する指摘として通常のレビュー（reviews、target_kind=novel）をあわせて登録し、通常のレビューと同じ仕組みで設定の見直し・自動適用が行われ、キャラ側のレビュー履歴にも残ります。その際、対象シーンの情報（シーン番号・設計・要約・本文）も見直しの材料に含めます。選べるのはその作品に登場する登録キャラだけで、この小説限りの未登録キャラは選べません。バッドでキャラを選ばなかった場合は、作品へのレビューとして作品側の履歴に残るだけで、改善処理は行いません。",
request: z.object({
novel_id: novelIdArg,
verdict: z.enum(["good", "bad"]),
feedback: z.string().trim().min(1).max(2000),
character_id: z.number().int().positive().nullable(),
scene_id: z.number().int().positive().nullable().optional(),
}),
response: z.object({ review_id: z.number(), linked_review_id: z.number().nullable()}),
async handler(ctx, args) {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status!== "done") throw new Error("レビューできるのは完成した作品だけです");
const title = novel.title || "（タイトル未定）";
// キャラ選択はバッドの時だけ意味を持つ。グッドでは選択を保持しない。
const selectedId = args.verdict === "bad"? args.character_id: null;
// シーン選択はグッド／バッド共通。未選択は作品全体への指摘。
let sceneId: number | null = null;
let sceneNo: number | null = null;
let sceneLabel = "";
if (args.scene_id != null) {
const sceneRows = await db
.select()
.from(schema.novelScenes)
.where(and(eq(schema.novelScenes.id, args.scene_id), eq(schema.novelScenes.novelId, novel.id)));
const sceneRow = sceneRows[0];
if (!sceneRow) throw new Error("選べるのは、この作品のシーンだけです");
sceneId = sceneRow.id;
sceneNo = sceneRow.sceneNo;
let purpose = "";
try {
const design = JSON.parse(sceneRow.designJson || "{}") as Record<string, unknown>;
if (typeof design.purpose === "string") purpose = design.purpose;
} catch { /* 設計が読めなくてもシーン番号だけで記録する */ }
sceneLabel = purpose ? `シーン${sceneNo}（${purpose}）` : `シーン${sceneNo}`;
}
let linkedReviewId: number | null = null;
let characterName = "";
if (selectedId != null) {
const reviewable = await reviewableCharacters(db, novel);
const target = reviewable.find((c) => c.character_id === selectedId);
if (!target) {
throw new Error("選べるのは、この作品に登場する登録キャラクターだけです（この小説限りのキャラクターは選べません）");
}
characterName = target.name;
const charRow = await findCharacter(db, selectedId);
if (!charRow) throw new Error("対象のキャラクターが見つかりません");
const ins = await db
.insert(schema.reviews)
.values({
characterId: selectedId,
targetKind: "novel",
targetId: novel.id,
messageId: null,
messageBody: sceneLabel ? `小説「${title}」／${sceneLabel}` : `小説「${title}」`,
feedback: args.feedback,
verdict: "bad",
status: "pending",
})
.returning({ id: schema.reviews.id});
linkedReviewId = ins[0]!.id;
await addAppLog(
db,
"review",
`レビュー登録（バッド・小説）: ${charRow.displayName}`,
`対象作品: 小説「${title}」${sceneLabel ? `\n対象シーン: ${sceneLabel}` : "\n対象シーン: 作品全体"}\n評価: バッド\n指摘: ${args.feedback}`,
"character",
selectedId,
);
}
const ins = await db
.insert(schema.novelWorkReviews)
.values({
novelId: novel.id,
verdict: args.verdict,
feedback: args.feedback,
characterId: selectedId,
characterName,
sceneId,
sceneNo,
linkedReviewId,
})
.returning({ id: schema.novelWorkReviews.id});
if (linkedReviewId == null) {
await addAppLog(
db,
"review",
args.verdict === "good"
? `作品レビュー登録（グッド）: 「${title}」`
: `作品レビュー登録（バッド）: 「${title}」`,
`対象作品: 小説「${title}」${sceneLabel ? `\n対象シーン: ${sceneLabel}` : "\n対象シーン: 作品全体"}\n評価: ${args.verdict === "good"? "グッド": "バッド"}（キャラ未選択のため、改善処理は行いません）\n内容: ${args.feedback}`,
"novel",
novel.id,
);
}
ctx.invalidateQueries();
if (linkedReviewId != null) {
// 設定の見直しの開始も通常レビューと同一の共通経路を通す。
await runSignalAll(ctx, db);
}
return { review_id: ins[0]!.id, linked_review_id: linkedReviewId};
},
}),

deleteNovel: defineAction({
description:
"小説を完全削除します。本文・構想・レビュー履歴・作品メモ・推敲履歴・生成条件スナップショット・破棄記録をすべて物理削除し、キュー上の仕事も取り消します。全体ログに残った生成記録は全体ログ側の保持規則に従い、削除では消えません。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.coverBlobKey) await ctx.blobs.delete(novel.coverBlobKey).catch(() => {});
await cancelUnfinishedWork(db, novel.id);
const plans = await db.select({ id: schema.novelPlans.id}).from(schema.novelPlans).where(eq(schema.novelPlans.novelId, novel.id));
for (const p of plans) {
await db.delete(schema.novelPlanCharacters).where(eq(schema.novelPlanCharacters.planId, p.id));
}
await db.delete(schema.novelPlans).where(eq(schema.novelPlans.novelId, novel.id));
await db.delete(schema.novelPlanReviews).where(eq(schema.novelPlanReviews.novelId, novel.id));
await db.delete(schema.novelWorkReviews).where(eq(schema.novelWorkReviews.novelId, novel.id));
await db.delete(schema.novelMainCharacters).where(eq(schema.novelMainCharacters.novelId, novel.id));
await db.delete(schema.novelChapters).where(eq(schema.novelChapters.novelId, novel.id));
await db.delete(schema.novelScenes).where(eq(schema.novelScenes.novelId, novel.id));
await db.delete(schema.novelMemos).where(eq(schema.novelMemos.novelId, novel.id));
await db.delete(schema.novelPolishRecords).where(eq(schema.novelPolishRecords.novelId, novel.id));
await db.delete(schema.novelDiscards).where(eq(schema.novelDiscards.novelId, novel.id));
await db.delete(schema.novelSnapshots).where(eq(schema.novelSnapshots.novelId, novel.id));
await db.delete(schema.novelWorkItems).where(eq(schema.novelWorkItems.novelId, novel.id));
await db.delete(schema.novels).where(eq(schema.novels.id, novel.id));
ctx.invalidateQueries();
return { ok: true};
},
}),
};
