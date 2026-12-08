import { defineAction, z } from "@hatch/space-sdk";
import { and, asc, eq, inArray } from "drizzle-orm";
import * as schema from "./schema";
import { okResponse } from "./action-shared";
import { getDb } from "./core";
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
  kickWriting,
  newMemoItemId,
  novelWorkPromptText,
  parseJsonObject,
  parseJsonObjectSafe,
  parsePlanOutput,
  parseSceneListOutput,
  planDataFromRow,
  polishDataOf,
  releaseDueRateHeldNovelWork,
  savePlanVersion,
  splitSourceFromBody,
  startResearchOrAdvance,
  updateNovel,
  afterSceneProgress,
} from "./novel";
import type { MemoItem, NovelRow, NovelWorkRow } from "./novel";
import { buildWorkPrompt } from "./novel-prompts";
import { notifyAuthFailure } from "./notify";
import { rateLimitResumeAt, formatResumeAt } from "./rate-limit";
import { validImageMime } from "./images-fetch";


// ------------------------------------------------------- 小説の仲介用アクション
//
// 小説の生成は既存の仲介（Muse エージェント）が担う。優先度はチャット返信・
// レビュー・再生成より低く、それらの pending / processing がある間は
// getNovelWorkItems は空を返す。1回の取得で最古の1件だけを返す。
// engine が "claude" の item は分離Claude Codeの出力を使い、"muse" の item は
// 仲介エージェント自身が材料に従って生成する（リサーチは muse の時だけ
// Web検索で行い、結果をJSONで completeNovelWork へ渡す）。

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
});

/** 文章を「===見出し===」区切りで分割する（推敲の修正・シーン要約の取り出し用）。 */
function splitSections(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /^===(.+?)===\s*$/gm;
  let last: { name: string; index: number } | null = null;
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
  void last;
  return out;
}

async function applyPlanResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  const data = parsePlanOutput(output);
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
  await startResearchOrAdvance(db, fresh, { phase: "initial" });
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
  await startResearchOrAdvance(db, fresh, { phase: "initial" });
}

async function applyPlanReviewResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  const payload = parseJsonObjectSafe(work.payloadJson);
  const feedback = typeof payload.feedback === "string" ? payload.feedback : "";
  const reviewId = typeof payload.review_id === "number" ? payload.review_id : null;
  const sections = splitSections(output);
  const intent = sections.get("修正の意図") ?? "";
  const jsonPart = output.split("===修正の意図===")[0] ?? output;
  const data = parsePlanOutput(jsonPart);
  const oldPlan = await getPlanById(db, novel.currentPlanId);
  const oldData = oldPlan ? await planDataFromRow(db, oldPlan) : null;
  const diffs = oldData ? diffPlans(oldData, data) : [];
  // タイトル: ユーザーが書き直したタイトルは上書きしない。ただしレビューで
  // 「タイトルを変えて」と明示的に指摘した場合は更新する（設計書 4.8）。
  const allowTitle = feedback.includes("タイトル");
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
  try {
    const o = parseJsonObject(output);
    const list = Array.isArray(o.items) ? o.items : [];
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
    // 調べ切れなかった点（note）は作品メモの項目にしない（2026-12-08）。
    // finishResearch 経由で、その回のメモ版の履歴要約にだけ残す。
    note = typeof o.note === "string" ? o.note : "";
  } catch {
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

async function applySceneResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  const payload = parseJsonObjectSafe(work.payloadJson);
  const sceneId = typeof payload.scene_id === "number" ? payload.scene_id : 0;
  const sections = splitSections(output);
  const summary = sections.get("要約") ?? "";
  const body = (sections.get("") ?? output.split("===要約===")[0] ?? output).trim();
  if (!body) throw new Error("シーン本文が空です");
  const rows = await db.select().from(schema.novelScenes).where(eq(schema.novelScenes.id, sceneId));
  const scene = rows[0];
  if (!scene) throw new Error("対象のシーンがありません");
  const latestMemo = await getLatestMemo(db, novel.id);
  await db
    .update(schema.novelScenes)
    .set({
      body,
      summary,
      status: "done",
      memoVersion: latestMemo?.version ?? 0,
      stylePreset: novel.stylePreset,
      promptText: await novelWorkPromptText(db, work.id),
      rawResponse: output,
      attempts: 0,
      generatedAt: new Date(),
    })
    .where(eq(schema.novelScenes.id, sceneId));
  if (["scene", "summary", "material"].includes(novel.failStage)) await clearNovelFail(db, novel.id);
  const fresh = await getNovelOrThrow(db, novel.id);
  if (fresh.status === "paused" || fresh.status === "done") return;
  if (!summary) {
    // 要約が付いてこなかった場合は、要約だけを作り直す（本文は作り直さない）。
    await kickWriting(db, fresh);
    return;
  }
  await afterSceneProgress(db, fresh);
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
    if (fresh.status === "writing") await kickWriting(db, fresh);
    return;
  }
  const sceneId = typeof payload.scene_id === "number" ? payload.scene_id : 0;
  await db.update(schema.novelScenes).set({ summary: text }).where(eq(schema.novelScenes.id, sceneId));
  if (novel.failStage === "summary" || novel.failStage === "scene") await clearNovelFail(db, novel.id);
  const fresh = await getNovelOrThrow(db, novel.id);
  if (fresh.status === "paused" || fresh.status === "done") return;
  await afterSceneProgress(db, fresh);
}

async function applyPolishOverallResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  const payload = parseJsonObjectSafe(work.payloadJson);
  const chapterNo = typeof payload.chapter_no === "number" ? payload.chapter_no : 0;
  const o = parseJsonObject(output);
  const problems = (Array.isArray(o.problems) ? o.problems : [])
    .map((v) => {
      const p = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
      return {
        scene_no: typeof p.scene_no === "number" ? p.scene_no : 0,
        issue: typeof p.issue === "string" ? p.issue : "",
      };
    })
    .filter((p) => p.scene_no > 0 && p.issue);
  const researchTopics = (Array.isArray(o.research_topics) ? o.research_topics : []).filter(
    (x): x is string => typeof x === "string",
  );
  const instruction = polishDataOf(novel).user_instruction;
  await db.insert(schema.novelPolishRecords).values({
    novelId: novel.id,
    stage: "overall",
    chapterNo: chapterNo > 0 ? chapterNo : null,
    intent: chapterNo ? `第${chapterNo}章の全体チェック` : "全体チェック",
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
  const doneChapters = data.overall_chapters_done.includes(chapterNo)
    ? data.overall_chapters_done
    : [...data.overall_chapters_done, chapterNo];
  await updateNovel(db, novel.id, {
    polishData: JSON.stringify({ ...data, problems: merged, overall_chapters_done: doneChapters }),
  });
  if (novel.failStage === "polish_overall") await clearNovelFail(db, novel.id);
  const fresh = await getNovelOrThrow(db, novel.id);
  // 推敲で情報不足が検出されたら、再リサーチしてから続きを進める。
  if (researchTopics.length && !polishDataOf(fresh).research_done) {
    const d2 = polishDataOf(fresh);
    await updateNovel(db, novel.id, { polishData: JSON.stringify({ ...d2, research_done: true }) });
    await enqueueNovelWork(db, novel.id, "research", { topics: researchTopics, phase: "polish" });
    return;
  }
  await kickWriting(db, fresh);
}

async function applyPolishStyleResult(db: Db, novel: NovelRow, work: NovelWorkRow, output: string) {
  const o = parseJsonObject(output);
  const deviating = (Array.isArray(o.deviating) ? o.deviating : []).filter(
    (x): x is number => typeof x === "number",
  );
  const allScenes = await db
    .select()
    .from(schema.novelScenes)
    .where(eq(schema.novelScenes.novelId, novel.id))
    .orderBy(asc(schema.novelScenes.sceneNo));
  const data = polishDataOf(novel);
  const problems = [...data.problems];
  for (const no of deviating) {
    const issue = "文体が最新の文体指定からずれている（推敲・文体チェック）";
    if (!problems.some((p) => p.scene_no === no && p.issue === issue)) problems.push({ scene_no: no, issue });
  }
  // 章を指定した再推敲では、修正対象もその章のシーンだけに絞る
  // （プロンプト側で対象シーンを絞っていても、ここでも保証する）。
  let scenes = allScenes;
  if (data.target_chapter_no > 0) {
    const chapters = await db
      .select()
      .from(schema.novelChapters)
      .where(eq(schema.novelChapters.novelId, novel.id));
    const targetChapter = chapters.find((c) => c.chapterNo === data.target_chapter_no);
    if (targetChapter) scenes = allScenes.filter((s) => s.chapterId === targetChapter.id);
  }
  const fixQueue = scenes.filter((s) => problems.some((p) => p.scene_no === s.sceneNo)).map((s) => s.id);
  await db.insert(schema.novelPolishRecords).values({
    novelId: novel.id,
    stage: "style",
    chapterNo: data.target_chapter_no > 0 ? data.target_chapter_no : null,
    intent: data.target_chapter_no > 0 ? `文体チェック（第${data.target_chapter_no}章のみ）` : "文体チェック",
    detail: deviating.length ? `文体のずれ: シーン${deviating.join("、")}` : "文体のずれなし",
    promptText: await novelWorkPromptText(db, work.id),
    rawResponse: output,
  });
  await updateNovel(db, novel.id, {
    polishStage: "fix",
    polishData: JSON.stringify({ ...data, problems, fix_queue: fixQueue }),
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
  if (output.includes("===修正なし===")) {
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
    const body = sections.get("本文") ?? "";
    const summary = sections.get("要約") ?? "";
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
    await db
      .update(schema.novelScenes)
      .set({ body, summary: summary || scene.summary })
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
  switch (work.kind) {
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

export const novelMediatorActions = {
  getNovelWorkItems: defineAction({
    description:
      "小説の仲介用: 未処理の小説生成の仕事を最古の1件だけ返します（チャット返信・レビュー・再生成より低優先度で、それらの待ちがある間は空を返します）。item の engine が claude の場合は分離Claude Codeの出力を、muse の場合は仲介エージェント自身が材料に従って生成した結果を、completeNovelWork へ原文のまま渡してください。kind が research の item は、仲介エージェント自身がWeb検索で調べて、指定形式のJSONを結果として渡します（分離Claude Codeでは検索できないため、research は常に engine=muse で渡されます）。kind が cover の item は、仲介エージェント自身が画像生成ツールで表紙イラスト（縦横比2:3、タイトル等の文字なし）を生成し、completeNovelCover へ画像ファイルを渡します（cover も常に engine=muse で渡されます）。",
    request: z.object({}),
    response: z.object({ items: z.array(workItemShape) }),
    async handler(ctx) {
      const db = getDb(ctx);
      // 制限待ち（rate_wait）の再開判定: 再開予定時刻を過ぎた小説の仕事を
      // pending へ戻してから取り出す（signalAll の見張りと同じ処理を、
      // 仲介の仕事取得でも行う）。
      await releaseDueRateHeldNovelWork(db);
      // 低優先度: 返信・レビュー・再生成の待ちがある間は小説を取り出さない。
      const busyReplies = await db
        .select({ id: schema.replyRequests.id })
        .from(schema.replyRequests)
        .where(inArray(schema.replyRequests.status, ["pending", "processing"]))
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
      if (busyReplies.length || busyReviews.length || busyRegens.length) return { items: [] };
      const pendings = await db
        .select()
        .from(schema.novelWorkItems)
        .where(eq(schema.novelWorkItems.status, "pending"))
        .orderBy(asc(schema.novelWorkItems.id))
        .limit(5);
      for (const work of pendings) {
        const novel = await getPlanNovel(db, work.novelId);
        if (!novel) continue;
        // 表紙の生成（cover）は作品の状態によらず取り出す（一時停止中・
        // 完成済みでも表紙は設定できるため）。
        if (novel.status === "paused" && work.kind !== "cover") continue;
        // 完成済みの作品は通常の仕事を取り出さないが、紹介文の生成
        // （blurb）と表紙の生成（cover）は完成後にも処理する仕事なので取り出す。
        if (novel.status === "done" && work.kind !== "blurb" && work.kind !== "cover") continue;
        const prompt = await buildWorkPrompt(db, novel, work);
        const ai = { engine: prompt.engine, model: prompt.model } as { engine: "claude" | "muse"; model: "sonnet" | "opus" | "haiku" | "auto" };
        await ensureNovelWorkLog(db, novel, work, ai, prompt.system, prompt.user);
        return {
          items: [
            {
              work_id: work.id,
              novel_id: novel.id,
              novel_title: novel.title,
              kind: work.kind,
              kind_label: WORK_KIND_LABELS[work.kind] ?? work.kind,
              system_prompt: prompt.system,
              user_prompt: prompt.user,
              engine: prompt.engine,
              model: prompt.model,
            },
          ],
        };
      }
      return { items: [] };
    },
  }),

  beginNovelWork: defineAction({
    description: "小説の仲介用: 仕事を pending から processing へ原子的に遷移させます。二重生成の防止のため、最初に遷移できた仲介だけが ok=true を受け取ります。",
    request: z.object({ work_id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const res = await db
        .update(schema.novelWorkItems)
        .set({ status: "processing", startedAt: new Date() })
        .where(and(eq(schema.novelWorkItems.id, args.work_id), eq(schema.novelWorkItems.status, "pending")))
        .returning({ id: schema.novelWorkItems.id });
      return { ok: res.length > 0 };
    },
  }),

  completeNovelWork: defineAction({
    description:
      "小説の仲介用: 生成結果を書き戻します。processing の時だけ受理します。結果の解釈（構想JSONの検証・シーン保存・推敲の記録など）はサーバ側で行い、解釈できない出力は失敗として記録されます。",
    request: z.object({ work_id: z.number().int().positive(), output: z.string().max(400000) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.novelWorkItems).where(eq(schema.novelWorkItems.id, args.work_id));
      const work = rows[0];
      if (!work || work.status !== "processing") return { ok: false };
      const novel = await getPlanNovel(db, work.novelId);
      if (!novel) return { ok: false };
      await db
        .update(schema.novelWorkItems)
        .set({ status: "done", finishedAt: new Date() })
        .where(eq(schema.novelWorkItems.id, work.id));
      try {
        await applyWorkResult(db, novel, work, args.output);
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        await db
          .update(schema.novelWorkItems)
          .set({ status: "failed", failReason: "generation_error", failDetail: detail, finishedAt: new Date() })
          .where(eq(schema.novelWorkItems.id, work.id));
        await appendNovelWorkLog(db, work, "失敗", `理由: generation_error\n${detail}`);
        const fresh = await getNovelOrThrow(db, novel.id);
        await handleWorkFailure(db, fresh, work, "generation_error", detail);
        ctx.invalidateQueries();
        return { ok: true };
      }
      await appendNovelWorkLog(db, work, "生レスポンス", args.output);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  completeNovelCover: defineAction({
    description:
      "小説の仲介用: 表紙生成（kind=cover）の結果画像を書き戻します。processing の時だけ受理します。画像の実体は blobs に保存し、作品の表紙として設定します（以前の表紙があれば実体ごと差し替えます）。画像はファイルとして渡してください（image_base64 にファイルを指定すると実バイト列が届きます）。",
    request: z.object({
      work_id: z.number().int().positive(),
      image_base64: z.string().min(1).max(20_000_000),
      image_mime: z.string().trim().min(1).max(100),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.novelWorkItems).where(eq(schema.novelWorkItems.id, args.work_id));
      const work = rows[0];
      if (!work || work.status !== "processing" || work.kind !== "cover") return { ok: false };
      const novel = await getPlanNovel(db, work.novelId);
      if (!novel) return { ok: false };
      const allowed = ["image/png", "image/jpeg", "image/webp"];
      if (!allowed.includes(args.image_mime)) throw new Error("対応していない画像形式です（PNG / JPEG / WebP のいずれか）");
      const bytes = new Uint8Array(Buffer.from(args.image_base64, "base64"));
      if (!bytes.length) throw new Error("画像データを読み取れませんでした");
      if (validImageMime(bytes) !== args.image_mime) throw new Error("画像データが壊れているため保存できませんでした");
      const key = `novel-cover/${novel.id}-${Date.now()}`;
      await ctx.blobs.put(key, bytes, { contentType: args.image_mime });
      if (novel.coverBlobKey) await ctx.blobs.delete(novel.coverBlobKey).catch(() => {});
      await updateNovel(db, novel.id, { coverBlobKey: key });
      await db
        .update(schema.novelWorkItems)
        .set({ status: "done", finishedAt: new Date() })
        .where(eq(schema.novelWorkItems.id, work.id));
      if (novel.failStage === "cover") await clearNovelFail(db, novel.id);
      await appendNovelWorkLog(db, work, "表紙画像", "表紙画像を生成して設定しました");
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  failNovelWork: defineAction({
    description:
      "小説の仲介用: 生成の失敗を書き戻します。reason が auth_error の場合は失敗として確定せず、ログイン待ちとしてキューに残し、再ログイン後に自動で再開します。reason が rate_limited（Claudeの使用量上限）の場合も失敗として確定せず、制限待ちとしてキューに残し、detail に含まれるリセット時刻（解釈できなければ1時間後）に自動で再開します（工程ごとの自動再試行の回数には数えません）。それ以外は工程ごとの失敗規則（自動再試行は上限3回など）で処理します。全工程（構想・構想レビュー・リサーチ・執筆用資料・シーン・要約・推敲・紹介文・表紙）共通です。",
    request: z.object({
      work_id: z.number().int().positive(),
      reason: z.string().trim().min(1).max(100),
      detail: z.string().max(4000).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.novelWorkItems).where(eq(schema.novelWorkItems.id, args.work_id));
      const work = rows[0];
      if (!work || work.status !== "processing") return { ok: true };
      const novel = await getPlanNovel(db, work.novelId);
      const detail = (args.detail ?? "").trim();
      if (args.reason === "auth_error") {
        await db
          .update(schema.novelWorkItems)
          .set({ status: "auth_wait", failReason: "auth_error", failDetail: detail, finishedAt: new Date() })
          .where(eq(schema.novelWorkItems.id, work.id));
        await appendNovelWorkLog(db, work, "ログイン待ち", detail || "Claudeのログイン切れのため保留");
        await notifyAuthFailure(db, `小説「${novel?.title || "（タイトル未定）"}」の${WORK_KIND_LABELS[work.kind] ?? work.kind}`);
        ctx.invalidateQueries();
        return { ok: true };
      }
      if (args.reason === "rate_limited") {
        // 使用量上限の制限待ち（2026-12-08）: auth_error と同様に失敗と
        // して確定せず rate_wait で残す。工程ごとの失敗処理
        // （handleWorkFailure: 自動再試行の回数・要対応化）は通らない。
        // 再開は signalAll の見張りと getNovelWorkItems の
        // releaseDueRateHeldNovelWork が担う。
        const now = Date.now();
        const resumeAt = rateLimitResumeAt(detail, now);
        await db
          .update(schema.novelWorkItems)
          .set({ status: "rate_wait", failReason: "rate_limited", failDetail: detail, finishedAt: new Date(now) })
          .where(eq(schema.novelWorkItems.id, work.id));
        await appendNovelWorkLog(db, work, "制限待ち", `理由: rate_limited（Claudeの使用量上限）。${formatResumeAt(resumeAt)}（日本時間）に自動で再開します。${detail ? `\n詳細: ${detail}` : ""}`);
        ctx.invalidateQueries();
        return { ok: true };
      }
      await db
        .update(schema.novelWorkItems)
        .set({ status: "failed", failReason: args.reason, failDetail: detail, finishedAt: new Date() })
        .where(eq(schema.novelWorkItems.id, work.id));
      await appendNovelWorkLog(db, work, "失敗", `理由: ${args.reason}${detail ? `\n${detail}` : ""}`);
      if (novel) {
        await handleWorkFailure(db, novel, work, args.reason, detail);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
};

async function getPlanNovel(db: Db, novelId: number): Promise<NovelRow | null> {
  const rows = await db.select().from(schema.novels).where(eq(schema.novels.id, novelId));
  return rows[0] ?? null;
}

