import type { Ctx } from "@hatch/space-sdk";
import { and, eq, inArray } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import type { CharacterRow, Db, GroupRow } from "./core";
import { NOTIFY_OUTBOX_KEY, readNotifyOutbox } from "./notify";
import { findGenerationLog } from "./app-log";

// 会話削除の共通処理。
//
// 画面上の会話だけでなく、生成材料として複写された行（文脈
// スナップショット、再生成、破棄記録、レビュー、全体ログ、音声仕事・
// 生成済み音声）も同じ対象として消す。削除後に遅れて届いた仲介の
// 書き戻しが、消えたはずの材料を再び生成へ渡したり保存したりしない
// よう、待ち・保留中の仕事も行ごと取り消す。

export type ConversationKind = "chat" | "group";

const CHUNK_SIZE = 400;

type Stmt = BatchItem<"sqlite">;

// 多段階削除のDB書き込みは、文を集めてから db.batch でまとめて実行する
// （batch 内は原子的。途中で失敗しても半分だけ消えた状態を残さない）。
// 文数が多い場合だけ上限ごとに分けるため、その場合は上限単位の原子性になる。
// blob の実体削除はDBの外なので batch には含められない（呼び出し側で先に行い、
// 成功した行だけを batch で消す）。
const BATCH_SIZE = 100;

async function runBatches(db: Db, stmts: readonly Stmt[]): Promise<void> {
  for (let i = 0; i < stmts.length; i += BATCH_SIZE) {
    const chunk = stmts.slice(i, i + BATCH_SIZE);
    if (chunk.length) await db.batch(chunk as [Stmt, ...Stmt[]]);
  }
}

function chunks(ids: readonly number[]): number[][] {
  const unique = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
  const out: number[][] = [];
  for (let i = 0; i < unique.length; i += CHUNK_SIZE) out.push(unique.slice(i, i + CHUNK_SIZE));
  return out;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** レビューと、その再レビュー子孫・設定改訂・関連全体ログの削除文を組み立てる。 */
async function reviewDeletion(
  db: Db,
  initialIds: readonly number[],
): Promise<{ ids: number[]; stmts: Stmt[] }> {
  const all = new Set<number>();
  let frontier = [...new Set(initialIds.filter((id) => id > 0))];
  while (frontier.length) {
    const fresh = frontier.filter((id) => !all.has(id));
    if (!fresh.length) break;
    for (const id of fresh) all.add(id);
    const children: number[] = [];
    for (const part of chunks(fresh)) {
      const rows = await db
        .select({ id: schema.reviews.id })
        .from(schema.reviews)
        .where(inArray(schema.reviews.parentReviewId, part));
      children.push(...rows.map((r) => r.id));
    }
    frontier = children;
  }
  const ids = [...all];
  const stmts: Stmt[] = [];
  for (const part of chunks(ids)) {
    stmts.push(db.delete(schema.settingRevisions).where(inArray(schema.settingRevisions.reviewId, part)));
    stmts.push(
      db
        .delete(schema.appLogs)
        .where(and(eq(schema.appLogs.relatedType, "review"), inArray(schema.appLogs.relatedId, part))),
    );
    stmts.push(db.delete(schema.reviews).where(inArray(schema.reviews.id, part)));
  }
  return { ids, stmts };
}

/** レビューと、その再レビュー子孫・設定改訂・関連全体ログを消す。 */
export async function deleteReviewsByIds(db: Db, initialIds: readonly number[]): Promise<number[]> {
  const { ids, stmts } = await reviewDeletion(db, initialIds);
  await runBatches(db, stmts);
  return ids;
}

/**
 * 指定した音声資産の blob 実体を消し、消せた資産のIDを返す。
 * 行の削除は呼び出し側が他の削除文と一緒に batch で行う。
 * blob 削除に失敗した行は掃除で再試行できるよう残す。
 */
async function deleteVoiceAssetBlobs(
  ctx: Ctx,
  assets: readonly { id: number; blobKey: string }[],
): Promise<number[]> {
  const deletedIds: number[] = [];
  for (const asset of assets) {
    try {
      await ctx.blobs.delete(asset.blobKey);
      deletedIds.push(asset.id);
    } catch {
      // 行を残し、掃除側の再試行に任せる。
    }
  }
  return deletedIds;
}

function conversationMetaKeys(kind: ConversationKind, targetId: number): string[] {
  return [
    `topic_pending:${kind}:${targetId}`,
    `topic_auto:${kind}:${targetId}`,
    `topic_claimed:${kind}:${targetId}`,
    `topic_kicks:${kind}:${targetId}`,
    `topic_last_kick:${kind}:${targetId}`,
    `topic_failed_at:${kind}:${targetId}`,
    `topic_auth_wait:${kind}:${targetId}`,
    `topic_rate_wait:${kind}:${targetId}`,
    `topic_schedule_id:${kind}:${targetId}`,
    `topic_schedule_unrelated:${kind}:${targetId}`,
    `topic_schedule_request:${kind}:${targetId}`,
    `fail_ack:${kind}:${targetId}`,
    `regen_lock:${kind}:${targetId}`,
  ];
}

/**
 * 1対1またはグループ会話の全データを消す。
 * キャラクター／グループ行そのものは呼び出し側が消す（履歴クリアでは残す）。
 * deleteCharacterLogs はキャラ削除時だけ true にし、設定変更など
 * キャラに紐付く全体ログも消す。履歴クリアでは設定ログを残す。
 */
export async function deleteConversationData(
  ctx: Ctx,
  db: Db,
  kind: ConversationKind,
  targetId: number,
  opts: { deleteCharacterLogs?: boolean } = {},
): Promise<void> {
  const voiceTargetType = kind === "chat" ? "dm" : "group";

  const messageRows =
    kind === "chat"
      ? await db
          .select({ id: schema.messages.id, requestId: schema.messages.requestId })
          .from(schema.messages)
          .where(eq(schema.messages.characterId, targetId))
      : await db
          .select({ id: schema.groupMessages.id, requestId: schema.groupMessages.requestId })
          .from(schema.groupMessages)
          .where(eq(schema.groupMessages.groupId, targetId));
  const messageIds = messageRows.map((r) => r.id);

  const requestRows = await db
    .select({ id: schema.replyRequests.id })
    .from(schema.replyRequests)
    .where(
      and(eq(schema.replyRequests.targetKind, kind), eq(schema.replyRequests.targetId, targetId)),
    );
  const requestIds = [
    ...new Set([
      ...requestRows.map((r) => r.id),
      ...messageRows.map((r) => r.requestId).filter((id): id is number => id != null),
    ]),
  ];

  const snapshotIds = new Set<number>();
  const snapshotRows = await db
    .select({ id: schema.contextSnapshots.id })
    .from(schema.contextSnapshots)
    .where(
      and(
        eq(schema.contextSnapshots.targetKind, kind),
        eq(schema.contextSnapshots.targetId, targetId),
      ),
    );
  for (const r of snapshotRows) snapshotIds.add(r.id);
  for (const part of chunks(requestIds)) {
    const rows = await db
      .select({ id: schema.contextSnapshots.id })
      .from(schema.contextSnapshots)
      .where(inArray(schema.contextSnapshots.requestId, part));
    for (const r of rows) snapshotIds.add(r.id);
  }

  const regenerationIds = new Set<number>();
  const regenRows = await db
    .select({ id: schema.regenerations.id })
    .from(schema.regenerations)
    .where(and(eq(schema.regenerations.targetKind, kind), eq(schema.regenerations.targetId, targetId)));
  for (const r of regenRows) regenerationIds.add(r.id);
  for (const part of chunks(requestIds)) {
    const rows = await db
      .select({ id: schema.regenerations.id })
      .from(schema.regenerations)
      .where(inArray(schema.regenerations.requestId, part));
    for (const r of rows) regenerationIds.add(r.id);
  }

  const discardIds = new Set<number>();
  const discardRows = await db
    .select({ id: schema.discardRecords.id })
    .from(schema.discardRecords)
    .where(and(eq(schema.discardRecords.targetKind, kind), eq(schema.discardRecords.targetId, targetId)));
  for (const r of discardRows) discardIds.add(r.id);
  for (const part of chunks(requestIds)) {
    const rows = await db
      .select({ id: schema.discardRecords.id })
      .from(schema.discardRecords)
      .where(inArray(schema.discardRecords.requestId, part));
    for (const r of rows) discardIds.add(r.id);
  }
  for (const part of chunks([...regenerationIds])) {
    const rows = await db
      .select({ id: schema.discardRecords.id })
      .from(schema.discardRecords)
      .where(inArray(schema.discardRecords.regenerationId, part));
    for (const r of rows) discardIds.add(r.id);
  }

  const reviewIds = new Set<number>();
  const targetReviews = await db
    .select({ id: schema.reviews.id })
    .from(schema.reviews)
    .where(and(eq(schema.reviews.targetKind, kind), eq(schema.reviews.targetId, targetId)));
  for (const r of targetReviews) reviewIds.add(r.id);
  for (const part of chunks(requestIds)) {
    const rows = await db
      .select({ id: schema.reviews.id })
      .from(schema.reviews)
      .where(inArray(schema.reviews.requestId, part));
    for (const r of rows) reviewIds.add(r.id);
  }
  for (const part of chunks(messageIds)) {
    const rows = await db
      .select({ id: schema.reviews.id })
      .from(schema.reviews)
      .where(
        and(
          eq(schema.reviews.targetKind, kind),
          eq(schema.reviews.targetId, targetId),
          inArray(schema.reviews.messageId, part),
        ),
      );
    for (const r of rows) reviewIds.add(r.id);
  }

  const voiceJobIds = new Set<number>();
  const targetVoiceJobs = await db
    .select({ id: schema.voiceJobs.id })
    .from(schema.voiceJobs)
    .where(
      and(eq(schema.voiceJobs.targetType, voiceTargetType), eq(schema.voiceJobs.targetId, targetId)),
    );
  for (const r of targetVoiceJobs) voiceJobIds.add(r.id);
  for (const part of chunks(messageIds)) {
    const rows = await db
      .select({ id: schema.voiceJobs.id })
      .from(schema.voiceJobs)
      .where(
        and(eq(schema.voiceJobs.targetType, voiceTargetType), inArray(schema.voiceJobs.messageId, part)),
      );
    for (const r of rows) voiceJobIds.add(r.id);
  }
  for (const part of chunks(requestIds)) {
    const rows = await db
      .select({ id: schema.voiceJobs.id })
      .from(schema.voiceJobs)
      .where(
        and(eq(schema.voiceJobs.targetType, voiceTargetType), inArray(schema.voiceJobs.requestId, part)),
      );
    for (const r of rows) voiceJobIds.add(r.id);
  }

  const voiceAssets = new Map<number, { id: number; blobKey: string }>();
  const targetAssets = await db
    .select({ id: schema.voiceAssets.id, blobKey: schema.voiceAssets.blobKey })
    .from(schema.voiceAssets)
    .where(
      and(eq(schema.voiceAssets.targetType, voiceTargetType), eq(schema.voiceAssets.targetId, targetId)),
    );
  for (const r of targetAssets) voiceAssets.set(r.id, r);
  for (const part of chunks(messageIds)) {
    const rows = await db
      .select({ id: schema.voiceAssets.id, blobKey: schema.voiceAssets.blobKey })
      .from(schema.voiceAssets)
      .where(
        and(eq(schema.voiceAssets.targetType, voiceTargetType), inArray(schema.voiceAssets.messageId, part)),
      );
    for (const r of rows) voiceAssets.set(r.id, r);
  }

  // blob 実体だけ先に消し、DBの削除は文を集めて batch で原子的に行う。
  // 途中で失敗しても、生成材料だけが半分消えた状態を残さない。
  const deletedAssetIds = await deleteVoiceAssetBlobs(ctx, [...voiceAssets.values()]);
  const review = await reviewDeletion(db, [...reviewIds]);
  const stmts: Stmt[] = [];
  for (const part of chunks(deletedAssetIds)) {
    stmts.push(db.delete(schema.voiceAssets).where(inArray(schema.voiceAssets.id, part)));
  }
  for (const part of chunks([...voiceJobIds])) {
    stmts.push(db.delete(schema.voiceJobs).where(inArray(schema.voiceJobs.id, part)));
  }
  stmts.push(...review.stmts);
  for (const part of chunks([...discardIds])) {
    stmts.push(db.delete(schema.discardRecords).where(inArray(schema.discardRecords.id, part)));
  }
  for (const part of chunks([...regenerationIds])) {
    stmts.push(
      db
        .delete(schema.appLogs)
        .where(
          and(eq(schema.appLogs.relatedType, "regeneration"), inArray(schema.appLogs.relatedId, part)),
        ),
    );
    stmts.push(db.delete(schema.regenerations).where(inArray(schema.regenerations.id, part)));
  }
  for (const part of chunks([...snapshotIds])) {
    stmts.push(db.delete(schema.contextSnapshots).where(inArray(schema.contextSnapshots.id, part)));
  }
  for (const part of chunks(requestIds)) {
    stmts.push(
      db
        .delete(schema.appLogs)
        .where(
          and(
            inArray(schema.appLogs.relatedType, ["request", "polish_request"]),
            inArray(schema.appLogs.relatedId, part),
          ),
        ),
    );
  }
  if (kind === "chat") {
    if (opts.deleteCharacterLogs) {
      stmts.push(
        db
          .delete(schema.appLogs)
          .where(
            and(eq(schema.appLogs.relatedType, "character"), eq(schema.appLogs.relatedId, targetId)),
          ),
      );
    } else {
      stmts.push(
        db
          .delete(schema.appLogs)
          .where(
            and(
              eq(schema.appLogs.relatedType, "character"),
              eq(schema.appLogs.relatedId, targetId),
              inArray(schema.appLogs.kind, ["user_send", "auto"]),
            ),
          ),
      );
    }
  } else {
    stmts.push(
      db
        .delete(schema.appLogs)
        .where(and(eq(schema.appLogs.relatedType, "group"), eq(schema.appLogs.relatedId, targetId))),
    );
    stmts.push(db.delete(schema.mobVoiceAssignments).where(eq(schema.mobVoiceAssignments.groupId, targetId)));
  }

  stmts.push(
    db
      .delete(schema.drafts)
      .where(and(eq(schema.drafts.targetKind, kind), eq(schema.drafts.targetId, targetId))),
  );
  stmts.push(db.delete(schema.meta).where(inArray(schema.meta.key, conversationMetaKeys(kind, targetId))));

  if (requestIds.length) {
    const requestIdSet = new Set(requestIds.map((id) => `reply-${id}`));
    const outbox = await readNotifyOutbox(db);
    const kept = outbox.filter((item) => !requestIdSet.has(item.id));
    if (kept.length !== outbox.length) {
      const value = JSON.stringify(kept);
      stmts.push(
        db
          .insert(schema.meta)
          .values({ key: NOTIFY_OUTBOX_KEY, value })
          .onConflictDoUpdate({ target: schema.meta.key, set: { value } }),
      );
    }
  }

  for (const part of chunks(requestIds)) {
    stmts.push(db.delete(schema.replyRequests).where(inArray(schema.replyRequests.id, part)));
  }
  // 対象指定で残るリクエスト（メッセージ側の request_id が別対象を
  // 指していた異常行など）も最後に消す。
  stmts.push(
    db
      .delete(schema.replyRequests)
      .where(and(eq(schema.replyRequests.targetKind, kind), eq(schema.replyRequests.targetId, targetId))),
  );
  if (kind === "chat") {
    stmts.push(db.delete(schema.messages).where(eq(schema.messages.characterId, targetId)));
  } else {
    stmts.push(db.delete(schema.groupMessages).where(eq(schema.groupMessages.groupId, targetId)));
  }
  await runBatches(db, stmts);
}

function snapshotContainsCharacter(snapshotJson: string, characterId: number): boolean {
  const root = recordOf(parseJson(snapshotJson));
  if (arrayOf(root.blocks).some((b) => recordOf(b).character_id === characterId)) return true;
  if (arrayOf(root.participant_ids).some((id) => id === characterId)) return true;
  const group = recordOf(root.group);
  if (group.roleplay_character_id === characterId) return true;
  return arrayOf(group.guest_candidates).some(
    (g) => recordOf(g).character_id === characterId,
  );
}

/**
 * 名前照合に使ってよい名前。削除キャラの
 * 元の名前・表示名のうち、他のどのキャラの元の名前・表示名とも
 * 一致しないものだけを返す。同名キャラがいる名前は、別キャラの
 * データを消さないよう自動削除の照合には使わない。
 */
async function usableNamesForCharacter(
  db: Db,
  character: CharacterRow,
): Promise<Set<string>> {
  const candidates = [character.name, character.displayName].filter((n) => n !== "");
  if (!candidates.length) return new Set();
  const all = await db
    .select({
      id: schema.characters.id,
      name: schema.characters.name,
      displayName: schema.characters.displayName,
    })
    .from(schema.characters);
  const others = all.filter((c) => c.id !== character.id);
  return new Set(
    candidates.filter(
      (name) => !others.some((c) => c.name === name || c.displayName === name),
    ),
  );
}

/**
 * 発言が削除キャラのものか（ID優先）。character_id / guest_character_id
 * のどちらかがある場合はIDだけで判定し、両方欠落している場合だけ
 * 名前（同名キャラと重ならないもの）で照合する。
 */
function messageMatchesCharacter(
  m: {
    characterId: number | null;
    guestCharacterId: number | null;
    speakerName: string;
    kind: string;
  },
  characterId: number,
  usableNames: ReadonlySet<string>,
): boolean {
  if (m.characterId != null || m.guestCharacterId != null) {
    return m.characterId === characterId || m.guestCharacterId === characterId;
  }
  return (m.kind === "character" || m.kind === "raw") && usableNames.has(m.speakerName);
}

function regenerationContainsCharacter(
  row: { settingsJson: string; parsedJson: string },
  characterId: number,
  usableNames: ReadonlySet<string>,
): boolean {
  if (
    arrayOf(parseJson(row.settingsJson)).some(
      (entry) => recordOf(entry).character_id === characterId,
    )
  ) {
    return true;
  }
  return arrayOf(parseJson(row.parsedJson)).some((line) => {
    const r = recordOf(line);
    const cid = typeof r.character_id === "number" ? r.character_id : null;
    const gid = typeof r.guest_character_id === "number" ? r.guest_character_id : null;
    if (cid != null || gid != null) return cid === characterId || gid === characterId;
    return (
      (r.kind === "character" || r.kind === "raw") &&
      typeof r.speaker_name === "string" &&
      usableNames.has(r.speaker_name)
    );
  });
}

function discardContainsCharacter(
  discardedJson: string,
  characterId: number,
  usableNames: ReadonlySet<string>,
): boolean {
  const root = recordOf(parseJson(discardedJson));
  return arrayOf(root.messages).some((message) => {
    const r = recordOf(message);
    const cid = typeof r.character_id === "number" ? r.character_id : null;
    const gid = typeof r.guest_character_id === "number" ? r.guest_character_id : null;
    if (cid != null || gid != null) return cid === characterId || gid === characterId;
    return (
      (r.kind === "character" || r.kind === "raw") &&
      typeof r.speaker_name === "string" &&
      usableNames.has(r.speaker_name)
    );
  });
}

/**
 * キャラ削除で対象になるグループを、現在の参加だけでなく過去の関係
 * からも洗い出す。参加者変更で外れた元参加者や、
 * 過去のゲスト発言でだけ関係したキャラでも、設定全文を含む生成材料・
 * 音声材料が残らないよう、発言・スナップショット・再生成・破棄記録・
 * 音声仕事／資産の全てから関係グループを集める。
 */
export async function relatedGroupIdsForCharacter(
  db: Db,
  character: CharacterRow,
): Promise<number[]> {
  const usableNames = await usableNamesForCharacter(db, character);
  const groupIds = new Set<number>();

  const links = await db
    .select({ groupId: schema.groupMembers.groupId })
    .from(schema.groupMembers)
    .where(eq(schema.groupMembers.characterId, character.id));
  for (const l of links) groupIds.add(l.groupId);

  // 過去発言（参加者としての発言・過去のゲスト発言・名前だけ残った発言）。
  const messages = await db
    .select({
      id: schema.groupMessages.id,
      groupId: schema.groupMessages.groupId,
      characterId: schema.groupMessages.characterId,
      guestCharacterId: schema.groupMessages.guestCharacterId,
      speakerName: schema.groupMessages.speakerName,
      kind: schema.groupMessages.kind,
    })
    .from(schema.groupMessages);
  const characterMessageIds = new Set<number>();
  const messageGroupById = new Map(messages.map((m) => [m.id, m.groupId]));
  for (const m of messages) {
    if (messageMatchesCharacter(m, character.id, usableNames)) {
      groupIds.add(m.groupId);
      characterMessageIds.add(m.id);
    }
  }

  // 生成材料の中身（設定全文・参加者・過去のゲスト候補）からも拾う。
  const snapshots = await db
    .select({ targetId: schema.contextSnapshots.targetId, snapshotJson: schema.contextSnapshots.snapshotJson })
    .from(schema.contextSnapshots)
    .where(eq(schema.contextSnapshots.targetKind, "group"));
  for (const s of snapshots) {
    if (snapshotContainsCharacter(s.snapshotJson, character.id)) groupIds.add(s.targetId);
  }
  const regenerations = await db
    .select({
      targetId: schema.regenerations.targetId,
      settingsJson: schema.regenerations.settingsJson,
      parsedJson: schema.regenerations.parsedJson,
    })
    .from(schema.regenerations)
    .where(eq(schema.regenerations.targetKind, "group"));
  for (const r of regenerations) {
    if (regenerationContainsCharacter(r, character.id, usableNames)) groupIds.add(r.targetId);
  }
  const discards = await db
    .select({ targetId: schema.discardRecords.targetId, discardedJson: schema.discardRecords.discardedJson })
    .from(schema.discardRecords)
    .where(eq(schema.discardRecords.targetKind, "group"));
  for (const d of discards) {
    if (discardContainsCharacter(d.discardedJson, character.id, usableNames)) groupIds.add(d.targetId);
  }

  // 音声材料: 発言経由（ID優先で特定した発言）を正とし、発言行が
  // 既に無い仕事だけ話者名（同名キャラと重ならないもの）で拾う。
  // 発言行がある仕事は、その発言のID判定が別キャラなら拾わない。
  const voiceJobs = await db
    .select({
      targetId: schema.voiceJobs.targetId,
      messageId: schema.voiceJobs.messageId,
      speakerLabel: schema.voiceJobs.speakerLabel,
    })
    .from(schema.voiceJobs)
    .where(eq(schema.voiceJobs.targetType, "group"));
  for (const j of voiceJobs) {
    if (
      characterMessageIds.has(j.messageId) ||
      (messageGroupById.get(j.messageId) !== j.targetId && usableNames.has(j.speakerLabel))
    ) {
      groupIds.add(j.targetId);
    }
  }
  const voiceAssets = await db
    .select({ targetId: schema.voiceAssets.targetId, messageId: schema.voiceAssets.messageId })
    .from(schema.voiceAssets)
    .where(eq(schema.voiceAssets.targetType, "group"));
  for (const a of voiceAssets) {
    if (characterMessageIds.has(a.messageId)) groupIds.add(a.targetId);
  }

  // モブ声割り当て・グループ別音声設定は名前キーしか持たないため、
  // 同名キャラと重ならない名前の分だけ関係グループとして拾う。
  if (usableNames.size) {
    const assignments = await db
      .select({ groupId: schema.mobVoiceAssignments.groupId })
      .from(schema.mobVoiceAssignments)
      .where(inArray(schema.mobVoiceAssignments.speakerName, [...usableNames]));
    for (const a of assignments) groupIds.add(a.groupId);
    const overrideGroups = await db
      .select({ id: schema.groups.id, voiceOverridesJson: schema.groups.voiceOverridesJson })
      .from(schema.groups);
    for (const g of overrideGroups) {
      const overrides = recordOf(parseJson(g.voiceOverridesJson));
      if ([...usableNames].some((name) => Object.prototype.hasOwnProperty.call(overrides, name))) {
        groupIds.add(g.id);
      }
    }
  }

  // なりきり対象としてだけ残っているグループも対象にする。
  const roleplayGroups = await db
    .select({ id: schema.groups.id })
    .from(schema.groups)
    .where(eq(schema.groups.roleplayCharacterId, character.id));
  for (const g of roleplayGroups) groupIds.add(g.id);

  return [...groupIds];
}

/**
 * キャラ削除時に存続するグループで、そのキャラ分として特定できる
 * 生成材料だけを消す。グループの過去発言自体は名前を残して保持する
 * 既存仕様のため消さないが、設定全文を含むスナップショットや
 * 再生成・破棄記録、そのキャラの音声は残さない。発言行のキャラ参照
 * （character_id / guest_character_id）は切り離し、名前だけを残す。
 */
export async function scrubCharacterFromSurvivingGroup(
  ctx: Ctx,
  db: Db,
  group: GroupRow,
  character: CharacterRow,
): Promise<void> {
  const usableNames = await usableNamesForCharacter(db, character);

  const groupMessages = await db
    .select({
      id: schema.groupMessages.id,
      characterId: schema.groupMessages.characterId,
      guestCharacterId: schema.groupMessages.guestCharacterId,
      speakerName: schema.groupMessages.speakerName,
      kind: schema.groupMessages.kind,
    })
    .from(schema.groupMessages)
    .where(eq(schema.groupMessages.groupId, group.id));
  const characterMessageIds = groupMessages
    .filter((m) => messageMatchesCharacter(m, character.id, usableNames))
    .map((m) => m.id);

  const voiceAssets = new Map<number, { id: number; blobKey: string }>();
  for (const part of chunks(characterMessageIds)) {
    const rows = await db
      .select({ id: schema.voiceAssets.id, blobKey: schema.voiceAssets.blobKey })
      .from(schema.voiceAssets)
      .where(
        and(
          eq(schema.voiceAssets.targetType, "group"),
          eq(schema.voiceAssets.targetId, group.id),
          inArray(schema.voiceAssets.messageId, part),
        ),
      );
    for (const r of rows) voiceAssets.set(r.id, r);
  }
  // 発言行が既に無い音声仕事だけ、話者名（同名キャラと重ならない
  // もの）で特定して残さない。発言行がある仕事は上の発言ID経由の
  // 判定が正で、別キャラの発言の仕事は名前が一致しても消さない。
  let orphanJobIds: number[] = [];
  if (usableNames.size) {
    const groupMessageIds = new Set(groupMessages.map((m) => m.id));
    const namedJobs = await db
      .select({ id: schema.voiceJobs.id, messageId: schema.voiceJobs.messageId })
      .from(schema.voiceJobs)
      .where(
        and(
          eq(schema.voiceJobs.targetType, "group"),
          eq(schema.voiceJobs.targetId, group.id),
          inArray(schema.voiceJobs.speakerLabel, [...usableNames]),
        ),
      );
    orphanJobIds = namedJobs.filter((j) => !groupMessageIds.has(j.messageId)).map((j) => j.id);
  }

  const snapshots = await db
    .select()
    .from(schema.contextSnapshots)
    .where(
      and(eq(schema.contextSnapshots.targetKind, "group"), eq(schema.contextSnapshots.targetId, group.id)),
    );
  const deletedSnapshotIds: number[] = [];
  const affectedRequestIds = new Set<number>();
  for (const snapshot of snapshots) {
    if (!snapshotContainsCharacter(snapshot.snapshotJson, character.id)) continue;
    deletedSnapshotIds.push(snapshot.id);
    affectedRequestIds.add(snapshot.requestId);
  }

  const regenerations = await db
    .select()
    .from(schema.regenerations)
    .where(
      and(eq(schema.regenerations.targetKind, "group"), eq(schema.regenerations.targetId, group.id)),
    );
  const deletedRegenerationIds: number[] = [];
  for (const regen of regenerations) {
    if (
      affectedRequestIds.has(regen.requestId) ||
      regenerationContainsCharacter(regen, character.id, usableNames)
    ) {
      deletedRegenerationIds.push(regen.id);
      affectedRequestIds.add(regen.requestId);
    }
  }

  const discards = await db
    .select()
    .from(schema.discardRecords)
    .where(
      and(eq(schema.discardRecords.targetKind, "group"), eq(schema.discardRecords.targetId, group.id)),
    );
  const deletedRegenerationIdSet = new Set(deletedRegenerationIds);
  const deletedDiscardIds: number[] = [];
  for (const d of discards) {
    if (
      deletedRegenerationIdSet.has(d.regenerationId) ||
      discardContainsCharacter(d.discardedJson, character.id, usableNames)
    ) {
      deletedDiscardIds.push(d.id);
      // 破棄記録だけが残っていた回でも、生成ログから文脈を復元
      // できないよう、その回のリクエストも対象に含める。
      affectedRequestIds.add(d.requestId);
    }
  }

  const overrides = recordOf(parseJson(group.voiceOverridesJson));
  let overridesChanged = false;
  for (const name of usableNames) {
    if (Object.prototype.hasOwnProperty.call(overrides, name)) {
      delete overrides[name];
      overridesChanged = true;
    }
  }

  // blob 実体だけ先に消し、DBの書き込みは文を集めて batch で原子的に行う。
  const deletedAssetIds = await deleteVoiceAssetBlobs(ctx, [...voiceAssets.values()]);
  const stmts: Stmt[] = [];
  for (const part of chunks(characterMessageIds)) {
    stmts.push(
      db
        .delete(schema.voiceJobs)
        .where(
          and(
            eq(schema.voiceJobs.targetType, "group"),
            eq(schema.voiceJobs.targetId, group.id),
            inArray(schema.voiceJobs.messageId, part),
          ),
        ),
    );
  }
  for (const part of chunks(orphanJobIds)) {
    stmts.push(db.delete(schema.voiceJobs).where(inArray(schema.voiceJobs.id, part)));
  }
  for (const part of chunks(deletedAssetIds)) {
    stmts.push(db.delete(schema.voiceAssets).where(inArray(schema.voiceAssets.id, part)));
  }
  for (const part of chunks(deletedDiscardIds)) {
    stmts.push(db.delete(schema.discardRecords).where(inArray(schema.discardRecords.id, part)));
  }
  for (const part of chunks(deletedRegenerationIds)) {
    stmts.push(
      db
        .delete(schema.appLogs)
        .where(
          and(eq(schema.appLogs.relatedType, "regeneration"), inArray(schema.appLogs.relatedId, part)),
        ),
    );
    stmts.push(db.delete(schema.regenerations).where(inArray(schema.regenerations.id, part)));
  }
  for (const part of chunks(deletedSnapshotIds)) {
    stmts.push(db.delete(schema.contextSnapshots).where(inArray(schema.contextSnapshots.id, part)));
  }
  // スナップショットが無い旧バッチでも、再生成材料にそのキャラが
  // 含まれていた回の生成ログから文脈を復元できないよう消す。
  for (const part of chunks([...affectedRequestIds])) {
    stmts.push(
      db
        .delete(schema.appLogs)
        .where(
          and(
            inArray(schema.appLogs.relatedType, ["request", "polish_request"]),
            inArray(schema.appLogs.relatedId, part),
          ),
        ),
    );
  }
  // 取り消された当該キャラ分の推敲待ち原文を残さない。無関係な
  // 取り消し済みリクエストの原文には触れない。
  for (const part of chunks([...affectedRequestIds])) {
    stmts.push(
      db
        .update(schema.replyRequests)
        .set({ polishDraft: null, polishTitle: "", polishSkipped: 0, polishSkipReason: "" })
        .where(
          and(
            eq(schema.replyRequests.targetKind, "group"),
            eq(schema.replyRequests.targetId, group.id),
            eq(schema.replyRequests.status, "cancelled"),
            inArray(schema.replyRequests.id, part),
          ),
        ),
    );
  }
  if (usableNames.size) {
    stmts.push(
      db
        .delete(schema.mobVoiceAssignments)
        .where(
          and(
            eq(schema.mobVoiceAssignments.groupId, group.id),
            inArray(schema.mobVoiceAssignments.speakerName, [...usableNames]),
          ),
        ),
    );
    if (overridesChanged) {
      stmts.push(
        db
          .update(schema.groups)
          .set({ voiceOverridesJson: JSON.stringify(overrides) })
          .where(eq(schema.groups.id, group.id)),
      );
    }
  }
  // 過去発言は名前付きで保持するが、削除キャラへの参照は切り離す
  // （アイコン・声・設定の参照先が残らないようにする）。
  stmts.push(
    db
      .update(schema.groupMessages)
      .set({ characterId: null })
      .where(
        and(eq(schema.groupMessages.groupId, group.id), eq(schema.groupMessages.characterId, character.id)),
      ),
  );
  stmts.push(
    db
      .update(schema.groupMessages)
      .set({ guestCharacterId: null })
      .where(
        and(
          eq(schema.groupMessages.groupId, group.id),
          eq(schema.groupMessages.guestCharacterId, character.id),
        ),
      ),
  );
  await runBatches(db, stmts);
}

/**
 * 全体ログの生成記録が、削除キャラのキャラクター設定ブロックを含むか
 * （スナップショットが無い旧データ用）。
 * 照合対象はシステムプロンプト部分のうち「掛け合いのルール」より前に
 * ある「--- キャラクター設定: 表示名 ---」ブロックだけに限る。
 * ユーザープロンプト（利用者発言・履歴）や生成結果（生レスポンス）は
 * 照合しないため、短い設定文が利用者発言に偶然含まれていても
 * 返信待ちを取り消さない。
 * ブロックが削除キャラのものと判定するのは次のどちらか:
 * - 見出しの名前が、他のどのキャラとも重ならない削除キャラの名前
 *   （usableNames）と一致する。表示名は同名時に連番で一意化される
 *   ため、設定が組み立て後に編集されていてもこの一致で特定できる。
 * - ブロック本文が削除キャラの設定全文と完全一致する（表示名が
 *   組み立て後に変わった場合の拾い上げ）。ただし同じ設定全文を持つ
 *   他のキャラがいる場合は、どちらのブロックか特定できないため
 *   この判定は使わない（settingsSharedWithOther）。部分一致では
 *   判定しない（他キャラの設定文中に短い設定文が含まれるだけの
 *   偶然の一致で取り消さないため）。
 * ログの形式が特定できない（システム／ユーザープロンプトの区切りが
 * 無い）場合は、照合範囲を限定できないため含まないものとして扱う。
 */
export function generationLogContainsCharacterSettingsBlock(
  body: string,
  usableNames: ReadonlySet<string>,
  settingsText: string,
  settingsSharedWithOther: boolean,
): boolean {
  const sysMark = "--- システムプロンプト ---\n";
  const userMark = "\n\n--- ユーザープロンプト ---\n";
  const si = body.indexOf(sysMark);
  if (si < 0) return false;
  const rest = body.slice(si + sysMark.length);
  const ui = rest.indexOf(userMark);
  if (ui < 0) return false;
  const systemPrompt = rest.slice(0, ui);
  const settings = settingsText.trim();
  const lines = systemPrompt.split("\n");
  let blockName: string | null = null;
  let blockLines: string[] = [];
  const blockMatches = (): boolean => {
    if (blockName === null) return false;
    if (usableNames.has(blockName)) return true;
    if (!settings || settingsSharedWithOther) return false;
    return blockLines.join("\n").trim() === settings;
  };
  for (const line of lines) {
    // 設定ブロックは掛け合いのルールより前にだけある。ルール以降
    // （フレーバー等の利用者の文章を含む）は照合対象にしない。
    if (line === "--- 掛け合いのルール ---") break;
    const heading = /^--- キャラクター設定: (.+) ---$/.exec(line);
    if (heading) {
      if (blockMatches()) return true;
      blockName = heading[1]!;
      blockLines = [];
      continue;
    }
    if (/^--- .+ ---$/.test(line)) {
      if (blockMatches()) return true;
      blockName = null;
      blockLines = [];
      continue;
    }
    if (blockName !== null) blockLines.push(line);
  }
  return blockMatches();
}

/**
 * 過去に関係しただけのグループ（現在参加していない）で進行中の生成
 * 仕事のうち、削除キャラの設定を含むものだけを特定する。
 * 材料が未組み立て（スナップショットも生成ログも
 * 無い）仕事は、組み立て時に現在の参加者だけで作られるため対象外。
 * スナップショットが無い旧データは、全体ログ本文全体への部分一致
 * ではなく、システムプロンプト部分のキャラクター設定ブロックを
 * 名前・設定全文と照合する。
 * processing の仕事は取り消せないため、呼び出し側は削除自体を
 * 止める。pending / auth_wait / rate_wait はその仕事だけ取り消す。
 */
export async function pastGroupWorkContainingCharacter(
  db: Db,
  groupId: number,
  character: CharacterRow,
): Promise<{ processing: boolean; cancellableRequestIds: number[] }> {
  const active = await db
    .select()
    .from(schema.replyRequests)
    .where(
      and(
        eq(schema.replyRequests.targetKind, "group"),
        eq(schema.replyRequests.targetId, groupId),
        inArray(schema.replyRequests.status, ["pending", "processing", "auth_wait", "rate_wait"]),
      ),
    );
  let processing = false;
  const cancellableRequestIds: number[] = [];
  // 旧ログ照合用の名前・設定の重なり判定は、スナップショットが無い
  // 仕事に出会った時だけ一度求める。
  let logMatch: { usableNames: Set<string>; settingsSharedWithOther: boolean } | null = null;
  for (const req of active) {
    const snapRows = await db
      .select({ snapshotJson: schema.contextSnapshots.snapshotJson })
      .from(schema.contextSnapshots)
      .where(eq(schema.contextSnapshots.requestId, req.id));
    let contains = snapRows[0]
      ? snapshotContainsCharacter(snapRows[0].snapshotJson, character.id)
      : false;
    if (!snapRows[0]) {
      const log = await findGenerationLog(db, req.id);
      if (log) {
        if (!logMatch) {
          const usableNames = await usableNamesForCharacter(db, character);
          let settingsSharedWithOther = false;
          if (character.settingsText.trim()) {
            const others = await db
              .select({ id: schema.characters.id, settingsText: schema.characters.settingsText })
              .from(schema.characters);
            settingsSharedWithOther = others.some(
              (c) => c.id !== character.id && c.settingsText.trim() === character.settingsText.trim(),
            );
          }
          logMatch = { usableNames, settingsSharedWithOther };
        }
        contains = generationLogContainsCharacterSettingsBlock(
          log.body,
          logMatch.usableNames,
          character.settingsText,
          logMatch.settingsSharedWithOther,
        );
      }
    }
    if (!contains) continue;
    if (req.status === "processing") processing = true;
    else cancellableRequestIds.push(req.id);
  }
  return { processing, cancellableRequestIds };
}

/** 再生成行と、それに紐付く破棄記録・全体ログを消す。 */
export async function deleteRegenerationsByIds(db: Db, ids: number[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const stmts: Stmt[] = [];
  for (const chunk of chunks(unique)) {
    stmts.push(
      db
        .delete(schema.discardRecords)
        .where(inArray(schema.discardRecords.regenerationId, chunk)),
    );
    stmts.push(
      db
        .delete(schema.appLogs)
        .where(
          and(
            eq(schema.appLogs.relatedType, "regeneration"),
            inArray(schema.appLogs.relatedId, chunk),
          ),
        ),
    );
    stmts.push(db.delete(schema.regenerations).where(inArray(schema.regenerations.id, chunk)));
  }
  await runBatches(db, stmts);
}

/** キャラの全レビュー（設定全体・小説含む）と改訂・関連ログを消す。 */
export async function deleteAllCharacterReviews(db: Db, characterId: number): Promise<void> {
  const rows = await db
    .select({ id: schema.reviews.id })
    .from(schema.reviews)
    .where(eq(schema.reviews.characterId, characterId));
  const review = await reviewDeletion(db, rows.map((r) => r.id));
  // レビュー行が既に無い改訂の孤児も、キャラ削除では残さない。
  await runBatches(db, [
    ...review.stmts,
    db.delete(schema.settingRevisions).where(eq(schema.settingRevisions.characterId, characterId)),
  ]);
}

/** 対象が実在し、生成を受け付けられる状態か。 */
export async function conversationTargetState(
  db: Db,
  kind: ConversationKind,
  targetId: number,
): Promise<"active" | "missing" | "dissolved"> {
  if (kind === "chat") {
    const rows = await db
      .select({ id: schema.characters.id })
      .from(schema.characters)
      .where(eq(schema.characters.id, targetId));
    return rows[0] ? "active" : "missing";
  }
  const rows = await db
    .select({ status: schema.groups.status })
    .from(schema.groups)
    .where(eq(schema.groups.id, targetId));
  if (!rows[0]) return "missing";
  return rows[0].status === "active" ? "active" : "dissolved";
}

/**
 * 削除済み対象に残った返信仕事を精算する。
 * 対象行自体が無い場合は会話データごと消し、解散済みグループは
 * 履歴を残したまま仕事だけ取り消す。
 */
export async function settleRequestForUnavailableTarget(
  ctx: Ctx,
  db: Db,
  request: { id: number; targetKind: ConversationKind; targetId: number },
): Promise<boolean> {
  const state = await conversationTargetState(db, request.targetKind, request.targetId);
  if (state === "active") return false;
  if (state === "missing") {
    await deleteConversationData(ctx, db, request.targetKind, request.targetId, {
      deleteCharacterLogs: request.targetKind === "chat",
    });
  } else {
    await db
      .update(schema.replyRequests)
      .set({
        status: "cancelled",
        finishedAt: new Date(),
        polishDraft: null,
        polishTitle: "",
        polishSkipped: 0,
        polishSkipReason: "",
      })
      .where(eq(schema.replyRequests.id, request.id));
  }
  return true;
}
