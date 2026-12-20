import { and, desc, eq, lt } from "drizzle-orm";
import * as schema from "./schema";
import { findCharacter } from "./core";
import type { Db, RequestRow } from "./core";
import { readReplyAiSettings, replyAiLabel } from "./reply-ai";
import type { ReplyAiChoice } from "./reply-ai";


// ------------------------------------------------------- 全体ログ（設計書 v2.0 / D）

// 全体ログの種別の値集合の正（スキーマの enum と同じ値）。型と検証（zod enum）はここを参照する。
export const APP_LOG_KINDS = ["user_send", "generation", "regeneration", "review", "settings", "auto", "import", "novel"] as const;
type AppLogKind = (typeof APP_LOG_KINDS)[number];
export const APP_LOG_LIMIT = 500;

/** 全体ログへ1件記録し、保持上限（全種別合算で最新500件）を超えた分を古い順に削除する。記録したログのIDを返す。 */
export async function addAppLog(
  db: Db,
  kind: AppLogKind,
  title: string,
  body: string,
  relatedType?: string,
  relatedId?: number,
): Promise<number> {
  const ins = await db
    .insert(schema.appLogs)
    .values({ kind, title, body, relatedType: relatedType ?? null, relatedId: relatedId ?? null })
    .returning({ id: schema.appLogs.id });
  // 切り捨て: 新しい方から APP_LOG_LIMIT 件目の ID を境界に、それ以下を
  // まとめて削除する（全 ID を読み出す必要はない）。
  const boundary = await db
    .select({ id: schema.appLogs.id })
    .from(schema.appLogs)
    .orderBy(desc(schema.appLogs.id))
    .limit(1)
    .offset(APP_LOG_LIMIT - 1);
  if (boundary[0]) {
    await db.delete(schema.appLogs).where(lt(schema.appLogs.id, boundary[0].id));
  }
  return ins[0]!.id;
}

/**
 * 対象の表示名（見出し用）。style でグループの表記だけが変わる:
 * "request"（生成ログ用）は「グループ「名前」」、"topic"（議題ログ用）は
 * 「名前（グループ）」。1対1と見つからない場合の文言は両 style で同一。
 */
export async function targetLabel(
  db: Db,
  kind: "chat" | "group",
  targetId: number,
  style: "request" | "topic",
): Promise<string> {
  if (kind === "chat") {
    const c = await findCharacter(db, targetId);
    return c ? `${c.displayName}（1対1）` : "（削除済みのキャラクター）";
  }
  const rows = await db.select().from(schema.groups).where(eq(schema.groups.id, targetId));
  const g = rows[0];
  if (!g) return "（削除済みのグループ）";
  return style === "request" ? `グループ「${g.name}」` : `${g.name}（グループ）`;
}

/** リクエストの対象表示名（生成ログの見出し用）。 */
export async function requestTargetName(db: Db, req: RequestRow): Promise<string> {
  return targetLabel(db, req.targetKind, req.targetId, "request");
}

/** 生成ログ（プロンプト＋生レスポンスを1件にまとめたもの）を request_id で引く。 */
export async function findGenerationLog(db: Db, requestId: number) {
  const rows = await db
    .select()
    .from(schema.appLogs)
    .where(
      and(
        eq(schema.appLogs.kind, "generation"),
        eq(schema.appLogs.relatedType, "request"),
        eq(schema.appLogs.relatedId, requestId),
      ),
    );
  return rows[rows.length - 1] ?? null;
}

/**
 * 生成ログ（プロンプト）をリクエスト単位で1回だけ記録する（v2.1）。
 * プロンプトは getWorkItems が材料を組み立てた時点でサーバ側が記録する。
 * 従来は仲介が beginRequest へプロンプトを渡して記録していたが、仲介（LLM
 * エージェント）が巨大なプロンプト文字列を転送する際に落としたり切り詰めたり
 * することがあり、特に参加キャラが多くプロンプトが大きいスケジューリングの
 * 自動生成で「AIへ送信した内容」が履歴に残らない事象があった。組み立てた
 * サーバ自身が記録することで、手動・自動を問わず確実に残す。
 */
export async function ensureGenerationPromptLog(
  db: Db,
  req: RequestRow,
  systemPrompt: string,
  userPrompt: string,
  known?: { ai: ReplyAiChoice; targetName: string },
) {
  if (await findGenerationLog(db, req.id)) return;
  const name = known?.targetName ?? (await requestTargetName(db, req));
  // 使ったAIの記録（設計書 v3.5）: 生成時点の全体設定（返信を考えるAI）を
  // 見出しへ併記し、履歴の一覧でそのまま見える形にする。呼び出し側が
  // 組み立て時点の設定を持っている場合はそれを使う（再読しない）。
  const ai = known?.ai ?? (await readReplyAiSettings(db));
  await addAppLog(
    db,
    "generation",
    `生成: ${name}${req.origin === "auto" ? "（自動生成）" : ""}【${replyAiLabel(ai)}】`,
    `--- システムプロンプト ---\n${systemPrompt}\n\n--- ユーザープロンプト ---\n${userPrompt}`,
    "request",
    req.id,
  );
}

/** 再生成ログの組み立てに必要な段の最小情報（regenerations 行の部分型）。 */
export type RegenLogSource = {
  id: number;
  targetKind: "chat" | "group";
  targetId: number;
  modelLabel: string;
  promptText: string;
};

/** 再生成ログ（プロンプト＋生レスポンスを1件にまとめたもの）を regeneration_id で引く。 */
export async function findRegenerationLog(db: Db, regenerationId: number) {
  const rows = await db
    .select()
    .from(schema.appLogs)
    .where(
      and(
        eq(schema.appLogs.kind, "regeneration"),
        eq(schema.appLogs.relatedType, "regeneration"),
        eq(schema.appLogs.relatedId, regenerationId),
      ),
    );
  return rows[rows.length - 1] ?? null;
}

/**
 * 再生成ログ（プロンプト）を段ごとに1回だけ記録する（2026-12-03 追加）。
 * 再生成は通常生成と違い、従来は全体ログへ一切記録が無く「返答は来ている
 * のに全体ログに残っていない」事象になっていた。通常生成と同じく、材料が
 * 組み上がった時点（startRegeneration で promptText が確定した時点）に
 * サーバ側で記録し、結果は appendRegenerationLog で同じログへ足す。
 */
export async function ensureRegenerationPromptLog(db: Db, regen: RegenLogSource) {
  if (await findRegenerationLog(db, regen.id)) return;
  const name = await targetLabel(db, regen.targetKind, regen.targetId, "request");
  await addAppLog(db, "regeneration", `再生成: ${name}【${regen.modelLabel}】`, regen.promptText, "regeneration", regen.id);
}

/**
 * 再生成ログへ追記する（生レスポンス／失敗理由／保留）。プロンプトのログが
 * 作られていれば同じログへ足し、無ければプロンプト付きでログを作る。
 */
export async function appendRegenerationLog(db: Db, regen: RegenLogSource, sectionTitle: string, text: string) {
  const log = await findRegenerationLog(db, regen.id);
  if (log) {
    await db
      .update(schema.appLogs)
      .set({ body: `${log.body}\n\n--- ${sectionTitle} ---\n${text}` })
      .where(eq(schema.appLogs.id, log.id));
    return;
  }
  const name = await targetLabel(db, regen.targetKind, regen.targetId, "request");
  const body = regen.promptText
    ? `${regen.promptText}\n\n--- ${sectionTitle} ---\n${text}`
    : `--- ${sectionTitle} ---\n${text}`;
  await addAppLog(db, "regeneration", `再生成: ${name}【${regen.modelLabel}】`, body, "regeneration", regen.id);
}

/**
 * 推敲の履歴を全体ログへ独立した1件として記録する（2026-12-20、利用者報告）。
 * 以前は推敲前の原文だけが生成ログの末尾へ節として埋まり、推敲が実行された
 * か・結果がどうだったか（変更あり／なし／失敗で原文のまま）が全体ログの
 * 一覧からは分からなかった。related_type は生成ログ（"request"）と分けて
 * "polish_request" にし、appendGenerationLog の追記先（生成ログ）を
 * 奪わないようにする。ai は推敲に使ったエンジン・モデル（スナップショット
 * 由来。渡されなければ現在の全体設定で代用する）。
 */
export async function addPolishLog(db: Db, req: RequestRow, body: string, ai?: ReplyAiChoice) {
  const name = await requestTargetName(db, req);
  const label = replyAiLabel(ai ?? (await readReplyAiSettings(db)));
  await addAppLog(
    db,
    "generation",
    `推敲: ${name}${req.origin === "auto" ? "（自動生成）" : ""}【${label}】`,
    body,
    "polish_request",
    req.id,
  );
}

/**
 * 生成ログへ追記する（生レスポンス／失敗理由）。beginRequest でプロンプトの
 * ログが作られていれば同じログへ足し、無ければその内容だけのログを作る。
 */
export async function appendGenerationLog(db: Db, req: RequestRow, sectionTitle: string, text: string) {
  const log = await findGenerationLog(db, req.id);
  if (log) {
    await db
      .update(schema.appLogs)
      .set({ body: `${log.body}\n\n--- ${sectionTitle} ---\n${text}` })
      .where(eq(schema.appLogs.id, log.id));
    return;
  }
  const name = await requestTargetName(db, req);
  const ai = await readReplyAiSettings(db);
  await addAppLog(db, "generation", `生成: ${name}【${replyAiLabel(ai)}】`, `--- ${sectionTitle} ---\n${text}`, "request", req.id);
}
