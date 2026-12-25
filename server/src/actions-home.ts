import { defineAction, z } from "@hatch/space-sdk";
import type { Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, asc, desc, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import * as schema from "./schema";
import { categoryDescendantIds, pruneAncestorCategoryIds } from "./category-tree";
import { normalizeKanaForSearch, sortCharacterLike, sortCharacterOccurrencesByCategory } from "./character-list";
import type { CharSort } from "./character-list";
import { okResponse } from "./action-shared";
import { addAppLog } from "./app-log";
import { getDb, getMetaMany, setMeta, getCharacterOrThrow } from "./core";
import type { Db } from "./core";
import { sweepTimeouts } from "./failures";
import { requestStatesBulk, homeRequestStatus } from "./requests";
import { characterOut, categoryIdsByCharacter, homeStatsBulk, allCategoryRows, normalizeAllCharacterCategories, replaceCharacterCategories } from "./state-builders";
import { TOPIC_MAX_AUTO, autoTopicActive } from "./topics";
import { voiceAutoplayWithheldBatches } from "./voice";
import type { VoiceAutoplayWithheld, VoiceMode, VoiceWithheldBatches } from "./voice";

// 一覧表示に必要なキャラ列だけ（設定本文・保持JSONは読まない）。
// source_image_url は保持JSON（source_json）全体を読まず、SQL の
// JSON 関数で代表画像（is_primary、無ければ先頭）の file だけを
// 取り出す（profileSourceImageFileUrl と同じ規則。http(s) URL の
// 検証は組み立て側で行う）。
const characterLightSelect = {
  id: schema.characters.id,
  name: schema.characters.name,
  displayName: schema.characters.displayName,
  imageBlobKey: schema.characters.imageBlobKey,
  themeColor: schema.characters.themeColor,
  isFavorite: schema.characters.isFavorite,
  autoTopicEnabled: schema.characters.autoTopicEnabled,
  autoTopicCount: schema.characters.autoTopicCount,
  voiceMode: schema.characters.voiceMode,
  settingsUpdatedAt: schema.characters.settingsUpdatedAt,
  sourceImageFile: sql<string | null>`case
    when instr(${schema.characters.sourceJson}, '"images"') > 0
      and json_valid(${schema.characters.sourceJson})
      and json_extract(${schema.characters.sourceJson}, '$.format') = 'avatar-profile'
      and json_type(${schema.characters.sourceJson}, '$.images') = 'array'
    then case
      when instr(${schema.characters.sourceJson}, '"is_primary"') > 0 then coalesce(
        (
          select json_extract(je.value, '$.file')
          from json_each(json_extract(${schema.characters.sourceJson}, '$.images')) je
          where json_extract(je.value, '$.is_primary') is not null
            and json_extract(je.value, '$.is_primary') not in (0, '')
          order by je.key limit 1
        ),
        json_extract(${schema.characters.sourceJson}, '$.images[0].file')
      )
      else json_extract(${schema.characters.sourceJson}, '$.images[0].file')
    end
  end`,
};

type CharacterLightRow = {
  id: number;
  name: string;
  displayName: string;
  imageBlobKey: string | null;
  themeColor: string;
  isFavorite: number;
  autoTopicEnabled: number;
  autoTopicCount: number;
  voiceMode: VoiceMode;
  settingsUpdatedAt: Date;
  sourceImageFile: string | null;
};

type HomeStats = Awaited<ReturnType<typeof homeStatsBulk>>;
type RequestStates = Awaited<ReturnType<typeof requestStatesBulk>>;

/**
 * 音声生成中（生成待ち・生成中の音声仕事が1件でもある）チャットの
 * ID集合。一覧セルの「音声生成中」タグ用。手動・自動・まとめて生成の
 * 区別なく数え、小説の読み上げは対象外。chatIds / groupIds を渡すと
 * その対象分だけを読む（逐次表示の小単位取得用）。
 */
async function voiceGeneratingTargets(
  db: Db,
  scope?: { chatIds?: number[]; groupIds?: number[] },
): Promise<{ chat: Set<number>; group: Set<number> }> {
  const scoped = scope
    ? or(
        ...(scope.chatIds
          ? [and(eq(schema.voiceJobs.targetType, "dm"), inArray(schema.voiceJobs.targetId, scope.chatIds))]
          : []),
        ...(scope.groupIds
          ? [and(eq(schema.voiceJobs.targetType, "group"), inArray(schema.voiceJobs.targetId, scope.groupIds))]
          : []),
      )
    : inArray(schema.voiceJobs.targetType, ["dm", "group"]);
  const rows = await db
    .select({ targetType: schema.voiceJobs.targetType, targetId: schema.voiceJobs.targetId })
    .from(schema.voiceJobs)
    .where(and(scoped, inArray(schema.voiceJobs.status, ["pending", "running"])))
    .groupBy(schema.voiceJobs.targetType, schema.voiceJobs.targetId);
  const chat = new Set<number>();
  const group = new Set<number>();
  for (const r of rows) {
    if (r.targetType === "dm") chat.add(r.targetId);
    else if (r.targetType === "group") group.add(r.targetId);
  }
  return { chat, group };
}

const emptyHomeStats = {
  unrepliedCount: 0,
  unreadCount: 0,
  firstUnreadSeq: null,
  lastActivityAt: null,
  lastMessagePreview: "",
  lastMessageSpeaker: "",
  lastMessageId: null,
  lastMessageRequestId: null,
  lastMessageGenerated: false,
  lastIsCharacter: false,
};

/**
 * 最後の発言が、自動再生ONの端末で音声自動生成完了まで伏せる
 * 生成発言かどうか。一覧プレビュー本文と発言者名を返さない判定。
 */
function lastPreviewHidden(
  st: {
    lastMessageGenerated: boolean;
    lastMessageId: number | null;
    lastMessageRequestId: number | null;
  },
  entry: VoiceWithheldBatches | undefined,
): boolean {
  return (
    !!entry &&
    st.lastMessageGenerated &&
    ((st.lastMessageId != null && entry.messageIds.has(st.lastMessageId)) ||
      (st.lastMessageRequestId != null && entry.batchIds.has(st.lastMessageRequestId)))
  );
}

/**
 * 自動再生ONの端末で音声自動生成中の返信を、一覧では「まだ返信が
 * 出来ていない」ものとして扱うための補正値。保留中の生成発言を除いて
 * 未読数と最終活動時刻を数え直すため、新着バッジは保留分だけでは
 * 出ず、新着順（最終活動順）でも保留分の時刻では前に移動しない。
 * 保留より前の未読があればその分だけバッジに出る。自動再生を切れば
 * 保留自体が無くなるため、バッジと並び順は通常通りに戻る。
 * 保留のあるチャット／グループ分だけ発言を読む。
 */
type WithheldListAdjustment = { unreadCount: number; lastActivityAt: string | null };

async function withheldListAdjustments(
  db: Db,
  withheld: VoiceAutoplayWithheld,
): Promise<{ chat: Map<number, WithheldListAdjustment>; group: Map<number, WithheldListAdjustment> }> {
  const chat = new Map<number, WithheldListAdjustment>();
  const group = new Map<number, WithheldListAdjustment>();
  const chatIds = [...withheld.chat.keys()];
  const groupIds = [...withheld.group.keys()];
  if (!chatIds.length && !groupIds.length) return { chat, group };

  const [charRows, groupRows] = await Promise.all([
    chatIds.length
      ? db
          .select({ id: schema.characters.id, lastReadSeq: schema.characters.lastReadSeq })
          .from(schema.characters)
          .where(inArray(schema.characters.id, chatIds))
      : Promise.resolve([] as { id: number; lastReadSeq: number }[]),
    groupIds.length
      ? db
          .select({ id: schema.groups.id, lastReadSeq: schema.groups.lastReadSeq })
          .from(schema.groups)
          .where(inArray(schema.groups.id, groupIds))
      : Promise.resolve([] as { id: number; lastReadSeq: number }[]),
  ]);

  const isWithheld = (
    entry: VoiceWithheldBatches,
    m: { id: number; requestId: number | null },
    generated: boolean,
  ) =>
    generated &&
    (entry.messageIds.has(m.id) || (m.requestId != null && entry.batchIds.has(m.requestId)));

  const RECENT_WINDOW = 50;
  const chatReadSeq = new Map(charRows.map((c) => [c.id, c.lastReadSeq]));
  const groupReadSeq = new Map(groupRows.map((g) => [g.id, g.lastReadSeq]));

  await Promise.all([
    ...chatIds.map(async (chatId) => {
      const entry = withheld.chat.get(chatId);
      if (!entry) return;
      const lastRead = chatReadSeq.get(chatId) ?? 0;
      const [unreadRows, recentRows] = await Promise.all([
        db
          .select({
            id: schema.messages.id,
            speaker: schema.messages.speaker,
            requestId: schema.messages.requestId,
            isTopic: schema.messages.isTopic,
          })
          .from(schema.messages)
          .where(and(eq(schema.messages.characterId, chatId), gt(schema.messages.seq, lastRead))),
        db
          .select({
            id: schema.messages.id,
            seq: schema.messages.seq,
            speaker: schema.messages.speaker,
            requestId: schema.messages.requestId,
            isTopic: schema.messages.isTopic,
            createdAt: schema.messages.createdAt,
          })
          .from(schema.messages)
          .where(eq(schema.messages.characterId, chatId))
          .orderBy(desc(schema.messages.seq))
          .limit(RECENT_WINDOW),
      ]);
      let unreadCount = 0;
      for (const m of unreadRows) {
        if (m.speaker !== "character") continue;
        if (isWithheld(entry, m, m.isTopic !== 1)) continue;
        unreadCount++;
      }
      let lastActivityAt: string | null = null;
      for (const m of recentRows) {
        if (isWithheld(entry, m, m.speaker === "character" && m.isTopic !== 1)) continue;
        lastActivityAt = m.createdAt.toISOString();
        break;
      }
      // 直近50件がすべて保留だった場合のみ、それ以前を遡って探す。
      if (lastActivityAt === null && recentRows.length === RECENT_WINDOW) {
        const minSeq = recentRows[recentRows.length - 1]!.seq;
        const older = await db
          .select({
            id: schema.messages.id,
            speaker: schema.messages.speaker,
            requestId: schema.messages.requestId,
            isTopic: schema.messages.isTopic,
            createdAt: schema.messages.createdAt,
          })
          .from(schema.messages)
          .where(and(eq(schema.messages.characterId, chatId), lt(schema.messages.seq, minSeq)))
          .orderBy(desc(schema.messages.seq));
        for (const m of older) {
          if (isWithheld(entry, m, m.speaker === "character" && m.isTopic !== 1)) continue;
          lastActivityAt = m.createdAt.toISOString();
          break;
        }
      }
      chat.set(chatId, { unreadCount, lastActivityAt });
    }),
    ...groupIds.map(async (groupId) => {
      const entry = withheld.group.get(groupId);
      if (!entry) return;
      const lastRead = groupReadSeq.get(groupId) ?? 0;
      const [unreadRows, recentRows] = await Promise.all([
        db
          .select({
            id: schema.groupMessages.id,
            kind: schema.groupMessages.kind,
            requestId: schema.groupMessages.requestId,
            isTopic: schema.groupMessages.isTopic,
            userAuthored: schema.groupMessages.userAuthored,
            aiAuthored: schema.groupMessages.aiAuthored,
          })
          .from(schema.groupMessages)
          .where(and(eq(schema.groupMessages.groupId, groupId), gt(schema.groupMessages.seq, lastRead))),
        db
          .select({
            id: schema.groupMessages.id,
            seq: schema.groupMessages.seq,
            kind: schema.groupMessages.kind,
            requestId: schema.groupMessages.requestId,
            isTopic: schema.groupMessages.isTopic,
            userAuthored: schema.groupMessages.userAuthored,
            aiAuthored: schema.groupMessages.aiAuthored,
            createdAt: schema.groupMessages.createdAt,
          })
          .from(schema.groupMessages)
          .where(eq(schema.groupMessages.groupId, groupId))
          .orderBy(desc(schema.groupMessages.seq))
          .limit(RECENT_WINDOW),
      ]);
      const isGenerated = (m: {
        kind: "user" | "character" | "raw" | "narration";
        isTopic: number;
        userAuthored: number;
        aiAuthored: number;
      }) =>
        m.isTopic !== 1 &&
        m.userAuthored !== 1 &&
        (m.kind === "character" || m.kind === "narration" || m.aiAuthored === 1);
      let unreadCount = 0;
      for (const m of unreadRows) {
        if (m.kind !== "character" && m.kind !== "narration") continue;
        if (isWithheld(entry, m, isGenerated(m))) continue;
        unreadCount++;
      }
      let lastActivityAt: string | null = null;
      for (const m of recentRows) {
        if (isWithheld(entry, m, isGenerated(m))) continue;
        lastActivityAt = m.createdAt.toISOString();
        break;
      }
      if (lastActivityAt === null && recentRows.length === RECENT_WINDOW) {
        const minSeq = recentRows[recentRows.length - 1]!.seq;
        const older = await db
          .select({
            id: schema.groupMessages.id,
            kind: schema.groupMessages.kind,
            requestId: schema.groupMessages.requestId,
            isTopic: schema.groupMessages.isTopic,
            userAuthored: schema.groupMessages.userAuthored,
            aiAuthored: schema.groupMessages.aiAuthored,
            createdAt: schema.groupMessages.createdAt,
          })
          .from(schema.groupMessages)
          .where(and(eq(schema.groupMessages.groupId, groupId), lt(schema.groupMessages.seq, minSeq)))
          .orderBy(desc(schema.groupMessages.seq));
        for (const m of older) {
          if (isWithheld(entry, m, isGenerated(m))) continue;
          lastActivityAt = m.createdAt.toISOString();
          break;
        }
      }
      group.set(groupId, { unreadCount, lastActivityAt });
    }),
  ]);
  return { chat, group };
}

/**
 * キャラ行（軽い列）から一覧項目を組み立てる（listHome 全件と
 * listHomeCharacters 小単位で共用。判定規則は両者で同一）。
 * 画像URLの発行は並行に行う（直列だとキャラ数ぶん待ちが積み重なる）。
 */
async function buildCharacterItems(
  ctx: Ctx,
  chars: CharacterLightRow[],
  catMap: Map<number, number[]>,
  statsChat: HomeStats["chat"],
  requestStates: RequestStates,
  voiceGeneratingChatIds: Set<number>,
  withheldChat: Map<number, VoiceWithheldBatches>,
  withheldAdjustments: Map<number, WithheldListAdjustment>,
) {
  const imageUrls = await Promise.all(
    chars.map((c) =>
      c.imageBlobKey ? ctx.blobs.getUrl(c.imageBlobKey).catch(() => null) : Promise.resolve(null),
    ),
  );
  return chars.map((c, i) => {
    const st = statsChat.get(c.id) ?? emptyHomeStats;
    const req = requestStates.get(`chat:${c.id}`);
    const previewHidden = lastPreviewHidden(st, withheldChat.get(c.id));
    // 音声自動生成中の返信は未着扱い: 未読数と最終活動時刻は
    // 保留分を除いた補正値を使う（新着バッジ・新着順に効かせない）。
    const adj = withheldAdjustments.get(c.id);
    return {
      id: c.id,
      name: c.name,
      display_name: c.displayName,
      image_url: imageUrls[i] ?? null,
      has_image: !!c.imageBlobKey,
      source_image_url:
        typeof c.sourceImageFile === "string" && /^https?:\/\//.test(c.sourceImageFile)
          ? c.sourceImageFile
          : null,
      theme_color: c.themeColor,
      is_favorite: c.isFavorite === 1,
      unreplied_count: st.unrepliedCount,
      unread_count: adj ? adj.unreadCount : st.unreadCount,
      request_status: homeRequestStatus(req?.active ?? null, req?.latest ?? null, req?.failAcked ?? 0),
      // 返信保存直後で音声仕事を作っている最中も「音声生成中」にする。
      voice_generating: voiceGeneratingChatIds.has(c.id) || withheldChat.has(c.id),
      category_ids: catMap.get(c.id) ?? [],
      // カテゴリ順の区画。逐次表示のカテゴリ順の時だけ出現ごとに上書きする。
      category_section_id: null as number | null,
      first_unread_seq: st.firstUnreadSeq,
      last_activity_at: adj ? adj.lastActivityAt : st.lastActivityAt,
      settings_updated_at: c.settingsUpdatedAt.toISOString(),
      last_message_preview: previewHidden ? "" : st.lastMessagePreview,
      last_message_preview_hidden: previewHidden,
      auto_topic_enabled: c.autoTopicEnabled === 1,
      auto_topic_remaining: Math.max(0, TOPIC_MAX_AUTO - c.autoTopicCount),
      auto_topic_active: autoTopicActive({
        enabled: c.autoTopicEnabled,
        count: c.autoTopicCount,
        lastIsCharacter: st.lastIsCharacter,
        latestStatus: req?.active?.status ?? req?.latest?.status ?? null,
      }),
    };
  });
}

type GroupLightRow = {
  id: number;
  name: string;
  status: string;
  isFavorite: number;
  autoTopicEnabled: number;
  autoTopicCount: number;
  voiceMode: VoiceMode;
  createdAt: Date;
};

/**
 * グループ行（軽い列）から一覧項目を組み立てる（listHome 全件と
 * listHomeGroups 小単位で共用。判定規則は両者で同一）。
 * メンバーの表示名・画像URL・テーマカラーは charInfoById で渡す
 * （全件取得ではキャラ一覧の画像URLを使い回し、小単位取得では
 * その単位のメンバー分だけ発行する）。
 */
function buildGroupItems(
  groupRows: GroupLightRow[],
  deps: {
    membersByGroup: Map<number, number[]>;
    charInfoById: Map<number, { displayName: string; themeColor: string; imageUrl: string | null }>;
    statsGroup: HomeStats["group"];
    requestStates: RequestStates;
    voiceGeneratingGroupIds: Set<number>;
    withheldGroup: Map<number, VoiceWithheldBatches>;
    withheldAdjustments: Map<number, WithheldListAdjustment>;
    scheduledGroupIds: Set<number>;
  },
) {
  return groupRows.map((g) => {
    const st = deps.statsGroup.get(g.id) ?? emptyHomeStats;
    const req = deps.requestStates.get(`group:${g.id}`);
    const memberIds = deps.membersByGroup.get(g.id) ?? [];
    const previewHidden = lastPreviewHidden(st, deps.withheldGroup.get(g.id));
    // 音声自動生成中の返信は未着扱い（個人側と同じ補正）。
    const adj = deps.withheldAdjustments.get(g.id);
    return {
      id: g.id,
      name: g.name,
      status: g.status,
      member_names: memberIds.map((id) => deps.charInfoById.get(id)?.displayName ?? "（削除済み）"),
      member_image_urls: memberIds.map((id) =>
        deps.charInfoById.has(id) ? (deps.charInfoById.get(id)?.imageUrl ?? null) : null,
      ),
      member_theme_colors: memberIds.map((id) => deps.charInfoById.get(id)?.themeColor ?? ""),
      unreplied_count: st.unrepliedCount,
      unread_count: adj ? adj.unreadCount : st.unreadCount,
      request_status: homeRequestStatus(req?.active ?? null, req?.latest ?? null, req?.failAcked ?? 0),
      voice_generating: deps.voiceGeneratingGroupIds.has(g.id) || deps.withheldGroup.has(g.id),
      is_favorite: g.isFavorite === 1,
      auto_topic_enabled: g.autoTopicEnabled === 1,
      auto_topic_remaining: Math.max(0, TOPIC_MAX_AUTO - g.autoTopicCount),
      auto_topic_active: autoTopicActive({
        enabled: g.autoTopicEnabled,
        count: g.autoTopicCount,
        lastIsCharacter: st.lastIsCharacter,
        latestStatus: req?.active?.status ?? req?.latest?.status ?? null,
      }),
      scheduled: deps.scheduledGroupIds.has(g.id),
      first_unread_seq: st.firstUnreadSeq,
      last_activity_at: (adj ? adj.lastActivityAt : st.lastActivityAt) ?? g.createdAt.toISOString(),
      last_message_preview: previewHidden ? "" : st.lastMessagePreview,
      last_message_speaker: previewHidden ? "" : st.lastMessageSpeaker,
      last_message_preview_hidden: previewHidden,
    };
  });
}

const groupOut = z.object({
  id: z.number(),
  name: z.string(),
  status: z.string(),
  member_names: z.array(z.string()),
  member_image_urls: z.array(z.string().nullable()),
  // 各メンバーのイメージカラー（一覧セルのアイコン枠の色。
  // member_names / member_image_urls と同じ並び。未設定は空文字）。
  member_theme_colors: z.array(z.string()),
  unreplied_count: z.number(),
  unread_count: z.number(),
  // 一覧セルの状態タグ用（characters 側と同じ意味。推敲中は polishing）。
  request_status: z.string(),
  // 音声生成中かどうか（characters 側と同じ意味）。一覧セルの
  // 「音声生成中」タグ表示用。
  voice_generating: z.boolean(),
  // お気に入り: 一覧の⭐️表示と、お気に入り優先の
  // 並び替えに使う（characters 側と同じ意味）。
  is_favorite: z.boolean(),
  // 「自動設定」（自動投稿）が有効かどうか。一覧で有効なグループの
  // 行の枠色を変えて見分けるために使う（characters 側と同じ意味）。
  auto_topic_enabled: z.boolean(),
  // 自動投稿の残り回数（characters 側と同じ意味）。自動がオンでも
  // 残り0なら一覧の枠色とバッジは付けず、通常表示に戻す。
  auto_topic_remaining: z.number(),
  // 自動投稿が実際に発火し得る状態かどうか（characters 側と
  // 同じ意味）。一覧の「自動：N」バッジと枠色はこの値で表示する。
  auto_topic_active: z.boolean(),
  // このグループを対象にするスケジュール（既存グループ型）が1個以上
  // あるかどうか。一覧で自動より暗い青の枠色と「スケジュール」の
  // バッジを付けて見分けるために使う（自動と両方ある時は自動の
  // 枠色を優先し、バッジは両方付ける）。
  scheduled: z.boolean(),
  first_unread_seq: z.number().nullable(),
  // 一覧の更新順ソート用: 最終発言時刻（自動生成分も
  // 含む）。自動再生ONの端末で音声自動生成中の返信は未着扱いで
  // 除く。発言が無い場合はグループ作成時刻で代用する。
  last_activity_at: z.string(),
  // 最後の発言のプレビュー（一覧用、LINE風）: 最後の発言本文（空白・
  // 改行を畳んで先頭200文字まで）と、キャラ発言の時の発言者表示名
  // （それ以外は空文字）。発言が無い場合は本文は空文字。
  last_message_preview: z.string(),
  last_message_speaker: z.string(),
  // 自動再生ONの端末で音声自動生成中の返信を伏せているか。
  // true の時はプレビュー本文と発言者名を返さない。
  last_message_preview_hidden: z.boolean(),
});

/** 保存済みの一覧表示設定（並び替え）を meta から読む。
 * 項目は更新順（newest）／五十音順／カテゴリ順の3項目で、
 * 既定は更新順。更新順へ統合して廃止した「最近話した順」
 * （recent）で保存されていた場合は更新順へ読み替える。廃止した
 * 「古い順」（oldest）と、旧形式（種類＋昇順／降順）や
 * 未保存・不明値は既定へ戻す（旧形式の追加順・降順だけは
 * 更新順と同じ newest として引き継ぐ）。 */
async function readListPrefs(db: Db): Promise<CharSort> {
  const prefs = await getMetaMany(db, ["pref_char_sort", "pref_char_sort_dir"]);
  const savedSortRaw = prefs.get("pref_char_sort") ?? "";
  if (
    savedSortRaw === "newest" ||
    savedSortRaw === "gojuon" ||
    savedSortRaw === "category"
  ) {
    return savedSortRaw;
  }
  // 「最近話した順」（recent）は更新順へ統合済みのため読み替える。
  // それ以外（古い順・旧形式・未保存・不明値）も既定の更新順。
  return "newest";
}

const categoriesOut = z.array(
  z.object({ id: z.number(), name: z.string(), parent_id: z.number().nullable() }),
);
export const homeActions = {
  listHome: defineAction({
    description: "キャラ一覧とグループ一覧（未返信数・リクエスト状態・音声生成中かどうかつき）を返します。request_status は一覧セルの状態タグ用で、none / pending（返信待ち）/ processing（生成中）/ polishing（推敲中。生成後に推敲する設定で原文を預かっている間）/ failed（失敗）のいずれかです。voice_generating はそのチャットに生成待ち・生成中の音声仕事が1件でもあれば true で、一覧セルの「音声生成中」タグ表示用です。device_key を渡し、その端末で新しい返信の自動再生がONの場合は、音声自動生成中の返信について last_message_preview を空にし last_message_preview_hidden=true を返します。その間は保留中の返信をまだ出来ていないものとして扱い、unread_count に数えず（新着バッジは出ません）、last_activity_at も保留分を除いた時刻にするため新着順でも前に移動しません。自動再生を切れば保留が解け、バッジと並び順は通常通りに戻ります。",
    request: z.object({ device_key: z.string().max(128).optional() }),
    response: z.object({
      char_sort: z.enum(["newest", "gojuon", "category"]),
      categories: categoriesOut,
      characters: z.array(characterOut),
      groups: z.array(groupOut),
    }),
    privileged: [privileged.checkVoiceAvailability],
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      // キャラ59人・グループ数十件では何百回もの
      // クエリが初回表示と20秒ごとの再取得のたびに走るため、必要な列と
      // 集計だけを定数回のクエリで並行取得する形に変えた。返却項目と
      // 判定規則（未読・未返信・リクエスト状態・自動タグ等）は従来と同一。
      // キャラ列の切り出しと項目の組み立ては、逐次表示の小単位取得
      // （listHomeCharacters）と共用の characterLightSelect /
      // buildCharacterItems が担う。
      const [chars, groupRows, catMap, stats, requestStates, memberRows, schedRows, categoryRows, prefs, voiceGenerating] =
        await Promise.all([
          db
            .select(characterLightSelect)
            .from(schema.characters)
            .orderBy(asc(schema.characters.id)),
          db
            .select({
              id: schema.groups.id,
              name: schema.groups.name,
              status: schema.groups.status,
              isFavorite: schema.groups.isFavorite,
              autoTopicEnabled: schema.groups.autoTopicEnabled,
              autoTopicCount: schema.groups.autoTopicCount,
              voiceMode: schema.groups.voiceMode,
              createdAt: schema.groups.createdAt,
            })
            .from(schema.groups)
            .orderBy(asc(schema.groups.id)),
          categoryIdsByCharacter(db),
          homeStatsBulk(db),
          requestStatesBulk(db),
          db
            .select({ groupId: schema.groupMembers.groupId, characterId: schema.groupMembers.characterId })
            .from(schema.groupMembers)
            .orderBy(asc(schema.groupMembers.id)),
          // 既存グループ型スケジュールの対象になっているグループIDの集合。
          // スケジュールが1個でもあれば、そのグループは一覧で枠色＋バッジ表示する。
          db
            .select({ targetGroupId: schema.schedules.targetGroupId })
            .from(schema.schedules)
            .where(eq(schema.schedules.targetType, "existing")),
          db.select().from(schema.categories).orderBy(asc(schema.categories.id)),
          readListPrefs(db),
          voiceGeneratingTargets(db),
        ]);
      const scheduledGroupIds = new Set(
        schedRows.map((s) => s.targetGroupId).filter((id): id is number => id != null),
      );
      const withheld = await voiceAutoplayWithheldBatches(ctx, db, {
        deviceKey: args.device_key,
        chats: chars.map((c) => ({ id: c.id, voiceMode: c.voiceMode })),
        groups: groupRows.map((g) => ({ id: g.id, voiceMode: g.voiceMode })),
      });
      const withheldAdj = await withheldListAdjustments(db, withheld);
      const charList = await buildCharacterItems(
        ctx,
        chars,
        catMap,
        stats.chat,
        requestStates,
        voiceGenerating.chat,
        withheld.chat,
        withheldAdj.chat,
      );
      // グループのメンバー画像は同じキャラのURLを使い回す。
      const imageUrlByCharId = new Map(charList.map((c) => [c.id, c.image_url]));
      const membersByGroup = new Map<number, number[]>();
      for (const m of memberRows) {
        const arr = membersByGroup.get(m.groupId) ?? [];
        arr.push(m.characterId);
        membersByGroup.set(m.groupId, arr);
      }
      const groupList = buildGroupItems(groupRows, {
        membersByGroup,
        charInfoById: new Map(
          chars.map((c) => [
            c.id,
            { displayName: c.displayName, themeColor: c.themeColor, imageUrl: imageUrlByCharId.get(c.id) ?? null },
          ]),
        ),
        statsGroup: stats.group,
        requestStates,
        voiceGeneratingGroupIds: voiceGenerating.group,
        withheldGroup: withheld.group,
        withheldAdjustments: withheldAdj.group,
        scheduledGroupIds,
      });
      return {
        char_sort: prefs,
        categories: categoryRows.map((c) => ({ id: c.id, name: c.name, parent_id: c.parentId ?? null })),
        characters: charList,
        groups: groupList,
      };
    },
  }),

  // 個人タブの逐次表示: キャラ一覧を最終表示順
  // （検索・カテゴリ絞り込み・並び替え・お気に入り優先を適用済み）のまま
  // 小さな単位に切って返す。画面は先頭の単位から順に取得して上から追加
  // 表示するため、一括取得（listHome）の完了を待たずに上位のキャラから
  // 触れるようになる。並び替え・検索の規則は画面側と共用の
  // character-list.ts が正で、単位を連結した列は listHome の全件を
  // 画面側で絞り込み・並び替えた列と一致する（途中で順番は入れ替わらない）。
  // 集計・リクエスト状態・画像URLはその単位のキャラ分だけを読む。
  // sort を省略すると保存済みの表示設定を使う（初回表示で
  // 画面がまだ設定を知らないため）。応答には毎回、実効の表示設定と
  // カテゴリ一覧を含める（画面のコントロールを先行表示するため）。
  listHomeCharacters: defineAction({
    description: "キャラ一覧を最終表示順（検索・カテゴリ絞り込み・お気に入りのみ表示・並び替え適用済み）のまま、offset から limit 人分だけ返します。個人タブの初回表示用で、画面は表示ページ（50人）を先頭の8人→残り42人の順に取得し、届いた分から表示します。favorites_only=true の時はお気に入りのキャラだけに絞ります。各キャラの request_status は一覧セルの状態タグ用で、none / pending（返信待ち）/ processing（生成中）/ polishing（推敲中）/ failed（失敗）のいずれかです。device_key を渡し、その端末で新しい返信の自動再生がONの場合は、音声自動生成中の返信について last_message_preview を空にし last_message_preview_hidden=true を返します。その間は保留中の返信をまだ出来ていないものとして扱い、unread_count に数えず（新着バッジは出ません）、last_activity_at も保留分を除いた時刻にするため新着順でも前に移動しません。自動再生を切れば保留が解け、バッジと並び順は通常通りに戻ります。",
    request: z.object({
      device_key: z.string().max(128).optional(),
      offset: z.number().int().min(0).max(100000),
      limit: z.number().int().min(1).max(100),
      sort: z.enum(["newest", "gojuon", "category"]).optional(),
      search: z.string().max(200).optional(),
      // "all" = 全員 / "none" = 未分類のみ / 数値 = そのカテゴリ（子孫含む）。
      category_filter: z.union([z.literal("all"), z.literal("none"), z.number().int().positive()]).optional(),
      // お気に入りのみ表示（個人タブにも追加）。
      favorites_only: z.boolean().optional(),
    }),
    response: z.object({
      characters: z.array(characterOut),
      // 絞り込み後の総人数（カテゴリ順では区画ごとの出現数）と、
      // 絞り込み前の全キャラ数。
      total: z.number(),
      total_characters: z.number(),
      offset: z.number(),
      char_sort: z.enum(["newest", "gojuon", "category"]),
      categories: categoriesOut,
    }),
    privileged: [privileged.checkVoiceAvailability],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const [prefs, orderRows, categoryRows, catMap] = await Promise.all([
        readListPrefs(db),
        // 並び順の確定に必要な最小列だけ。全キャラ分でも軽い。
        db
          .select({
            id: schema.characters.id,
            displayName: schema.characters.displayName,
            isFavorite: schema.characters.isFavorite,
            voiceMode: schema.characters.voiceMode,
            settingsUpdatedAt: schema.characters.settingsUpdatedAt,
          })
          .from(schema.characters)
          .orderBy(asc(schema.characters.id)),
        db.select().from(schema.categories).orderBy(asc(schema.categories.id)),
        categoryIdsByCharacter(db),
      ]);
      const sort = args.sort ?? prefs;
      // 更新順の時だけ、最終発言時刻の集計を読む（設定の更新日時と
      // 比べて新しい方で判定するため）。
      let lastActivityById = new Map<number, string | null>();
      let cachedWithheld: VoiceAutoplayWithheld | null = null;
      let cachedWithheldAdj: Awaited<ReturnType<typeof withheldListAdjustments>> | null = null;
      if (sort === "newest") {
        const rows = await db
          .select({
            characterId: schema.messages.characterId,
            lastAt: sql<number | null>`max(${schema.messages.createdAt})`,
          })
          .from(schema.messages)
          .groupBy(schema.messages.characterId);
        lastActivityById = new Map(
          rows.map((r) => [r.characterId, r.lastAt != null ? new Date(r.lastAt).toISOString() : null]),
        );
        // 音声自動生成中の返信は未着扱い: その時刻では新着順の前に
        // 移動しないよう、保留分を除いた最終活動時刻へ差し替える
        // （並び順の確定前に全キャラ分で判定する）。
        cachedWithheld = await voiceAutoplayWithheldBatches(ctx, db, {
          deviceKey: args.device_key,
          chats: orderRows.map((c) => ({ id: c.id, voiceMode: c.voiceMode })),
          groups: [],
        });
        cachedWithheldAdj = await withheldListAdjustments(db, cachedWithheld);
        for (const [id, adj] of cachedWithheldAdj.chat) lastActivityById.set(id, adj.lastActivityAt);
      }
      const needle = normalizeKanaForSearch((args.search ?? "").trim());
      const filter = args.category_filter ?? "all";
      const descendantIds =
        typeof filter === "number" ? categoryDescendantIds(categoryRows, filter) : null;
      const filtered = orderRows.filter((c) => {
        if (args.favorites_only && c.isFavorite !== 1) return false;
        if (needle !== "" && !normalizeKanaForSearch(c.displayName).includes(needle)) return false;
        if (filter === "none") return (catMap.get(c.id) ?? []).length === 0;
        if (descendantIds) return (catMap.get(c.id) ?? []).some((cid) => descendantIds.has(cid));
        return true;
      });
      const orderKeys = (c: (typeof filtered)[number]) => ({
        id: c.id,
        displayName: c.displayName,
        isFavorite: c.isFavorite === 1,
        lastActivityAt: lastActivityById.get(c.id) ?? null,
        settingsUpdatedAt: c.settingsUpdatedAt.toISOString(),
        categoryIds: catMap.get(c.id) ?? [],
      });
      // カテゴリ順は区画（カテゴリ名の欄）付きの出現列で切る。複数
      // カテゴリのキャラは区画ごとに現れるため、総数（total）も出現数で
      // 数える。画面側の全件表示（categoryOccurrencesBy）と同じ規則で、
      // 単位を連結した列は全件の出現列と一致する。
      const ordered =
        sort === "category"
          ? sortCharacterOccurrencesByCategory(filtered, orderKeys, categoryRows)
          : sortCharacterLike(filtered, sort, orderKeys).map((item) => ({
              item,
              sectionId: null as number | null,
            }));
      const slice = ordered.slice(args.offset, args.offset + args.limit);
      const sliceIds = slice.map((o) => o.item.id);
      let characters: Awaited<ReturnType<typeof buildCharacterItems>> = [];
      if (sliceIds.length > 0) {
        const [rows, stats, requestStates, voiceGenerating] = await Promise.all([
          db
            .select(characterLightSelect)
            .from(schema.characters)
            .where(inArray(schema.characters.id, sliceIds)),
          homeStatsBulk(db, { chatIds: sliceIds, groupIds: [] }),
          requestStatesBulk(db, { chatIds: sliceIds, groupIds: [] }),
          voiceGeneratingTargets(db, { chatIds: sliceIds }),
        ]);
        // 取得順ではなく確定済みの表示順に並べ直す。カテゴリ順では
        // 同じキャラが区画ごとに複数回現れるため、出現（slice）と
        // 行を対にしてから欠けた行を落とし、区画がずれないようにする。
        const byId = new Map(rows.map((r) => [r.id, r]));
        const slicePairs = slice
          .map((o) => ({ row: byId.get(o.item.id), sectionId: o.sectionId }))
          .filter((p): p is { row: CharacterLightRow; sectionId: number | null } => p.row != null);
        const withheld =
          cachedWithheld ??
          (await voiceAutoplayWithheldBatches(ctx, db, {
            deviceKey: args.device_key,
            chats: slicePairs.map((p) => ({ id: p.row.id, voiceMode: p.row.voiceMode })),
            groups: [],
          }));
        const withheldAdj = cachedWithheldAdj ?? (await withheldListAdjustments(db, withheld));
        characters = await buildCharacterItems(
          ctx,
          slicePairs.map((p) => p.row),
          catMap,
          stats.chat,
          requestStates,
          voiceGenerating.chat,
          withheld.chat,
          withheldAdj.chat,
        );
        // カテゴリ順の区画を出現ごとに付ける（同じキャラの出現でも
        // 区画が違えば値が変わる）。
        characters = characters.map((c, i) => ({
          ...c,
          category_section_id: slicePairs[i]?.sectionId ?? null,
        }));
      }
      return {
        characters,
        total: ordered.length,
        total_characters: orderRows.length,
        offset: args.offset,
        char_sort: sort,
        categories: categoryRows.map((c) => ({ id: c.id, name: c.name, parent_id: c.parentId ?? null })),
      };
    },
  }),

  // グループタブの逐次表示: グループ一覧を最終表示順
  // （お気に入り優先・最終活動順）のまま、表示中ページ分だけ返す。
  // 全件取得（listHome）の完了を待たずにグループタブを表示するためで、
  // 集計・リクエスト状態・メンバー画像URLはそのページのグループ分
  // だけを読む。並び順の確定には全グループの最終発言時刻の集計だけを
  // 読む（軽い列と集計のみ）。
  listHomeGroups: defineAction({
    description: "グループ一覧を最終表示順（お気に入り優先、その中では最終活動が新しい順）のまま、offset から limit 件分だけ返します。グループタブの初回表示用で、表示中ページ分（10件）を取得します。favorites_only=true の時はお気に入りのグループだけに絞ります。各グループの項目の意味は listHome の groups と同じで、total は絞り込み後の総件数、total_characters は登録キャラクターの総数（「追加」ボタンの有効判定用）です。device_key を渡し、その端末で新しい返信の自動再生がONの場合は、音声自動生成中の返信について last_message_preview を空にし last_message_preview_hidden=true を返し、unread_count と last_activity_at も保留分を除いた値にします。",
    request: z.object({
      device_key: z.string().max(128).optional(),
      offset: z.number().int().min(0).max(100000),
      limit: z.number().int().min(1).max(100),
      favorites_only: z.boolean().optional(),
    }),
    response: z.object({
      groups: z.array(groupOut),
      total: z.number(),
      total_characters: z.number(),
      offset: z.number(),
    }),
    privileged: [privileged.checkVoiceAvailability],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const [orderRows, lastRows, charCountRows] = await Promise.all([
        db
          .select({
            id: schema.groups.id,
            name: schema.groups.name,
            status: schema.groups.status,
            isFavorite: schema.groups.isFavorite,
            autoTopicEnabled: schema.groups.autoTopicEnabled,
            autoTopicCount: schema.groups.autoTopicCount,
            voiceMode: schema.groups.voiceMode,
            createdAt: schema.groups.createdAt,
          })
          .from(schema.groups)
          .orderBy(asc(schema.groups.id)),
        db
          .select({
            groupId: schema.groupMessages.groupId,
            lastAt: sql<number | null>`max(${schema.groupMessages.createdAt})`,
          })
          .from(schema.groupMessages)
          .groupBy(schema.groupMessages.groupId),
        db.select({ n: sql<number>`count(*)` }).from(schema.characters),
      ]);
      const lastActivityById = new Map(
        lastRows.map((r) => [r.groupId, r.lastAt != null ? new Date(r.lastAt).toISOString() : null]),
      );
      // 音声自動生成中の返信は未着扱い: その時刻では前に移動しないよう、
      // 保留分を除いた最終活動時刻へ差し替える（並び順の確定前に
      // 全グループ分で判定する。listHomeCharacters の更新順と同じ）。
      const withheld = await voiceAutoplayWithheldBatches(ctx, db, {
        deviceKey: args.device_key,
        chats: [],
        groups: orderRows.map((g) => ({ id: g.id, voiceMode: g.voiceMode })),
      });
      const withheldAdj = await withheldListAdjustments(db, withheld);
      const effectiveLast = (g: GroupLightRow) => {
        const adj = withheldAdj.group.get(g.id);
        return (adj ? adj.lastActivityAt : lastActivityById.get(g.id)) ?? g.createdAt.toISOString();
      };
      const filtered = orderRows.filter((g) => !args.favorites_only || g.isFavorite === 1);
      const ordered = [...filtered].sort((a, b) => {
        if (a.isFavorite !== b.isFavorite) return a.isFavorite === 1 ? -1 : 1;
        const la = effectiveLast(a);
        const lb = effectiveLast(b);
        return lb !== la ? lb.localeCompare(la) : a.id - b.id;
      });
      const slice = ordered.slice(args.offset, args.offset + args.limit);
      const sliceIds = slice.map((g) => g.id);
      let groups: ReturnType<typeof buildGroupItems> = [];
      if (sliceIds.length > 0) {
        const [memberRows, stats, requestStates, voiceGenerating, schedRows] = await Promise.all([
          db
            .select({ groupId: schema.groupMembers.groupId, characterId: schema.groupMembers.characterId })
            .from(schema.groupMembers)
            .where(inArray(schema.groupMembers.groupId, sliceIds))
            .orderBy(asc(schema.groupMembers.id)),
          homeStatsBulk(db, { chatIds: [], groupIds: sliceIds }),
          requestStatesBulk(db, { chatIds: [], groupIds: sliceIds }),
          voiceGeneratingTargets(db, { groupIds: sliceIds }),
          db
            .select({ targetGroupId: schema.schedules.targetGroupId })
            .from(schema.schedules)
            .where(
              and(
                eq(schema.schedules.targetType, "existing"),
                inArray(schema.schedules.targetGroupId, sliceIds),
              ),
            ),
        ]);
        const membersByGroup = new Map<number, number[]>();
        for (const m of memberRows) {
          const arr = membersByGroup.get(m.groupId) ?? [];
          arr.push(m.characterId);
          membersByGroup.set(m.groupId, arr);
        }
        const memberCharIds = [...new Set(memberRows.map((m) => m.characterId))];
        const charRows = memberCharIds.length
          ? await db
              .select({
                id: schema.characters.id,
                displayName: schema.characters.displayName,
                themeColor: schema.characters.themeColor,
                imageBlobKey: schema.characters.imageBlobKey,
              })
              .from(schema.characters)
              .where(inArray(schema.characters.id, memberCharIds))
          : [];
        const imageUrls = await Promise.all(
          charRows.map((c) =>
            c.imageBlobKey ? ctx.blobs.getUrl(c.imageBlobKey).catch(() => null) : Promise.resolve(null),
          ),
        );
        groups = buildGroupItems(slice, {
          membersByGroup,
          charInfoById: new Map(
            charRows.map((c, i) => [
              c.id,
              { displayName: c.displayName, themeColor: c.themeColor, imageUrl: imageUrls[i] ?? null },
            ]),
          ),
          statsGroup: stats.group,
          requestStates,
          voiceGeneratingGroupIds: voiceGenerating.group,
          withheldGroup: withheld.group,
          withheldAdjustments: withheldAdj.group,
          scheduledGroupIds: new Set(
            schedRows.map((s) => s.targetGroupId).filter((id): id is number => id != null),
          ),
        });
      }
      return {
        groups,
        total: ordered.length,
        total_characters: charCountRows[0]?.n ?? 0,
        offset: args.offset,
      };
    },
  }),

  setFavorite: defineAction({
    description: "チャット（1対1またはグループ）のお気に入り登録／解除を切り替えます。お気に入りのチャットは一覧で⭐️が付き、並び替えでは非お気に入りより常に前に並びます。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      is_favorite: z.boolean(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      if (args.target_kind === "chat") {
        const rows = await db.select().from(schema.characters).where(eq(schema.characters.id, args.target_id));
        if (!rows[0]) throw new Error("キャラクターが見つかりません");
        await db
          .update(schema.characters)
          .set({ isFavorite: args.is_favorite ? 1 : 0 })
          .where(eq(schema.characters.id, args.target_id));
      } else {
        const rows = await db.select().from(schema.groups).where(eq(schema.groups.id, args.target_id));
        if (!rows[0]) throw new Error("グループが見つかりません");
        await db
          .update(schema.groups)
          .set({ isFavorite: args.is_favorite ? 1 : 0 })
          .where(eq(schema.groups.id, args.target_id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveListPrefs: defineAction({
    description: "キャラ一覧の並び替え（更新順／五十音順／カテゴリ順）の選択をサーバ側に保存し、次回開いた時も保持します。更新順は、設定の更新日時（手修正・レビュー適用・再取り込みなどで設定が最後に変わった時刻）と最後に話した日時のうち新しい方が新しいキャラが上です。表示形式は一覧表示のみです。",
    request: z.object({
      char_sort: z.enum(["newest", "gojuon", "category"]),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = getDb(ctx);
      await setMeta(db, "pref_char_sort", args.char_sort);
      // 旧形式の向きの保存値は使わないため消しておく（読み替えは
      // readListPrefs が旧形式の種類の時だけ行う）。
      await setMeta(db, "pref_char_sort_dir", "");
      return { ok: true };
    },
  }),

  createCategory: defineAction({
    description: "キャラ分類用のカテゴリを追加します。カテゴリ名は重複できません。parent_id を渡すとそのカテゴリの子（サブカテゴリ）として作成します。省略・null は最上位です。",
    request: z.object({
      name: z.string().trim().min(1).max(50),
      parent_id: z.number().int().positive().nullable().optional(),
    }),
    response: z.object({ id: z.number(), name: z.string(), parent_id: z.number().nullable() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await allCategoryRows(db);
      if (rows.some((r) => r.name === args.name)) throw new Error("同じ名前のカテゴリが既にあります");
      const parentId = args.parent_id ?? null;
      if (parentId !== null && !rows.some((r) => r.id === parentId)) throw new Error("親カテゴリが見つかりません");
      const ins = await db.insert(schema.categories).values({ name: args.name, parentId }).returning({ id: schema.categories.id });
      // 親を指定して作った場合も、既存の全割り当てへ祖先除外ルールを適用し直す。
      if (parentId !== null) await normalizeAllCharacterCategories(db);
      ctx.invalidateQueries();
      return { id: ins[0]!.id, name: args.name, parent_id: parentId };
    },
  }),

  updateCategory: defineAction({
    description: "カテゴリの名前と親カテゴリを変更します。parent_id に null を渡すと最上位へ移動します。自分自身や自分の子孫を親にはできません（循環防止）。親子関係が変わった場合は、既存の全キャラの割り当てにも祖先除外ルール（子と祖先が重なったら子だけ残す）を適用し直します（設計書 v1.7.1）。",
    request: z.object({
      category_id: z.number().int().positive(),
      name: z.string().trim().min(1).max(50).optional(),
      parent_id: z.number().int().positive().nullable().optional(),
    }),
    response: z.object({ id: z.number(), name: z.string(), parent_id: z.number().nullable() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await allCategoryRows(db);
      const target = rows.find((r) => r.id === args.category_id);
      if (!target) throw new Error("カテゴリが見つかりません");
      const nextName = args.name ?? target.name;
      if (args.name !== undefined && rows.some((r) => r.id !== target.id && r.name === args.name)) {
        throw new Error("同じ名前のカテゴリが既にあります");
      }
      let nextParent = target.parentId ?? null;
      if (args.parent_id !== undefined) {
        if (args.parent_id !== null) {
          if (!rows.some((r) => r.id === args.parent_id)) throw new Error("親カテゴリが見つかりません");
          // 循環防止: 自分自身と自分の子孫は親にできない。
          if (categoryDescendantIds(rows, target.id).has(args.parent_id)) {
            throw new Error("自分自身や自分の子カテゴリを親にはできません");
          }
        }
        nextParent = args.parent_id;
      }
      const parentChanged = nextParent !== (target.parentId ?? null);
      await db.update(schema.categories).set({ name: nextName, parentId: nextParent }).where(eq(schema.categories.id, target.id));
      // 親子関係が変わったら、既存の全割り当てを子だけに整理し直す。
      if (parentChanged) await normalizeAllCharacterCategories(db);
      ctx.invalidateQueries();
      return { id: target.id, name: nextName, parent_id: nextParent };
    },
  }),

  deleteCategory: defineAction({
    description: "カテゴリを削除します。子カテゴリは削除したカテゴリの親の下へ付け替えます（親が無ければ最上位）。そのカテゴリだけが各キャラから外れます（他のカテゴリは残ります。キャラ自体は消えません）。",
    request: z.object({ category_id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.categories).where(eq(schema.categories.id, args.category_id));
      const target = rows[0];
      if (!target) throw new Error("カテゴリが見つかりません");
      // 子カテゴリは、削除するカテゴリの親の下へ付け替える（親が無ければ最上位）。
      await db.update(schema.categories).set({ parentId: target.parentId ?? null }).where(eq(schema.categories.parentId, args.category_id));
      await db.delete(schema.characterCategories).where(eq(schema.characterCategories.categoryId, args.category_id));
      // 旧カラム（characters.category_id）の再同期は行わない（同期自体を停止済み。
      // 読み側は character_categories のみを参照する）。
      await db.delete(schema.categories).where(eq(schema.categories.id, args.category_id));
      // 子の付け替えで親子関係が変わるため、残った割り当ても子だけに整理し直す。
      await normalizeAllCharacterCategories(db);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setCharacterCategory: defineAction({
    description: "キャラのカテゴリを1つだけ設定します（互換用）。null を渡すと全カテゴリを外します。通常は setCharacterCategories を使います。",
    request: z.object({
      character_id: z.number().int().positive(),
      category_id: z.number().int().positive().nullable(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.characters).where(eq(schema.characters.id, args.character_id));
      if (!rows[0]) throw new Error("キャラクターが見つかりません");
      if (args.category_id !== null) {
        const cats = await db.select().from(schema.categories).where(eq(schema.categories.id, args.category_id));
        if (!cats[0]) throw new Error("カテゴリが見つかりません");
      }
      await replaceCharacterCategories(db, args.character_id, args.category_id === null ? [] : [args.category_id]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setCharacterCategories: defineAction({
    description: "キャラのカテゴリを複数設定します。渡したカテゴリIDの一覧で丸ごと差し替えます（空配列で全て外して未分類にします）。同じカテゴリは複数のキャラに設定でき、1キャラが複数カテゴリに属せます。ただし子カテゴリとその祖先カテゴリ（親・祖父…）は同時には付けられません: 両方が含まれる場合は祖先側を落として子（より深い方）だけを保存します（設計書 v1.7.1）。",
    request: z.object({
      character_id: z.number().int().positive(),
      category_ids: z.array(z.number().int().positive()).max(100),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const c = await getCharacterOrThrow(db, args.character_id);
      const uniq = [...new Set(args.category_ids)];
      const catRows = await allCategoryRows(db);
      if (uniq.length > 0 && uniq.some((id) => !catRows.some((c) => c.id === id))) {
        throw new Error("カテゴリが見つかりません");
      }
      // 祖先除外: 子と祖先が両方含まれていたら祖先側を落としてから保存する。
      const pruned = pruneAncestorCategoryIds(catRows, uniq);
      await replaceCharacterCategories(db, args.character_id, pruned);
      const catNames = pruned.map((id) => catRows.find((c) => c.id === id)?.name).filter(Boolean);
      await addAppLog(
        db,
        "settings",
        `キャラ設定を変更: ${c.displayName}`,
        catNames.length ? `カテゴリを変更しました: ${catNames.join("、")}` : "カテゴリを全て外しました（未分類）。",
        "character",
        args.character_id,
      );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
};
