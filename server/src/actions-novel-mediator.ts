import { decodeNovelFileOutput, decodeNovelOutput } from "./novel-transport";
import { recordAttemptResult, recordRequest, recordResponse } from "./novel-generation";
import { inspectionContext, CONTINUITY_SYSTEM, validateContinuity } from "./novel-continuity";
import { defineAction, z } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, asc, eq, gte, inArray } from "drizzle-orm";
import * as schema from "./schema";
import { okResponse } from "./action-shared";
import { getDb, invalidateScopedQueries } from "./core";
import type { Db } from "./core";
import {
WORK_KIND_LABELS,
advanceAfterResearch,
appendNovelWorkLog,
appendPlanScenes,
clearNovelFail,
diffPlans,
enqueueNovelWork,
ensureNovelWorkLog,
finishResearch,
getLatestMemo,
getNovelOrThrow,
getPlanById,
handleWorkFailure,
novelFailureContext,
kickWriting,
newMemoItemId,
novelMainCharacters,
novelWorkPromptText,
novelScenes,
parseJsonObject,
parseJsonObjectSafe,
parsePlanOutput,
validateSceneCoverage,
parseSceneListOutput,
planDataFromRow,
polishDataOf,
releaseDueRateHeldNovelWork,
savePlanVersion,
setNovelFail,
splitSourceFromBody,
startResearchOrAdvance,
stripParagraphIndents,
updateNovel,
afterSceneProgress,
} from "./novel";
import type { MemoItem, NovelRow, NovelWorkRow } from "./novel";
import {
PLAN_CHAPTER_JSON_SPEC,
CRITIQUE_SPEC,
STYLE_DESIGN_SPEC,
PLAN_JSON_SPEC,
PLAN_REVIEW_JSON_SPEC,
POLISH_OVERALL_JSON_SPEC,
POLISH_STYLE_JSON_SPEC,
RESEARCH_JSON_SPEC,
buildWorkPrompt,
resolveWorkAi,
} from "./novel-prompts";
import { JsonFormatError, buildJsonFixPrompt, parseJsonFixState } from "./json-fix";
import {
  InputIncompleteError,
  PROMPT_BYTE_LIMIT,
  detectInputIncompleteOutput,
  isInputIncompleteText,
  utf8Bytes,
} from "./novel-prompt-budget";
import type { JsonFixState } from "./json-fix";
import { kickMediator } from "./mediator";
import { notifyAuthFailure } from "./notify";
import { rateLimitResumeAt, formatResumeAt, normalizeGeminiQuotaFailure } from "./rate-limit";
import { REPLY_ENGINES, engineLabel, normalizeReplyAi, clearEngineAuthError } from "./reply-ai";
import { formatFailureLog, redactFailureDetail } from "./failure-detail";
import { validImageMime } from "./images-fetch";


// ------------------------------------------------------- 小説の仲介用アクション
//
// 小説の生成は既存の仲介（Muse エージェント）が担う。優先度はチャット返信・
// レビュー・再生成より低く、それらの pending / processing がある間は
// getNovelWorkItems は空を返す。1回の取得で最古の1件だけを返す。
// engine が "antigravity" の item は分離Antigravity CLIの出力を、
// "claude" の item は分離Claude Codeの出力を、"codex" の item は
// 分離Codex CLIの出力を、"gemini" の item はGemini APIアダプタの
// 出力を、"copilot" の item は分離GitHub Copilot CLIの出力を使い、
// "muse" の item は仲介エージェント自身が材料に従って生成する。
// 表紙だけはエンジンによらず muse 固定で
// 画像生成ツールで行う。Web検索はリサーチ工程（事前リサーチと
// 構想後の不足情報リサーチ）だけに限定し、その item に
// web_search=true が付き、検索が可能なエンジン（Muse / Antigravity CLI / Claude /
// Codex CLI / Gemini）ではそのエンジン自身に検索を有効化する。
// 構想生成・章別シーン割り・構想の練り直しでは検索を有効化しない。
// GitHub Copilot は検索できないためリサーチは muse へ振り替えて渡す。

const workItemShape = z.object({
  work_id: z.number(),
  novel_id: z.number(),
  novel_title: z.string(),
  kind: z.string(),
  kind_label: z.string(),
  system_prompt: z.string(),
  user_prompt: z.string(),
  engine: z.string(),
  model: z.string(),
  // Web検索の有効化: true の item は生成するAIが必要に応じてWeb検索
  // できるよう、エンジンごとの検索有効化を仲介手順に従って行う。
  web_search: z.boolean(),
  // JSON形式の自動修正: true の item は新規生成ではなく、
  // 前回出力の形式だけを直す修正指示（プロンプトに材料と仕様が入っている）。
  json_fix: z.boolean(),
});

/** JSON形式の出力を要求する仕事種別（形式違反時に修正指示を自動で1回実行する）。 */
const JSON_WORK_KINDS = new Set(["continuity", "plan_critique", "style_design", "plan", "plan_chapter", "plan_review", "research", "polish_overall", "polish_style"]);

/** 仕事種別ごとの出力形式の仕様（生成プロンプトと共用。修正指示の材料）。 */
function jsonSpecForKind(kind: string): string {
  switch (kind) {
    case "continuity":
      return CONTINUITY_SYSTEM;
    case "plan_critique":
      return CRITIQUE_SPEC;
    case "style_design":
      return STYLE_DESIGN_SPEC;
    case "plan":
      return PLAN_JSON_SPEC;
    case "plan_chapter":
      return PLAN_CHAPTER_JSON_SPEC;
    case "plan_review":
      return PLAN_REVIEW_JSON_SPEC;
    case "research":
      return RESEARCH_JSON_SPEC;
    case "polish_overall":
      return POLISH_OVERALL_JSON_SPEC;
    case "polish_style":
      return POLISH_STYLE_JSON_SPEC;
    default:
      return "";
  }
}

/** 仕事の payload に保持したJSON形式の修正状態（未実行なら null）。 */
function jsonFixStateOf(work: NovelWorkRow): JsonFixState | null {
  return parseJsonFixState(parseJsonObjectSafe(work.payloadJson).json_fix);
}

/** 文章を「===見出し===」区切りで分割する（推敲の修正・シーン要約の取り出し用）。 */
function splitSections(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /^===\s*(意図|修正理由|本文|要約|シーン\d+|要約\d+)\s*===\s*$/gm;
  let m: RegExpExecArray | null;
  const marks: { name: string; start: number; bodyStart: number }[] = [];
  while ((m = re.exec(text)) !== null) {
    marks.push({ name: m[1]!.trim(), start: m.index, bodyStart: m.index + m[0].length });
  }
  for (let i = 0; i < marks.length; i++) {
    const cur = marks[i]!;
    const end = i + 1 < marks.length ? marks[i + 1]!.start : text.length;
    out.set(cur.name, text.slice(cur.bodyStart, end).trim());
  }
  if (!marks.length) out.set("", text.trim());
  return out;
}

/**
 * 構想生成・練り直しへ登録キャラ一覧を送らないため、AIが追加できるのは
 * 未登録の新規人物だけ。材料として送ったID（メインキャラと、練り直し
 * では現在の構想に既に居る人物）以外の character_id が返ってきたら、
 * 登録キャラへの紐付けを外して新規人物として保存する。
 */
async function unlinkUnsentCharacterIds(
  db: Db,
  novel: NovelRow,
  data: ReturnType<typeof parsePlanOutput>,
  previous: ReturnType<typeof parsePlanOutput> | null,
) {
  const mains = await novelMainCharacters(db, novel.id);
  const allowed = new Set<number>(mains.map((m) => m.characterId));
  for (const c of previous?.characters ?? []) {
    if (c.character_id != null) allowed.add(c.character_id);
  }
  for (const c of data.characters) {
    if (c.character_id != null && !allowed.has(c.character_id)) c.character_id = null;
  }
}

async function applyPlanResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  const data = parsePlanOutput(output);
  if (data.viewpoint.name !== novel.viewpointName || data.viewpoint.person !== novel.viewpointPerson) {
    throw new JsonFormatError("構想の視点キャラと人称を作品の指定に合わせてください");
  }
  await unlinkUnsentCharacterIds(db, novel, data, null);
  validateSceneCoverage(data, novel.lengthTier, true);
  const isLong = novel.lengthTier === "long";
  const covered = new Set(data.scenes.map((s) => s.chapter).filter((c): c is number => c != null));
  const plan = await savePlanVersion(db, novel, data, work, { allowTitleOverwrite: false });
  await db.update(schema.novelPlans).set({ rawResponse: output }).where(eq(schema.novelPlans.id, plan.id));
  await clearNovelFail(db, novel.id);
  if (isLong && data.chapters.length > 1 && covered.size < data.chapters.length) {
    // 長編: 残りの章のシーン割りを章ごとに生成する。
    const nextChapter = data.chapters.findIndex((_, i) => !covered.has(i + 1)) + 1;
    await enqueueNovelWork(db, novel.id, "plan_chapter", { chapter_no: nextChapter });
    return;
  }
  const fresh = await getNovelOrThrow(db, novel.id);
  await startResearchOrAdvance(db, fresh, { phase: "draft" });
}

async function applyPlanChapterResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  const payload = parseJsonObjectSafe(work.payloadJson);
  const chapterNo = typeof payload.chapter_no === "number" ? payload.chapter_no : 1;
  const scenes = parseSceneListOutput(output).map((s) => ({ ...s, chapter: chapterNo }));
  const plan = await getPlanById(db, novel.currentPlanId);
  if (!plan) throw new Error("章別シーン割りの対象の構想がありません");
  await appendPlanScenes(db, plan, scenes);
  await clearNovelFail(db, novel.id);
  const data = await planDataFromRow(db, await getPlanById(db, plan.id) as NonNullable<typeof plan>);
  const covered = new Set(data.scenes.map((s) => s.chapter).filter((c): c is number => c != null));
  if (covered.size < data.chapters.length) {
    const nextChapter = data.chapters.findIndex((_, i) => !covered.has(i + 1)) + 1;
    await enqueueNovelWork(db, novel.id, "plan_chapter", { chapter_no: nextChapter });
    return;
  }
  const fresh = await getNovelOrThrow(db, novel.id);
  await startResearchOrAdvance(db, fresh, { phase: "draft" });
}

async function applyCritique(db: Db, novel: NovelRow, output: string) {
  const { issues } = parseJsonObject(output);
  if (!Array.isArray(issues) || issues.some((issue) => typeof issue !== "string" || !issue.trim())) {
    throw new JsonFormatError("issues は指摘文の配列です");
  }
  const plan = await getPlanById(db, novel.currentPlanId);
  if (!plan) throw new Error("批評対象の構想がありません");
  const feedback = issues.length ? `AIによる構想批評\n${issues.join("\n")}` : "AIによる構想批評（指摘なし）";
  const [review] = await db.insert(schema.novelPlanReviews).values({
    novelId: novel.id, fromVersion: plan.version, feedback,
    toVersion: issues.length ? null : plan.version,
    intent: issues.length ? "" : "原案を維持",
  }).returning({ id: schema.novelPlanReviews.id });
  await clearNovelFail(db, novel.id);
  if (issues.length) {
    await enqueueNovelWork(db, novel.id, "plan_review", { automatic: true, feedback, review_id: review!.id });
  } else {
    await advanceAfterResearch(db, novel);
  }
}

async function applyStyleDesign(db: Db, novel: NovelRow, output: string) {
  const design = parseJsonObject(output);
  const fields = { genre: "ジャンル", aftertaste: "読後感", voice: "語り口", rhythm: "リズム", detail: "描写" };
  const lines = Object.entries(fields).map(([key, label]) => {
    const value = design[key];
    if (typeof value !== "string" || !value.trim()) throw new JsonFormatError(`文体設計の ${key} が必要です`);
    return `${label}：${value.trim()}`;
  });
  await updateNovel(db, novel.id, { styleDesign: lines.join("\n") });
  await clearNovelFail(db, novel.id);
  await kickWriting(db, await getNovelOrThrow(db, novel.id));
}

async function applyPlanReviewResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  const payload = parseJsonObjectSafe(work.payloadJson);
  const feedback = typeof payload.feedback === "string" ? payload.feedback : "";
  const reviewId = typeof payload.review_id === "number" ? payload.review_id : null;
  const sections = splitSections(output);
  const jsonPart = output.split("===修正の意図===")[0] ?? output;
  const data = parsePlanOutput(jsonPart);
  validateSceneCoverage(data, novel.lengthTier);
  const revision = parseJsonObject(jsonPart).revision_intent;
  const intent = typeof revision === "string" ? revision : sections.get("修正の意図");
  if (!intent?.trim()) throw new JsonFormatError("revision_intent に修正の意図が必要です");
  const oldPlan = await getPlanById(db, novel.currentPlanId);
  const oldData = oldPlan ? await planDataFromRow(db, oldPlan) : null;
  await unlinkUnsentCharacterIds(db, novel, data, oldData);
  if (payload.automatic === true && oldData) {
    if (data.viewpoint.name !== oldData.viewpoint.name || data.viewpoint.person !== oldData.viewpoint.person ||
        data.chapters.length !== oldData.chapters.length ||
        oldData.characters.some((c) => c.kind === "main" && !data.characters.some((n) =>
          n.kind === "main" && n.character_id === c.character_id && n.name === c.name))) {
      throw new JsonFormatError("自動修正では視点・章数・メインキャラを維持してください");
    }
  }
  const diffs = oldData ? diffPlans(oldData, data) : [];
  // タイトル: ユーザーが書き直したタイトルは上書きしない。ただしレビューで
  // 「タイトルを変えて」と明示的に指摘した場合は更新する。
  const allowTitle = payload.automatic !== true && feedback.includes("タイトル");
  const plan = await savePlanVersion(db, novel, data, work, { allowTitleOverwrite: allowTitle });
  await db.update(schema.novelPlans).set({ rawResponse: output }).where(eq(schema.novelPlans.id, plan.id));
  if (reviewId != null) {
    await db
      .update(schema.novelPlanReviews)
      .set({ toVersion: plan.version, intent, diffJson: JSON.stringify(diffs) })
      .where(eq(schema.novelPlanReviews.id, reviewId));
  }
  await clearNovelFail(db, novel.id);
  const fresh = await getNovelOrThrow(db, novel.id);
  if (data.missing_info.length) {
    await startResearchOrAdvance(db, fresh, { phase: "initial" });
    return;
  }
  await advanceAfterResearch(db, fresh);
}

async function applyResearchResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  let items: MemoItem[] | null = null;
  let note = "";
  // JSON形式違反は JsonFormatError として投げ、completeNovelWork が修正指示を
  // 1回自動実行する。修正後も違反だった場合だけ、従来通り「解釈できなかった」
  // として不足のまま先へ進める（items=null の finishResearch）。
  const fixAlreadyTried = jsonFixStateOf(work) != null;
  try {
    const o = parseJsonObject(output);
    if (!Array.isArray(o.items) || typeof o.note !== "string") {
      throw new JsonFormatError("必須項目が欠けているか、型が違います: items（配列）、note（文字列）");
    }
    const list = o.items;
    items = list
      .map((v) => {
        const it = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
        const rawBody = typeof it.body === "string" ? it.body : "";
        const rawSource = typeof it.source === "string" ? it.source : "";
        // 本文と出典は分けて記録する。本文へ出典が混ざって返ってきた場合は
        // 切り離して出典欄へ寄せる（出典は AI へのインプットに含めない）。
        const split = splitSourceFromBody(rawBody);
        const source = [rawSource, split.source].filter(Boolean).filter((s, idx, arr) => arr.indexOf(s) === idx).join("／");
        return {
          id: newMemoItemId(),
          heading: typeof it.heading === "string" ? it.heading : "",
          body: split.body,
          source,
          origin: "research" as const,
        };
      })
      .filter((i) => i.heading);
    // 調べ切れなかった点（note）は作品メモの項目にしない。
    // finishResearch 経由で、その回のメモ版の履歴要約にだけ残す。
    note = o.note;
  } catch (e) {
    if (e instanceof JsonFormatError && !fixAlreadyTried) throw e;
    items = null;
  }
  const promptText = await novelWorkPromptText(db, work.id);
  await finishResearch(
    db,
    novel,
    work,
    items,
    promptText,
    output,
    items ? "" : "リサーチ結果を解釈できませんでした",
    note,
  );
}

async function applyMaterialResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  const payload = parseJsonObjectSafe(work.payloadJson);
  const memoVersion = typeof payload.memo_version === "number" ? payload.memo_version : 0;
  const text = output.trim().slice(0, 2000);
  if (!text) throw new Error("執筆用資料が空です");
  await updateNovel(db, novel.id, { materialText: text, materialMemoVersion: memoVersion });
  if (novel.failStage === "material") await clearNovelFail(db, novel.id);
  const fresh = await getNovelOrThrow(db, novel.id);
  if (fresh.status === "writing") await kickWriting(db, fresh);
}

/**
 * シーン生成の出力をシーンごとの本文・要約へ分割する。
 * 形式は ===シーンN=== 本文 ===要約N=== 要約 を対象シーンの順に並べたもの。
 * マーカーの欠落・順序やシーン数の不一致・空の本文や要約・マーカー前の
 * 前置きがある出力は例外にし、部分保存せず生成失敗として再試行させる。
 * 対象が1シーンだけの旧形式（本文＋===要約===＋要約）も受け付ける
 * （変更前に材料を渡した仕事の書き戻し用）。
 */
function parseSceneBatchOutput(
  output: string,
  sceneNos: number[],
): { sceneNo: number; body: string; summary: string }[] {
  const re = /^===(シーン|要約)(\d+)===\s*$/gm;
  const marks: { kind: string; no: number; start: number; bodyStart: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(output)) !== null) {
    marks.push({ kind: m[1]!, no: Number(m[2]), start: m.index, bodyStart: m.index + m[0].length });
  }
  if (!marks.length) {
    if (sceneNos.length === 1) {
      const sections = splitSections(output);
      const body = (sections.get("") ?? output.split("===要約===")[0] ?? output).trim();
      const summary = sections.get("要約") ?? "";
      if (body && summary) return [{ sceneNo: sceneNos[0]!, body, summary }];
    }
    throw new Error("シーン生成の出力形式が一致しません（区切りマーカーがありません）");
  }
  if (output.slice(0, marks[0]!.start).trim()) {
    throw new Error("シーン生成の出力形式が一致しません（マーカーの前に本文があります）");
  }
  const expected: { kind: string; no: number }[] = [];
  for (const no of sceneNos) {
    expected.push({ kind: "シーン", no }, { kind: "要約", no });
  }
  if (
    marks.length !== expected.length ||
    marks.some((mark, i) => mark.kind !== expected[i]!.kind || mark.no !== expected[i]!.no)
  ) {
    throw new Error(
      `シーン生成の出力形式が一致しません（対象はシーン${sceneNos.join("、")}、区切りマーカーは${marks.map((x) => `${x.kind}${x.no}`).join("、")}）`,
    );
  }
  const parts = marks.map((mark, i) => {
    const end = i + 1 < marks.length ? marks[i + 1]!.start : output.length;
    return output.slice(mark.bodyStart, end).trim();
  });
  const out: { sceneNo: number; body: string; summary: string }[] = [];
  for (let i = 0; i < sceneNos.length; i++) {
    const body = parts[i * 2]!;
    const summary = parts[i * 2 + 1]!;
    if (!body) throw new Error(`シーン${sceneNos[i]}の本文が空です`);
    if (!summary) throw new Error(`シーン${sceneNos[i]}の要約が空です`);
    out.push({ sceneNo: sceneNos[i]!, body, summary });
  }
  return out;
}

async function applySceneResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  // まとまり全体を1件の仕事として扱う: 出力を
  // 全て検証してからシーンごとに保存する。分割できない出力は例外になり、
  // どのシーンも保存されないまま生成失敗として再試行される。
  const payload = parseJsonObjectSafe(work.payloadJson);
  const batchIds = Array.isArray(payload.scene_ids)
    ? payload.scene_ids.filter((x): x is number => typeof x === "number")
    : [];
  const sceneIds = batchIds.length
    ? batchIds
    : [typeof payload.scene_id === "number" ? payload.scene_id : 0];
  const rows = [];
  for (const id of sceneIds) {
    const found = await db.select().from(schema.novelScenes).where(eq(schema.novelScenes.id, id));
    if (!found[0]) throw new Error("対象のシーンがありません");
    rows.push(found[0]);
  }
  const parsed = parseSceneBatchOutput(
    output,
    rows.map((r) => r.sceneNo),
  );
  const latestMemo = await getLatestMemo(db, novel.id);
  const promptText = await novelWorkPromptText(db, work.id);
  const generatedAt = new Date();
  for (let i = 0; i < rows.length; i++) {
    await db
      .update(schema.novelScenes)
      .set({
        body: parsed[i]!.body,
        continuityJson: "",
        summary: parsed[i]!.summary,
        status: "done",
        memoVersion: latestMemo?.version ?? 0,
        stylePreset: novel.stylePreset,
        promptText,
        rawResponse: output,
        attempts: 0,
        generatedAt,
      })
      .where(eq(schema.novelScenes.id, rows[i]!.id));
  }
  if (["scene", "summary", "material"].includes(novel.failStage)) await clearNovelFail(db, novel.id);
  const fresh = await getNovelOrThrow(db, novel.id);
  if (fresh.status === "paused" || fresh.status === "done") return;
  await kickWriting(db, fresh);
}

async function applyContinuity(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  const ids = parseJsonObjectSafe(work.payloadJson).scene_ids;
  const scenes = await novelScenes(db, novel.id);
  const targets = scenes.filter(s => Array.isArray(ids) && ids.includes(s.id) && s.status === "done");
  if (!targets.length || !Array.isArray(ids) || ids.length !== targets.length) throw new Error("検査対象が変わりました");
  const plan = await getPlanById(db, novel.confirmedPlanId ?? novel.currentPlanId);
  const viewpointName = plan?.viewpointName ?? novel.viewpointName;
  const context = inspectionContext(scenes, targets, viewpointName);
  const parsed = parseJsonObject(output);
  assertStatusOk(parsed);
  const results = validateContinuity(parsed, targets, context.prior, context.people);
  for (const [i, result] of results.entries()) {
    const scene = targets[i]!;
    if (scene.chapterId != null && (result.corrected_summary || !scene.summary)) {
      await db.update(schema.novelChapters).set({ summary: "" }).where(eq(schema.novelChapters.id, scene.chapterId));
    }
    await db.update(schema.novelScenes).set({
      continuityJson: JSON.stringify(result), summary: result.corrected_summary || scene.summary,
    }).where(eq(schema.novelScenes.id, scene.id));
  }
  if (novel.failStage === "continuity") await clearNovelFail(db, novel.id);
  const fresh = await getNovelOrThrow(db, novel.id);
  if (scenes.some(s => s.status === "done" && !s.continuityJson && !targets.includes(s))) await kickWriting(db, fresh);
  else await afterSceneProgress(db, fresh);
}
async function applySummaryResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  const payload = parseJsonObjectSafe(work.payloadJson);
  const text = output.trim();
  if (!text) throw new Error("要約が空です");
  if (typeof payload.chapter_id === "number") {
    await db
      .update(schema.novelChapters)
      .set({ summary: text })
      .where(eq(schema.novelChapters.id, payload.chapter_id));
    if (novel.failStage === "summary") await clearNovelFail(db, novel.id);
    const fresh = await getNovelOrThrow(db, novel.id);
    if (fresh.status === "writing" || fresh.status === "polishing") await kickWriting(db, fresh);
    return;
  }
  const sceneId = typeof payload.scene_id === "number" ? payload.scene_id : 0;
  await db.update(schema.novelScenes).set({ summary: text }).where(eq(schema.novelScenes.id, sceneId));
  if (novel.failStage === "summary" || novel.failStage === "scene") await clearNovelFail(db, novel.id);
  const fresh = await getNovelOrThrow(db, novel.id);
  if (fresh.status === "paused" || fresh.status === "done") return;
  await afterSceneProgress(db, fresh);
}

/** JSON出力の status を確認する。input_incomplete は入力不備として
 * 投げ、推敲記録へ取り込まない。status 無しは旧形式として ok 扱い。 */
function assertStatusOk(o: Record<string, unknown>) {
  if (o.status === "input_incomplete") {
    throw new InputIncompleteError("入力不備（status: input_incomplete）が報告されました");
  }
  if (o.status !== undefined && o.status !== "ok") {
    throw new JsonFormatError('status は "ok" または "input_incomplete" です');
  }
}

function readPolishProblems(o: Record<string, unknown>, work: NovelWorkRow) {
  assertStatusOk(o);
  const { scene_nos } = parseJsonObjectSafe(work.payloadJson);
  if (!Array.isArray(o.problems)) throw new JsonFormatError("problems 配列が必要です");
  const problems: { scene_no: number; issue: string }[] = [];
  let claims = 0;
  for (const item of o.problems) {
    const p = item as Record<string, unknown> | null;
    // 入力切り詰めの申告が問題点に混入していたら取り込まない。
    // 全て申告だった場合は未点検として入力不備にする（点検済みにしない）。
    if (p && typeof p.issue === "string" && isInputIncompleteText(p.issue)) {
      claims += 1;
      continue;
    }
    if (!p || typeof p.scene_no !== "number" || !Number.isInteger(p.scene_no) || p.scene_no < 1 ||
        (Array.isArray(scene_nos) && !scene_nos.includes(p.scene_no)) ||
        typeof p.issue !== "string" || !p.issue.trim()) {
      throw new JsonFormatError("対象シーン番号と具体的な問題点が必要です");
    }
    const quote = typeof p.quote === "string" ? p.quote.trim() : "";
    if (work.kind === "polish_style" && !quote) throw new JsonFormatError("quote に本文の引用が必要です");
    problems.push({ scene_no: p.scene_no, issue: quote ? `「${quote}」 ${p.issue}` : p.issue });
  }
  if (claims > 0 && !problems.length) {
    throw new InputIncompleteError("入力切り詰めの申告のみが返り、本文を点検できませんでした");
  }
  return problems;
}

// 旧版で投入済みの仕事には範囲がないため、更新後に全文検査を先頭から行う。
function checkedUntil(payload: Record<string, unknown>) {
  const nums = payload.scene_nos;
  return Array.isArray(nums) ? Math.max(0, ...nums.filter((n): n is number => typeof n === "number")) : 0;
}

async function applyPolishOverallResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  const payload = parseJsonObjectSafe(work.payloadJson);
  const chapterNo = typeof payload.chapter_no === "number" ? payload.chapter_no : 0;
  const o = parseJsonObject(output);
  assertStatusOk(o);
  if (!Array.isArray(o.problems) || !Array.isArray(o.research_topics)) {
    throw new JsonFormatError("必須項目が欠けているか、型が違います: problems（配列）、research_topics（配列）");
  }
  const problems = readPolishProblems(o, work);
  const researchTopics = o.research_topics.filter(
    (x): x is string => typeof x === "string" && !isInputIncompleteText(x),
  );
  const instruction = polishDataOf(novel).user_instruction;
  const isRecheck = payload.recheck === true;
  await db.insert(schema.novelPolishRecords).values({
    novelId: novel.id,
    stage: "overall",
    chapterNo: chapterNo > 0 ? chapterNo : null,
    intent: `${chapterNo ? `第${chapterNo}章の全体チェック` : "全体チェック"}${isRecheck ? "（再点検）" : ""}`,
    detail:
      [
        instruction ? `利用者の指示: ${instruction}` : "",
        problems.map((p) => `シーン${p.scene_no}: ${p.issue}`).join("\n") || "問題点なし",
      ]
        .filter(Boolean)
        .join("\n"),
    promptText: await novelWorkPromptText(db, work.id),
    rawResponse: output,
  });
  const data = polishDataOf(novel);
  const merged = [...data.problems];
  for (const p of problems) {
    if (!merged.some((x) => x.scene_no === p.scene_no && x.issue === p.issue)) merged.push(p);
  }
  const checkedNos = Array.isArray(payload.scene_nos)
    ? payload.scene_nos.filter((n): n is number => typeof n === "number")
    : [];
  const nextResearchTopics = [...new Set([...data.research_topics, ...researchTopics])];
  const addedNewResearchTopics = isRecheck && nextResearchTopics.length > data.research_topics.length;
  await updateNovel(db, novel.id, {
    polishData: JSON.stringify({
      ...data,
      problems: merged,
      // 再点検バッチで進捗を巻き戻さない。
      overall_until: Math.max(data.overall_until, checkedUntil(payload)),
      recheck_overall_scene_nos: isRecheck
        ? data.recheck_overall_scene_nos.filter((no) => !checkedNos.includes(no))
        : data.recheck_overall_scene_nos,
      research_topics: nextResearchTopics,
      research_done: addedNewResearchTopics ? false : data.research_done,
    }),
  });
  if (novel.failStage === "polish_overall") await clearNovelFail(db, novel.id);
  const fresh = await getNovelOrThrow(db, novel.id);
  await kickWriting(db, fresh);
}

async function applyPolishStyleResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  const o = parseJsonObject(output);
  assertStatusOk(o);
  const payload = parseJsonObjectSafe(work.payloadJson);
  const chapterNo = typeof payload.chapter_no === "number" ? payload.chapter_no : null;
  const data = polishDataOf(novel);
  const problems = [...data.problems];
  const found = !payload.scene_nos && Array.isArray(o.deviating) ? [] : readPolishProblems(o, work);
  for (const item of found) {
    if (!problems.some((p) => p.scene_no === item.scene_no && p.issue === item.issue)) problems.push(item);
  }
  await db.insert(schema.novelPolishRecords).values({
    novelId: novel.id,
    stage: "style",
    chapterNo,
    intent: chapterNo ? `第${chapterNo}章の文体チェック` : "文体チェック",
    detail: found.map((p) => `シーン${p.scene_no}: ${p.issue}`).join("\n") || "文体のずれなし",
    promptText: await novelWorkPromptText(db, work.id),
    rawResponse: output,
  });
  await updateNovel(db, novel.id, {
    polishData: JSON.stringify({ ...data, problems, style_until: Math.max(data.style_until, checkedUntil(payload)) }),
  });
  if (novel.failStage === "polish_style") await clearNovelFail(db, novel.id);
  const fresh = await getNovelOrThrow(db, novel.id);
  await kickWriting(db, fresh);
}

async function applyPolishFixResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  const payload = parseJsonObjectSafe(work.payloadJson);
  const sceneId = typeof payload.scene_id === "number" ? payload.scene_id : 0;
  const rows = await db.select().from(schema.novelScenes).where(eq(schema.novelScenes.id, sceneId));
  const scene = rows[0];
  if (!scene) throw new Error("推敲対象のシーンがありません");
  if (output.trim() === "===入力不備===") {
    throw new InputIncompleteError("入力不備（===入力不備===）が報告されました");
  }
  const promptText = await novelWorkPromptText(db, work.id);
  const data = polishDataOf(novel);
  const remaining = data.fix_queue.filter((id) => id !== sceneId);
  // 履歴で対象の章が分かるよう、修正したシーンの属する章番号を記録する。
  let sceneChapterNo: number | null = null;
  if (scene.chapterId != null) {
    const chapters = await db
      .select()
      .from(schema.novelChapters)
      .where(eq(schema.novelChapters.novelId, novel.id));
    sceneChapterNo = chapters.find((c) => c.id === scene.chapterId)?.chapterNo ?? null;
  }
  if (output.trim() === "===修正なし===" || (/^===修正なし===\s*$/m.test(output) && !/^===本文===\s*$/m.test(output))) {
    await db.insert(schema.novelPolishRecords).values({
      novelId: novel.id,
      stage: "fix",
      sceneId,
      chapterNo: sceneChapterNo,
      intent: "修正なし（問題なしと判断）",
      detail: "",
      beforeBody: scene.body,
      promptText,
      rawResponse: output,
    });
  } else {
    const sections = splitSections(output);
    const intent = sections.get("意図") ?? "";
    const reason = sections.get("修正理由") ?? "";
    // 保存する本文からは段落頭の字下げ（全角スペース）を機械的に除去する。
    // 推敲履歴の rawResponse には元の出力がそのまま残る。
    const body = stripParagraphIndents(sections.get("本文") ?? "");
    const summary = sections.get("要約")?.trim() || scene.summary;
    if (!body) throw new Error("推敲の修正本文が空です");
    await db.insert(schema.novelPolishRecords).values({
      novelId: novel.id,
      stage: "fix",
      sceneId,
      chapterNo: sceneChapterNo,
      intent,
      detail: reason,
      beforeBody: scene.body,
      promptText,
      rawResponse: output,
    });
    if (scene.chapterId != null) {
      await db.update(schema.novelChapters).set({ summary: "" }).where(eq(schema.novelChapters.id, scene.chapterId));
    }
    if (body !== scene.body || summary !== scene.summary) {
      data.changed_from = Math.min(data.changed_from || scene.sceneNo, scene.sceneNo);
      await db.update(schema.novelScenes).set({ continuityJson: "" }).where(and(
        eq(schema.novelScenes.novelId, novel.id), gte(schema.novelScenes.sceneNo, scene.sceneNo)));
    }
    await db
      .update(schema.novelScenes)
      .set({ body, summary })
      .where(eq(schema.novelScenes.id, sceneId));
  }
  await updateNovel(db, novel.id, { polishData: JSON.stringify({ ...data, fix_queue: remaining }) });
  if (novel.failStage === "polish_fix") await clearNovelFail(db, novel.id);
  const fresh = await getNovelOrThrow(db, novel.id);
  await kickWriting(db, fresh);
}

async function applyBlurbResult(db: Db, novel: NovelRow, _work: NovelWorkRow, output: string) {
  const text = output.trim().slice(0, 2000);
  if (!text) throw new Error("紹介文が空です");
  await updateNovel(db, novel.id, { blurb: text });
  if (novel.failStage === "blurb") await clearNovelFail(db, novel.id);
}

async function applyWorkResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  // 入力不備の申告（status: input_incomplete / 切り詰め申告文）は
  // 形式違反として扱わず、記録へ取り込まずに入力不備として投げる。
  const incomplete = detectInputIncompleteOutput(output);
  if (incomplete) throw new InputIncompleteError(incomplete);
  // 欠損した文字を黙って消さず、JSON は修正へ、本文は既存の再試行へ回す。
  const garbled = output.match(/[\uFFFD\uD800-\uDFFF]/gu)?.length ?? 0;
  const escaped = output.match(/\\ufffd/giu)?.length ?? 0;
  const garbledCount = garbled + escaped;
  if (garbledCount > 0) {
    if (JSON_WORK_KINDS.has(work.kind)) {
      throw new JsonFormatError(
        `生成結果に文字化け（\uFFFD）が${garbledCount}箇所あります。内容は変えず、文字化けした箇所だけを文脈から復元して直してください。復元できない箇所はその文字を取り除いてください。`,
      );
    } else {
      throw new Error(`生成結果に文字化けが${garbledCount}箇所あります。再生成します`);
    }
  }
  switch (work.kind) {
    case "continuity":
      return applyContinuity(db, novel, work, output);
    case "plan_critique":
      return applyCritique(db, novel, output);
    case "style_design":
      return applyStyleDesign(db, novel, output);
    case "plan":
      return applyPlanResult(db, novel, work, output);
    case "plan_chapter":
      return applyPlanChapterResult(db, novel, work, output);
    case "plan_review":
      return applyPlanReviewResult(db, novel, work, output);
    case "research":
      return applyResearchResult(db, novel, work, output);
    case "material":
      return applyMaterialResult(db, novel, work, output);
    case "scene":
      return applySceneResult(db, novel, work, output);
    case "summary":
      return applySummaryResult(db, novel, work, output);
    case "polish_overall":
      return applyPolishOverallResult(db, novel, work, output);
    case "polish_style":
      return applyPolishStyleResult(db, novel, work, output);
    case "polish_fix":
      return applyPolishFixResult(db, novel, work, output);
    case "blurb":
      return applyBlurbResult(db, novel, work, output);
    case "cover":
      // 表紙はテキストでは書き戻せない（completeNovelCover 専用）。
      throw new Error("表紙画像は completeNovelCover で書き戻してください");
  }
}

// 自動再試行でも work_id は同じ。開始時刻（ミリ秒）を試行IDとして照合し、
// 遅れて届いた結果や監視処理と競合しても最初の1件だけが状態を進める。
async function finishAttempt(db: Db, work: NovelWorkRow, status: "done" | "failed" | "rate_wait" | "auth_wait",
  failReason = "", failDetail = "", failEngine = "") {
  if (!work.startedAt) return false;
  const table = schema.novelWorkItems;
  const rows = await db.update(table)
    .set({ status, failReason, failDetail, failEngine, finishedAt: new Date() })
    .where(and(eq(table.id, work.id), eq(table.status, "processing"), eq(table.startedAt, work.startedAt)))
    .returning({ id: table.id });
  return rows.length > 0;
}

export const novelMediatorActions = {
  getNovelWorkItems: defineAction({
    description:
      "小説の仲介用: 未処理の小説生成の仕事を最古の1件だけ返します（チャット返信・レビュー・再生成より低優先度で、それらの待ちがある間は空を返します）。item の engine が claude の場合は分離Claude Codeの出力を、copilot の場合は分離GitHub Copilot CLIの出力（システムプロンプトとユーザープロンプトを区切り付きで連結して標準入力へ渡し、model を --model に渡す）を、codex の場合は分離Codex CLIの出力（システムプロンプトを model_instructions_file で分離して渡し、model を -m に渡す。auto の時は -m を付けない）を、gemini の場合はGemini APIアダプタの出力（システムプロンプトを systemInstruction で分離して渡し、model を --model に渡す。auto も --model auto と明示してよい）を、antigravity の場合はAntigravity CLIアダプタの出力（システムプロンプトとユーザープロンプトを区切り付きで連結して渡し、model を --model に渡す。auto も --model auto と明示してよい）を、muse の場合は仲介エージェント自身が材料に従って生成した結果を、completeNovelWork へ渡してください。分離生成は output_file_base64（$file）と output_bytes、Muse自身の生成は output を使います。書き戻しには beginNovelWork が返した attempt_id が必須です。web_search=true の item（リサーチ工程＝事前リサーチ・構想後の不足情報リサーチで、検索が可能なエンジンの場合。構想生成・章別シーン割り・構想の練り直しでは検索を有効化しません）は、生成するAIが必要に応じてWeb検索できるよう、エンジンごとの検索有効化（Claude Code は WebSearch / WebFetch だけを許可、Codex CLI は web_search=\"live\"、Gemini と Antigravity CLI は --web-search、Muse は仲介自身が検索してよい）を仲介手順に従って行ってください。web_search=false の item では検索を有効化せず、Codex CLI では web_search=\"disabled\" を明示し、Gemini と Antigravity CLI では --web-search を付けないでください（GitHub Copilot は検索ツールが無いため常に検索なしで、リサーチの item はその場合 engine=muse へ振り替えて渡されます）。kind が research の item は、Web検索で調べた結果を指定形式のJSONで渡します（kind_label が「事前リサーチ」のものは構想前の事前リサーチ）。kind が cover の item は、仲介エージェント自身が画像生成ツールで表紙イラスト（縦横比2:3、タイトル等の文字なし）を生成し、completeNovelCover へ画像ファイルを渡します（cover も常に engine=muse で渡されます）。json_fix=true の item は、前回の生成結果がJSON形式違反だったため自動で入った修正指示です。新規生成や再検索はせず、プロンプトの材料（違反した出力）の形式だけを直した結果を completeNovelWork へ渡してください（research の json_fix でもWeb検索は不要です）。プロンプトはサーバ側で150KB以下に収まるよう優先度の低い文脈から自動トリミング済みで、収まらない仕事は生成AIへ渡さず入力サイズ超過（input_too_large）として要対応で止まります。",
    request: z.object({}),
    response: z.object({ items: z.array(workItemShape) }),
    async handler(ctx) {
      const db = getDb(ctx);
      // 制限待ち（rate_wait）の再開判定: 再開予定時刻を過ぎた小説の仕事を
      // pending へ戻してから取り出す（signalAll の見張りと同じ処理を、
      // 仲介の仕事取得でも行う）。
      await releaseDueRateHeldNovelWork(db);
      // 低優先度: 返信・レビュー・再生成の待ちがある間は小説を取り出さない。
      // 音声仕事（voice_jobs）はこの判定から必ず除外する（除外しないと自動音声が常に pending の環境で小説が
      // 永久に止まる。自動音声は仲介手順で再生成の後・小説の前に処理
      // されるため、優先順位は手順側で保たれる）。
      const busyReplies = await db
        .select({ id: schema.replyRequests.id })
        .from(schema.replyRequests)
        .where(inArray(schema.replyRequests.status, ["pending", "processing"]))
        .limit(1);
      const busyCreates = await db
        .select({ id: schema.characterCreateDrafts.id })
        .from(schema.characterCreateDrafts)
        .where(inArray(schema.characterCreateDrafts.status, ["pending", "processing"]))
        .limit(1);
      const busyReviews = await db
        .select({ id: schema.reviews.id })
        .from(schema.reviews)
        .where(inArray(schema.reviews.status, ["pending", "processing"]))
        .limit(1);
      const busyRegens = await db
        .select({ id: schema.regenerations.id })
        .from(schema.regenerations)
        .where(inArray(schema.regenerations.status, ["pending", "processing"]))
        .limit(1);
      if (busyReplies.length || busyCreates.length || busyReviews.length || busyRegens.length) return { items: [] };
      // 一時停止中・完成済み作品に pending が溜まっても後続の有効な作品が
      // 飢餓にならないよう、全件から順に有効な1件を探す。
      const pendings = await db
        .select()
        .from(schema.novelWorkItems)
        .where(eq(schema.novelWorkItems.status, "pending"))
        .orderBy(asc(schema.novelWorkItems.id));
      for (const work of pendings) {
        const novel = await getPlanNovel(db, work.novelId);
        if (!novel) continue;
        // 表紙の生成（cover）は作品の状態によらず取り出す（一時停止中・
        // 完成済みでも表紙は設定できるため）。
        if (novel.status === "paused" && work.kind !== "cover") continue;
        // 完成済みの作品は通常の仕事を取り出さないが、紹介文の生成
        // （blurb）と表紙の生成（cover）は完成後にも処理する仕事なので取り出す。
        if (novel.status === "done" && work.kind !== "blurb" && work.kind !== "cover") continue;
        // JSON形式の自動修正: payload に修正状態がある仕事は、
        // 新規生成ではなく前回出力の形式だけを直す修正指示として渡す。使うAIは
        // 元の仕事と同じ判定（resolveWorkAi）。修正指示のプロンプトも全体ログへ
        // 記録する（取得のたびに重複しないよう、見出しの有無で判定する）。
        const fixState = jsonFixStateOf(work);
        const prompt = fixState
          ? { ...buildJsonFixPrompt({ spec: jsonSpecForKind(work.kind), output: fixState.output, error: fixState.error }), ...(await resolveWorkAi(db, novel, work)) }
          : await buildWorkPrompt(db, novel, work);
        // 入力サイズ上限ガード: トリミング後も上限を超える場合は
        // CLIを呼ばず、入力サイズ超過として要対応で止める。必須の
        // 本文を黙って切って生成・点検したことにはしない。
        const promptBytes = utf8Bytes(prompt.system) + utf8Bytes(prompt.user);
        if (promptBytes > PROMPT_BYTE_LIMIT) {
          const detail = `入力サイズ超過: プロンプトが${promptBytes}バイトで上限${PROMPT_BYTE_LIMIT}バイトを超えるため、生成を実行しませんでした`;
          if (work.kind === "research") {
            await db
              .update(schema.novelWorkItems)
              .set({ status: "failed", failReason: "input_too_large", failDetail: detail, finishedAt: new Date() })
              .where(eq(schema.novelWorkItems.id, work.id));
            await appendNovelWorkLog(
              db,
              work,
              "失敗",
              formatFailureLog({
                reason: "input_too_large",
                detail,
                context: novelFailureContext(work),
                note: "入力サイズ上限を超えたため、リサーチを省略して先へ進みます。",
              }),
            );
            await finishResearch(db, novel, work, null, "", "", detail);
            invalidateScopedQueries(ctx, [["home"], ["novels"], ["novel"], ["novel-header"], ["novel-detail"], ["novel-plan"], ["queue"]]);
            continue;
          }
          await db
            .update(schema.novelWorkItems)
            .set({ status: "failed", failReason: "input_too_large", failDetail: detail, finishedAt: new Date() })
            .where(eq(schema.novelWorkItems.id, work.id));
          await appendNovelWorkLog(
            db,
            work,
            "失敗",
            formatFailureLog({
              reason: "input_too_large",
              detail,
              context: novelFailureContext(work),
              note: "入力サイズ上限を超えたため、生成AIを呼ばずに止めました。",
            }),
          );
          await setNovelFail(db, novel.id, work.kind, WORK_KIND_LABELS[work.kind] ?? work.kind, "input_too_large", detail, true);
          invalidateScopedQueries(ctx, [["home"], ["novels"], ["novel"], ["novel-header"], ["novel-detail"], ["novel-plan"], ["queue"]]);
          continue;
        }
        const ai = normalizeReplyAi(prompt.engine, prompt.model);
        await ensureNovelWorkLog(db, novel, work, ai, prompt.system, prompt.user);
        await recordRequest(db, work, { engine: prompt.engine, model: prompt.model, system: prompt.system, user: prompt.user, web_search: !fixState && prompt.webSearch, json_fix: !!fixState });
        if (fixState) {
          const logBody = await novelWorkPromptText(db, work.id);
          if (!logBody.includes("--- JSON形式の修正指示（プロンプト） ---")) {
            await appendNovelWorkLog(
              db,
              work,
              "JSON形式の修正指示（プロンプト）",
              `--- システムプロンプト ---\n${prompt.system}\n\n--- ユーザープロンプト ---\n${prompt.user}`,
            );
          }
        }
        return {
          items: [
            {
              work_id: work.id,
              novel_id: novel.id,
              novel_title: novel.title,
              kind: work.kind,
              kind_label:
                work.kind === "research" && parseJsonObjectSafe(work.payloadJson).phase === "pre_plan"
                  ? WORK_KIND_LABELS.pre_research ?? "事前リサーチ"
                  : WORK_KIND_LABELS[work.kind] ?? work.kind,
              system_prompt: prompt.system,
              user_prompt: prompt.user,
              engine: prompt.engine,
              model: prompt.model,
              // JSON形式の修正指示では再検索しない。
              web_search: fixState == null && prompt.webSearch,
              json_fix: fixState != null,
            },
          ],
        };
      }
      return { items: [] };
    },
  }),

  beginNovelWork: defineAction({
    description: "小説の仲介用: 仕事を pending から processing へ原子的に遷移させます。二重生成の防止のため、最初に遷移できた仲介だけが ok=true を受け取ります。返された attempt_id はこの試行の全ての書き戻しに必須です。",
    request: z.object({ work_id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), attempt_id: z.number().nullable() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const startedAt = new Date();
      const res = await db
        .update(schema.novelWorkItems)
        .set({ status: "processing", startedAt, failReason: "", failDetail: "", failEngine: "" })
        .where(and(eq(schema.novelWorkItems.id, args.work_id), eq(schema.novelWorkItems.status, "pending")))
        .returning({ id: schema.novelWorkItems.id });
      return { ok: res.length > 0, attempt_id: res.length ? startedAt.getTime() : null };
    },
  }),

  completeNovelWork: defineAction({
    description:
      "小説の仲介用: 生成結果を書き戻します。分離生成（Claude / Copilot / Codex / Gemini / Antigravity）の結果は、output_bytes に生成時のバイト数を、output_file_base64 に生成出力ファイル（output.txt）を指定して渡してください（ファイルの実バイト列が届きます）。retry_transfer=true なら生成は行わず同じファイルを再送してください。仲介自身が書いた結果（muse）は output に平文で渡します。processing の時だけ受理します。結果の解釈（構想JSONの検証・シーン保存・推敲の記録など）はサーバ側で行います。JSON形式の出力を要求する工程（構想・章別シーン割り・構想の練り直し・リサーチ・推敲の全体／文体チェック）で結果が形式違反（解釈できない・必須項目の欠落など）だった場合は、失敗として確定せず、その出力を材料に形式だけを直す修正指示（json_fix=true の item）を自動で1回だけ追加実行します。修正後も形式違反だった場合や、それ以外の生成失敗の場合は、停止せずに最大5回まで自動で再生成します（再生成のたびに、形式違反への修正指示も改めて1回入ります。間隔指定のシーン生成は従来通り次回予定での再試行です）。上限まで再生成しても失敗したら要対応として止まります。ただし入力不備の申告（status: input_incomplete、切り詰め・本文欠落の申告文）は形式違反として扱わず推敲記録へ取り込まず、同じ申告が2回連続したら再生成・修正指示を行わず入力サイズ超過（input_too_large）として要対応で止まります。",
    request: z.object({
      work_id: z.number().int().positive(),
      attempt_id: z.number().int().positive(),
      output: z.string().max(1600100).optional(),
      output_bytes: z.number().int().positive().optional(),
      output_file_base64: z.string().max(1700000).optional(),
    }),
    response: z.object({ ok: z.boolean(), retry_transfer: z.boolean().optional(), detail: z.string().optional() }),
    // 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.novelWorkItems).where(eq(schema.novelWorkItems.id, args.work_id));
      const work = rows[0];
      if (!work || work.startedAt?.getTime() !== args.attempt_id || work.status !== "processing") return { ok: false };
      const novel = await getPlanNovel(db, work.novelId);
      if (!novel) return { ok: false };
      if (work.kind === "cover") return { ok: false };
      let output: string;
      try {
        if (args.output_file_base64 != null || args.output_bytes != null) {
          if (args.output != null || !args.output_file_base64 || !args.output_bytes) {
            throw new Error("ファイルと生成時のバイト数を指定してください");
          }
          output = decodeNovelFileOutput(args.output_file_base64, args.output_bytes);
        } else {
          if (!args.output?.trim()) throw new Error("生成結果がありません");
          output = decodeNovelOutput(args.output);
        }
      } catch (e) {
        // 生成履歴・試行回数は消費しない。仲介は同じ試行の出力を再送できる。
        const detail = e instanceof Error ? e.message : String(e);
        // 仲介が再送中に途切れた場合も、監視が高コストな生成からやり直さないようにする。
        const table = schema.novelWorkItems;
        const waiting = await db.update(table)
          .set({ failReason: "transfer_error", failDetail: detail })
          .where(and(eq(table.id, work.id), eq(table.status, "processing"), eq(table.startedAt, work.startedAt)))
          .returning({ id: table.id });
        if (!waiting.length) return { ok: false };
        return { ok: false, retry_transfer: true, detail };
      }
      const ai = await resolveWorkAi(db, novel, work);
      if (!await finishAttempt(db, work, "done")) return { ok: false };
      await recordResponse(db, work, output);
      if (ai.engine !== "muse") await clearEngineAuthError(db, ai.engine);
      try {
        await applyWorkResult(db, novel, work, output);
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        // JSON形式の自動修正: JSON形式の工程で形式違反だった
        // 場合、失敗として確定せず、違反した出力と理由を payload へ保持して
        // 同じ仕事を pending へ戻し、修正指示を1回だけ自動実行する。工程ごと
        // の失敗処理（handleWorkFailure: 自動再生成の回数・要対応化）は通ら
        // ないため、修正指示は自動再生成の回数を消費しない。修正後も形式
        // 違反なら、payload に修正状態があるためここへは入らず、下の失敗
        // 処理で自動再生成（最大5回、再生成ごとに修正指示も改めて1回入る）
        // へ進む。
        if (e instanceof JsonFormatError && JSON_WORK_KINDS.has(work.kind) && !jsonFixStateOf(work)) {
          const payload = parseJsonObjectSafe(work.payloadJson);
          await db
            .update(schema.novelWorkItems)
            .set({
              status: "pending",
              payloadJson: JSON.stringify({ ...payload, json_fix: { output, error: detail } }),
              failReason: "",
              failDetail: "",
              kickCount: 0,
              lastKickAt: new Date(),
              startedAt: null,
              finishedAt: null,
            })
            .where(eq(schema.novelWorkItems.id, work.id));
          await recordAttemptResult(db, work, "json_fix", detail);
          await appendNovelWorkLog(
            db,
            work,
            "JSON形式違反（修正指示を自動実行）",
            `理由: ${detail}\n--- 違反した出力 ---\n${output}`,
          );
          invalidateScopedQueries(ctx, [["home"], ["novels"], ["novel"], ["novel-header"], ["novel-detail"], ["novel-plan"], ["novelCompletionNotices"], ["last-read-novel"], ["queue"]]);
          await kickMediator(ctx, db, 0, { force: true, dedupeKey: `chara-mediator-jsonfix-novel-${work.id}` });
          return { ok: true };
        }
        // 入力不備の申告は形式違反ではないため、JSON修正指示には回さず
        // input_incomplete として失敗処理へ渡す（2回連続で即停止し
        // 入力サイズ超過として記録される。handleWorkFailure 参照）。
        const failReason = e instanceof InputIncompleteError ? "input_incomplete" : "generation_error";
        await db
          .update(schema.novelWorkItems)
          .set({ status: "failed", failReason, failDetail: detail, finishedAt: new Date() })
          .where(eq(schema.novelWorkItems.id, work.id));
        await recordAttemptResult(db, work, "failed", detail);
        await appendNovelWorkLog(
          db,
          work,
          "失敗",
          formatFailureLog({
            reason: failReason,
            detail,
            context: novelFailureContext(work),
            note: failReason === "input_incomplete"
              ? "入力不備の申告のため、推敲記録へ取り込まず失敗として確定しました。"
              : "生成結果の検証で失敗として確定しました。",
          }),
        );
        const fresh = await getNovelOrThrow(db, novel.id);
        // 失敗しても停止せず、最大5回まで自動で再生成する
        // （入力不備は2回連続で停止する）。
        // 再生成が投入されたら、仲介の取得し直し任せにせず即時に蹴る
        // （JSON形式の修正指示と同じ扱い）。
        const autoRetry = await handleWorkFailure(db, fresh, work, failReason, detail);
        invalidateScopedQueries(ctx, [["home"], ["novels"], ["novel"], ["novel-header"], ["novel-detail"], ["novel-plan"], ["novelCompletionNotices"], ["last-read-novel"], ["queue"]]);
        if (autoRetry != null) {
          await kickMediator(ctx, db, 0, { force: true, dedupeKey: `chara-mediator-autoretry-novel-${work.id}-${autoRetry}` });
        }
        return { ok: true };
      }
      await recordAttemptResult(db, work, "done");
      await appendNovelWorkLog(db, work, "生レスポンス", output);
      invalidateScopedQueries(ctx, [["home"], ["novels"], ["novel"], ["novel-header"], ["novel-detail"], ["novel-plan"], ["novelCompletionNotices"], ["last-read-novel"], ["queue"]]);
      return { ok: true };
    },
  }),

  completeNovelCover: defineAction({
    description:
      "小説の仲介用: 表紙生成（kind=cover）の結果画像を書き戻します。processing の時だけ受理します。画像の実体は blobs に保存し、作品の表紙として設定します（以前の表紙があれば実体ごと差し替えます）。画像はファイルとして渡してください（image_base64 にファイルを指定すると実バイト列が届きます）。",
    request: z.object({
      work_id: z.number().int().positive(),
      attempt_id: z.number().int().positive(),
      image_base64: z.string().min(1).max(20_000_000),
      image_mime: z.string().trim().min(1).max(100),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.novelWorkItems).where(eq(schema.novelWorkItems.id, args.work_id));
      const work = rows[0];
      if (!work || work.startedAt?.getTime() !== args.attempt_id || work.status !== "processing" || work.kind !== "cover") return { ok: false };
      const novel = await getPlanNovel(db, work.novelId);
      if (!novel) return { ok: false };
      const allowed = ["image/png", "image/jpeg", "image/webp"];
      if (!allowed.includes(args.image_mime)) throw new Error("対応していない画像形式です（PNG / JPEG / WebP のいずれか）");
      const bytes = new Uint8Array(Buffer.from(args.image_base64, "base64"));
      if (!bytes.length) throw new Error("画像データを読み取れませんでした");
      if (validImageMime(bytes) !== args.image_mime) throw new Error("画像データが壊れているため保存できませんでした");
      const key = `novel-cover/${novel.id}-${crypto.randomUUID()}`;
      await ctx.blobs.put(key, bytes, { contentType: args.image_mime });
      if (!await finishAttempt(db, work, "done")) {
        await ctx.blobs.delete(key).catch(() => {});
        return { ok: false };
      }
      if (novel.coverBlobKey) await ctx.blobs.delete(novel.coverBlobKey).catch(() => {});
      // 縮小版は旧表紙のものなので一緒に消す（新しい表紙の縮小版は画面側が
      // 原寸を読み込んだ時に作り直して登録する）。
      if (novel.coverThumbBlobKey) await ctx.blobs.delete(novel.coverThumbBlobKey).catch(() => {});
      await recordResponse(db, work, "表紙画像を生成して設定しました");
      await recordAttemptResult(db, work, "done");
      await updateNovel(db, novel.id, { coverBlobKey: key, coverThumbBlobKey: null });
      if (novel.failStage === "cover") await clearNovelFail(db, novel.id);
      await appendNovelWorkLog(db, work, "表紙画像", "表紙画像を生成して設定しました");
      invalidateScopedQueries(ctx, [["home"], ["novels"], ["novel"], ["novel-header"], ["novel-detail"], ["novel-plan"], ["novelCompletionNotices"], ["last-read-novel"], ["queue"]]);
      return { ok: true };
    },
  }),

  failNovelWork: defineAction({
    description:
      "小説の仲介用: 生成の失敗を書き戻します。ファイル転送が再送を含め3回失敗したら transfer_error で報告し、出力を保持して停止します。engine にはその item の engine を渡してください（通知・ログと、ログイン待ち・制限待ちの理由表示にエンジン名を出すため）。reason が auth_error の場合は失敗として確定せず、ログイン待ちとしてキューに残し、再ログイン後に自動で再開します。reason が rate_limited（生成AIの使用量上限。Copilot のAIクレジット枯渇・Codex の使用量上限を含む）の場合も失敗として確定せず、制限待ちとしてキューに残し、detail に含まれるリセット時刻（解釈できなければ1時間後、クレジット枯渇らしい場合は24時間後）に自動で再開します（自動再生成の回数には数えません）。reason が quota_exhausted（Gemini APIのクレジット不足・クォータ枯渇など、クレジットを増やすか上限・課金設定を見直さない限り復帰しない使用制限）の場合は制限待ちにも自動再生成にもせず、再試行せず要対応のエラーとして即座に止めます（Geminiの使用制限がこの種類と分かる detail の場合も、サーバ側で quota_exhausted へ読み替えます）。一時的なレート制限は従来通り rate_limited の制限待ちです。それ以外は工程ごとの失敗規則で処理し、停止せずに最大5回まで自動で再生成します（JSON形式の工程では再生成ごとに形式だけを直す修正指示も改めて1回入ります。間隔指定のシーン生成は従来通り次回予定での再試行です）。上限まで再生成しても失敗したら要対応として止まります。全工程（構想・構想レビュー・リサーチ・執筆用資料・シーン・要約・推敲・紹介文・表紙）共通です。detail に入力切り詰め・本文欠落の申告が含まれる失敗は入力不備として扱い、2回連続したら入力サイズ超過（input_too_large）として要対応で止まります。",
    request: z.object({
      work_id: z.number().int().positive(),
      attempt_id: z.number().int().positive(),
      reason: z.string().trim().min(1).max(100),
      detail: z.string().max(4000).optional(),
      engine: z.enum(REPLY_ENGINES).optional(),
    }),
    response: okResponse,
    // 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.novelWorkItems).where(eq(schema.novelWorkItems.id, args.work_id));
      const work = rows[0];
      if (!work || work.startedAt?.getTime() !== args.attempt_id || work.status !== "processing") return { ok: true };
      const novel = await getPlanNovel(db, work.novelId);
      const { reason, detail: normalizedDetail } = normalizeGeminiQuotaFailure(
        args.engine,
        args.reason,
        (args.detail ?? "").trim(),
      );
      const detail = redactFailureDetail(normalizedDetail);
      const status = reason === "auth_error" ? "auth_wait" : reason === "rate_limited" ? "rate_wait" : "failed";
      // 保留（auth_wait / rate_wait）の理由表示用に、失敗したエンジンも
      // 一緒に残す（画面で「GeminiのAPIキー認証待ち」「Geminiの使用量
      // 上限で制限待ち」のように出せるようにするため）。
      if (!await finishAttempt(db, work, status, reason, detail, args.engine ?? "")) return { ok: true };
      await recordResponse(db, work, JSON.stringify({ failure: reason, detail }));
      if (reason === "auth_error") {
        await recordAttemptResult(db, work, "auth_wait", detail);
        await appendNovelWorkLog(
          db,
          work,
          "ログイン待ち",
          formatFailureLog({
            reason: "auth_error",
            engine: args.engine,
            detail,
            context: novelFailureContext(work),
            note: `${engineLabel(args.engine ?? "claude")}のログイン切れのため、失敗として確定せず保留しました。再ログイン後に自動で再開します。`,
          }),
        );
        await notifyAuthFailure(db, `小説「${novel?.title || "（タイトル未定）"}」の${WORK_KIND_LABELS[work.kind] ?? work.kind}`, args.engine);
        invalidateScopedQueries(ctx, [["home"], ["novels"], ["novel"], ["novel-header"], ["novel-detail"], ["novel-plan"], ["novelCompletionNotices"], ["last-read-novel"], ["queue"]]);
        return { ok: true };
      }
      if (reason === "rate_limited") {
        // 使用量上限の制限待ち: auth_error と同様に失敗と
        // して確定せず rate_wait で残す。工程ごとの失敗処理
        // （handleWorkFailure: 自動再試行の回数・要対応化）は通らない。
        // 再開は signalAll の見張りと getNovelWorkItems の
        // releaseDueRateHeldNovelWork が担う。
        const now = Date.now();
        const resumeAt = rateLimitResumeAt(detail, now);
        await recordAttemptResult(db, work, "rate_wait", detail);
        await appendNovelWorkLog(
          db,
          work,
          "制限待ち",
          formatFailureLog({
            reason: "rate_limited",
            engine: args.engine,
            detail,
            context: [...novelFailureContext(work), `再開予定: ${formatResumeAt(resumeAt)}（日本時間）`],
            note: `${engineLabel(args.engine ?? "claude")}の使用量上限。失敗として確定せず制限待ちにし、再開予定時刻に自動で再開します。`,
          }),
        );
        invalidateScopedQueries(ctx, [["home"], ["novels"], ["novel"], ["novel-header"], ["novel-detail"], ["novel-plan"], ["novelCompletionNotices"], ["last-read-novel"], ["queue"]]);
        return { ok: true };
      }
      await recordAttemptResult(db, work, "failed", `${reason}${detail ? `: ${detail}` : ""}`);
      await appendNovelWorkLog(
        db,
        work,
        "失敗",
        formatFailureLog({
          reason,
          engine: args.engine,
          detail,
          context: novelFailureContext(work),
        }),
      );
      let autoRetry: number | null = null;
      if (novel) {
        // 失敗しても停止せず、最大5回まで自動で再生成する
        // （quota_exhausted は handleWorkFailure が即座に止める）。
        autoRetry = await handleWorkFailure(db, novel, work, reason, detail);
      }
      invalidateScopedQueries(ctx, [["home"], ["novels"], ["novel"], ["novel-header"], ["novel-detail"], ["novel-plan"], ["novelCompletionNotices"], ["last-read-novel"], ["queue"]]);
      if (autoRetry != null) {
        await kickMediator(ctx, db, 0, { force: true, dedupeKey: `chara-mediator-autoretry-novel-${work.id}-${autoRetry}` });
      }
      return { ok: true };
    },
  }),
};

async function getPlanNovel(db: Db, novelId: number): Promise<NovelRow | null> {
  const rows = await db.select().from(schema.novels).where(eq(schema.novels.id, novelId));
  return rows[0] ?? null;
}

