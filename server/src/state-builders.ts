import { z } from "@hatch/space-sdk";
import type { Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import * as schema from "./schema";
import { pruneAncestorCategoryIds } from "./category-tree";
import { strVal, objVal, GUEST_CARD_LIMIT, GUEST_CANDIDATE_MAX, HISTORY_LIMIT, jstParts, pad2, stripDialogueQuoteWrap } from "./core";
import type { Db, RequestRow, CharacterRow } from "./core";
import { NARRATION_MARKER } from "./output-split";
import { appearanceElements, parseAvatarProfile } from "./profile";


/** 最後に done になったリクエストの upto_seq（未返信判定の基準）。
 * beforeRequestId を渡すと、そのリクエストより前に完了したものだけを対象にする。 */
export async function lastDoneUpto(
  db: Db,
  kind: "chat" | "group",
  targetId: number,
  opts?: { beforeRequestId?: number },
): Promise<number> {
  const conds = [
    eq(schema.replyRequests.targetKind, kind),
    eq(schema.replyRequests.targetId, targetId),
    eq(schema.replyRequests.status, "done"),
  ];
  if (opts?.beforeRequestId != null) conds.push(lt(schema.replyRequests.id, opts.beforeRequestId));
  const rows = await db
    .select({ uptoSeq: schema.replyRequests.uptoSeq })
    .from(schema.replyRequests)
    .where(and(...conds))
    .orderBy(desc(schema.replyRequests.uptoSeq))
    .limit(1);
  return rows[0]?.uptoSeq ?? 0;
}

/**
 * 1対1でリクエストの対象になった利用者発言（時系列順）。最後に done に
 * なった upto_seq より後、このリクエストの upto_seq までの speaker="user"
 * の発言。グループ側の groupRequestTargets と対になる。
 */
export async function chatRequestTargets(db: Db, req: RequestRow, doneUpto: number) {
  const rows = await db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.characterId, req.targetId), eq(schema.messages.speaker, "user")))
    .orderBy(asc(schema.messages.seq));
  return rows.filter((m) => m.seq > doneUpto && m.seq <= req.uptoSeq);
}

/**
 * 保存済みナレーション本文の行頭「▼」除去（2026-12-03、12/2の日次分析の
 * 改善案1）: 「▼」付きの裸行が narration として保存されると、履歴に
 * 「【ナレーション】▼…」の行が残り、次の生成がその形を真似て▼裸行を
 * 再発させる（履歴汚染）。履歴を組み立てる時にナレーション行だけ行頭の
 * 「▼」（前後の空白ごと）を取り除き、汚染の連鎖を断つ。台詞行には触らない。
 */
export function stripNarrationLeadMark(body: string): string {
  return body.replace(/^[ 　]*▼[ 　]*/, "");
}

/** グループ発言をプロンプト材料用に1行へ整形する（整形規則の正）。
 * 話題・指示は「話題提供: 」、キャラ発言は「名前: 」、ナレーションは
 * マーカー付き（起きた事として確定した事実として文脈に含める）、
 * それ以外（raw）は話者不明として扱う。 */
export function groupMessageLine(m: { kind: string; speakerName: string; body: string }): string {
  if (m.kind === "user") return `話題提供: ${m.body}`;
  if (m.kind === "character") return `${m.speakerName}: ${stripDialogueQuoteWrap(m.body)}`;
  if (m.kind === "narration") return `${NARRATION_MARKER}${stripNarrationLeadMark(m.body)}`;
  return `（話者不明）: ${m.body}`;
}

/**
 * グループでリクエストの対象になった利用者由来の発言（時系列順）。
 * 通常の話題・指示（kind="user"）に加え、なりきり発言への返信リクエストでは
 * きっかけになった「なりきり発言」（kind="character" かつ user_authored=1）も
 * 対象に含める。範囲内に通常の話題がある場合は、なりきり発言は文脈として
 * 残し、対象にしない（会話として既に届いている発言を巻き戻さないため）。
 */
export async function groupRequestTargets(db: Db, req: RequestRow, doneUpto: number) {
  const rows = await db
    .select()
    .from(schema.groupMessages)
    .where(eq(schema.groupMessages.groupId, req.targetId))
    .orderBy(asc(schema.groupMessages.seq));
  const inRange = rows.filter((m) => m.seq > doneUpto && m.seq <= req.uptoSeq);
  // AIが書いた利用者の続き発言（ai_authored=1）は返信対象にしない。生成済みの
  // 行であり、利用者が新たに送った発言ではないため、対象・取り消し・戻し
  // 下書きのいずれからも外す（文脈としては履歴側に残る）。
  const prompts = inRange.filter((m) => m.kind === "user" && m.aiAuthored !== 1);
  if (prompts.length) return prompts;
  return inRange.filter((m) => m.kind === "character" && m.userAuthored === 1);
}

// ------------------------------------------------------- shared state builders

export const characterOut = z.object({
id: z.number(),
name: z.string(),
display_name: z.string(),
image_url: z.string().nullable(),
has_image: z.boolean(),
// 保持JSONに入っている画像URL: 代表画像の file が http(s) URL の時だけ
// そのURL、URLが残っていないキャラは null。画像変更シートでは URL 入力欄の
// 初期値として使い、「URLから取得」を押すと入力中のURLで上書き保存される。
source_image_url: z.string().nullable(),
theme_color: z.string(),
// お気に入り（2026-12-04）: 一覧の⭐️表示と、お気に入り優先の並び替えに使う。
is_favorite: z.boolean(),
unreplied_count: z.number(),
unread_count: z.number(),
request_status: z.string(),
// カテゴリ分類（v1.25）: そのキャラが属する全カテゴリのID。複数可。未分類は空配列。
// 正は character_categories 結合テーブルのみ。旧カラム（characters.category_id）由来の
// 互換項目 category_id は撤去済み（カラム自体は移行時点の値を保持するだけで読み書きしない）。
category_ids: z.array(z.number()),
// カテゴリ順の区画（2026-12-17）: 逐次表示（listHomeCharacters）で
// カテゴリ順の時、この出現が属する区画のカテゴリID（未分類は null）。
// 複数カテゴリのキャラは区画ごとに1件ずつ現れるため、出現ごとに値が
// 変わる。カテゴリ順でない時と全件取得（listHome）では常に null で、
// 画面側は category_ids とカテゴリ一覧から区画を組み立てる。
category_section_id: z.number().nullable(),
// 「新着」区切り（設計書 v1.8 / 4.9章）: 現時点の未読の先頭キャラ発言の seq。
// 会話を開く直前に一覧が計算した値をチャット画面へ渡し、区切り位置を固定する。
// 未読が無ければ null。
first_unread_seq: z.number().nullable(),
// 一覧の「最近使用した順」用: そのキャラとの1対1で最後に発言があった時刻
// （利用者・キャラどちらでも可）。会話が無い場合は null。
last_activity_at: z.string().nullable(),
// 最後の発言のプレビュー（一覧用、LINE風）: その会話の最後の発言本文を
// 空白・改行を1つの空白へ畳んで先頭200文字までにしたもの。発言が無い
// 場合は空文字。表示側は行幅に収まらない分を「…」で省略する。
last_message_preview: z.string(),
// 自動議題の自動投稿がオンかどうか。設定メニューの初期値用。
auto_topic_enabled: z.boolean(),
// 自動投稿の残り回数: 連続自動投稿の上限（TOPIC_MAX_AUTO）
// から現在の連続自動投稿回数（auto_topic_count）を引いたもの。0未満には
// ならない。自動がオンでも残り0なら一覧では通常表示に戻すために使う。
auto_topic_remaining: z.number(),
// 自動投稿が実際に発火し得る状態かどうか（一覧の「自動：N」タグと枠色の
// 表示条件）。自動投稿の走査（scanAutoTopics）が投下対象にする条件のうち、
// 時間経過だけに依存するもの（最後の発言から30分経過・議題失敗後の
// クールダウン）を除いたもの: 自動がオン、残り回数が1以上、最後の発言が
// 存在してキャラ側であること、最後のリクエストが failed でないこと。
// 発言がまだ無い会話や、最後の発言が利用者側の会話は、設定がオンでも
// 永遠に発火しないため false になる（オンという設定自体は
// auto_topic_enabled が別に返す）。
auto_topic_active: z.boolean(),
});

export const requestInfoOut = z.object({
status: z.enum(["none", "pending", "processing", "failed"]),
request_id: z.number().nullable(),
fail_reason: z.string(),
fail_detail: z.string(),
requested_at: z.string().nullable(),
elapsed_seconds: z.number(),
unreplied_count: z.number(),
// 発生源（manual / auto）。自動生成の開始待ちは送信取り消しの対象外にするため、
// 画面側の取り消しボタン表示判定に使う。
origin: z.string(),
});

export const draftOut = z.object({ body: z.string(), fail_reason: z.string() }).nullable();

// 再生成のバッチ情報（再生成機能 設計書 v0.2）: 会話画面が、レビューモード中に
// バッチ先頭へ「再生成」ボタン（can_regenerate の時）と「再生成履歴」ボタン
// （has_regen の時＝実際に再生成した記録がある時だけ）を出すための、
// request_id 単位の情報。has_history は連番0（元の生成）を含む履歴の有無で、
// バー自体の表示判定に使う。
export const regenBatchOut = z.object({
  request_id: z.number(),
  can_regenerate: z.boolean(),
  has_history: z.boolean(),
  has_regen: z.boolean(),
  running: z.boolean(),
});

// 再生成候補1件の表示用スキーマ（履歴シート用）。messages は解析後の発言列。
export const regenCandidateOut = z.object({
  id: z.number(),
  seq_no: z.number(),
  engine: z.string(),
  model: z.string(),
  model_label: z.string(),
  non_isolated: z.boolean(),
  // Web検索（2026-12-13）: その段の生成でWeb検索がオンだったか
  // （元の生成のスナップショットから引き継いだ値）。
  web_search: z.boolean(),
  status: z.string(),
  error: z.string(),
  created_at: z.string(),
  adopted: z.boolean(),
  orphaned: z.boolean(),
  context_source: z.string(),
  settings_sources: z.array(z.string()),
  messages: z.array(
    z.object({
      kind: z.string(),
      speaker_name: z.string(),
      body: z.string(),
      is_loud: z.boolean(),
    }),
  ),
  choices: z.array(z.string()),
});

export async function charImageUrl(ctx: Ctx, row: CharacterRow): Promise<string | null> {
if (!row.imageBlobKey) return null;
try {
return await ctx.blobs.getUrl(row.imageBlobKey);
} catch {
return null;
}
}

/** 全キャラのカテゴリ割り当てを Map<characterId, categoryId[]> で返す（v1.25・複数カテゴリ）。
 * characterIds を渡すと、そのキャラ分だけに絞る（逐次表示の小単位取得用）。 */
export async function categoryIdsByCharacter(db: Db, characterIds?: readonly number[]): Promise<Map<number, number[]>> {
  if (characterIds && characterIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(schema.characterCategories)
    .where(characterIds ? inArray(schema.characterCategories.characterId, [...characterIds]) : undefined)
    .orderBy(asc(schema.characterCategories.categoryId));
  const map = new Map<number, number[]>();
  for (const r of rows) {
    const arr = map.get(r.characterId) ?? [];
    arr.push(r.categoryId);
    map.set(r.characterId, arr);
  }
  // 旧カラム（characters.category_id）にだけ残っている割り当てを拾うフォールバックは
  // 廃止した。正は character_categories のみ（移行は drizzle/0010 で完了済み）。
  // フォールバック除去の前後で全キャラの割り当てが一致することも実データで
  // 確認済み（2026-11-25、除去前後の listHome 比較で37キャラ全件一致）。
  return map;
}

type CategoryRow = typeof schema.categories.$inferSelect;

/** 全カテゴリ行を返す（登録順）。 */
export async function allCategoryRows(db: Db): Promise<CategoryRow[]> {
  return await db.select().from(schema.categories).orderBy(asc(schema.categories.id));
}

// カテゴリ木ロジック（子孫展開・祖先集合・祖先除外）は共用モジュール
// ./category-tree が正（クライアントと同一実装を使う。冗長性レビュー B-6 で
// 一本化）。CategoryRow は { id, parentId } の形がそのまま渡せる。

/**
 * 全キャラの割り当てへ祖先除外ルールを適用し直す（v1.27・設計書 v1.7.1）。
 * カテゴリの親子関係が変わった時に呼び、親子で重なった割り当てを子だけに整理する。
 * 変更があったキャラだけ書き直す。
 */
export async function normalizeAllCharacterCategories(db: Db): Promise<void> {
  const rows = await allCategoryRows(db);
  const map = await categoryIdsByCharacter(db);
  for (const [characterId, ids] of map) {
    const pruned = pruneAncestorCategoryIds(rows, ids);
    if (pruned.length !== ids.length) {
      await replaceCharacterCategories(db, characterId, pruned);
    }
  }
}

/** キャラのカテゴリ割り当てを丸ごと差し替える。旧カラム（characters.category_id）への
 * 先頭カテゴリの同期は停止した（読み側は character_categories のみを参照し、実データの
 * 一致は検証済みのため、旧カラムは移行時点の値を保持するだけになった）。 */
export async function replaceCharacterCategories(db: Db, characterId: number, categoryIds: number[]) {
  const uniq = [...new Set(categoryIds)].sort((a, b) => a - b);
  await db.delete(schema.characterCategories).where(eq(schema.characterCategories.characterId, characterId));
  for (const cid of uniq) {
    await db.insert(schema.characterCategories).values({ characterId, categoryId: cid });
  }
}

// ------------------------------------------------------- カテゴリの共通JSON形式（名前パス）
//
// アバター管理ツールと共通のJSON形式: キャラのJSONに categories を追加し、
// 値は「名前パスの配列の配列」とする（例: [["ゲーム","シリーズ名","キャラ名"],
// ["アニメ","作品名"]]）。入れるのは直接付けた一番深いカテゴリだけ
// で、カテゴリツリーの情報は別には渡さない。カテゴリIDはアプリ・利用者
// ごとに異なるため交換の単位にせず、名前パスで識別する。形式識別子
// （avatar-profile/1.0）は据え置きで、categories は追加フィールドとして扱う。

/** カテゴリIDから、ルートからの名前パス（名前の配列）を組み立てる（出力用）。 */
export function categoryNamePath(rows: readonly CategoryRow[], id: number): string[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const names: string[] = [];
  const seen = new Set<number>();
  let cur: CategoryRow | undefined = byId.get(id);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    names.unshift(cur.name);
    cur = cur.parentId != null ? byId.get(cur.parentId) : undefined;
  }
  return names;
}

/**
 * 共通JSON形式の categories（名前パスの配列）を解決してキャラへ割り当てる。
 * パスを先頭から辿り、同じ親の下に同名のカテゴリがあればそれを使い、
 * 無ければ作成する（途中の階層も自動作成）。一番深いカテゴリへ割り当て、
 * 祖先除外の正規化（pruneAncestorCategoryIds）を適用する。形が不正なパス
 * （空の配列、文字列でない・空白だけの要素を含むもの）は無視する。
 */
async function applyCategoryPaths(db: Db, characterId: number, rawPaths: unknown[]): Promise<void> {
  const paths: string[][] = [];
  for (const p of rawPaths) {
    if (!Array.isArray(p) || p.length === 0) continue;
    const segs: string[] = [];
    let ok = true;
    for (const s of p) {
      if (typeof s !== "string" || !s.trim()) {
        ok = false;
        break;
      }
      segs.push(s.trim());
    }
    if (ok) paths.push(segs);
  }
  const rows = await allCategoryRows(db);
  const resolved: number[] = [];
  for (const segs of paths) {
    let parentId: number | null = null;
    let leafId: number | null = null;
    for (const name of segs) {
      const found = rows.find((r) => r.name === name && (r.parentId ?? null) === parentId);
      if (found) {
        leafId = found.id;
      } else {
        const ins = await db.insert(schema.categories).values({ name, parentId }).returning({ id: schema.categories.id });
        const newRow: CategoryRow = { id: ins[0]!.id, name, parentId, createdAt: new Date() };
        rows.push(newRow);
        leafId = newRow.id;
      }
      parentId = leafId;
    }
    if (leafId != null) resolved.push(leafId);
  }
  const pruned = pruneAncestorCategoryIds(rows, [...new Set(resolved)]);
  await replaceCharacterCategories(db, characterId, pruned);
}

/**
 * 取り込みJSONの categories をキャラへ反映する（共通JSON形式）。
 * フィールド自体が無い場合は割り当てを変更しない。フィールドがある場合
 * （空配列を含む）は、その内容で置き換える。配列でない値は不正として
 * 変更しない（壊れた値で既存の割り当てを消さないため）。
 */
export async function applyProfileCategories(db: Db, profile: Record<string, unknown>, characterId: number): Promise<void> {
  if (!("categories" in profile)) return;
  const raw = profile["categories"];
  if (!Array.isArray(raw)) return;
  await applyCategoryPaths(db, characterId, raw);
}

// ------------------------------------------------------- 未返信・未読・最終活動の共通計算
//
// 一覧（listHome）では対象ごとに発言を読むと、キャラ・グループの数だけ
// クエリが直列に積み重なって初回表示が遅くなる（2026-12-11、個人タブの
// 高速化）。そのため一覧用の集計は homeStatsBulk が全対象分をまとめて
// 定数回のクエリで済ませる: 発言は本文を含まない軽い列だけを全件読み、
// 未返信・未読・先頭未読・最終活動を JS 側で数え、最後の発言の本文
// （プレビュー用）だけを対象ごとの最大 seq の行に絞って別途取る。

/** seq 昇順の行から、境界（最後に done になった upto_seq）より後の件数と末尾 seq を出す。 */
export function unrepliedFromRows(rows: { seq: number }[], doneUpto: number): { count: number; lastUserSeq: number } {
  const un = rows.filter((r) => r.seq > doneUpto);
  return { count: un.length, lastUserSeq: un.length ? un[un.length - 1]!.seq : 0 };
}

type TargetHomeStats = {
  unrepliedCount: number;
  unreadCount: number;
  firstUnreadSeq: number | null;
  lastActivityAt: string | null;
  // 最後の発言のプレビュー（一覧用）: 本文（空白・改行を畳み先頭200文字まで）と、
  // グループでキャラ発言の場合の発言者表示名（それ以外は空文字）。
  // 発言が無い会話では本文は空文字。
  lastMessagePreview: string;
  lastMessageSpeaker: string;
  // 最後の発言がキャラ側かどうか（発言が無い会話では false）。自動投稿の
  // 走査（scanAutoTopics）は「最後の発言がキャラ側」の会話にしか投下
  // しないため、一覧の「自動」タグ表示条件（auto_topic_active）の材料に
  // する。判定は走査側と同一（1対1は speaker="character"、グループは
  // kind="character"）。
  lastIsCharacter: boolean;
};

/** 一覧プレビュー用に発言本文を整える: 空白・改行の連続を1つの空白へ畳み、
 * 前後の空白を取り除き、先頭200文字までに切り詰める（表示側の省略は別途
 * 行幅で行うため、ここでの切り詰めは転送量の上限としてだけ働く）。 */
function previewText(body: string): string {
  return body.replace(/\s+/g, " ").trim().slice(0, 200);
}

/**
 * 一覧用: 全キャラ・全グループの未返信数・未読数・先頭未読・最終活動・
 * 最後の発言プレビューを、対象数によらない定数回のクエリでまとめて算出する
 * （2026-12-11、個人タブの高速化）。以前は対象ごとに「発言全件（本文込み）＋
 * 最後に完了したリクエスト」を直列に読んでおり、キャラ59人・グループ数十件で
 * 何百回ものクエリと全会話本文の読み込みが初回表示と20秒ごとの再取得の
 * たびに走っていた。判定規則は従来と同一:
 * - 未返信 = 最後に done になった upto_seq より後の利用者発言
 *   （グループでは AI が書いた利用者の続き発言 ai_authored=1 を除く）。
 * - 未読 = 既読位置より後のキャラ発言（グループではナレーションも含む）。
 * - 最終活動 = 全発言の最新 createdAt（グループで発言が無い場合は null を
 *   返し、呼び出し側がグループ作成時刻で代用する）。
 * - 最後の発言 = seq が最大の行（同点は id が大きい方）。
 * 戻り値の Map は全キャラ・全グループ分の項目を持つ（発言が無い対象は
 * ゼロ値）。削除済み対象の発言行は無視する。
 *
 * scope（2026-12-11、個人タブの逐次表示）: chatIds / groupIds を渡すと、
 * その対象分だけに絞って集計する。逐次表示の小単位取得では、表示する
 * 数人分の発言だけを読めば済むため、全会話の走査を避けられる。
 * 省略した側は従来通り全件（listHome は両方省略）。
 */
export async function homeStatsBulk(
  db: Db,
  scope?: { chatIds?: readonly number[]; groupIds?: readonly number[] },
): Promise<{ chat: Map<number, TargetHomeStats>; group: Map<number, TargetHomeStats> }> {
  const chatIds = scope?.chatIds;
  const groupIds = scope?.groupIds;
  const [charRows, groupRows, doneRows, chatMsgs, groupMsgs, chatLast, groupLast] = await Promise.all([
    chatIds && chatIds.length === 0
      ? Promise.resolve([] as { id: number; lastReadSeq: number }[])
      : db
          .select({ id: schema.characters.id, lastReadSeq: schema.characters.lastReadSeq })
          .from(schema.characters)
          .where(chatIds ? inArray(schema.characters.id, [...chatIds]) : undefined),
    groupIds && groupIds.length === 0
      ? Promise.resolve([] as { id: number; lastReadSeq: number }[])
      : db
          .select({ id: schema.groups.id, lastReadSeq: schema.groups.lastReadSeq })
          .from(schema.groups)
          .where(groupIds ? inArray(schema.groups.id, [...groupIds]) : undefined),
    db
      .select({
        targetKind: schema.replyRequests.targetKind,
        targetId: schema.replyRequests.targetId,
        upto: sql<number>`max(${schema.replyRequests.uptoSeq})`,
      })
      .from(schema.replyRequests)
      .where(
        and(
          eq(schema.replyRequests.status, "done"),
          // 絞り込み時は対象の種類とIDの組で限定する。空配列の側は
          // inArray が偽になるため、その種類は1件も返らない。
          chatIds || groupIds
            ? sql`(${schema.replyRequests.targetKind} = 'chat' and ${inArray(schema.replyRequests.targetId, [...(chatIds ?? [])])})
                or (${schema.replyRequests.targetKind} = 'group' and ${inArray(schema.replyRequests.targetId, [...(groupIds ?? [])])})`
            : undefined,
        ),
      )
      .groupBy(schema.replyRequests.targetKind, schema.replyRequests.targetId),
    chatIds && chatIds.length === 0
      ? Promise.resolve(
          [] as { characterId: number; seq: number; speaker: "user" | "character"; createdAt: Date }[],
        )
      : db
          .select({
            characterId: schema.messages.characterId,
            seq: schema.messages.seq,
            speaker: schema.messages.speaker,
            createdAt: schema.messages.createdAt,
          })
          .from(schema.messages)
          .where(chatIds ? inArray(schema.messages.characterId, [...chatIds]) : undefined),
    groupIds && groupIds.length === 0
      ? Promise.resolve(
          [] as {
            groupId: number;
            seq: number;
            kind: "user" | "character" | "raw" | "narration";
            aiAuthored: number;
            createdAt: Date;
          }[],
        )
      : db
          .select({
            groupId: schema.groupMessages.groupId,
            seq: schema.groupMessages.seq,
            kind: schema.groupMessages.kind,
            aiAuthored: schema.groupMessages.aiAuthored,
            createdAt: schema.groupMessages.createdAt,
          })
          .from(schema.groupMessages)
          .where(groupIds ? inArray(schema.groupMessages.groupId, [...groupIds]) : undefined),
    // 最後の発言（プレビュー用）だけ本文を読む: 対象ごとの最大 seq の行に絞る。
    chatIds && chatIds.length === 0
      ? Promise.resolve(
          [] as { id: number; characterId: number; seq: number; speaker: "user" | "character"; body: string }[],
        )
      : db
          .select({
            id: schema.messages.id,
            characterId: schema.messages.characterId,
            seq: schema.messages.seq,
            speaker: schema.messages.speaker,
            body: schema.messages.body,
          })
          .from(schema.messages)
          .where(
            chatIds
              ? and(
                  inArray(schema.messages.characterId, [...chatIds]),
                  sql`${schema.messages.seq} = (select max(seq) from messages m2 where m2.character_id = ${schema.messages.characterId})`,
                )
              : sql`(${schema.messages.characterId}, ${schema.messages.seq}) in (select character_id, max(seq) from messages group by character_id)`,
          ),
    groupIds && groupIds.length === 0
      ? Promise.resolve(
          [] as {
            id: number;
            groupId: number;
            seq: number;
            kind: "user" | "character" | "raw" | "narration";
            speakerName: string;
            body: string;
          }[],
        )
      : db
          .select({
            id: schema.groupMessages.id,
            groupId: schema.groupMessages.groupId,
            seq: schema.groupMessages.seq,
            kind: schema.groupMessages.kind,
            speakerName: schema.groupMessages.speakerName,
            body: schema.groupMessages.body,
          })
          .from(schema.groupMessages)
          .where(
            groupIds
              ? and(
                  inArray(schema.groupMessages.groupId, [...groupIds]),
                  sql`${schema.groupMessages.seq} = (select max(seq) from group_messages m2 where m2.group_id = ${schema.groupMessages.groupId})`,
                )
              : sql`(${schema.groupMessages.groupId}, ${schema.groupMessages.seq}) in (select group_id, max(seq) from group_messages group by group_id)`,
          ),
  ]);

  const emptyStats = (): TargetHomeStats => ({
    unrepliedCount: 0,
    unreadCount: 0,
    firstUnreadSeq: null,
    lastActivityAt: null,
    lastMessagePreview: "",
    lastMessageSpeaker: "",
    lastIsCharacter: false,
  });
  const chat = new Map(charRows.map((c) => [c.id, emptyStats()]));
  const group = new Map(groupRows.map((g) => [g.id, emptyStats()]));
  const chatReadSeq = new Map(charRows.map((c) => [c.id, c.lastReadSeq]));
  const groupReadSeq = new Map(groupRows.map((g) => [g.id, g.lastReadSeq]));
  const doneUpto = new Map(doneRows.map((r) => [`${r.targetKind}:${r.targetId}`, r.upto]));

  const noteActivity = (stats: TargetHomeStats, createdAt: Date) => {
    const iso = createdAt.toISOString();
    if (stats.lastActivityAt === null || iso > stats.lastActivityAt) stats.lastActivityAt = iso;
  };
  const noteUnread = (stats: TargetHomeStats, seq: number) => {
    stats.unreadCount++;
    if (stats.firstUnreadSeq === null || seq < stats.firstUnreadSeq) stats.firstUnreadSeq = seq;
  };

  for (const m of chatMsgs) {
    const stats = chat.get(m.characterId);
    if (!stats) continue;
    noteActivity(stats, m.createdAt);
    if (m.speaker === "user" && m.seq > (doneUpto.get(`chat:${m.characterId}`) ?? 0)) stats.unrepliedCount++;
    if (m.speaker === "character" && m.seq > (chatReadSeq.get(m.characterId) ?? 0)) noteUnread(stats, m.seq);
  }
  for (const m of groupMsgs) {
    const stats = group.get(m.groupId);
    if (!stats) continue;
    noteActivity(stats, m.createdAt);
    // AIが書いた利用者の続き発言は未返信に数えない（groupUnreplied と同じ）。
    if (m.kind === "user" && m.aiAuthored !== 1 && m.seq > (doneUpto.get(`group:${m.groupId}`) ?? 0)) {
      stats.unrepliedCount++;
    }
    // ナレーション（v3.1）も通常発言と同じく未読に数える。
    if ((m.kind === "character" || m.kind === "narration") && m.seq > (groupReadSeq.get(m.groupId) ?? 0)) {
      noteUnread(stats, m.seq);
    }
  }

  // 最大 seq が同点の行が複数あれば id が大きい方を最後の発言とする。
  const chatLastById = new Map<number, (typeof chatLast)[number]>();
  for (const r of chatLast) {
    const cur = chatLastById.get(r.characterId);
    if (!cur || r.id > cur.id) chatLastById.set(r.characterId, r);
  }
  for (const [characterId, r] of chatLastById) {
    const stats = chat.get(characterId);
    if (!stats) continue;
    stats.lastMessagePreview = previewText(r.body);
    stats.lastIsCharacter = r.speaker === "character";
  }
  const groupLastById = new Map<number, (typeof groupLast)[number]>();
  for (const r of groupLast) {
    const cur = groupLastById.get(r.groupId);
    if (!cur || r.id > cur.id) groupLastById.set(r.groupId, r);
  }
  for (const [groupId, r] of groupLastById) {
    const stats = group.get(groupId);
    if (!stats) continue;
    stats.lastMessagePreview = previewText(r.body);
    // キャラ発言（なりきり発言を含む）の時だけ発言者名を付け、それ以外
    // （利用者自身の発言・ナレーション・raw）は名前なしで本文だけ見せる。
    stats.lastMessageSpeaker = r.kind === "character" ? r.speakerName : "";
    stats.lastIsCharacter = r.kind === "character";
  }

  return { chat, group };
}

export async function chatUnreplied(db: Db, characterId: number): Promise<{ count: number; lastUserSeq: number}> {
const doneUpto = await lastDoneUpto(db, "chat", characterId);
const rows = await db
.select({ seq: schema.messages.seq })
.from(schema.messages)
.where(and(eq(schema.messages.characterId, characterId), eq(schema.messages.speaker, "user")))
.orderBy(asc(schema.messages.seq));
return unrepliedFromRows(rows, doneUpto);
}

export async function groupUnreplied(db: Db, groupId: number): Promise<{ count: number; lastUserSeq: number}> {
const doneUpto = await lastDoneUpto(db, "group", groupId);
const rows = await db
.select({ seq: schema.groupMessages.seq })
.from(schema.groupMessages)
// AIが書いた利用者の続き発言（ai_authored=1）は未返信に数えない。数えると
// 生成のたびに「未返信あり」と判定され、続き発言への返信リクエストが
// 自動で作られ続けてしまう。
.where(and(eq(schema.groupMessages.groupId, groupId), eq(schema.groupMessages.kind, "user"), eq(schema.groupMessages.aiAuthored, 0)))
.orderBy(asc(schema.groupMessages.seq));
return unrepliedFromRows(rows, doneUpto);
}

// ------------------------------------------------------- 未読（設計書 v1.5 / 4.5章）
//
// 未読 = 利用者が最後にその会話を開いてから到着したキャラ発言の数。
// 既読位置は characters.last_read_seq / groups.last_read_seq に保持し、
// 既読化は会話画面の状態取得（getChatState / getGroupState）でのみ行う。
// 仲介用の取得（getWorkItems 等）は既読化しない。

export async function groupMemberRows(db: Db, groupId: number) {
const links = await db.select().from(schema.groupMembers).where(eq(schema.groupMembers.groupId, groupId)).orderBy(asc(schema.groupMembers.id));
if (!links.length) return [] as { characterId: number; character: CharacterRow | null; friendlinessOverride: number | null; toneOverride: number | null }[];
const chars = await db.select().from(schema.characters).where(inArray(schema.characters.id, links.map((l) => l.characterId)));
const byId = new Map(chars.map((c) => [c.id, c]));
return links.map((link) => ({ characterId: link.characterId, character: byId.get(link.characterId) ?? null, friendlinessOverride: link.friendlinessOverride ?? null, toneOverride: link.toneOverride ?? null }));
}

/** 文字列の先頭1行だけを取り出す（前後の空白は除く）。 */
function firstLineOf(s: string): string {
  return (s.split(/\r?\n/)[0] ?? "").trim();
}

/** 口癖・決め台詞のうち1つだけを取り出す（並列の区切り「 / 」「／」・改行で
 * 最初の1つだけ残す。「、」や「・」は1つの台詞の途中にも現れるため区切らない）。 */
function firstCatchphrase(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  return (s.split(/\s*\/\s*|／|\n/)[0] ?? "").trim();
}

/** 設定本文から「タイトル」節の本文を取り出す（節が無ければ空文字）。
 * 節は profileToParts が `「タイトル」\n本文` の形で "\n\n" 連結したもの。 */
function settingsSectionBody(text: string, title: string): string {
  const head = `「${title}」`;
  const start = text.indexOf(head);
  if (start < 0) return "";
  const rest = text.slice(start + head.length);
  const next = rest.indexOf("\n\n「");
  return (next >= 0 ? rest.slice(0, next) : rest).trim();
}

/** ゲスト候補カードの外見1句（2026-12-16、利用者要望）: 見た目の要素欄
 * （image_base.elements）の先頭3件までを「項目名: 内容」でつなぎ、60字で
 * 切る。要素欄が外見の正本のため、人物設定冒頭の文などからは作らない
 * （要素欄が空のキャラは外見行自体を出さない）。 */
const GUEST_APPEARANCE_LIMIT = 60;
function guestAppearancePhrase(profile: Record<string, unknown>): string {
  const phrase = appearanceElements(profile)
    .slice(0, 3)
    .map((e) => `${e.key}: ${firstLineOf(e.value)}`)
    .join("、");
  return phrase.length > GUEST_APPEARANCE_LIMIT ? `${phrase.slice(0, GUEST_APPEARANCE_LIMIT - 1)}…` : phrase;
}

/**
 * ゲスト候補の要約カード（2026-11-30、利用者指定で設定抜粋800字から差し替え）:
 * ゲスト候補として生成材料へ送るのは、1人あたり次の項目だけの要約カードにする。
 * 名前（表示名）／概要1行（所属と役割）／外見1句（見た目の要素欄の先頭3件
 * まで、60字まで。2026-12-16 追加）／一人称／口癖・決め台詞1つ／話し方1行
 * （語尾・敬語か否か・荒さ）／性格の核1行（頻度が最も高い特徴を最大2つ）。
 * 1人あたり約240字を上限とする（外見1句の追加に合わせて200字から拡大）。
 * 送らないもの: 人物設定の全文、参考情報の要約、挨拶の例、性格特徴の
 * 全リスト、二人称と関係性（相手依存で誤用を招くため。参加者は名前で
 * 呼ばせる）。
 * カードは保持しているプロフィールJSON（無ければ設定本文の節）からの機械的な
 * 抜き出しで作り、新たな要約生成はしない。
 */
export function guestSummaryCard(c: CharacterRow): string {
  let summary = "";
  let appearance = "";
  let firstPerson = "";
  let catchphrase = "";
  let speechStyle = "";
  let coreTraits: string[] = [];
  const profile = c.sourceJson ? parseAvatarProfile(c.sourceJson) : null;
  if (profile) {
    summary = firstLineOf(strVal(profile["summary"]));
    appearance = guestAppearancePhrase(profile);
    const speech = objVal(profile["speech"]);
    speechStyle = firstLineOf(strVal(speech["style"]));
    const st = objVal(speech["structured"]);
    firstPerson = strVal(st["first_person"]).trim();
    catchphrase = firstCatchphrase(strVal(st["catchphrase"]));
    // 性格の核: 実効頻度が最も高い特徴を最大2つ（実効頻度の求め方は
    // profileToParts と同一: effective_frequency ?? frequency ?? レベル）。
    const flavor = objVal(profile["flavor"]);
    const flavorLevel = typeof flavor["level"] === "number" ? (flavor["level"] as number) : 3;
    const traitsRaw = Array.isArray(flavor["traits"]) ? flavor["traits"] : [];
    coreTraits = traitsRaw
      .map((t) => objVal(t))
      .filter((t) => t["enabled"] !== false)
      .map((t) => {
        const eff =
          typeof t["effective_frequency"] === "number"
            ? (t["effective_frequency"] as number)
            : typeof t["frequency"] === "number"
              ? (t["frequency"] as number)
              : flavorLevel;
        return { eff, label: strVal(t["label"]).trim() };
      })
      .filter((t) => t.eff > 0 && t.label !== "")
      .sort((a, b) => b.eff - a.eff)
      .slice(0, 2)
      .map((t) => t.label);
  } else {
    // 保持JSONが無いキャラは、設定本文の節から同じ項目を機械的に抜き出す。
    summary = firstLineOf(settingsSectionBody(c.settingsText, "概要"));
    const appearanceLines = settingsSectionBody(c.settingsText, "見た目")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 3)
      .join("、");
    appearance =
      appearanceLines.length > GUEST_APPEARANCE_LIMIT
        ? `${appearanceLines.slice(0, GUEST_APPEARANCE_LIMIT - 1)}…`
        : appearanceLines;
    speechStyle = firstLineOf(settingsSectionBody(c.settingsText, "話し方"));
    const points = settingsSectionBody(c.settingsText, "話し方の要点");
    for (const line of points.split("\n")) {
      if (line.startsWith("一人称:")) firstPerson = line.slice("一人称:".length).trim();
      if (line.startsWith("口癖:")) catchphrase = firstCatchphrase(line.slice("口癖:".length));
    }
    const traitSection = settingsSectionBody(c.settingsText, "性格の特徴");
    coreTraits = traitSection
      .split("\n")
      .map((line) => {
        const m = line.match(/^- (.+?)（頻度: (\d+)\/5/);
        return m ? { label: m[1]!.trim(), eff: Number(m[2]) } : null;
      })
      .filter((t): t is { label: string; eff: number } => t !== null && t.eff > 0)
      .sort((a, b) => b.eff - a.eff)
      .slice(0, 2)
      .map((t) => t.label);
  }
  const lines = [
    `【${c.displayName}】`,
    summary ? `概要: ${summary}` : null,
    appearance ? `外見: ${appearance}` : null,
    firstPerson ? `一人称: ${firstPerson}` : null,
    catchphrase ? `口癖: ${catchphrase}` : null,
    speechStyle ? `話し方: ${speechStyle}` : null,
    coreTraits.length ? `性格: ${coreTraits.join("、")}` : null,
  ].filter((l): l is string => l !== null);
  const card = lines.join("\n");
  return card.length > GUEST_CARD_LIMIT ? `${card.slice(0, GUEST_CARD_LIMIT - 1)}…` : card;
}

/** ゲスト候補の母集団: 参加者を除く全キャラクター。 */
async function guestCandidateRows(db: Db, memberIds: Set<number>): Promise<CharacterRow[]> {
  const allChars = await db.select().from(schema.characters);
  return allChars.filter((c) => !memberIds.has(c.id));
}

/** 生成材料へ送信するゲスト候補（2026-11-26、利用者指定で送信量を削減）:
 * 参加者のいずれかと「完全に同じカテゴリに直接属する」非参加キャラだけを
 * 返す。全員分の設定を送ると無駄が多いため、候補から外れたキャラの設定は
 * 生成材料に含めない。同カテゴリの判定は直接の所属だけを見る: 祖先
 * カテゴリへの展開も、子孫カテゴリへの展開もしない（2026-11-26 再調整で、
 * 階層を考慮する旧判定から変更）。カテゴリを持たない参加者・候補は
 * どのカテゴリとも一致しない。
 * 候補が上限（GUEST_CANDIDATE_MAX = 6人）を超える場合は、生成リクエスト
 * ごとにランダムに6人を選ぶ（2026-11-30、利用者指定）。 */
/** ゲスト候補の母集団（上限・抽選なし）: 参加者のいずれかと完全に同じ
 * カテゴリへ直接属する非参加キャラ全員。プロンプトへ送る候補はこの
 * 母集団から抽選で上限まで選ぶ（guestPromptCandidateRows）。アイコン表示の
 * 名前照合（guestIconMatchCandidates）も同じ母集団を対象にするため、
 * 抽選で送られなかった同カテゴリの登録キャラがゲストとして登場した場合
 * でも、その発言へアイコンを付けられる（2026-12-03 拡張: 抽選外れの
 * 同カテゴリの登録キャラにアイコンが付かなかった事象への対応）。 */
export async function guestCandidatePoolRows(db: Db, memberIds: Set<number>): Promise<CharacterRow[]> {
  const candidates = await guestCandidateRows(db, memberIds);
  if (!candidates.length || !memberIds.size) return [];
  const catMap = await categoryIdsByCharacter(db);
  const memberCats = new Set<number>();
  for (const mid of memberIds) {
    for (const cid of catMap.get(mid) ?? []) memberCats.add(cid);
  }
  if (!memberCats.size) return [];
  return candidates.filter((c) => (catMap.get(c.id) ?? []).some((cid) => memberCats.has(cid)));
}

export async function guestPromptCandidateRows(db: Db, memberIds: Set<number>): Promise<CharacterRow[]> {
  const matched = await guestCandidatePoolRows(db, memberIds);
  if (matched.length <= GUEST_CANDIDATE_MAX) return matched;
  const shuffled = [...matched];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = shuffled[i]!;
    shuffled[i] = shuffled[j]!;
    shuffled[j] = tmp;
  }
  return shuffled.slice(0, GUEST_CANDIDATE_MAX);
}

/**
 * 生成の文脈に含める履歴の範囲（設計書 v3.2）: 対象（キャラ／グループ）の
 * 「過去の履歴を使う」設定と境界から決まる。使わない設定なら常に空。
 * 使う設定なら、境界（history_boundary_seq）より後の発言だけが範囲で、
 * その中から直近 HISTORY_LIMIT 件。自動生成（auto）でも同じ規則で、
 * 対象自身の発言だけが材料になる（新規チャット型は作られたばかりで
 * 発言が無いため、常にまっさらな状態から始まる）。
 */
export function historyRange<T extends { seq: number }>(useHistory: boolean, boundarySeq: number, msgs: T[]): T[] {
  if (!useHistory) return [];
  return msgs.filter((m) => m.seq > boundarySeq).slice(-HISTORY_LIMIT);
}

/**
 * 区間の生成日時ラベル（設計書 v3.2 追補 / v3.3 改訂）: 区間ごとに、その区間で
 * 最初に生成された掛け合い（no_history の先頭発言）の生成日時を JST の
 * "YYYY/MM/DD HH:MM" で返す。戻り値は segment_no → 日時ラベルの Map。
 * no_history の発言が無い区間は含まない。
 */
export function segmentDateLabels(msgs: { segmentNo: number; noHistory: number; createdAt: Date }[]): Map<number, string> {
  const firstBySegment = new Map<number, number>();
  for (const m of msgs) {
    if (m.noHistory !== 1) continue;
    const t = m.createdAt.getTime();
    const cur = firstBySegment.get(m.segmentNo);
    if (cur == null || t < cur) firstBySegment.set(m.segmentNo, t);
  }
  const labels = new Map<number, string>();
  for (const [seg, t] of firstBySegment) {
    const p = jstParts(t);
    labels.set(seg, `${p.year}/${pad2(p.month)}/${pad2(p.day)} ${pad2(p.hours)}:${pad2(p.minutes)}`);
  }
  return labels;
}
