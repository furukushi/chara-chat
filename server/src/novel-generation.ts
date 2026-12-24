import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db } from "./core";
import type { NovelSceneRow, NovelWorkRow } from "./novel";
import * as schema from "./schema";

const history = schema.novelGeneration;
const outstanding = (work: NovelWorkRow) => and(
  eq(history.novelId, work.novelId), eq(history.workId, work.id), isNull(history.finishedAt),
);

// 取得のポーリングは同じ試行。全体ログの保持上限とは独立して残す。
export async function recordRequest(db: Db, work: NovelWorkRow, request: {
  engine: string; model: string; system: string; user: string; web_search: boolean; json_fix: boolean;
}) {
  const requestJson = JSON.stringify({ kind: work.kind, ...request });
  const [pending] = await db.select({ id: history.id }).from(history).where(outstanding(work));
  if (pending) {
    await db.update(history).set({ requestJson }).where(eq(history.id, pending.id));
  } else {
    await db.insert(history).values({ novelId: work.novelId, workId: work.id, requestJson, startedAt: new Date() });
  }
}

export async function recordResponse(db: Db, work: NovelWorkRow, response: string) {
  await db.update(history).set({
    response, startedAt: work.startedAt ?? undefined, finishedAt: new Date(),
  }).where(outstanding(work));
}

/**
 * 試行ごとの結果と失敗理由を生成履歴へ記録する。requestJson へ
 * result / failure_reason を足す形にし、開発向けJSONの attempts
 * （requestJson の展開）にもそのまま含まれる。全体ログ側の記録は
 * 呼び出し側の appendNovelWorkLog が担う。
 */
export async function recordAttemptResult(
  db: Db,
  work: NovelWorkRow,
  result: string,
  failureReason = "",
) {
  const rows = await db.select().from(history)
    .where(and(eq(history.novelId, work.novelId), eq(history.workId, work.id)))
    .orderBy(asc(history.id));
  const row = rows[rows.length - 1];
  if (!row) return;
  let request: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.requestJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      request = parsed as Record<string, unknown>;
    }
  } catch { /* 壊れていれば結果だけ残す */ }
  request.result = result;
  if (failureReason) request.failure_reason = failureReason.slice(0, 1000);
  await db.update(history)
    .set({ requestJson: JSON.stringify(request) })
    .where(eq(history.id, row.id));
}

export async function exportGeneration(db: Db, novelId: number, scenes: NovelSceneRow[]) {
  const rows = await db.select().from(history).where(eq(history.novelId, novelId)).orderBy(asc(history.id));
  const imported = rows.find(r => r.workId == null);
  const attempts = rows.filter(r => r.workId != null).map(r => ({
    work_id: r.workId, ...JSON.parse(r.requestJson), response: r.response,
    started_at: r.startedAt, finished_at: r.finishedAt,
    duration_ms: r.finishedAt ? r.finishedAt.getTime() - r.startedAt.getTime() : null,
  }));
  // インポート先のキャラ設定やローカルIDで元の履歴を上書きしない。
  // 空の {} が入っている旧インポート行は履歴なしとして扱う。
  const parsedOriginal = imported ? (JSON.parse(imported.requestJson) as unknown) : null;
  const original =
    parsedOriginal &&
    typeof parsedOriginal === "object" &&
    !Array.isArray(parsedOriginal) &&
    Object.keys(parsedOriginal as Record<string, unknown>).length > 0
      ? (parsedOriginal as Record<string, unknown>)
      : null;
  if (original && !attempts.length) return original;
  const works = await db.select().from(schema.novelWorkItems)
    .where(eq(schema.novelWorkItems.novelId, novelId)).orderBy(asc(schema.novelWorkItems.id));
  const captured = new Set(rows.map(r => r.workId));
  const logs = await db.select({ workId: schema.appLogs.relatedId, title: schema.appLogs.title, body: schema.appLogs.body })
    .from(schema.appLogs).innerJoin(schema.novelWorkItems, eq(schema.novelWorkItems.id, schema.appLogs.relatedId))
    .where(and(eq(schema.novelWorkItems.novelId, novelId), eq(schema.appLogs.kind, "novel"), eq(schema.appLogs.relatedType, "novel_work")));
  const [snapshot] = await db.select({ engine: schema.novelSnapshots.engine, model: schema.novelSnapshots.model })
    .from(schema.novelSnapshots).where(eq(schema.novelSnapshots.novelId, novelId));
  const local = {
    snapshot, attempts, works, legacy_logs: logs.filter(l => !captured.has(l.workId)),
    plans: await db.select().from(schema.novelPlans).where(eq(schema.novelPlans.novelId, novelId)).orderBy(asc(schema.novelPlans.version)),
    plan_reviews: await db.select().from(schema.novelPlanReviews).where(eq(schema.novelPlanReviews.novelId, novelId)),
    memos: await db.select().from(schema.novelMemos).where(eq(schema.novelMemos.novelId, novelId)).orderBy(asc(schema.novelMemos.version)),
    polish: await db.select().from(schema.novelPolishRecords).where(eq(schema.novelPolishRecords.novelId, novelId)),
    scenes: scenes.map(s => ({
      id: s.id, scene_no: s.sceneNo, generated_at: s.generatedAt, memo_version: s.memoVersion,
      prompt: s.promptText, response: s.rawResponse, continuity: s.continuityJson ? JSON.parse(s.continuityJson) : null,
    })),
  };
  if (!original) return local;
  const later = Array.isArray(original.after_import) ? original.after_import : [];
  return { ...original, after_import: [...later, local] };
}
