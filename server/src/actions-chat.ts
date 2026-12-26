import { historyWindow, messageCount } from "./history-window";
import { removeCatchphrase } from "./speech";
import { defineAction, z } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, eq, gt, gte, inArray } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { okResponse, createCharacterResponse } from "./action-shared";
import { addAppLog } from "./app-log";
import { autoReviewOut, autoReviewsForTarget, reviewedMessageIds } from "./auto-review";
import { getDb, getCharacterOrThrow, getMeta, objRec, setMeta, strVal } from "./core";
import { sweepTimeouts } from "./failures";
import { parseFlavors } from "./flavor-history";
import { validImageMime, sha256Hex, fetchImageBytesDetailed } from "./images-fetch";
import { replaceCharacterImage, withProfileSourceImageUrl, insertCharacterFromParts, profileSourceImageFileUrl } from "./import-profile";
import { normalizeCropRect, profileImageCrop, withProfileImageCrop } from "./image-crop";
import { deletePendingImportForCharacter } from "./pending-import";
import { parseAvatarProfile, parseJsonRecord, buildExportProfileJson, profileToParts, uniqueDisplayName } from "./profile";
import { formatAllCharacterRelationsPreview } from "./character-relations";
import { regenBatchInfo, isRegenLocked } from "./regen";
import { applyMarkRead, resolveRequestState, resolveInfoAndDraft, activeRequest, takeBackRequestMessages, guardDestructive, ackRequestFailure } from "./requests";
import { applyProfileToCharacter } from "./reviews";
import { characterSettingsFormFields, applySettingsFormToProfile, profileToSettingsForm, settingsFormResponseFields } from "./settings-form";
import { finishPost } from "./signal";
import { requestInfoOut, draftOut, regenBatchOut, lastDoneUpto, segmentDateLabels, charImageUrl, allCategoryRows, categoryIdsByCharacter, categoryNamePath } from "./state-builders";
import { isTopicPending } from "./topics";
import { readVoiceSettings, voiceAutoplayWithholdForTarget, voiceButtonExpectedMessageIds } from "./voice";
import {
deleteAllCharacterReviews,
deleteConversationData,
pastGroupWorkContainingCharacter,
relatedGroupIdsForCharacter,
scrubCharacterFromSurvivingGroup,
} from "./conversation-deletion";

/** migrateVideoNotes の想定値照合用ハッシュ（FNV-1a 64bit、UTF-8）。
 * 想定値そのものを引数で運ばずに、移行準備後に編集されたキャラを
 * 触らないための照合に使う。 */
function videoNotesHash(s: string): string {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const b of new TextEncoder().encode(s)) {
    h ^= BigInt(b);
    h = (h * prime) & mask;
  }
  return h.toString(16).padStart(16, "0");
}

export const chatActions = {

  getChatState: defineAction({
    description: "1対1チャットの履歴と返信リクエスト状態を返します。device_key を渡し、その端末で新しい返信の自動再生がONかつこのチャットの音声が自動生成の場合は、voice_autoplay_eligible=true と、音声自動生成が終わるまで表示を伏せる発言・バッチ（voice_withheld_message_ids / voice_withheld_request_ids）を返し、既読化も保留バッチの手前で止めます。voice_button_message_ids は、吹き出し下に音声ボタンが出る見込みの発言IDで、音声状態の読み込み中に画面側がスケルトンで枠を確保してスクロール位置のずれを防ぐために使います。",
    request: z.object({
      recent: z.boolean().optional(),
      history_before: z.number().int().positive().optional(),
      history_from: z.number().int().positive().optional(),
      character_id: z.number().int().positive(),
      device_key: z.string().max(128).optional(),
    }),
    response: z.object({
      has_older: z.boolean(),
      character: z.object({
        id: z.number(),
        name: z.string(),
        display_name: z.string(),
        image_url: z.string().nullable(),
        theme_color: z.string(),
      }),
      // 履歴の使用設定: false の間は生成に過去の履歴を含めない。
      use_history: z.boolean(),
      // お気に入り: チャット内の設定メニューの登録／解除の現在値。
      is_favorite: z.boolean(),
      // レビューモードの保持状態: チャットごとに保存された
      // ON/OFF。画面はこれを初期値として表示し、切り替えは setReviewMode で保存する。
      review_mode: z.boolean(),
      // Web検索: このチャットの返信生成でWeb検索を
      // 許可するか。切り替えは setWebSearch で保存する。既定オフ。
      web_search_enabled: z.boolean(),
      // フレーバー: このチャットで指定されているフレーバー一式（貼られた
      // テキストそのままの配列）。生成時は全件が絶対のルールとして含まれる。
      flavors: z.array(z.string()),
      messages: z.array(
        z.object({
          id: z.number(),
          speaker: z.string(),
          body: z.string(),
          seq: z.number(),
          // 生成リクエストとの紐付け（自動レビューの結果表示用）: 生成された
          // 発言はその回のリクエストIDを持ち、利用者の発言は null。
          request_id: z.number().nullable(),
          // 区間と区切り線: segment_no は所属区間。no_history の
          // 発言の直前には区切り線を出し、segment_date はその区間で最初に
          // 生成された掛け合いの生成日時（JST、"YYYY/MM/DD HH:MM"）を載せる。
          segment_no: z.number(),
          no_history: z.boolean(),
          segment_date: z.string().nullable(),
          created_at: z.string(),
          // 自動議題の投稿かどうかと、その出所。
          is_topic: z.boolean(),
          topic_source: z.string(),
          // 大声の発言かどうか: キャラの発言だけに付く。
          // 表示側は本文10文字以内の時だけ太字・大きめで表示する。
          is_loud: z.boolean(),
        }),
      ),
      request: requestInfoOut,
      draft: draftOut,
      // 自動議題: 自動投稿の設定と、議題の準備中かどうか。
      auto_topic_enabled: z.boolean(),
      // 関係ない話題の頻度: 「自動設定」の現在値。
      auto_topic_unrelated: z.enum(["none", "sometimes", "often", "always"]),
      // リクエスト: 「自動設定」の自由文の現在値。
      auto_topic_request: z.string(),
      topic_pending: z.boolean(),
      // 自動レビュー: この会話で走った自動レビューの結果。
      // 発言の request_id と突き合わせて、その回のバッチの後に結果ボタンを出す。
      auto_reviews: z.array(autoReviewOut),
      // レビュー対象になった発言のID一覧: 対象の発言の
      // 吹き出しの下に「レビュー履歴」ボタンを出すために使う。
      reviewed_message_ids: z.array(z.number()),
      // 再生成のバッチ情報: 生成バッチ（request_id）
      // ごとの再生成可否・履歴の有無・実行中かどうか。
      regen_batches: z.array(regenBatchOut),
      // 自動再生の表示保留: この端末・このチャットが自動再生対象かと、
      // 音声自動生成が終わるまで伏せる生成発言・バッチ。
      first_unread_seq: z.number().nullable(),
      voice_autoplay_eligible: z.boolean(),
      voice_withheld_message_ids: z.array(z.number()),
      voice_withheld_request_ids: z.array(z.number()),
      // 音声ボタンが出る見込みの発言ID（読み込み中のスケルトン表示用）。
      voice_button_message_ids: z.array(z.number()),
    }),
    privileged: [privileged.checkVoiceAvailability],
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      const c = await getCharacterOrThrow(db, args.character_id);
      const log = schema.messages;
      const owner = eq(log.characterId, c.id);
      const [window, done] = await Promise.all([
        historyWindow(db, "chat", c.id, c.lastReadSeq, args),
        lastDoneUpto(db, "chat", c.id),
      ]);
      const [msgs, counts] = await Promise.all([
        db.select().from(log).where(and(owner, gte(log.seq, window.from))).orderBy(log.seq),
        db.select({ count: messageCount }).from(log).where(and(owner, gt(log.seq, done), eq(log.speaker, "user"))),
      ]);
      const settings = await readVoiceSettings(db);
      const voiceWithhold = await voiceAutoplayWithholdForTarget(ctx, db, {
        settings: Promise.resolve(settings),
        targetKind: "chat",
        targetId: c.id,
        voiceMode: c.voiceMode,
        deviceKey: args.device_key,
        messages: msgs.map((m) => ({
          id: m.id,
          seq: m.seq,
          requestId: m.requestId,
          generated: m.speaker === "character" && m.isTopic !== 1,
        })),
      });
      // 既読化: 会話画面の状態取得をもって、その時点までの
      // 全発言を既読にする。開いたまま到着した返信も次の状態取得で既読になる。
      // ただし自動再生の表示保留中は、伏せている返信を既読にしない。
      // 生成中に一度入って離れても未読が残り、完了後の再入室で
      // 自動再生できるようにするため。
      const maxSeq = msgs.length ? msgs[msgs.length - 1]!.seq : 0;
      const readUpto =
        voiceWithhold.firstWithheldSeq != null
          ? Math.min(maxSeq, voiceWithhold.firstWithheldSeq - 1)
          : maxSeq;
      await applyMarkRead(db, "chat", c.id, c.lastReadSeq, readUpto);
      const { active, latest } = await resolveRequestState(db, "chat", c.id);
      const { info, draft } = await resolveInfoAndDraft(db, "chat", c.id, active, latest, counts[0]?.count ?? 0);
      const segDates = segmentDateLabels(msgs);
      return {
        has_older: window.more,
        character: {
          id: c.id,
          name: c.name,
          display_name: c.displayName,
          image_url: await charImageUrl(ctx, c),
          theme_color: c.themeColor,
        },
        use_history: c.useHistory === 1,
        is_favorite: c.isFavorite === 1,
        review_mode: c.reviewMode === 1,
        web_search_enabled: c.webSearchEnabled === 1,
        flavors: parseFlavors(c.flavors),
        messages: msgs.map((m) => ({
          id: m.id,
          speaker: m.speaker,
          body: m.body,
          seq: m.seq,
          request_id: m.requestId,
          segment_no: m.segmentNo,
          no_history: m.noHistory === 1,
          segment_date: m.noHistory === 1 ? (segDates.get(m.segmentNo) ?? null) : null,
          created_at: m.createdAt.toISOString(),
          is_topic: m.isTopic === 1,
          topic_source: m.topicSource,
          is_loud: m.isLoud === 1,
        })),
        request: info,
        draft,
        auto_topic_enabled: c.autoTopicEnabled === 1,
        auto_topic_unrelated: c.autoTopicUnrelated,
        auto_topic_request: c.autoTopicRequest,
        topic_pending: await isTopicPending(db, "chat", c.id),
        auto_reviews: await autoReviewsForTarget(db, "chat", c.id),
        reviewed_message_ids: await reviewedMessageIds(db, "chat", c.id),
        regen_batches: [
          ...(await regenBatchInfo(db, "chat", c.id, msgs.map((m) => m.requestId).filter((x): x is number => x != null))).entries(),
        ].map(([request_id, v]) => ({ request_id, can_regenerate: v.can_regenerate, has_history: v.has_history, has_regen: v.has_regen, running: v.running })),
        // 画面を直接復元した場合も、この取得で既読にする前の未読位置を使う。
        first_unread_seq: msgs.find((m) =>
          m.seq > c.lastReadSeq && m.isTopic !== 1 && m.speaker === "character"
        )?.seq ?? null,
        voice_autoplay_eligible: voiceWithhold.eligible,
        voice_withheld_message_ids: voiceWithhold.withheldMessageIds,
        voice_withheld_request_ids: voiceWithhold.withheldRequestIds,
        voice_button_message_ids: await voiceButtonExpectedMessageIds(
          db,
          "chat",
          c,
          msgs,
          settings,
        ),
      };
    },
  }),

  dismissRequestFailure: defineAction({
    description:
      "返信生成の失敗通知（チャット画面の失敗バナー・一覧の「失敗」バッジ・下書きの失敗理由）を表示済みにして消します。失敗通知は状態取得では消えず、利用者が×ボタンで閉じた時と、次の発言を送信した時にだけこのアクションで消えます。request_id には表示中の失敗リクエストのIDを渡します。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      request_id: z.number().int().positive(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      await ackRequestFailure(db, args.target_kind, args.target_id, args.request_id);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  postMessage: defineAction({
    description: "1対1チャットに利用者の発言を投稿します。保存と同一アクションの中で返信リクエストを作成・統合し、signalAll と同一の共通経路（runSignalAll）で生成の仲介を開始します（v1.4: 自動返信 / v1.4.1: 起動経路を signalAll と統一）。戻し下書きがあれば消去します。送信はレビューモードの ON/OFF に関係なく常に同じ扱いで、返信生成が直接始まります（レビューモード中の自動レビューは廃止済み）。",
    request: z.object({
      character_id: z.number().int().positive(),
      body: z.string().trim().min(1).max(2000),
    }),
    response: z.object({ seq: z.number(), request_id: z.number() }),
    // 仲介手順文のパス解決に privileged を使う。
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      const c = await getCharacterOrThrow(db, args.character_id);
      // 選び直しの適用ロック中は新規生成を受け付けない。
      if (await isRegenLocked(db, "chat", c.id)) throw new Error("再生成の選び直しを適用中のため送信できません。少し待ってからお試しください。");
      // 返信待ち（pending / 生成中）がある間は送信できない（二重送信の防止）。
      // 画面側でも送信を止めるが、サーバ側でも保証する。
      const active = await activeRequest(db, "chat", c.id);
      if (active) throw new Error("返信待ちの発言があるため送信できません。返信が届いてから送信してください。");
      const seq = c.nextSeq;
      const stmts: [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]] = [
        db.insert(schema.messages).values({ characterId: c.id, speaker: "user", body: args.body, seq, segmentNo: c.currentSegmentNo }),
        // 利用者が発言したら、自動議題の連続自動投稿の数え直しをする。
        db.update(schema.characters).set({ nextSeq: seq + 1, autoTopicCount: 0 }).where(eq(schema.characters.id, c.id)),
      ];
      await db.batch(stmts);
      const requestId = await finishPost(ctx, db, "chat", c.id, {
        title: `送信: ${c.displayName}とのチャット`,
        body: args.body,
        relatedType: "character",
        relatedId: c.id,
      });
      return { seq, request_id: requestId };
    },
  }),

  cancelPendingSend: defineAction({
    description: "返信待ち（未確認）の送信を取り消します。生成が始まっていない（pending）時と、ログイン切れで保留している（auth_wait）時と、使用量上限で制限待ちしている（rate_wait）時だけ取り消せて、リクエストを cancelled にし、対象の利用者発言をログから取り除いて本文を返します（画面が入力欄へ戻します）。生成中（processing）の場合は取り消せず、その旨を返します。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
    }),
    response: z.object({
      cancelled: z.boolean(),
      reason: z.string(),
      restored_text: z.string(),
    }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      const active = await activeRequest(db, args.target_kind, args.target_id);
      if (!active) return { cancelled: false, reason: "no_pending", restored_text: "" };
      // 自動生成（auto）は送信取り消しの対象外。
      if (active.origin === "auto") return { cancelled: false, reason: "auto", restored_text: "" };
      if (active.status === "processing") return { cancelled: false, reason: "processing", restored_text: "" };
      // pending / auth_wait / rate_wait → cancelled の原子的遷移。仲介が
      // 先に beginRequest して processing へ進めていたら 0 件になるので、
      // その場合は生成中として扱う。
      const res = await db
        .update(schema.replyRequests)
        .set({ status: "cancelled", finishedAt: new Date() })
        .where(and(eq(schema.replyRequests.id, active.id), inArray(schema.replyRequests.status, ["pending", "auth_wait", "rate_wait"])))
        .returning({ id: schema.replyRequests.id });
      if (!res.length) return { cancelled: false, reason: "processing", restored_text: "" };
      const bodies = await takeBackRequestMessages(db, active);
      ctx.invalidateQueries();
      return { cancelled: true, reason: "", restored_text: bodies.join("\n") };
    },
  }),

  clearChatHistory: defineAction({
    description: "1対1チャットの会話・生成記録・関連する全体ログ・レビュー履歴・音声を削除します（キャラクター設定は残ります）。生成中は実行できません。",
    request: z.object({ character_id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      await getCharacterOrThrow(db, args.character_id);
      await guardDestructive(db, "chat", args.character_id);
      await deleteConversationData(ctx, db, "chat", args.character_id);
      // 履歴が無くなったので、自動議題の連続自動投稿も数え直す。
      await db.update(schema.characters).set({ autoTopicCount: 0 }).where(eq(schema.characters.id, args.character_id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteCharacter: defineAction({
    description: "キャラクターと1対1会話・生成記録・関連する全体ログ・レビュー履歴・音声を削除します。現在参加しているグループだけでなく、過去に参加・発言したグループ（元参加者・過去のゲスト発言を含む）からも、そのキャラの設定・生成材料・音声を切り離します。過去の発言は名前を残して保持します。残りの参加者が1人以上ならグループは存続し、0人になったら解散状態にして履歴を保持します（解散済みグループも保持します）。キャラクターの削除によってグループ自体が削除されることはありません。グループは個別の削除操作、または有効にした自動削除設定によって削除されます。生成中は実行できません。",
    request: z.object({ character_id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      const c = await getCharacterOrThrow(db, args.character_id);
      await guardDestructive(db, "chat", c.id);
      // 現在の参加グループだけでなく、過去に関係したグループも対象に
      // する（元参加者・過去のゲスト発言・生成材料・音声材料から洗い出す）。
      const groupIds = await relatedGroupIdsForCharacter(db, c);
      // 削除ガード（返信待ちの取り消し・生成中の拒否）は現在参加
      // しているグループだけに適用する。過去に関係しただけの
      // グループでは、当該キャラ関連の生成材料だけを除去し、現在の
      // 生成仕事に削除キャラの設定が含まれる場合に限りその仕事を
      // 取り消す（生成中で取り消せない場合は削除自体を止める）。
      const memberLinks = await db
        .select({ groupId: schema.groupMembers.groupId })
        .from(schema.groupMembers)
        .where(eq(schema.groupMembers.characterId, c.id));
      const currentGroupIds = new Set(memberLinks.map((l) => l.groupId));
      const pastCancellableRequestIds: number[] = [];
      for (const gid of groupIds) {
        if (currentGroupIds.has(gid)) continue;
        const work = await pastGroupWorkContainingCharacter(db, gid, c);
        if (work.processing) {
          throw new Error("返信の生成中はこの操作はできません。生成が終わるか、10分経ってタイムアウトになってからお試しください。");
        }
        pastCancellableRequestIds.push(...work.cancellableRequestIds);
      }
      for (const gid of groupIds) {
        if (currentGroupIds.has(gid)) await guardDestructive(db, "group", gid);
      }
      if (pastCancellableRequestIds.length) {
        const cancelStmts = pastCancellableRequestIds.map((requestId) =>
          db
            .update(schema.replyRequests)
            .set({ status: "cancelled", finishedAt: new Date() })
            .where(
              and(
                eq(schema.replyRequests.id, requestId),
                inArray(schema.replyRequests.status, ["pending", "auth_wait", "rate_wait"]),
              ),
            ),
        );
        const [firstCancel, ...restCancel] = cancelStmts;
        if (firstCancel) await db.batch([firstCancel, ...restCancel]);
      }

      for (const gid of groupIds) {
        const groupRows = await db.select().from(schema.groups).where(eq(schema.groups.id, gid));
        const group = groupRows[0];
        if (!group) {
          await db.delete(schema.groupMembers).where(eq(schema.groupMembers.groupId, gid));
          continue;
        }
        // グループ自体は完全削除しない。過去発言は名前を残して保持し、
        // 当該キャラ分として特定できる生成材料・音声だけを取り除く。
        await scrubCharacterFromSurvivingGroup(ctx, db, group, c);
        await db
          .delete(schema.groupMembers)
          .where(and(eq(schema.groupMembers.groupId, gid), eq(schema.groupMembers.characterId, c.id)));
        if (group.roleplayCharacterId === c.id) {
          await db.update(schema.groups).set({ roleplayCharacterId: null }).where(eq(schema.groups.id, gid));
        }
        // 残りの参加者が1人以上なら存続、0人なら解散状態で履歴を
        // 保持する。既に解散済みのグループはそのまま保持する。
        if (group.status === "active") {
          const members = await db.select().from(schema.groupMembers).where(eq(schema.groupMembers.groupId, gid));
          const otherIds = [...new Set(members.map((m) => m.characterId).filter((id) => id !== c.id))];
          const others = otherIds.length
            ? await db.select({ id: schema.characters.id }).from(schema.characters).where(inArray(schema.characters.id, otherIds))
            : [];
          if (others.length === 0) {
            await db.update(schema.groups).set({ status: "dissolved" }).where(eq(schema.groups.id, gid));
          }
        }
      }
      await deleteConversationData(ctx, db, "chat", c.id, { deleteCharacterLogs: true });
      await deleteAllCharacterReviews(db, c.id);
      await deletePendingImportForCharacter(ctx, db, c.id);
      if (c.imageBlobKey) {
        try {
          await ctx.blobs.delete(c.imageBlobKey);
        } catch {
          /* 画像削除の失敗は無視する */
        }
      }
      // キャラ行と付随行は batch で原子的に消す（参加行が残る経路も含める。
      // 画像まわりの付随行＝失敗記録・分割転送ステージングも一緒に消す）。
      await db.batch([
        db.delete(schema.characterCategories).where(eq(schema.characterCategories.characterId, c.id)),
        db.delete(schema.groupMembers).where(eq(schema.groupMembers.characterId, c.id)),
        db
          .update(schema.groups)
          .set({ roleplayCharacterId: null })
          .where(eq(schema.groups.roleplayCharacterId, c.id)),
        db.delete(schema.characters).where(eq(schema.characters.id, c.id)),
        db.delete(schema.characterCreateDrafts).where(eq(schema.characterCreateDrafts.targetCharacterId, c.id)),
        db.delete(schema.imageFetchFailures).where(eq(schema.imageFetchFailures.characterId, c.id)),
        db.delete(schema.imageUploads).where(eq(schema.imageUploads.characterId, c.id)),
      ]);
      // 削除した対象の名前・関連IDは全体ログへ残さない。
      await addAppLog(db, "settings", "キャラクターを削除", "キャラクターを1件削除しました。");
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateCharacterImage: defineAction({
    description: "キャラクターの画像を差し替えます（アプリ内でトリミング済みの画像base64を受け取り、実体を保存します）。一覧・チャット・グループの表示に即時反映されます。画像変更シートで画像URLから取得してトリミングした場合は、source_image_url（取得したURL）と image_crop（元画像に対する割合のトリミング範囲 x / y / width / height）をあわせて渡すと、保持JSONの代表画像へ範囲を保存します（同じURLを再取得した時の初期位置の再現と、JSON書き出し・取り込み時の画像再現に使います）。保存済みの画像URLと source_image_url が一致しない場合は範囲を保存しません。",
    request: z.object({
      character_id: z.number().int().positive(),
      image_base64: z.string().min(1).max(2_000_000),
      image_mime: z.string().trim().min(1).max(100),
      source_image_url: z.string().trim().min(1).max(2048).optional(),
      image_crop: z
        .object({
          x: z.number().min(0).max(1),
          y: z.number().min(0).max(1),
          width: z.number().gt(0).max(1),
          height: z.number().gt(0).max(1),
        })
        .optional(),
    }),
    response: z.object({ image_url: z.string().nullable() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const c = await getCharacterOrThrow(db, args.character_id);
      const allowed = ["image/png", "image/jpeg", "image/webp"];
      if (!allowed.includes(args.image_mime)) throw new Error("対応していない画像形式です（PNG / JPEG / WebP のいずれか）");
      const bytes = new Uint8Array(Buffer.from(args.image_base64, "base64"));
      if (!bytes.length) throw new Error("画像データを読み取れませんでした");
      // 途中で切れた壊れた画像は保存しない（表示が崩れる原因になるため）。
      if (validImageMime(bytes) !== args.image_mime) throw new Error("画像データが壊れているため保存できませんでした（もう一度選び直してください）");
      const key = `char-image/custom-${c.id}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
      await ctx.blobs.put(key, bytes, { contentType: args.image_mime });
      await replaceCharacterImage(ctx, db, c, key, await sha256Hex(bytes));
      // URLから取得してトリミングした場合は、取得先URLとトリミング範囲を
      // 保存確定時点で保持JSONへ記録する。ローカルファイルから差し替えた
      // 場合は古いURL/cropを残さないようクリアする。
      const crop = args.image_crop ? normalizeCropRect(args.image_crop) : null;
      const profile = parseAvatarProfile(c.sourceJson);
      if (profile) {
        if (args.source_image_url) {
          let nextProfile = withProfileSourceImageUrl(profile, args.source_image_url);
          if (crop) nextProfile = withProfileImageCrop(nextProfile, crop, args.source_image_url);
          await db
            .update(schema.characters)
            .set({ sourceJson: JSON.stringify(nextProfile, null, 2) })
            .where(eq(schema.characters.id, c.id));
        } else if (profileSourceImageFileUrl(profile) || profileImageCrop(profile)) {
          const nextProfile = withProfileImageCrop(profile, null);
          if (Array.isArray(nextProfile["images"])) {
            for (const img of nextProfile["images"] as unknown[]) {
              if (img && typeof img === "object") {
                const entry = img as Record<string, unknown>;
                if (typeof entry["file"] === "string" && /^https?:\/\//.test(entry["file"])) delete entry["file"];
                if (typeof entry["url"] === "string" && /^https?:\/\//.test(entry["url"])) delete entry["url"];
              }
            }
          }
          await db
            .update(schema.characters)
            .set({ sourceJson: JSON.stringify(nextProfile, null, 2) })
            .where(eq(schema.characters.id, c.id));
        }
      }
      await addAppLog(db, "settings", `キャラ設定を変更: ${c.displayName}`, "キャラクター画像を変更しました。", "character", c.id);
      ctx.invalidateQueries();
      return { image_url: await charImageUrl(ctx, { ...c, imageBlobKey: key }) };
    },
  }),

  fetchCharacterImageFromUrl: defineAction({
    description: "画像変更シートの「URLから取得」: 指定された画像URLをサーバ側で取得して返します（トリミング用）。取得した画像をそのまま保存はせず、利用者がトリミングして updateCharacterImage で保存するまではキャラの表示画像や保持JSONは変わりません。指定URLが保存済みの画像URLと同じで、前回そのURLからトリミング保存した範囲（代表画像の crop）がある場合は image_crop にその範囲を返し、トリミングの初期位置を再現できます。",
    request: z.object({
      character_id: z.number().int().positive(),
      url: z.string().trim().min(1, "画像URLを入力してください").max(2048),
    }),
    response: z.object({
      image_base64: z.string(),
      image_mime: z.string(),
      image_crop: z
        .object({
          x: z.number(),
          y: z.number(),
          width: z.number(),
          height: z.number(),
        })
        .nullable(),
    }),
    // 画像取得の内部アドレス遮断で、取得先ホスト名の名前解決（privileged）を使う。
    privileged: [privileged.resolveHostAddresses],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const c = await getCharacterOrThrow(db, args.character_id);
      let parsed: URL;
      try {
        parsed = new URL(args.url);
      } catch {
        throw new Error("URLの形式が正しくありません");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("http / https のURLを指定してください");
      }
      const got = await fetchImageBytesDetailed(ctx, args.url);
      if (!got.ok) {
        switch (got.reason) {
          case "blocked_internal":
            throw new Error("内部アドレスのため取得できませんでした");
          case "too_large":
            throw new Error("画像が大きすぎるため取得できませんでした（6MBまで）");
          case "invalid_image":
            throw new Error("URL先の内容が画像として読み取れませんでした");
          case "challenge":
            throw new Error("アクセス制限のため取得できませんでした");
          case "timeout":
            throw new Error("取得が時間切れになりました。もう一度お試しください");
          case "no_fetchable_url":
            throw new Error(got.detail || "URLが正しくありません");
          case "http_status":
          default:
            throw new Error(`画像を取得できませんでした（${got.detail}）`);
        }
      }
      // プレビュー取得の段階では sourceJson を書き換えない（キャンセル時に
      // 元のURLや取り込み待ちの baseHash を壊さないため）。保存は
      // updateCharacterImage で確定する。
      const profile = parseAvatarProfile(c.sourceJson);
      const imageCrop =
        profile && profileSourceImageFileUrl(profile) === args.url
          ? profileImageCrop(profile)
          : null;
      return {
        image_base64: Buffer.from(got.bytes).toString("base64"),
        image_mime: got.mime,
        image_crop: imageCrop,
      };
    },
  }),

  getCharacterSettings: defineAction({
    description: "キャラクターの設定を閲覧用に返します（表示名・元の名前・設定本文・テーマカラー・取り込み元プロファイルID・登録日時・更新日時・画像URL）。更新日時（settings_updated_at）は設定が最後に変わった時刻で、手修正・レビュー承認・取り消し・再取り込み・自動作成の上書きで進み、表示名変更・画像・カテゴリなどの設定外の変更では動きません。読み取り専用で、生成には影響しません。",
    request: z.object({ character_id: z.number().int().positive() }),
    response: z.object({
      id: z.number(),
      name: z.string(),
      display_name: z.string(),
      settings_text: z.string(),
      theme_color: z.string(),
      source_profile_id: z.string().nullable(),
      created_at: z.string(),
      settings_updated_at: z.string(),
      image_url: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const c = await getCharacterOrThrow(db, args.character_id);
      const relPreview = formatAllCharacterRelationsPreview(c.sourceJson);
      return {
        id: c.id,
        name: c.name,
        display_name: c.displayName,
        settings_text: relPreview ? `${c.settingsText}\n\n${relPreview}` : c.settingsText,
        theme_color: c.themeColor,
        source_profile_id: c.sourceProfileId,
        created_at: c.createdAt.toISOString(),
        settings_updated_at: c.settingsUpdatedAt.toISOString(),
        image_url: await charImageUrl(ctx, c),
      };
    },
  }),

  exportCharactersData: defineAction({
    description: "キャラ情報の出力用: 指定したキャラクター（複数可）について、このアプリ内に保持している設定JSON（取り込み時の元JSON、またはこのアプリで作成・編集した設定JSON）を character.json の中身として返します。元JSONを保持していないキャラクターは、保持している現在の設定から avatar-profile 形式に組み立てたJSONを返します。どちらの場合も、そのキャラの現在のカテゴリ割り当てを共通JSON形式の categories（名前パスの配列の配列、直接付けた一番深いカテゴリだけ）として含めます。画像のバイト列は含みません（画像はクライアント側が表示用URLから取得して一緒に出力します）。画像URLから取得してトリミング保存したキャラでは、代表画像の crop にトリミング範囲（元画像に対する割合）が含まれ、取り込み時にその範囲で画像を再現します。",
    request: z.object({
      character_ids: z.array(z.number().int().positive()).min(1).max(200),
    }),
    response: z.object({
      items: z.array(
        z.object({
          character_id: z.number(),
          display_name: z.string(),
          json: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      // カテゴリ（共通JSON形式）: 現在の割り当てを名前パスで categories へ
      // 入れるため、カテゴリ行と割り当てを先に読む。
      const catRows = await allCategoryRows(db);
      const catMap = await categoryIdsByCharacter(db);
      const items: { character_id: number; display_name: string; json: string }[] = [];
      for (const id of [...new Set(args.character_ids)]) {
        const c = await getCharacterOrThrow(db, id);
        // 直接付けた一番深いカテゴリだけを、ルートからの名前パスで表す。
        const paths = (catMap.get(c.id) ?? [])
          .map((cid) => categoryNamePath(catRows, cid))
          .filter((p) => p.length > 0);
        let json = "";
        const raw = (c.sourceJson ?? "").trim();
        if (raw) {
          const parsed = parseJsonRecord(raw);
          if (parsed) {
            // 保持JSONに古い categories があっても、現在の割り当てで上書きする。
            removeCatchphrase(parsed);
            parsed["categories"] = paths;
            // 声設定: 設定JSONには入れず、
            // 書き出しJSONの voice_profile として同梱し、取り込みで戻す。
            const vp = parseJsonRecord(c.voiceProfileJson ?? "");
            if (vp) parsed["voice_profile"] = vp;
            else delete parsed["voice_profile"];
            json = JSON.stringify(parsed, null, 2);
          } else {
            json = raw;
          }
        } else {
          // 保持JSONが無いキャラは、現在の設定から avatar-profile 形式の
          // JSONを組み立てて書き出す（このアプリで一から作成したキャラは
          // 保持JSONがあるため通常は上の経路で書き出される）。
          const built = parseJsonRecord(buildExportProfileJson(c));
          if (built) {
            built["categories"] = paths;
            const vp = parseJsonRecord(c.voiceProfileJson ?? "");
            if (vp) built["voice_profile"] = vp;
            json = JSON.stringify(built, null, 2);
          } else {
            json = buildExportProfileJson(c);
          }
        }
        items.push({ character_id: c.id, display_name: c.displayName, json });
      }
      return { items };
    },
  }),

  renameCharacter: defineAction({
    description: "キャラクターの表示名だけを変更します。生成に使う設定本文・元の名前・会話履歴には影響しません。一覧・チャット・グループの表示に即時反映されます。",
    request: z.object({
      character_id: z.number().int().positive(),
      display_name: z.string().trim().min(1).max(100),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const c = await getCharacterOrThrow(db, args.character_id);
      await db.update(schema.characters).set({ displayName: args.display_name }).where(eq(schema.characters.id, c.id));
      await addAppLog(db, "settings", `キャラ設定を変更: ${args.display_name}`, `表示名を変更しました: ${c.displayName} → ${args.display_name}`, "character", c.id);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getCharacterSettingsForm: defineAction({
    description: "キャラクターの設定を項目ごとの編集フォーム用に返します（avatar-profile v1.0 の構造に対応: 名前・人物概要・演じる時期・状況・人物設定・過去の出来事・思い出・外見の特徴・話し方（一人称・一般的な二人称・補足規則含む）・挨拶の例・特徴の出やすさと反応・振る舞いの特徴（個別頻度・出る場面含む）・行動・態度の補足（内部キーは video_notes）・テーマカラー・参考リンク・参考リンクのまとめ（内部キーは link_summary。生成対象外のメモ）・参考動画URL）。アバター管理の関係・呼び方項目はこのアプリでは扱わず、保持JSON内の既存値はそのまま残ります。JSON取り込みで保持されている既存値がそのまま入ります。元JSONが無い/読めない場合は editable=false を返します。",
    request: z.object({ character_id: z.number().int().positive() }),
    response: z.object({
      id: z.number(),
      display_name: z.string(),
      editable: z.boolean(),
      ...settingsFormResponseFields,
    }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const c = await getCharacterOrThrow(db, args.character_id);
      const profile = parseAvatarProfile(c.sourceJson);
      return {
        id: c.id,
        display_name: c.displayName,
        editable: !!profile,
        ...profileToSettingsForm(profile, { name: c.name, themeColor: c.themeColor }),
      };
    },
  }),

  updateCharacterSettings: defineAction({
    description: "キャラクターの設定を項目ごとのフォーム入力から保存します。元の設定JSONを土台に、フォームの項目だけを書き換えて再構築し（話し方チューニングやアバター管理の関係・呼び方などフォームに無い項目は既存値を保持するが表示・生成には使わない）、レビュー適用と同じ経路で設定本文へ反映します。テーマカラーは空欄で未設定に戻ります（アバターの枠色は通常の色に戻ります）。表示名は変更しません。アバター管理ツールの正本には触れません。",
    request: z.object({
      character_id: z.number().int().positive(),
      ...characterSettingsFormFields,
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const c = await getCharacterOrThrow(db, args.character_id);
      try {
        JSON.parse(c.sourceJson);
      } catch {
        throw new Error("保存されている設定JSONを読み取れなかったため、編集できません");
      }
      const parsedProfile = parseAvatarProfile(c.sourceJson);
      if (!parsedProfile) {
        throw new Error("保存されている設定が avatar-profile 形式ではないため、編集できません");
      }
      const profile = applySettingsFormToProfile(parsedProfile, args);

      const jsonStr = JSON.stringify(profile, null, 2);
      // 妥当性検証を兼ねて、レビュー適用と同じ経路で設定本文へ反映する。
      // この編集では表示名を扱わない設計のため、表示名は保持させる。
      const prevDisplayName = c.displayName;
      await applyProfileToCharacter(db, c, profile, jsonStr, {
        keepDisplayName: true,
        exactThemeColor: true,
      });
      await addAppLog(db, "settings", `キャラ設定を変更: ${prevDisplayName}`, "「設定を編集する」のフォームから設定を書き換えました。", "character", c.id);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  createCharacter: defineAction({
    description: "キャラクターをJSON取り込みではなく、このアプリのフォームから手動で新規作成します。入力項目は「設定を編集する」と同じフォーマットで、名前だけが必須（他の項目は空でも作成できます）。任意で画像（トリミング済みbase64）も指定でき、作成と同時にキャラクターの画像として登録されます。空の avatar-profile を土台に編集と同じ組み立てで設定JSONを作って保持するため、作成したキャラは取り込みで追加したキャラと全く同じ扱いになります（チャット開始・カテゴリ設定・レビュー対象・キャラ情報のJSON書き出しの対象）。",
    request: z.object({
      ...characterSettingsFormFields,
      image_base64: z.string().max(2_000_000).optional(),
      image_mime: z.string().trim().max(100).optional(),
    }),
    response: createCharacterResponse,
    async handler(ctx, args): Promise<z.infer<typeof createCharacterResponse>> {
      const db = getDb(ctx);
      const profile = applySettingsFormToProfile(
        { format: "avatar-profile", format_version: "1.0" },
        args,
      );
      const jsonStr = JSON.stringify(profile, null, 2);
      // 妥当性検証を兼ねて、取り込みと同じ変換で設定本文を組み立てる。
      const parts = profileToParts(profile);
      const displayName = await uniqueDisplayName(db, parts.name);
      // 画像指定があれば検証してから保存する（壊れた画像では作成しない）。
      let imageBlobKey: string | null = null;
      let imageSha256: string | null = null;
      if (args.image_base64) {
        const mime = args.image_mime ?? "";
        const allowed = ["image/png", "image/jpeg", "image/webp"];
        if (!allowed.includes(mime)) throw new Error("対応していない画像形式です（PNG / JPEG / WebP のいずれか）");
        const bytes = new Uint8Array(Buffer.from(args.image_base64, "base64"));
        if (!bytes.length || validImageMime(bytes) !== mime) {
          throw new Error("画像データが壊れているため保存できませんでした（もう一度選び直してください）");
        }
        imageBlobKey = `char-image/manual-${Date.now()}`;
        await ctx.blobs.put(imageBlobKey, bytes, { contentType: mime });
        imageSha256 = await sha256Hex(bytes);
      }
      const row = await insertCharacterFromParts(db, parts, jsonStr, { displayName, imageBlobKey, imageSha256 });
      await addAppLog(db, "settings", `キャラを追加: ${displayName}`, "アプリ内の「手動で作成する」フォームからキャラクターを作成しました。", "character", row.id);
      ctx.invalidateQueries();
      return { id: row.id, display_name: displayName };
    },
  }),

  refreshCharacterSettingsTexts: defineAction({
    description: "全キャラクターの設定本文を、保持している設定JSON（avatar-profile）から現在の変換で組み直します（アバター管理互換の関係・呼び方の保持値もあわせて組み直します）。変換仕様が変わった時に、取り込み済みキャラへ新しい変換を効かせるための保守用アクションです。設定JSON自体・表示名・画像・会話履歴は変更しません。JSONが無い/読めないキャラはそのまま残します。",
    request: z.object({}),
    response: z.object({ updated: z.number(), skipped: z.number() }),
    async handler(ctx) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.characters);
      let updated = 0;
      let skipped = 0;
      for (const c of rows) {
        const profile = parseAvatarProfile(c.sourceJson);
        if (!profile) {
          skipped++;
          continue;
        }
        let parts: ReturnType<typeof profileToParts>;
        try {
          parts = profileToParts(profile);
        } catch {
          skipped++;
          continue;
        }
        if (
          parts.settingsText === c.settingsText &&
          parts.relationText === c.relationText &&
          (parts.themeColor || c.themeColor) === c.themeColor
        ) {
          continue;
        }
        await db
          .update(schema.characters)
          .set({
            settingsText: parts.settingsText,
            relationText: parts.relationText,
            themeColor: parts.themeColor || c.themeColor,
          })
          .where(eq(schema.characters.id, c.id));
        updated++;
      }
      if (updated > 0) {
        await addAppLog(
          db,
          "settings",
          "キャラ設定本文を組み直しました",
          `保持している設定JSONから現在の変換で組み直しました（${updated}件更新、${skipped}件は対象外）。`,
        );
      }
      ctx.invalidateQueries();
      return { updated, skipped };
    },
  }),

  // 性格・態度の所見への移行: background.video_notes
  // の役割変更に合わせ、既存値をキャラごとに指定した新しい値へ置き換える
  // 保守用アクション。作業メモ型は空にし、口調分析型は態度の部分だけを
  // 残し、口調の未反映分は speech_style_append で話し方の説明へ移す。
  // 現在の値のハッシュ（FNV-1a 64bit、UTF-8）が expected_video_notes_hash
  // と一致するキャラだけを対象にし、
  // 一致しないキャラ（移行の準備後に編集された等）は触らず skipped に
  // 数える。置き換え前の値は meta の控え（video_notes_migration_backup_
  // <backup_label>。既にあれば上書きしない）へ保存してから適用する。
  // 最後に全キャラの設定本文を現在の変換で組み直す（見出し変更の反映）。
  migrateVideoNotes: defineAction({
    description: "保守用: background.video_notes（性格・態度の所見）の既存値を、指定したキャラごとに新しい値へ置き換えます。現在の値のハッシュ（FNV-1a 64bit、UTF-8、16進16桁）が expected_video_notes_hash と一致するキャラだけが対象で、一致しないキャラは触らず skipped に数えます。speech_style_append があれば話し方の説明の末尾へ追加します（既に含まれていれば追加しません）。置き換え前の値は meta へ控えとして保存し、最後に全キャラの設定本文を現在の変換で組み直します。",
    request: z.object({
      backup_label: z.string().trim().min(1).max(50),
      items: z
        .array(
          z.object({
            character_id: z.number().int().positive(),
            expected_video_notes_hash: z.string().regex(/^[0-9a-f]{16}$/),
            video_notes: z.string().max(5000),
            speech_style_append: z.string().max(1000).optional(),
          }),
        )
        .max(200),
    }),
    response: z.object({
      updated: z.number(),
      skipped: z.number(),
      refreshed: z.number(),
      backup_saved: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.characters);
      const byId = new Map(rows.map((r) => [r.id, r]));
      type Planned = {
        characterId: number;
        displayName: string;
        videoNotesBefore: string;
        speechStyleBefore: string;
        jsonStr: string;
        settingsText: string;
        relationText: string;
        themeColor: string;
      };
      const planned: Planned[] = [];
      let skipped = 0;
      for (const item of args.items) {
        const c = byId.get(item.character_id);
        const profile = c ? parseAvatarProfile(c.sourceJson) : null;
        if (!c || !profile) {
          skipped++;
          continue;
        }
        const bg = objRec(profile["background"]);
        const current = strVal(bg["video_notes"]);
        if (videoNotesHash(current) !== item.expected_video_notes_hash) {
          skipped++;
          continue;
        }
        const speech = objRec(profile["speech"]);
        const styleBefore = strVal(speech["style"]);
        const style = styleBefore.trim();
        const append = (item.speech_style_append ?? "").trim();
        const styleAfter =
          append && !style.includes(append)
            ? style
              ? /[。！？]$/.test(style)
                ? style + append
                : `${style}。${append}`
              : append
            : style;
        if (current === item.video_notes && styleAfter === style) {
          skipped++;
          continue;
        }
        bg["video_notes"] = item.video_notes.trim() ? item.video_notes : null;
        profile["background"] = bg;
        if (styleAfter !== style) {
          speech["style"] = styleAfter;
          profile["speech"] = speech;
        }
        let parts: ReturnType<typeof profileToParts>;
        try {
          parts = profileToParts(profile);
        } catch {
          skipped++;
          continue;
        }
        planned.push({
          characterId: c.id,
          displayName: c.displayName,
          videoNotesBefore: current,
          speechStyleBefore: styleBefore,
          jsonStr: JSON.stringify(profile, null, 2),
          settingsText: parts.settingsText,
          relationText: parts.relationText,
          themeColor: parts.themeColor || c.themeColor,
        });
      }
      // 適用前に置き換え前の値を控える（同じ backup_label の控えが
      // 既にあれば、最初の控えを残して上書きしない）。
      let backupSaved = false;
      if (planned.length > 0) {
        const backupKey = `video_notes_migration_backup_${args.backup_label}`;
        if ((await getMeta(db, backupKey)) === "") {
          await setMeta(
            db,
            backupKey,
            JSON.stringify({
              saved_at: new Date().toISOString(),
              items: planned.map((p) => ({
                character_id: p.characterId,
                display_name: p.displayName,
                video_notes_before: p.videoNotesBefore,
                speech_style_before: p.speechStyleBefore,
              })),
            }),
          );
          backupSaved = true;
        }
      }
      for (const p of planned) {
        await db
          .update(schema.characters)
          .set({
            sourceJson: p.jsonStr,
            settingsText: p.settingsText,
            relationText: p.relationText,
            themeColor: p.themeColor,
          })
          .where(eq(schema.characters.id, p.characterId));
      }
      // 見出し変更（「参考所見（話し方は上の欄が正本）」）を、移行対象外の
      // キャラも含めて設定本文へ反映する。
      let refreshed = 0;
      const afterRows = await db.select().from(schema.characters);
      for (const c of afterRows) {
        const profile = parseAvatarProfile(c.sourceJson);
        if (!profile) continue;
        let parts: ReturnType<typeof profileToParts>;
        try {
          parts = profileToParts(profile);
        } catch {
          continue;
        }
        if (
          parts.settingsText === c.settingsText &&
          parts.relationText === c.relationText &&
          (parts.themeColor || c.themeColor) === c.themeColor
        ) {
          continue;
        }
        await db
          .update(schema.characters)
          .set({
            settingsText: parts.settingsText,
            relationText: parts.relationText,
            themeColor: parts.themeColor || c.themeColor,
          })
          .where(eq(schema.characters.id, c.id));
        refreshed++;
      }
      if (planned.length > 0 || refreshed > 0) {
        await addAppLog(
          db,
          "settings",
          "性格・態度の所見へ移行しました",
          `background.video_notes を性格・態度の所見へ移行しました（${planned.length}件更新、${skipped}件は現在の値が想定と異なるため対象外、設定本文の組み直し${refreshed}件）。置き換え前の値は控えとして保存しています。`,
        );
      }
      ctx.invalidateQueries();
      return { updated: planned.length, skipped, refreshed, backup_saved: backupSaved };
    },
  }),
};
