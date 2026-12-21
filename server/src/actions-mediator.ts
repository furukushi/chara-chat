import { defineAction, z } from "@hatch/space-sdk";
import type { Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, asc, desc, eq, gt, inArray, lt, lte, or } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { okResponse, beginTopicResponse } from "./action-shared";
import { ensureGenerationPromptLog, findGenerationLog, requestTargetName, addAppLog, appendGenerationLog, addPolishLog } from "./app-log";
import { AUTO_REVIEW_ROLEPLAY_FEEDBACK } from "./auto-review";
import { getDb, getTargetOrThrow, getMeta, findCharacter, getMetaMany, stripLoudMarker, stripDialogueQuoteWrap, setMeta, invalidateGenerationQueries } from "./core";
import type { Db, RequestRow } from "./core";
import { briefDiff, parseRevisionDiff, collectDiff } from "./diff";
import type { DiffEntry } from "./diff";
import { sweepTimeouts, failRequestRow, failReviewRow, markReviewNoChange, holdRequestForAuth, holdReviewForAuth, holdRequestForRateLimit, holdReviewForRateLimit } from "./failures";
import { parseFlavors } from "./flavor-history";
import { maybeNotifyReply, notifyAuthFailure, readNotifyOutbox, NOTIFY_OUTBOX_KEY } from "./notify";
import { looksLikeRefusal, splitGroupOutput } from "./output-split";
import { parseJsonRecord, profileToParts } from "./profile";
import { saveContextSnapshot, recordOriginalRegeneration, snapshotPromptsForRequest } from "./regen";
import { isPolishAfterGenerationEnabled } from "./global-prefs";
import { buildPolishPrompts } from "./polish";
import { buildChatPrompt, buildGroupPrompt } from "./chat-prompts";
import { buildAutoReviewPrompt, buildManualReviewPrompt, buildRereviewPrompt, buildTidyReviewPrompt, reviewJsonSpec } from "./review-prompts";
import { readReplyAiSettings, REPLY_ENGINES, recordEngineAuthError, clearEngineAuthError, clearGlobalEngineAuthError, normalizeReplyAi } from "./reply-ai";
import { activeRequest, closeOutAutoRequest } from "./requests";
import { sweepReviewTimeouts, INTENT_MARKER, NO_CHANGE_MARKER, reviewKindLabelPrefix } from "./reviews";
import { runSignalAll, finishPost } from "./signal";
import { buildJsonFixPrompt, parseJsonFixState } from "./json-fix";
import { kickMediator } from "./mediator";
import { createAutoVoiceJobsForReply, readVoiceSettings, resolveVoiceMode } from "./voice";
import { groupMemberRows, groupMessageLine, lastDoneUpto, chatRequestTargets, historyRange, groupRequestTargets } from "./state-builders";
import { effectiveFriendliness } from "./friendliness";
import { effectiveTone } from "./tone";
import { isTopicPending, kickTopic, topicPendingStartedAt, topicClaimedKey, todayJstLabel, topicAutoKey, extractProfileItems, topicScheduleIdKey, topicScheduleUnrelatedKey, topicScheduleRequestKey, clearTopicState, failTopicPending, holdTopicPending, holdTopicForRateLimit } from "./topics";
import {
  conversationTargetState,
  deleteAllCharacterReviews,
  deleteConversationData,
  deleteReviewsByIds,
  settleRequestForUnavailableTarget,
} from "./conversation-deletion";

/** 小説作品レビュー（target_kind=novel）で対象シーンが選ばれている場合に、
 * そのシーンの情報を材料として組み立てる。novel_work_reviews を
 * linked_review_id で引き、シーンの設計・要約・本文（長ければ末尾を切る）
 * を返す。シーン未選択（作品全体への指摘）や記録が無い場合は空配列。 */
async function novelSceneContextLines(db: ReturnType<typeof getDb>, reviewId: number): Promise<string[]> {
  const workRows = await db
    .select()
    .from(schema.novelWorkReviews)
    .where(eq(schema.novelWorkReviews.linkedReviewId, reviewId));
  const work = workRows[0];
  if (!work || work.sceneId == null) return [];
  const sceneRows = await db.select().from(schema.novelScenes).where(eq(schema.novelScenes.id, work.sceneId));
  const scene = sceneRows[0];
  const sceneNo = work.sceneNo ?? scene?.sceneNo ?? null;
  if (!scene) {
    return [`対象シーン: シーン${sceneNo ?? "?"}（シーンの詳細は取得できませんでした）`];
  }
  let design: Record<string, unknown> = {};
  try {
    design = JSON.parse(scene.designJson || "{}") as Record<string, unknown>;
  } catch { design = {}; }
  const lines = [`対象シーン: シーン${scene.sceneNo}`];
  if (typeof design.purpose === "string" && design.purpose) lines.push(`シーンの目的: ${design.purpose}`);
  if (Array.isArray(design.characters) && design.characters.length) lines.push(`登場キャラ: ${(design.characters as string[]).join("、")}`);
  if (typeof design.place_time === "string" && design.place_time) lines.push(`場所と時間: ${design.place_time}`);
  if (typeof design.turning_point === "string" && design.turning_point) lines.push(`転換点: ${design.turning_point}`);
  if (scene.summary) lines.push(`シーンの要約: ${scene.summary}`);
  if (scene.body) {
    const body = scene.body.length > 3000 ? `${scene.body.slice(0, 3000)}…（以下省略）` : scene.body;
    lines.push(`シーンの本文:\n${body}`);
  }
  return lines;
}


/**
 * 生成結果（推敲ONの場合は推敲後の最終文、推敲失敗時は原文）を保存して
 * リクエストを完了させる共通処理。completeRequest の通常完了・推敲後の
 * 完了・推敲失敗時の原文完了（failPolishRequest / failRequest の推敲
 * ガード / getWorkItems の polish_skipped 確定）が共通で通る。
 * 通知（maybeNotifyReply）と音声自動生成（createAutoVoiceJobsForReply）は
 * ここでだけ行うため、推敲が終わるまではどちらも発生しない。
 * req は processing（getWorkItems の polish_skipped 確定では pending）の
 * 行で、output は空でない最終文（trim 済み）。
 */
async function finalizeReplyOutput(
  ctx: Ctx,
  db: Db,
  req: RequestRow,
  output: string,
  title: string | undefined,
): Promise<{ accepted: boolean; saved_messages: number }> {
  const failWith = async (reason: string, detail = "") => {
    await failRequestRow(db, req, reason, detail, { logText: `理由: ${reason}`, closeOut: true });
    invalidateGenerationQueries(ctx, { kind: req.targetKind, id: req.targetId });
    return { accepted: true, saved_messages: 0 };
  };
  if (!output) return failWith("generation_error", "生成コマンドの出力が空でした。");
  // 生成結果が返ってきた＝そのエンジンのログインは生きているため、
  // 赤色表示用のログイン切れ記録を消す。
  await clearGlobalEngineAuthError(db);
  if (req.targetKind === "chat") {
    if (looksLikeRefusal(output)) return failWith("generation_error", "生成結果が拒否応答と判定されたため、返信として保存しませんでした。");
    const c = await findCharacter(db, req.targetId);
    if (!c) return failWith("generation_error", "対象のキャラクターが見つかりませんでした。");
    // 連続発言: 返答本文は空行で段落に分け、段落ごとに
    // 別の発言（吹き出し）として保存する。プロンプト側のルールが
    // 「区切る時は空行を1行入れる」と指示しているための取り込みで、
    // 空行の無い返答は従来通り1発言のまま。
    // 大声: 段落の先頭の「【大声】」マーカーは取り除き、
    // is_loud フラグとして保存する。
    // 「」包みの出力側正規化（Claude相談の書き換え案のうち
    // 問題1対応）: 段落（＝発言）の本文全体が「」で包まれている場合は
    // 外側の「」を取り除いてから保存する。履歴組み立て時の正規化
    // （stripDialogueQuoteWrap）と対になる処理。大声マーカーが包みの
    // 内側に来た形（「【大声】…」）でも、マーカー除去が効くよう、
    // 包みを外した後にもう一度マーカー除去を試す。
    // 包み判定の順序: 段落ごとに判定
    // するだけでは、返答全体が複数段落にまたがって「」で包まれている
    // 場合に外側の「」を外せない（先頭段落は「で始まるが」で終わらず、
    // 末尾段落はその逆になるため）。そのため段落分割の前に、まず返答
    // 全体を対象に包み判定・除去を行い、その後に段落ごとの判定を行う。
    const wholeUnwrapped = stripDialogueQuoteWrap(output);
    const bubbles = wholeUnwrapped
      .split(/\r?\n(?:[ \t　]*\r?\n)+/)
      .map((p) => {
        const loudSplit = stripLoudMarker(p.trim());
        const unwrapped = stripDialogueQuoteWrap(loudSplit.body);
        if (unwrapped === loudSplit.body) return loudSplit;
        const inner = stripLoudMarker(unwrapped);
        return { body: inner.body, loud: loudSplit.loud || inner.loud };
      })
      .filter((p) => p.body !== "");
    if (!bubbles.length) return failWith("generation_error", "生成結果が空でした。");
    // 音声自動生成の対象なら、本文保存と同じバッチで「仕事を作る
    // 直前」の印を立てる。自動再生ONの端末で、仕事作成前に本文や
    // 一覧プレビューだけが見える隙間を作らないため。
    const voiceSettings = await readVoiceSettings(db);
    const voiceAutoPending =
      voiceSettings.enabled && resolveVoiceMode(voiceSettings, c.voiceMode) === "auto" ? 1 : 0;
    let seq = c.nextSeq;
    const stmts: BatchItem<"sqlite">[] = bubbles.map((b, i) =>
      // 区切り線と区間: 履歴なし生成の返信には区切り線の印を付け
      // （複数発言に分かれた場合は先頭の発言だけ）、所属区間は保存時点の
      // 現在の区間にする。
      db.insert(schema.messages).values({
        characterId: c.id,
        speaker: "character",
        body: b.body,
        isLoud: b.loud ? 1 : 0,
        seq: seq + i,
        requestId: req.id,
        noHistory: req.noHistory === 1 && i === 0 ? 1 : 0,
        segmentNo: c.currentSegmentNo,
      }),
    );
    seq += bubbles.length;
    stmts.push(
      db.update(schema.characters).set({ nextSeq: seq }).where(eq(schema.characters.id, c.id)),
      db
        .update(schema.replyRequests)
        .set({ status: "done", finishedAt: new Date(), polishDraft: null, polishTitle: "", polishSkipped: 0, polishSkipReason: "", voiceAutoPending })
        .where(eq(schema.replyRequests.id, req.id)),
    );
    // 履歴なし生成の区間付け替え: きっかけになった利用者発言も、生成された
    // 返信と同じ区間（保存時点の現在の区間）へ付け替える。区間番号は
    // 「使わない」への切り替え時点で進むため、投稿時点の区間のままだと
    // 発言だけが前の区間に残り、画面では発言が上下の区間から切り離されて
    // 見える。区切りの帯は、この発言の前に置かれる形になる。
    if (req.noHistory === 1 && req.origin === "manual") {
      const doneUpto = await lastDoneUpto(db, "chat", c.id);
      stmts.push(
        db
          .update(schema.messages)
          .set({ segmentNo: c.currentSegmentNo })
          .where(
            and(
              eq(schema.messages.characterId, c.id),
              eq(schema.messages.speaker, "user"),
              gt(schema.messages.seq, doneUpto),
              lte(schema.messages.seq, req.uptoSeq),
            ),
          ),
      );
    }
    const [firstStmt, ...restStmts] = stmts;
    if (firstStmt) await db.batch([firstStmt, ...restStmts]);
    await appendGenerationLog(db, req, "生レスポンス", output);
    // 連番0（元の生成）の記録。記録の失敗で
    // 生成自体を失敗にはしない。
    try {
      await recordOriginalRegeneration(
        db,
        req,
        output,
        bubbles.map((b) => ({ kind: "character", character_id: c.id, speaker_name: c.displayName, body: b.body, is_loud: b.loud })),
        [],
      );
    } catch { /* 記録だけの処理のため握りつぶす */ }
    // 音声の自動生成は返信が生成されたタイミングで行う
    // （開いた時ではない）。
    await createAutoVoiceJobsForReply(ctx, db, "chat", c.id, req.id);
    await maybeNotifyReply(db, req);
    invalidateGenerationQueries(ctx, { kind: req.targetKind, id: req.targetId });
    return { accepted: true, saved_messages: bubbles.length };
  }
  // group
  const grows = await db.select().from(schema.groups).where(eq(schema.groups.id, req.targetId));
  const g = grows[0];
  if (!g) return failWith("generation_error", "対象のグループが見つかりませんでした。");
  if (looksLikeRefusal(output)) return failWith("generation_error", "生成結果が拒否応答と判定されたため、返信として保存しませんでした。");
  const memberRows = await groupMemberRows(db, g.id);
  const present = memberRows.filter((m) => m.character);
  // モブ許可時は、名簿外の名前形の行もモブの発言として受理する
  // （characterId=null・話者名は見出しのまま）。ゲスト機能は削除済みで、
  // 参加者以外の名前のあるキャラクターは登場させない（プロンプト側）。
  const extraSpeakers = g.allowMobs === 1;
  // ナレーション: 許可されているグループでは「【ナレーション】」行を
  // 発言者を持たない narration として分けて保存する。
  const allowNarration = g.allowNarration === 1;
  // 「自分も会話に入る」: 手動生成でのみ、「【選択肢】」行を
  // 次の返事の候補として切り分ける。プロンプト側の有効判定
  // （getWorkItems）と揃え、自動生成（origin=auto）と なりきり中は切り分けない。
  const selfJoinSave = req.origin === "manual" && g.selfJoin === 1 && g.roleplayCharacterId == null;
  const { lines, abnormal, choices } = splitGroupOutput(
    output,
    present.map((m) => ({ characterId: m.characterId, displayName: m.character!.displayName })),
    extraSpeakers || allowNarration || selfJoinSave
      ? {
          extraSpeakers,
          allowNarration,
          selfJoin: selfJoinSave,
          // 利用者本人の台詞行での打ち切りに使う参加名。
          // 名前が空の時はプロンプト側の表示名（selfLabel）と揃えて
          // 「あなた」を渡す。selfJoinSave でない時は分割側で無視される。
          selfName: g.selfName.trim() || "あなた",
        }
      : undefined,
  );
  let seq = g.nextSeq;
  const stmts: BatchItem<"sqlite">[] = [];
  let lineIndex = 0;
  for (const line of lines) {
    stmts.push(
      db.insert(schema.groupMessages).values({
        groupId: g.id,
        kind: line.kind,
        characterId: line.characterId,
        // 旧ゲスト発言の参照列。新規生成では常に null（過去発言の表示用に列だけ残す）。
        guestCharacterId: null,
        speakerName: line.speakerName,
        body: line.body,
        // 大声: splitGroupOutput がマーカーを取り除いて
        // 付けたフラグをそのまま保存する（キャラ行以外は常に false）。
        isLoud: line.loud ? 1 : 0,
        seq: seq++,
        requestId: req.id,
        // ai_authored は旧「続き発言」機能の名残:
        // 分割が kind="user" の行を返すことはもう無いため常に 0 になる。
        // 過去に保存された ai_authored=1 の行は、未返信判定と返信対象の
        // 収集から除外され続ける（各判定側のコメント参照）。
        aiAuthored: line.kind === "user" ? 1 : 0,
        splitStatus: line.kind === "raw" || abnormal ? "abnormal" : "normal",
        // 区切り線と区間: 履歴なし生成ではバッチの先頭の
        // 発言だけに区切り線の印を付け、所属区間は保存時点の現在の区間にする。
        noHistory: req.noHistory === 1 && lineIndex === 0 ? 1 : 0,
        segmentNo: g.currentSegmentNo,
      }),
    );
    lineIndex++;
  }
  // 履歴なし生成の区間付け替え（チャット側と同じ）: きっかけになった
  // 利用者発言（話題・指示と、なりきり発言）も、生成された掛け合いと
  // 同じ区間（保存時点の現在の区間）へ付け替える。
  if (req.noHistory === 1 && req.origin === "manual") {
    const doneUpto = await lastDoneUpto(db, "group", g.id);
    stmts.push(
      db
        .update(schema.groupMessages)
        .set({ segmentNo: g.currentSegmentNo })
        .where(
          and(
            eq(schema.groupMessages.groupId, g.id),
            gt(schema.groupMessages.seq, doneUpto),
            lte(schema.groupMessages.seq, req.uptoSeq),
            or(
              eq(schema.groupMessages.kind, "user"),
              and(eq(schema.groupMessages.kind, "character"), eq(schema.groupMessages.userAuthored, 1)),
            ),
          ),
        ),
    );
  }
  // 名前おまかせ: 有効なグループでは、仲介が渡した要約タイトル（title）を
  // グループ名として代入し直す。タイトルが無い・空の場合は名前を変えない。
  const autoTitle =
    g.autoTitle === 1 && title
      ? title.split(/\r?\n/)[0]!.trim().slice(0, 60)
      : "";
  // 選択肢: 自参加の手動生成では、その回の候補（最大2件）で
  // 保持を置き換える。候補が出なかった回は空になる（次に生成されるまで
  // 候補は出ない）。自参加でない生成では保持に触れない。
  const choiceJson = selfJoinSave ? JSON.stringify(choices.slice(0, 2)) : null;
  stmts.push(
    db
      .update(schema.groups)
      .set({
        nextSeq: seq,
        ...(autoTitle ? { name: autoTitle } : {}),
        ...(choiceJson !== null ? { pendingChoices: choiceJson } : {}),
      })
      .where(eq(schema.groups.id, g.id)),
  );
  // 1対1と同じく、音声自動生成の対象なら本文保存と同じバッチで
  // 「仕事を作る直前」の印を立てる。
  const voiceSettings = await readVoiceSettings(db);
  const voiceAutoPending =
    voiceSettings.enabled && resolveVoiceMode(voiceSettings, g.voiceMode) === "auto" ? 1 : 0;
  stmts.push(
    db.update(schema.replyRequests).set({ status: "done", finishedAt: new Date(), polishDraft: null, polishTitle: "", polishSkipped: 0, polishSkipReason: "", voiceAutoPending }).where(eq(schema.replyRequests.id, req.id)),
  );
  const [first, ...rest] = stmts;
  if (first) await db.batch([first, ...rest]);
  await appendGenerationLog(db, req, "生レスポンス", output);
  // 連番0（元の生成）の記録。
  try {
    await recordOriginalRegeneration(
      db,
      req,
      output,
      lines.map((l) => ({ kind: l.kind, character_id: l.characterId, guest_character_id: null, speaker_name: l.speakerName, body: l.body, is_loud: l.loud })),
      choices,
    );
  } catch { /* 記録だけの処理のため握りつぶす */ }
  await closeOutAutoRequest(db, req, true);
  // 音声の自動生成は返信が生成されたタイミングで行う
  // （開いた時ではない）。
  await createAutoVoiceJobsForReply(ctx, db, "group", g.id, req.id);
  await maybeNotifyReply(db, req);
  invalidateGenerationQueries(ctx, { kind: req.targetKind, id: req.targetId });
  return { accepted: true, saved_messages: lines.length };
}


/**
 * 推敲自体の失敗を精算する。auth_error /
 * rate_limited は既存生成と同様にログイン待ち・制限待ちとして保留し
 * （原文は預かったまま。再開時は推敲用 item が再び出る）、それ以外の
 * 失敗では原文のまま保存して生成を完了させる（生成全体は失敗させない）。
 * failPolishRequest と、推敲中リクエストへの failRequest（仲介の
 * 読み替え漏れへの安全弁）が共通で通る。
 */
async function settlePolishFailure(
  ctx: Ctx,
  db: Db,
  req: RequestRow,
  reason: string,
  detail: string,
  engine: string | undefined,
): Promise<boolean> {
  if (req.polishDraft == null) return false;
  if (reason === "auth_error" || reason === "rate_limited") {
    const ok =
      reason === "auth_error"
        ? await holdRequestForAuth(db, req, detail, engine)
        : await holdRequestForRateLimit(db, req, detail, engine);
    if (ok && reason === "auth_error") {
      const name = await requestTargetName(db, req);
      await notifyAuthFailure(db, `${name}への返信`, engine);
    }
    invalidateGenerationQueries(ctx, { kind: req.targetKind, id: req.targetId });
    return ok;
  }
  if (req.status === "pending") {
    const claim = await db
      .update(schema.replyRequests)
      .set({ status: "processing", startedAt: new Date() })
      .where(and(eq(schema.replyRequests.id, req.id), eq(schema.replyRequests.status, "pending")))
      .returning({ id: schema.replyRequests.id });
    if (!claim.length) return false;
  }
  await addPolishLog(
    db,
    req,
    `結果: 推敲に失敗したため、原文のまま保存しました。理由: ${reason}${detail ? `\n詳細: ${detail}` : ""}\n\n--- 推敲前の原文 ---\n${req.polishDraft}`,
  );
  await finalizeReplyOutput(ctx, db, req, req.polishDraft, req.polishTitle || undefined);
  return true;
}


type ReviewRow = typeof schema.reviews.$inferSelect;

/**
 * レビューの対象キャラ・対象会話・親レビュー・元発言が今も存在するか。
 * 無ければ材料を生成エンジンへ渡さず、孤児レビューを取り消す。
 */
async function reviewSourceIsCurrent(ctx: Ctx, db: Db, rev: ReviewRow): Promise<boolean> {
  const character = await findCharacter(db, rev.characterId);
  if (!character) {
    await deleteAllCharacterReviews(db, rev.characterId);
    return false;
  }
  if (rev.parentReviewId != null) {
    const parents = await db
      .select({ id: schema.reviews.id, characterId: schema.reviews.characterId })
      .from(schema.reviews)
      .where(eq(schema.reviews.id, rev.parentReviewId));
    if (!parents[0] || parents[0].characterId !== rev.characterId) {
      await deleteReviewsByIds(db, [rev.id]);
      return false;
    }
  }
  if (rev.targetKind === "chat" || rev.targetKind === "group") {
    const state = await conversationTargetState(db, rev.targetKind, rev.targetId);
    if (state === "missing") {
      await deleteConversationData(ctx, db, rev.targetKind, rev.targetId);
      await deleteReviewsByIds(db, [rev.id]);
      return false;
    }
    if (state === "dissolved") {
      await deleteReviewsByIds(db, [rev.id]);
      return false;
    }
    if (rev.messageId != null) {
      const messages =
        rev.targetKind === "chat"
          ? await db
              .select({ id: schema.messages.id })
              .from(schema.messages)
              .where(
                and(
                  eq(schema.messages.id, rev.messageId),
                  eq(schema.messages.characterId, rev.targetId),
                ),
              )
          : await db
              .select({ id: schema.groupMessages.id })
              .from(schema.groupMessages)
              .where(
                and(
                  eq(schema.groupMessages.id, rev.messageId),
                  eq(schema.groupMessages.groupId, rev.targetId),
                ),
              );
      if (!messages.length) {
        await deleteReviewsByIds(db, [rev.id]);
        return false;
      }
    }
  } else if (rev.targetKind === "novel") {
    const novels = await db
      .select({ id: schema.novels.id })
      .from(schema.novels)
      .where(eq(schema.novels.id, rev.targetId));
    if (!novels.length) {
      await deleteReviewsByIds(db, [rev.id]);
      return false;
    }
  }
  if (rev.requestId != null) {
    const requests = await db
      .select()
      .from(schema.replyRequests)
      .where(eq(schema.replyRequests.id, rev.requestId));
    const linked = requests[0];
    if (
      !linked ||
      linked.status === "cancelled" ||
      ((rev.targetKind === "chat" || rev.targetKind === "group") &&
        (linked.targetKind !== rev.targetKind || linked.targetId !== rev.targetId))
    ) {
      await deleteReviewsByIds(db, [rev.id]);
      return false;
    }
  }
  return true;
}

export const mediatorActions = {

  signalAll: defineAction({
    description: "チャットでの合図・定期実行用: 未返信のある全ての会話・グループにリクエストを作成（既存pendingは統合）し、pending のレビューも走査対象に含めて、返信・レビュー共通の仲介を起動します。未送信の通知（返信到着・ログイン切れ）の配送は専用の配送cronが担うため、この合図では扱いません。応答の targets が返信対象、review_targets が見直し対象のレビューです。failed のまま新着発言が無い対象と、生成中・解散済みは除きます。",
    request: z.object({}),
    response: z.object({ created: z.number(), targets: z.array(z.string()), review_targets: z.array(z.string()) }),
    // 仲介手順文のパス解決に privileged を使う。
    // 定期実行の駆動役であるこのアクションで解決し、結果は meta に
    // キャッシュされて他のアクション経由のキックでも再利用される。
    privileged: [privileged.resolveMediatorPaths, privileged.checkVoiceAvailability],
    async handler(ctx) {
      const db = getDb(ctx);
      return runSignalAll(ctx, db);
    },
  }),

  // ----------------------------------------------------- 自動（旧称: 自動議題）

  requestTopic: defineAction({
    description: "「自動」ボタン用: 指定した会話へ議題を1つ投下するよう、議題の仲介を起動します。議題は仲介が少し遅れて投稿し、投稿されると既存の返信生成が始まります。返信待ち・生成中は投下できません。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      await getTargetOrThrow(db, args.target_kind, args.target_id, "解散したグループには議題を投下できません");
      const active = await activeRequest(db, args.target_kind, args.target_id);
      if (active) throw new Error("返信待ち・生成中のため、今は議題を投下できません。返信が届いてからお試しください。");
      if (await isTopicPending(db, args.target_kind, args.target_id)) {
        throw new Error("議題を準備中です。少し待ってからお試しください。");
      }
      await kickTopic(ctx, db, args.target_kind, args.target_id, false);
      invalidateGenerationQueries(ctx, { kind: args.target_kind, id: args.target_id });
      return { ok: true };
    },
  }),

  setAutoTopic: defineAction({
    description: "「自動」の自動投稿設定を保存します。オンにした会話では、キャラの返信を最後に入力待ちのまま30分動きが無いと、議題が1つ自動で投稿されます（利用者の発言が無いままの自動投稿は連続3回まで）。あわせて、関係ない話題の頻度（unrelated_frequency: none=出さない / sometimes=時々（従来の約2割と同等）/ often=多め / always=常に）と、リクエスト（auto_topic_request: 自動で生成する文章についてどういう物を生成してほしいかを書く自由文。空は指定なし）も会話ごとに保存し、議題生成に反映されます。参加者・会話履歴には影響しません。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      enabled: z.boolean(),
      unrelated_frequency: z.enum(["none", "sometimes", "often", "always"]),
      auto_topic_request: z.string().trim().max(2000),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const t = await getTargetOrThrow(db, args.target_kind, args.target_id, "解散したグループの設定は変更できません");
      await db
        .update(t.table)
        .set({
          autoTopicEnabled: args.enabled ? 1 : 0,
          autoTopicUnrelated: args.unrelated_frequency,
          autoTopicRequest: args.auto_topic_request,
        })
        .where(eq(t.idCol, t.row.id));
      invalidateGenerationQueries(ctx, { kind: args.target_kind, id: args.target_id });
      return { ok: true };
    },
  }),

  beginTopic: defineAction({
    description: "「自動」の仲介用: 議題の生成に着手したことを原子的に主張します。準備中の対象について、最初に主張できた仲介だけが ok=true を受け取り生成に進めます。既に主張済み（別の仲介が生成中）・準備中でない場合は ok=false で、生成も投稿もせず終了してください（failTopic も呼ばないでください）。見張りが生成中の議題を「止まっている」と誤認して蹴り直したり二重投稿したりしないための仕組みです（返信の beginRequest と同じ考え方）。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
    }),
    response: beginTopicResponse,
    async handler(ctx, args): Promise<z.infer<typeof beginTopicResponse>> {
      const db = getDb(ctx);
      if ((await conversationTargetState(db, args.target_kind, args.target_id)) !== "active") {
        await clearTopicState(db, args.target_kind, args.target_id);
        return { ok: false };
      }
      const startedAt = await topicPendingStartedAt(db, args.target_kind, args.target_id);
      if (startedAt <= 0) return { ok: false };
      const key = topicClaimedKey(args.target_kind, args.target_id);
      const now = String(Date.now());
      // 原子的な主張: 未主張（空）の時だけ、状態を条件にした UPDATE で
      // 自分の着手時刻へ書き換える。書き換えられた行があれば主張成功。
      const res = await db
        .update(schema.meta)
        .set({ value: now })
        .where(and(eq(schema.meta.key, key), eq(schema.meta.value, "")))
        .returning({ key: schema.meta.key });
      if (res.length) return { ok: true };
      // 主張キーの行自体が無い（この仕組みより前に立てられた準備中など）場合は、
      // 行の挿入そのものを主張とする（競合時は onConflictDoNothing で負ける）。
      const ins = await db
        .insert(schema.meta)
        .values({ key, value: now })
        .onConflictDoNothing({ target: schema.meta.key })
        .returning({ key: schema.meta.key });
      return { ok: ins.length > 0 };
    },
  }),

  getTopicContext: defineAction({
    description: "「自動」の仲介用: 議題を作るための材料（参加キャラの設定抜粋・プロフィール項目の抜き出し・関係の抜粋・直近の会話履歴・今日の日付・このアプリで最近起きた出来事・その会話のフレーバー・その会話の関係ない話題の頻度 unrelated_frequency・その会話のリクエスト auto_topic_request）と投下可否を返します。スケジュール経由の議題では、対象側の設定ではなくそのスケジュールに保存された頻度・リクエストを返します。議題の準備中でない対象や、返信待ち・生成中の対象には ok=false を返します。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
    }),
    response: z.object({
      ok: z.boolean(),
      reason: z.string(),
      auto: z.boolean(),
      target_name: z.string(),
      // 関係ない話題の頻度: その会話の「自動設定」の値。
      // 仲介は TOPIC_MESSAGE の手順2でこれに従い、無関係な議題の回に
      // するかどうかを決める。ok=false の時は既定の "sometimes"。
      unrelated_frequency: z.enum(["none", "sometimes", "often", "always"]),
      // リクエスト: その会話の「自動設定」の自由文。
      // スケジュール経由ではスケジュール側の値を返す。ok=false の時は空。
      auto_topic_request: z.string(),
      today: z.string(),
      participants: z.array(
        z.object({
          name: z.string(),
          settings_excerpt: z.string(),
          relation_excerpt: z.string(),
          profile_items: z.array(z.string()),
        }),
      ),
      history: z.array(z.string()),
      events: z.array(z.string()),
      flavors: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      const ng = (reason: string) => ({
        ok: false,
        reason,
        auto: false,
        target_name: "",
        unrelated_frequency: "sometimes" as const,
        auto_topic_request: "",
        today: todayJstLabel(),
        participants: [] as { name: string; settings_excerpt: string; relation_excerpt: string; profile_items: string[] }[],
        history: [] as string[],
        events: [] as string[],
        flavors: [] as string[],
      });
      if ((await conversationTargetState(db, args.target_kind, args.target_id)) !== "active") {
        await clearTopicState(db, args.target_kind, args.target_id);
        return ng("not_found");
      }
      if (!(await isTopicPending(db, args.target_kind, args.target_id))) return ng("not_pending");
      const auto = (await getMeta(db, topicAutoKey(args.target_kind, args.target_id))) === "1";
      if (await activeRequest(db, args.target_kind, args.target_id)) return ng("reply_in_progress");
      let targetName = "";
      // 関係ない話題の頻度: 対象の会話の設定値を読む。
      let unrelatedFrequency: "none" | "sometimes" | "often" | "always" = "sometimes";
      // リクエスト: 対象の会話の設定値を読む。
      let autoTopicRequest = "";
      const participants: { name: string; settings_excerpt: string; relation_excerpt: string; profile_items: string[] }[] = [];
      const history: string[] = [];
      // フレーバー: その会話に指定された
      // フレーバーを議題の材料へ追加する。1対1は characters.flavors、
      // グループは groups.flavors。未指定なら空配列のまま（従来の材料と同一）。
      let flavors: string[] = [];
      if (args.target_kind === "chat") {
        const c = await findCharacter(db, args.target_id);
        if (!c) return ng("not_found");
        targetName = c.displayName;
        unrelatedFrequency = c.autoTopicUnrelated;
        autoTopicRequest = c.autoTopicRequest;
        flavors = parseFlavors(c.flavors);
        participants.push({
          name: c.displayName,
          settings_excerpt: c.settingsText.slice(0, 1200),
          relation_excerpt: c.relationText.slice(0, 600),
          profile_items: extractProfileItems(c.settingsText, c.relationText),
        });
        const msgs = await db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.characterId, c.id))
          .orderBy(asc(schema.messages.seq));
        for (const m of msgs.slice(-10)) {
          history.push(`${m.speaker === "user" ? "利用者" : c.displayName}: ${m.body.slice(0, 300)}`);
        }
      } else {
        const rows = await db.select().from(schema.groups).where(eq(schema.groups.id, args.target_id));
        const g = rows[0];
        if (!g || g.status !== "active") return ng("not_found");
        targetName = g.name;
        unrelatedFrequency = g.autoTopicUnrelated;
        autoTopicRequest = g.autoTopicRequest;
        flavors = parseFlavors(g.flavors);
        const memberRows = await groupMemberRows(db, g.id);
        for (const m of memberRows) {
          if (m.character) {
            participants.push({
              name: m.character.displayName,
              settings_excerpt: m.character.settingsText.slice(0, 800),
              relation_excerpt: m.character.relationText.slice(0, 400),
              profile_items: extractProfileItems(m.character.settingsText, m.character.relationText),
            });
          }
        }
        if (!participants.length) return ng("no_members");
        const msgs = await db
          .select()
          .from(schema.groupMessages)
          .where(eq(schema.groupMessages.groupId, g.id))
          .orderBy(asc(schema.groupMessages.seq));
        for (const m of msgs.slice(-10)) {
          if (m.kind === "user" || m.kind === "character") {
            history.push(groupMessageLine({ kind: m.kind, speakerName: m.speakerName, body: m.body.slice(0, 300) }));
          }
        }
      }
      // Muse上での出来事: このアプリが把握できる範囲の最近の変化。
      const events: string[] = [];
      const now = Date.now();
      const allChars = await db.select().from(schema.characters).orderBy(asc(schema.characters.id));
      const recentChars = allChars.filter((c) => now - c.createdAt.getTime() < 30 * 24 * 3600 * 1000);
      for (const c of recentChars.slice(-5)) {
        events.push(`最近、新しいキャラクター「${c.displayName}」がこのアプリに増えた`);
      }
      events.push(`このアプリには今、キャラクターが${allChars.length}人いる`);
      const activeGroups = await db.select().from(schema.groups).where(eq(schema.groups.status, "active"));
      if (activeGroups.length) events.push(`グループチャットは${activeGroups.length}件ある`);
      const imp = await getMetaMany(db, ["import_state", "import_finished_at", "import_note"]);
      const impState = imp.get("import_state") ?? "";
      const impFinished = Number(imp.get("import_finished_at") || "0");
      const impNote = imp.get("import_note") ?? "";
      if (impState === "done" && impFinished > 0 && now - impFinished < 14 * 24 * 3600 * 1000 && impNote) {
        events.push(`最近、アバター管理からの一括取り込みが行われた（${impNote.slice(0, 120)}）`);
      }
      // スケジュール経由の上書き: kickTopic が記録した
      // スケジュールIDがある時は、そのスケジュールの頻度・リクエストを
      // 対象側の設定より優先する。
      const schedOverride = await getMetaMany(db, [
        topicScheduleIdKey(args.target_kind, args.target_id),
        topicScheduleUnrelatedKey(args.target_kind, args.target_id),
        topicScheduleRequestKey(args.target_kind, args.target_id),
      ]);
      if ((schedOverride.get(topicScheduleIdKey(args.target_kind, args.target_id)) ?? "") !== "") {
        const su = schedOverride.get(topicScheduleUnrelatedKey(args.target_kind, args.target_id)) ?? "";
        if (su === "none" || su === "sometimes" || su === "often" || su === "always") {
          unrelatedFrequency = su;
        }
        autoTopicRequest = schedOverride.get(topicScheduleRequestKey(args.target_kind, args.target_id)) ?? "";
      }
      return {
        ok: true,
        reason: "",
        auto,
        target_name: targetName,
        unrelated_frequency: unrelatedFrequency,
        auto_topic_request: autoTopicRequest,
        today: todayJstLabel(),
        participants,
        history,
        events,
        flavors,
      };
    },
  }),

  postTopic: defineAction({
    description: "「自動」の仲介用: 考えた議題を会話へ「自動」の議題として投稿し、既存の経路で返信生成を開始します。自動投稿として起動された時は連続自動投稿の回数を1つ増やし、手動の時は0に戻します。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      body: z.string().trim().min(1).max(500),
      source: z.enum(["news", "interest", "muse", "context", "profile", "season", "hypothetical", "contrast"]),
    }),
    response: z.object({ ok: z.literal(true), seq: z.number(), request_id: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; seq: number; request_id: number }> {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      if ((await conversationTargetState(db, args.target_kind, args.target_id)) !== "active") {
        await clearTopicState(db, args.target_kind, args.target_id);
        throw new Error("対象の会話が見つからないため、議題を投稿できません");
      }
      // 準備中が残っていない対象へは投稿しない（キュー画面から議題を
      // 取りやめた後に、処理中だった仲介が遅れて投稿してしまうのを防ぐ）。
      if ((await topicPendingStartedAt(db, args.target_kind, args.target_id)) <= 0) {
        throw new Error("議題を準備中ではないため、投稿できません");
      }
      const auto = (await getMeta(db, topicAutoKey(args.target_kind, args.target_id))) === "1";
      const active = await activeRequest(db, args.target_kind, args.target_id);
      if (active) throw new Error("返信待ち・生成中のため、議題を投稿できません");
      const t = await getTargetOrThrow(db, args.target_kind, args.target_id, "解散したグループには議題を投稿できません");
      let seq = 0;
      if (t.kind === "chat") {
        const c = t.row;
        seq = c.nextSeq;
        const stmts: [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]] = [
          db.insert(schema.messages).values({
            characterId: c.id,
            speaker: "user",
            body: args.body,
            seq,
            isTopic: 1,
            topicSource: args.source,
          }),
          db
            .update(schema.characters)
            .set({ nextSeq: seq + 1, autoTopicCount: auto ? c.autoTopicCount + 1 : 0 })
            .where(eq(schema.characters.id, c.id)),
        ];
        await db.batch(stmts);
      } else {
        const g = t.row;
        seq = g.nextSeq;
        const stmts: [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]] = [
          db.insert(schema.groupMessages).values({
            groupId: g.id,
            kind: "user",
            speakerName: "",
            body: args.body,
            seq,
            isTopic: 1,
            topicSource: args.source,
          }),
          db
            .update(schema.groups)
            // 議題の投稿で新しい掛け合いが始まるため、前回の生成で提示された
            // 返事の選択肢は消す。
            .set({ nextSeq: seq + 1, autoTopicCount: auto ? g.autoTopicCount + 1 : 0, pendingChoices: "[]" })
            .where(eq(schema.groups.id, g.id)),
        ];
        await db.batch(stmts);
      }
      await clearTopicState(db, args.target_kind, args.target_id);
      // 議題生成（Claude）が成功したので、ログイン切れの記録を消す。
      await clearEngineAuthError(db, "claude");
      const requestId = await finishPost(ctx, db, args.target_kind, args.target_id);
      return { ok: true, seq, request_id: requestId };
    },
  }),

  failTopic: defineAction({
    description: "「自動」の仲介用: 議題の投下を断念した時に呼び、「議題を準備中」の表示を消します。reason（諦めた理由の短い語）と detail（経緯）が渡され、準備中だった場合は全体ログへ「議題の生成に失敗」として理由付きで記録します（無言で消さないため）。ただし reason が auth_error（Claudeのログイン切れ）の場合は失敗として確定せず、議題は保留（ログイン待ち）として残り、再ログイン後に自動で再開します（全体ログへは保留として記録します）。reason が rate_limited（Claudeの使用量上限）の場合も失敗として確定せず、議題は制限待ちとして残り、detail のリセット時刻（解釈できなければ1時間後）に自動で再開します（全体ログへは制限待ちとして記録します）。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      reason: z.string().trim().max(100).optional(),
      detail: z.string().trim().max(2000).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      if ((await conversationTargetState(db, args.target_kind, args.target_id)) !== "active") {
        await clearTopicState(db, args.target_kind, args.target_id);
        return { ok: true };
      }
      const wasPending = (await topicPendingStartedAt(db, args.target_kind, args.target_id)) > 0;
      if (wasPending) {
        const reason = args.reason?.trim() || "aborted";
        const detail = args.detail?.trim();
        if (reason === "auth_error") {
          // 議題生成は仲介（Claude）固定のため、Claude のログイン切れとして
          // 赤色表示用に記録する。
          await recordEngineAuthError(db, "claude");
          await holdTopicPending(db, args.target_kind, args.target_id, detail ?? "");
        } else if (reason === "rate_limited") {
          await holdTopicForRateLimit(db, args.target_kind, args.target_id, detail ?? "");
        } else {
          await failTopicPending(
            db,
            args.target_kind,
            args.target_id,
            `議題の生成に失敗しました（理由: ${reason}）。仲介が議題の生成を断念しました。${detail ? `\n詳細: ${detail}` : ""}`,
          );
        }
      } else {
        await clearTopicState(db, args.target_kind, args.target_id);
      }
      invalidateGenerationQueries(ctx, { kind: args.target_kind, id: args.target_id });
      return { ok: true };
    },
  }),

  // ----------------------------------------------------- mediation API

  getWorkItems: defineAction({
    description: "仲介用: pending の返信リクエストと、生成に必要な材料（システムプロンプト・ユーザープロンプト）を組み立てて返します。各 item の engine は全体設定「返信を考えるAI」（claude = 分離Claude Codeで生成し model を --model に渡す / copilot = 分離GitHub Copilot CLIで生成し、システムプロンプトとユーザープロンプトを区切り付きで連結して標準入力へ渡し model を --model に渡す / codex = 分離Codex CLIで生成し、システムプロンプトを model_instructions_file で分離して渡し model を -m に渡す / gemini = Gemini APIアダプタで生成し、システムプロンプトを systemInstruction で分離して渡し model を --model に渡す（auto は既定モデル gemini-3.8-flash） / muse = 仲介エージェント自身が材料に従って返信文を考えて completeRequest へ代入する）で、model は engine が claude の時は Claude のモデル（sonnet / opus / haiku / auto。auto の時は --model を付けず Claude Code 側の既定のモデル選択に任せる）、copilot の時は Copilot のモデル（auto / claude-sonnet-5.5 / gpt-6-luna 等。auto も --model auto と明示してよい）、codex の時は Codex のモデル（auto / gpt-6.1-terra / gpt-6-astra / gpt-6.1-sol。auto の時は -m を付けず Codex 側の既定モデルに任せる）、gemini の時は Gemini のモデル（auto / gemini-4-hydrogen / gemini-3.8-flash 等。auto も --model auto と明示してよい）です。web_search=true の item は、そのチャット／グループでWeb検索がオンになっています。生成するAIが必要に応じてWeb検索できるよう、エンジンごとの検索有効化（Claude Code は WebSearch / WebFetch だけを許可、Codex CLI は web_search=\"live\"、Gemini は --web-search、Muse は仲介自身が検索してよい。GitHub Copilot は検索ツールが無いため検索なしで生成）を仲介手順に従って行ってください。web_search=false の item では検索を有効化せず、Codex CLI では web_search=\"disabled\" を明示し、Gemini では --web-search を付けないでください。auto_title=true のグループ item では、掛け合いの要約タイトルを completeRequest の title へ渡してください。「自分も会話に入る」が有効なグループの手動生成では、プロンプトに参加者としての提示・選択肢（【選択肢】行）の指示が含まれますが、仲介側の特別な処理は不要で、生成した原文をそのまま completeRequest へ渡してください（行の切り分けと選択肢の保存はサーバ側で行います）。全体設定「生成後に推敲する」がONの時は、生成済みの原文を推敲する item（polish=true、同じ request_id）も返ります。推敲用 item の system_prompt / user_prompt は推敲用の材料（元の生成指示・会話材料・推敲対象の原文）で、engine / model は生成時と同じもの、web_search は常に false、auto_title も false です。推敲した最終文は completeRequest へ渡し、推敲自体が失敗した場合は failRequest ではなく failPolishRequest へ理由を渡してください（auth_error / rate_limited はログイン待ち・制限待ちとして保留され、それ以外は原文のまま保存されて生成は完了します）。",
    request: z.object({}),
    response: z.object({
      items: z.array(
        z.object({
          request_id: z.number(),
          target_kind: z.string(),
          target_name: z.string(),
          system_prompt: z.string(),
          user_prompt: z.string(),
          engine: z.string(),
          model: z.string(),
          // 名前おまかせ（グループのみ）: true の時は、生成した掛け合いの
          // 要約タイトルを completeRequest の title へ渡すよう仲介へ伝える。
          auto_title: z.boolean(),
          // Web検索: そのチャット／グループでWeb検索が
          // オンかどうか。仲介はエンジンごとに検索の有効化／無効化を
          // 生成コマンドへ反映する（mediator.ts の手順文参照）。
          web_search: z.boolean(),
          // 生成後の推敲: true の item は
          // 生成済みの原文の推敲であり、system_prompt / user_prompt は
          // 推敲用の材料（元の生成指示・履歴・原文）になる。engine /
          // model は生成時と同じもの。推敲結果は completeRequest へ、
          // 推敲の失敗は failPolishRequest へ書き戻すこと。
          polish: z.boolean(),
        }),
      ),
    }),
    // 推敲を飛ばして原文で確定する場合（polish_skipped）の音声自動生成で
    // 声ファイルの有無を判定するため。
    privileged: [privileged.checkVoiceAvailability],
    async handler(ctx) {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      // 返信を考えるAI: 全 item 共通で、組み立て時点の全体設定を使う。
      const ai = await readReplyAiSettings(db);
      const items = [];
      const seenRequestIds = new Set<number>();
      // 孤児リクエストを取り消した分も含め、材料化できる仕事を探す。
      while (items.length < 10) {
        const pendings = await db
          .select()
          .from(schema.replyRequests)
          .where(eq(schema.replyRequests.status, "pending"))
          .orderBy(asc(schema.replyRequests.id))
          .limit(Math.min(500, 20 + seenRequestIds.size));
        const fresh = pendings.filter((req) => !seenRequestIds.has(req.id));
        if (!fresh.length) break;
        // 生成の優先順位: 通常返信（manual）を先に並べ、
        // 自動生成（auto）は末尾にする。
        const ordered = [...fresh].sort((a, b) => {
          const ao = a.origin === "auto" ? 1 : 0;
          const bo = b.origin === "auto" ? 1 : 0;
          return ao - bo || a.id - b.id;
        });
        for (const req of ordered) {
          if (items.length >= 10) break;
          seenRequestIds.add(req.id);
          if (await settleRequestForUnavailableTarget(ctx, db, req)) continue;
        // 生成後の推敲: 原文を預かった
        // リクエストは、生成材料を組み立て直さず推敲用 item を出す。
        // 推敲自体が失敗・タイムアウトして polish_skipped が立っている
        // 場合は、ここで原文のまま確定させる（保存・通知・音声自動生成
        // は finalizeReplyOutput が行う）。
        if (req.polishDraft != null) {
          if (req.polishSkipped === 1) {
            // 二重確定を防ぐため、pending → processing の原子的遷移で
            // 占有できた場合だけ確定する。
            const claim = await db
              .update(schema.replyRequests)
              .set({ status: "processing", startedAt: new Date() })
              .where(and(eq(schema.replyRequests.id, req.id), eq(schema.replyRequests.status, "pending")))
              .returning({ id: schema.replyRequests.id });
            if (!claim.length) continue;
            await addPolishLog(
              db,
              req,
              `結果: ${req.polishSkipReason || "推敲を行わず、原文のまま保存しました。"}\n\n--- 推敲前の原文 ---\n${req.polishDraft}`,
            );
            await finalizeReplyOutput(ctx, db, req, req.polishDraft, req.polishTitle || undefined);
            continue;
          }
          const snap = await snapshotPromptsForRequest(db, req.id);
          // 推敲は生成時と同じエンジン・モデルで行う（スナップショットに
          // 凍結した生成条件が正。取れない場合は現在の全体設定）。
          const polishAi = snap ? normalizeReplyAi(snap.engine, snap.model) : ai;
          const prompts = buildPolishPrompts({
            targetKind: req.targetKind,
            draft: req.polishDraft,
            originalSystemPrompt: snap?.systemPrompt ?? "",
            originalUserPrompt: snap?.userPrompt ?? "",
          });
          items.push({
            request_id: req.id,
            target_kind: req.targetKind,
            target_name: await requestTargetName(db, req),
            system_prompt: prompts.systemPrompt,
            user_prompt: prompts.userPrompt,
            engine: polishAi.engine,
            model: polishAi.model,
            auto_title: false,
            web_search: false,
            polish: true,
          });
          continue;
        }
        if (req.targetKind === "chat") {
          const c = await findCharacter(db, req.targetId);
          if (!c) continue;
          const doneUpto = await lastDoneUpto(db, "chat", c.id);
          const msgs = await db
            .select()
            .from(schema.messages)
            .where(eq(schema.messages.characterId, c.id))
            .orderBy(asc(schema.messages.seq));
          const target = await chatRequestTargets(db, req, doneUpto);
          if (!target.length) continue;
          const targetIds = new Set(target.map((m) => m.id));
          // 履歴の範囲は対象の「過去の履歴を使う」設定と境界で決まる。
          const historyCandidates = msgs.filter(
            (m) => !targetIds.has(m.id) && !(m.speaker === "user" && m.seq > req.uptoSeq),
          );
          const history = historyRange(c.useHistory === 1, c.historyBoundarySeq, historyCandidates);
          // フレーバー: このチャットで指定されているフレーバー全件を、絶対の
          // ルールとしてキャラクター設定の直後へ含める。フレーバーが無い
          // チャットのプロンプトは従来と同一。
          // Web検索: このチャットでオンの時だけ、検索の
          // ルールを返答のルールへ加え、item の web_search で仲介へ
          // 検索の有効化を伝える。オフのチャットのプロンプトは従来と同一。
          const chatWebSearch = c.webSearchEnabled === 1;
          const { systemPrompt, userPrompt } = buildChatPrompt({
            settingsText: c.settingsText,
            relationText: c.relationText,
            flavors: parseFlavors(c.flavors),
            webSearch: chatWebSearch,
            historyLines: history.map((m) => `${m.speaker === "user" ? "相手" : "あなた"}: ${m.body}`),
            targetBodies: target.map((m) => m.body),
          });
          // プロンプトの全体ログ記録はサーバ側でここで行う。仲介の
          // 転送に依存しないため、手動・自動とも確実に履歴へ残る。
          // 対象名とAI設定は組み立て中のものを持っているため、再読せず渡す。
          await ensureGenerationPromptLog(db, req, systemPrompt, userPrompt, { ai, targetName: `${c.displayName}（1対1）` });
          // 履歴なし生成の記録: completeRequest が保存時に
          // 区切り線の印を付けるために使う。組み立てのたびに同じ値で上書きする。
          await db
            .update(schema.replyRequests)
            .set({ noHistory: c.useHistory === 1 ? 0 : 1 })
            .where(eq(schema.replyRequests.id, req.id));
          // 文脈スナップショット: 組み立てた材料を
          // 凍結保存する。再生成ではこの材料から、設定だけを現在のものへ
          // 差し替えたプロンプトを組み直す（文脈は絶対に変えない）。
          await saveContextSnapshot(db, req, {
            v: 1,
            system_prompt: systemPrompt,
            user_prompt: userPrompt,
            blocks: [{ character_id: c.id, display_name: c.displayName, settings_text: c.settingsText, relation_text: c.relationText }],
            history: history.map((m) => ({ id: m.id, body: m.body })),
            target: target.map((m) => ({ id: m.id, body: m.body })),
            flavors: parseFlavors(c.flavors),
            participant_ids: [c.id],
            ai: { engine: ai.engine, model: ai.model },
            origin: req.origin,
            base_time: req.createdAt.toISOString(),
            // Web検索: その回の生成条件として凍結し、
            // 再生成でも同じON/OFFを引き継ぐ。
            web_search: chatWebSearch,
            group: null,
          });
          items.push({ request_id: req.id, target_kind: "chat", target_name: c.displayName, system_prompt: systemPrompt, user_prompt: userPrompt, engine: ai.engine, model: ai.model, auto_title: false, web_search: chatWebSearch, polish: false });
        } else {
          const grows = await db.select().from(schema.groups).where(eq(schema.groups.id, req.targetId));
          const g = grows[0];
          if (!g || g.status !== "active") continue;
          const memberRows = await groupMemberRows(db, g.id);
          const present = memberRows.filter((m) => m.character);
          if (present.length < 1) continue;
          const doneUpto = await lastDoneUpto(db, "group", g.id);
          const msgs = await db
            .select()
            .from(schema.groupMessages)
            .where(eq(schema.groupMessages.groupId, g.id))
            .orderBy(asc(schema.groupMessages.seq));
          // 対象は通常の話題・指示。ただし、なりきり発言への返信リクエストでは
          // きっかけの「なりきり発言」も対象に含める（groupRequestTargets と同じ規則）。
          // 自動生成（auto）は対象となる利用者発言が無くても「自由開始」の材料を
          // 組み立てる。
          const isAuto = req.origin === "auto";
          const target = await groupRequestTargets(db, req, doneUpto);
          if (!target.length && !isAuto) continue;
          const isRoleplayTurn = target.length > 0 && target[0]!.kind === "character" && !isAuto;
          // 「自分も会話に入る」: 効くのは手動送信の返信生成
          // だけ。なりきり中は無効（なりきりが優先）。スケジュールや「自動」
          // の自動生成（origin=auto、および「自動」の議題投稿が対象の回）では、
          // 選択肢は生成しない。
          const selfJoinActive =
            !isAuto &&
            !isRoleplayTurn &&
            g.selfJoin === 1 &&
            g.roleplayCharacterId == null &&
            target.length > 0 &&
            target.every((m) => m.isTopic !== 1);
          const selfName = g.selfName.trim();
          // 参加者としての表示名は名前が空の時は「あなた」で示す
          // （組み立て側 chat-prompts が selfName から決める）。
          // あなたの設定: 自参加の利用者自身の短い設定。
          // 設定がある時だけ、参加者の情報として名前と一緒に提示する。
          const selfProfile = g.selfProfile.trim();
          // 「なりきりキャラの台詞」の設定: どちらの場合もAIは返信する。
          // roleplayContinue=1 は「AIも演じる」: AIがなりきりキャラの台詞も書いて続ける。
          // roleplayContinue=0 は「自分だけが演じる」: AIは他のキャラだけで返信し、
          // なりきりキャラの台詞は書かない（そのキャラが話すのは利用者が打った時だけ）。
          const aiAlsoActs = g.roleplayContinue === 1;
          const rpChar =
            isRoleplayTurn && g.roleplayCharacterId != null
              ? present.find((m) => m.characterId === g.roleplayCharacterId)?.character ?? null
              : null;
          // 「自分だけが演じる」では、AIが書けるキャラがいなければ生成できない。
          // 「AIも演じる」では、なりきりキャラだけのグループでもAIが続きを書ける。
          if (rpChar && !aiAlsoActs && !present.some((m) => m.characterId !== rpChar.id)) continue;
          const targetIds = new Set(target.map((m) => m.id));
          // 履歴の範囲はグループの「過去の履歴を使う」設定と境界で決まる。
          // 自動生成（auto）でも同じ規則で、材料は対象
          // グループ自身の発言だけ（新規チャット型は発言が無いため常に
          // まっさらな状態から始まる）。
          const historyCandidates = msgs.filter(
            (m) => !targetIds.has(m.id) && !(m.kind === "user" && m.seq > req.uptoSeq),
          );
          const history = historyRange(g.useHistory === 1, g.historyBoundarySeq, historyCandidates);
          // 提示順のシャッフル: 設定ブロックと表示名一覧（spokenNames）を
          // 並べる順序が登録順で固定されると、先頭のキャラが会話の最初に
          // 出やすい偏りが生じるため、生成リクエストごとにコピーを
          // シャッフルしてから並べる。保存順・履歴・画面表示には影響しない。
          const presentShuffled = [...present];
          for (let i = presentShuffled.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            const tmp = presentShuffled[i]!;
            presentShuffled[i] = presentShuffled[j]!;
            presentShuffled[j] = tmp;
          }
          // モブ: グループ設定で許可されている時だけ、生成材料に
          // モブのルールを加える。許可されていないグループのプロンプトは
          // 従来と同一にする。ゲスト機能は削除済みで、参加者以外の
          // 名前のあるキャラクターは登場させない。
          const allowMobs = g.allowMobs === 1;
          const allowNarration = g.allowNarration === 1;
          // Web検索: グループでオンの時だけ、検索のルールを末尾セクションへ
          // 加え、item の web_search で仲介へ検索の有効化を伝える。
          const groupWebSearch = g.webSearchEnabled === 1;
          const overrideByMemberId = new Map(memberRows.map((m) => [m.characterId, m.friendlinessOverride]));
          const friendlinessEntries = present.map((m) => ({
            displayName: m.character!.displayName,
            effective: effectiveFriendliness(overrideByMemberId.get(m.characterId) ?? null, g.friendlinessLevel),
          }));
          const toneOverrideByMemberId = new Map(memberRows.map((m) => [m.characterId, m.toneOverride]));
          const toneEntries = present.map((m) => ({
            displayName: m.character!.displayName,
            effective: effectiveTone(toneOverrideByMemberId.get(m.characterId) ?? null, g.toneLevel),
          }));
          const { systemPrompt, userPrompt } = buildGroupPrompt({
            members: presentShuffled.map((m) => ({ displayName: m.character!.displayName, settingsText: m.character!.settingsText })),
            roleplayName: rpChar ? rpChar.displayName : null,
            aiAlsoActs,
            selfJoinActive,
            selfName,
            selfProfile,
            isAuto,
            allowMobs,
            allowNarration,
            webSearch: groupWebSearch,
            flavors: parseFlavors(g.flavors),
            friendlinessLevel: g.friendlinessLevel,
            friendlinessEntries,
            toneLevel: g.toneLevel,
            toneEntries,
            history: history.map((m) => ({ line: groupMessageLine(m), userBody: m.kind === "user" ? m.body : null })),
            target: target.map((m) => ({ speakerName: m.speakerName, body: m.body })),
          });
          // プロンプトの全体ログ記録はサーバ側でここで行う（チャット側と同じ）。
          await ensureGenerationPromptLog(db, req, systemPrompt, userPrompt, { ai, targetName: `グループ「${g.name}」` });
          // 履歴なし生成の記録: チャット側と同じ。
          await db
            .update(schema.replyRequests)
            .set({ noHistory: g.useHistory === 1 ? 0 : 1 })
            .where(eq(schema.replyRequests.id, req.id));
          // 文脈スナップショット。
          // 設定ブロックはプロンプトへ提示した順（シャッフル後）のまま保持し、
          // グループの分割条件（モブ／ナレーション・自参加の選択肢
          // 切り分け）は生成時点の条件としてあわせて凍結する。
          await saveContextSnapshot(db, req, {
            v: 1,
            system_prompt: systemPrompt,
            user_prompt: userPrompt,
            blocks: presentShuffled.map((m) => ({
              character_id: m.characterId,
              display_name: m.character!.displayName,
              settings_text: m.character!.settingsText,
              relation_text: "",
            })),
            history: history.map((m) => ({ id: m.id, body: m.body })),
            target: target.map((m) => ({ id: m.id, body: m.body })),
            flavors: parseFlavors(g.flavors),
            participant_ids: present.map((m) => m.characterId),
            ai: { engine: ai.engine, model: ai.model },
            origin: req.origin,
            base_time: req.createdAt.toISOString(),
            // Web検索: 1対1と同じく、その回の生成条件
            // として凍結し、再生成でも同じON/OFFを引き継ぐ。
            web_search: groupWebSearch,
            group: {
              // ゲスト機能は削除済み。旧スナップショット互換のため false で残す。
              allow_guests: false,
              allow_mobs: allowMobs,
              allow_narration: allowNarration,
              self_join_save: req.origin === "manual" && g.selfJoin === 1 && g.roleplayCharacterId == null,
              self_name: g.selfName.trim() || "あなた",
              roleplay_character_id: g.roleplayCharacterId,
              // 友好度: その回の生成に使った全体レベルと
              // メンバーごとの実効レベルを凍結する（記録用。再生成は凍結した
              // システムプロンプト全文をそのまま使うため、再計算はしない）。
              friendliness_level: g.friendlinessLevel,
              friendliness_effective: friendlinessEntries.map((e) => ({ display_name: e.displayName, effective: e.effective })),
              // トーン: 友好度と同様、その回の生成に使った
              // 全体レベルとメンバーごとの実効レベルを凍結する（記録用）。
              tone_level: g.toneLevel,
              tone_effective: toneEntries.map((e) => ({ display_name: e.displayName, effective: e.effective })),
            },
          });
          items.push({ request_id: req.id, target_kind: "group", target_name: g.name, system_prompt: systemPrompt, user_prompt: userPrompt, engine: ai.engine, model: ai.model, auto_title: g.autoTitle === 1, web_search: groupWebSearch, polish: false });
        }
        }
      }
      return { items };
    },
  }),

  beginRequest: defineAction({
    description: "仲介用: リクエストを pending から processing へ遷移させます（状態を条件にした原子的遷移。二重生成の防止）。プロンプトの全体ログへの記録は getWorkItems の時点でサーバ側が行います（v2.1）。互換のため system_prompt / user_prompt が渡され、まだ生成ログが無い場合だけ、予備としてここでも記録します（生レスポンスは completeRequest で同じログへ追記されます）。この予備経路は削除候補です: 現行の仲介指示（MEDIATOR_MESSAGE）はプロンプトを渡さず beginRequest({request_id}) のみで呼び、手動呼び出しでもプロンプト付きで呼ばれた形跡は無いことを確認済みのため、次回の整理で削除してよい（即削除はしない方針で残置）。",
    request: z.object({
      request_id: z.number().int().positive(),
      system_prompt: z.string().max(200_000).optional(),
      user_prompt: z.string().max(200_000).optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      const requestRows = await db
        .select()
        .from(schema.replyRequests)
        .where(eq(schema.replyRequests.id, args.request_id));
      const request = requestRows[0];
      if (!request || request.status !== "pending") return { ok: false };
      if (await settleRequestForUnavailableTarget(ctx, db, request)) return { ok: false };
      const res = await db
        .update(schema.replyRequests)
        .set({ status: "processing", startedAt: new Date() })
        .where(and(eq(schema.replyRequests.id, args.request_id), eq(schema.replyRequests.status, "pending")))
        .returning({ id: schema.replyRequests.id });
      if (res.length && args.system_prompt !== undefined && args.user_prompt !== undefined) {
        // 削除候補の予備経路（互換整理フェーズ1で利用実態を確認済み）: 現行の
        // 仲介はプロンプトを渡さないため通常は通らない。プロンプトの記録は
        // getWorkItems の ensureGenerationPromptLog が正。
        // 全体ログ: プロンプトは processing への遷移時に
        // リクエスト単位で1回だけ記録する。
        const rows = await db.select().from(schema.replyRequests).where(eq(schema.replyRequests.id, args.request_id));
        const req = rows[0];
        if (req && !(await findGenerationLog(db, req.id))) {
          const name = await requestTargetName(db, req);
          await addAppLog(
            db,
            "generation",
            `生成: ${name}${req.origin === "auto" ? "（自動生成）" : ""}`,
            `--- システムプロンプト ---\n${args.system_prompt}\n\n--- ユーザープロンプト ---\n${args.user_prompt}`,
            "request",
            req.id,
          );
        }
      }
      return { ok: res.length > 0 };
    },
  }),

  completeRequest: defineAction({
    description: "仲介用: 生成結果の原文を書き戻します。processing のリクエストにだけ受理され、1対1はそのまま保存、グループは表示名で分割して保存します。title は「名前おまかせ」が有効なグループ専用で、掛け合いの要約タイトルを渡すとグループ名として代入されます（おまかせでないグループや1対1では無視されます）。「自分も会話に入る」が有効なグループの手動生成では、出力の「【選択肢】」行は発言にせず次の返事の候補として保持されます。出力に利用者本人の台詞行（参加名、または「（キャラ名）の参加名」の話者行、話者名の無い鉤括弧だけの行、地の文に紛れた発話らしい裸行）が混ざった場合は、その行以降を破棄して会話をそのまま終了させ、選択肢も保持しません（閉じていない鉤括弧で始まる末尾の候補もどきの行も同様に破棄します）。仲介側の特別な処理は不要で、生成した原文をそのまま渡してください。連続発言: 1対1では空行で区切られた段落ごとに別の発言として保存し、グループでは同じキャラクターの行が連続しても行ごとに別の発言として保存します。大声: キャラのセリフ先頭の「【大声】」マーカーは取り除かれ、大声フラグとして保存されます（仲介側の特別な処理は不要で、生成した原文をそのまま渡してください）。保存直後に、そのチャットの音声モードが自動（全体の「デフォルトで音声を自動生成する」がONで全体に従う場合を含む）の時は、その返信バッチの音声読み上げ仕事も自動で作られます（チャットを開いた時ではなく返信が生成されたタイミングで生成するため、既にある返信は自動生成されません。仲介側の特別な処理は不要で、自動分の音声仕事は通常通り getVoiceWorkItems の priority=auto で処理してください）。全体設定「生成後に推敲する」がONの時は、生成結果はまず原文として預かられ、応答の polish_pending=true で返ります（この時点では保存・通知・音声自動生成はまだ行われません）。その後 getWorkItems が同じ request_id の推敲用 item（polish=true）を出すため、同じ生成エンジンで推敲し、補正した最終文を改めて completeRequest へ渡してください（推敲完了まで生成完了とはみなしません）。推敲用 item の書き戻しでは title は渡さなくて構いません（生成時に渡した title はサーバが保持しています）。推敲結果が空・拒否応答の場合は原文のまま保存されます。polish_pending=false の時は従来通りその場で保存が完了しています。",
    request: z.object({
      request_id: z.number().int().positive(),
      output: z.string().max(100_000),
      title: z.string().trim().max(200).optional(),
    }),
    response: z.object({ accepted: z.boolean(), saved_messages: z.number(), polish_pending: z.boolean() }),
    // 返信保存直後の音声自動生成で声ファイルの有無を
    // 判定するため。
    privileged: [privileged.checkVoiceAvailability],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.replyRequests).where(eq(schema.replyRequests.id, args.request_id));
      const req = rows[0];
      if (!req || req.status !== "processing") return { accepted: false, saved_messages: 0, polish_pending: false };
      if (await settleRequestForUnavailableTarget(ctx, db, req)) {
        return { accepted: false, saved_messages: 0, polish_pending: false };
      }
      const output = args.output.trim();
      // 生成後の推敲: polish_draft がある
      // リクエストへの書き戻しは推敲結果であり、その最終文で保存を
      // 確定する。推敲結果が空・拒否応答の場合は原文のまま保存する
      // （推敲の失敗で生成全体を失敗させない）。
      if (req.polishDraft != null) {
        const finalOutput = output && !looksLikeRefusal(output) ? output : req.polishDraft;
        // 推敲の履歴を全体ログへ独立した1件として残す（推敲が実行されたか・何が変わったかが全体ログから
        // 分からなかった）。結果の区分（変更あり／変更なし／空・拒否で
        // 原文のまま）と推敲結果の全文を記録する。推敲前の原文は生成
        // ログの「推敲前の原文」節にあるため、ここには繰り返さない
        // （空・拒否の場合は返ってきた内容そのものを残す）。
        const snap = await snapshotPromptsForRequest(db, req.id);
        const polishOutcome = !output
          ? "推敲結果が空のため、原文のまま保存しました。"
          : looksLikeRefusal(output)
            ? "推敲結果が拒否応答と判定されたため、原文のまま保存しました。"
            : output === req.polishDraft
              ? "推敲済み（原文から変更なし）。"
              : "推敲済み（原文から変更あり）。";
        await addPolishLog(
          db,
          req,
          `結果: ${polishOutcome}\n\n--- 推敲結果 ---\n${output || "（空）"}`,
          snap ? normalizeReplyAi(snap.engine, snap.model) : undefined,
        );
        const result = await finalizeReplyOutput(
          ctx,
          db,
          req,
          finalOutput,
          args.title ?? (req.polishTitle || undefined),
        );
        return { ...result, polish_pending: false };
      }
      if (!output) {
        const result = await finalizeReplyOutput(ctx, db, req, output, args.title);
        return { ...result, polish_pending: false };
      }
      // 推敲ONの時は生成結果を原文として預かり、pending へ戻して
      // 推敲用 item を出させる。保存・通知・音声自動生成は推敲後の
      // 確定（finalizeReplyOutput）まで行わない。拒否応答は推敲しても
      // 直らないため、従来通り失敗として確定する。
      if (!looksLikeRefusal(output) && (await isPolishAfterGenerationEnabled(db))) {
        await clearGlobalEngineAuthError(db);
        const res = await db
          .update(schema.replyRequests)
          .set({
            status: "pending",
            startedAt: null,
            kickCount: 0,
            lastKickAt: new Date(),
            polishDraft: output,
            polishTitle: args.title ?? "",
            polishSkipped: 0,
            polishSkipReason: "",
          })
          .where(and(eq(schema.replyRequests.id, req.id), eq(schema.replyRequests.status, "processing")))
          .returning({ id: schema.replyRequests.id });
        if (!res.length) return { accepted: false, saved_messages: 0, polish_pending: false };
        await appendGenerationLog(db, req, "推敲前の原文", output);
        invalidateGenerationQueries(ctx, { kind: req.targetKind, id: req.targetId });
        // 推敲 item は pending として出るが、ここで仲介を蹴り直さないと
        // 処理は今の仲介が音声・レビューの手順を回って手順4の再取得へ
        // 戻るまで始まらず、その間に仲介が止まると返信が推敲待ちのまま
        // 数分止まる。推敲専用の dedupeKey で即起動し、先に着手できた
        // 仲介だけが beginRequest の原子的遷移で占有する（もう一方は
        // ok=false で飛ばすため二重推敲・二重保存にはならない）。
        await kickMediator(ctx, db, req.id, { force: true, dedupeKey: `chara-mediator-polish-${req.id}` });
        return { accepted: true, saved_messages: 0, polish_pending: true };
      }
      const result = await finalizeReplyOutput(ctx, db, req, output, args.title);
      return { ...result, polish_pending: false };
    },
  }),

  failRequest: defineAction({
    description: "仲介用: 生成の失敗を記録します（理由: timeout / generation_error / rate_limited など）。detail には生成コマンドの終了コードとエラー出力の末尾を原文で渡してください（失敗原因の追跡用にそのまま保存されます）。engine にはその item の engine を渡してください（通知・ログにエンジン名を出すため）。pending・processing のリクエストにだけ受理され、失敗の確定と同時に対象だった利用者発言をログから削除して戻し下書きを作成します。ただし理由が auth_error（生成AIのログイン切れ）の場合は失敗として確定せず、リクエストは保留（ログイン待ち）としてキューに残り、対象の利用者発言も下書きに戻らず生成待ちのままになります。再ログイン後は自動で再開します。理由が rate_limited（生成AIの使用量上限。Copilot のAIクレジット枯渇・Codex の使用量上限を含む）の場合も失敗として確定せず、リクエストは制限待ちとしてキューに残り、detail に含まれるリセット時刻（解釈できなければ1時間後、クレジット枯渇らしい場合は24時間後）に自動で再開します。推敲用 item（polish=true）の失敗は failPolishRequest へ渡してください（誤ってこちらへ渡しても、推敲中リクエストについては同じ扱いになります）。",
    request: z.object({
      request_id: z.number().int().positive(),
      reason: z.string().trim().min(1).max(100),
      detail: z.string().max(2000).optional(),
      engine: z.enum(REPLY_ENGINES).optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    // 推敲中リクエストの失敗を原文確定へ倒す場合の音声自動生成で
    // 声ファイルの有無を判定するため。
    privileged: [privileged.checkVoiceAvailability],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.replyRequests).where(eq(schema.replyRequests.id, args.request_id));
      const req = rows[0];
      if (!req || (req.status !== "pending" && req.status !== "processing")) return { ok: false };
      if (await settleRequestForUnavailableTarget(ctx, db, req)) return { ok: false };
      // 推敲中（原文を預かっている）リクエストへの失敗報告は、推敲自体の
      // 失敗として精算する（failPolishRequest と同じ扱い。生成全体は
      // 失敗させない）。
      if (req.polishDraft != null) {
        const ok = await settlePolishFailure(ctx, db, req, args.reason, (args.detail ?? "").trim(), args.engine);
        return { ok };
      }
      const ok =
        args.reason === "auth_error"
          ? await holdRequestForAuth(db, req, (args.detail ?? "").trim(), args.engine)
          : args.reason === "rate_limited"
            ? await holdRequestForRateLimit(db, req, (args.detail ?? "").trim(), args.engine)
            : await failRequestRow(db, req, args.reason, (args.detail ?? "").trim(), {
                fromStatuses: ["pending", "processing"],
                logText: `理由: ${args.reason}`,
                closeOut: true,
              });
      if (ok) {
        // ログイン切れ（トークン切れ）は全体設定にかかわらず Claude へ通知する。
        if (args.reason === "auth_error") {
          const name = await requestTargetName(db, req);
          await notifyAuthFailure(db, `${name}への返信`, args.engine);
        }
      }
      invalidateGenerationQueries(ctx, { kind: req.targetKind, id: req.targetId });
      return { ok };
    },
  }),

  failPolishRequest: defineAction({
    description: "仲介用: 推敲用 item（getWorkItems の polish=true）の失敗を記録します。reason / detail / engine の渡し方は failRequest と同じです。理由が auth_error の場合はログイン待ち、rate_limited の場合は制限待ちとして保留され、原文は預かったまま再開時に推敲用 item が再び出ます。それ以外の理由では推敲だけを諦め、原文のまま保存して生成を完了させます（生成全体は失敗しません。通知・音声自動生成はその原文に対して行われます）。推敲中（原文を預かっている）でないリクエストには受理されません。",
    request: z.object({
      request_id: z.number().int().positive(),
      reason: z.string().trim().min(1).max(100),
      detail: z.string().max(2000).optional(),
      engine: z.enum(REPLY_ENGINES).optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    // 原文確定時の音声自動生成で声ファイルの有無を判定するため。
    privileged: [privileged.checkVoiceAvailability],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.replyRequests).where(eq(schema.replyRequests.id, args.request_id));
      const req = rows[0];
      if (!req || req.polishDraft == null || (req.status !== "pending" && req.status !== "processing")) {
        return { ok: false };
      }
      if (await settleRequestForUnavailableTarget(ctx, db, req)) return { ok: false };
      const ok = await settlePolishFailure(ctx, db, req, args.reason, (args.detail ?? "").trim(), args.engine);
      return { ok };
    },
  }),

  // ----------------------------------------------------- review mediation

  getReviewWorkItems: defineAction({
    description: "仲介用: pending のレビューと、見直しに必要な材料（現在の設定JSON・過去レビューの要約・対象発言と前後の会話・今回の指摘）を組み立てて返します。処理は1件ずつ直列に行います。自動レビュー（review_kind=auto）は廃止済みで新規登録はされませんが、過去の記録が pending で残っている場合に限り従来通り同じ流れで返します（優先度は手動レビューの後ろ。材料はその回に送られた利用者のメッセージと固定方針で、会話履歴はなりきり時一切無し・それ以外は文脈参考として直近1件だけ。なりきり時の自動レビューは、なりきり文をそのキャラの正しい文章として文体・性格・パラメータを徹底的に見直す、なりきり専用の強い固定方針を使います。組み立てたプロンプト全文はそのレビューの生記録（prompt_text）としてサーバ側で保存します）。「指示書に沿って整理」（review_kind=tidy）は手動レビューと同じ優先度で返し、材料は現在の設定JSONと過去レビューの要約で、指示書に沿った全欄の整理を求めます（プロンプト全文は生記録として保存します）。差分があった見直しは種別によらず自動適用されず承認待ちになります。同じキャラに承認待ちのレビューがある間は、その決定まで次の見直しを返しません（承認後に最新設定で見直すため）。再レビュー（review_kind=rereview）は手動レビューと同じ優先度で返し、材料は親レビューのレスポンス・改訂の意図・変更内容・対象の発言だけに限り、その他のチャット履歴は含めません（プロンプト全文は自動レビューと同様に生記録として保存します）。キャラごとに直列化するため、同じキャラのレビューは1回の取得で最古の1件だけを返します（見直しのたびに最新の設定を読み直します）。各 item の engine / model は全体設定「返信を考えるAI」で、返信生成と共通です（claude = 分離Claude Codeで見直しし model を --model に渡す / copilot = 分離GitHub Copilot CLIで見直しし、システムプロンプトとユーザープロンプトを区切り付きで連結して標準入力へ渡し model を --model に渡す / codex = 分離Codex CLIで見直しし、システムプロンプトを model_instructions_file で分離して渡し model を -m に渡す / gemini = Gemini APIアダプタで見直しし、システムプロンプトを systemInstruction で分離して渡し model を --model に渡す / muse = 仲介エージェント自身が材料に従って見直し結果を考えて completeReview へ代入する。model は engine ごとのモデルで、claude の auto の時は --model を付けず Claude Code 側の既定のモデル選択に任せ、copilot の auto は --model auto と明示してよく、codex の auto の時は -m を付けず Codex 側の既定モデルに任せ、gemini の auto も --model auto と明示してよい）。見直しの方針にはキャラ設定の指示書（欄の役割と書かない情報。settings-guide.ts が正本）が含まれます。json_fix=true の item は、前回の見直し結果がJSON形式違反だったため自動で入った修正指示です。見直しのやり直しはせず、プロンプトの材料（違反した出力）の形式だけを直した結果を completeReview へ渡してください。",
    request: z.object({}),
    response: z.object({
      items: z.array(
        z.object({
          review_id: z.number(),
          character_id: z.number(),
          character_name: z.string(),
          system_prompt: z.string(),
          user_prompt: z.string(),
          engine: z.string(),
          model: z.string(),
          // JSON形式の自動修正: true の item は見直しの
          // やり直しではなく、前回出力の形式だけを直す修正指示。
          json_fix: z.boolean(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      await sweepReviewTimeouts(db);
      // レビューも「返信を考えるAI」に従う: 返信と
      // 同じ設定値を item ごとに付けて返し、仲介は engine に従って見直しする。
      const ai = await readReplyAiSettings(db);
      const pendingsRaw = await db
        .select()
        .from(schema.reviews)
        .where(eq(schema.reviews.status, "pending"))
        .orderBy(asc(schema.reviews.id))
        .limit(20);
      const pendingsAll: typeof pendingsRaw = [];
      for (const rev of pendingsRaw) {
        if (await reviewSourceIsCurrent(ctx, db, rev)) pendingsAll.push(rev);
      }
      // 優先度と直列化: 手動レビューを先に、自動レビューを後ろに並べる。
      // あわせてキャラごとに直列化する: 同じキャラのレビューは1回の取得で
      // 最古の1件だけを返し、見直しのたびに最新の設定を読み直せるように
      // する（processing 中・承認待ちのレビューがあるキャラは、その完了・決定まで待たせる）。
      // 承認待ち（awaiting_approval）のキャラも待たせる:
      // 承認前に次の見直しを現在の（未適用の）設定前提で作ると、承認後に
      // 前提が崩れて適用できなくなるため、承認・却下の決定後に最新設定で
      // 見直させる。待たされている pending は見張り（sweepStalePending）の
      // 対象外にして、決定まで失敗確定させない。
      const processingRows = await db
        .select({ characterId: schema.reviews.characterId })
        .from(schema.reviews)
        .where(inArray(schema.reviews.status, ["processing", "awaiting_approval"]));
      const busyChars = new Set(processingRows.map((r) => r.characterId));
      const orderedPendings = [...pendingsAll].sort((a, b) => {
        const ao = a.reviewKind === "auto" ? 1 : 0;
        const bo = b.reviewKind === "auto" ? 1 : 0;
        return ao - bo || a.id - b.id;
      });
      const pendings: typeof pendingsAll = [];
      const seenChars = new Set<number>();
      for (const rev of orderedPendings) {
        if (pendings.length >= 5) break;
        if (busyChars.has(rev.characterId) || seenChars.has(rev.characterId)) continue;
        seenChars.add(rev.characterId);
        pendings.push(rev);
      }
      const items = [];
      for (const rev of pendings) {
        const c = await findCharacter(db, rev.characterId);
        if (!c) continue;
        if (!c.sourceJson.trim()) {
          await failReviewRow(
            db,
            rev,
            "no_source_json",
            "キャラクターに取り込み元の設定JSONが保持されていないため、見直しできませんでした。",
            { fromStatuses: ["pending"] },
          );
          continue;
        }
        // JSON形式の自動修正: 前回の見直し結果が形式違反で
        // 修正状態が保持されているレビューは、見直しの材料を組み立て直さず、
        // 違反した出力の形式だけを直す修正指示として渡す。修正指示の
        // プロンプトも全体ログへ記録する（取得のたびに重複しないよう、
        // 同じ内容のログが既にある場合は記録しない）。
        const fixState = parseJsonFixState(rev.jsonFixJson);
        if (fixState) {
          const fixPrompt = buildJsonFixPrompt({ spec: reviewJsonSpec(c), output: fixState.output, error: fixState.error });
          // 小説側の修正指示ログと同じ節立て（印の節＋システム／ユーザー
          // プロンプト）で記録し、全体ログでリクエストとして分けられる
          // 形にする。
          const fixLogBody = `指摘: ${rev.feedback}\n結果: 前回の見直し結果がJSON形式違反だったため、形式だけを直す修正指示を自動で実行します。\n--- JSON形式の修正指示 ---\n--- システムプロンプト ---\n${fixPrompt.system}\n\n--- ユーザープロンプト ---\n${fixPrompt.user}`;
          const existingLogs = await db
            .select({ body: schema.appLogs.body })
            .from(schema.appLogs)
            .where(and(eq(schema.appLogs.kind, "review"), eq(schema.appLogs.relatedType, "review"), eq(schema.appLogs.relatedId, rev.id)));
          if (!existingLogs.some((l) => l.body === fixLogBody)) {
            await addAppLog(db, "review", `レビュー結果: ${c.displayName}（JSON形式の修正指示）`, fixLogBody, "review", rev.id);
          }
          // 自動レビュー・再レビューの生記録（送った内容）にも修正指示を残す。
          if ((rev.reviewKind === "auto" || rev.reviewKind === "rereview" || rev.reviewKind === "tidy") && !rev.promptText.includes("--- JSON形式の修正指示 ---")) {
            const promptText = `${rev.promptText}${rev.promptText ? "\n\n" : ""}--- JSON形式の修正指示 ---\n--- システムプロンプト ---\n${fixPrompt.system}\n\n--- ユーザープロンプト ---\n${fixPrompt.user}`;
            await db
              .update(schema.reviews)
              .set({ promptText })
              .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "pending")));
          }
          items.push({
            review_id: rev.id,
            character_id: c.id,
            character_name: c.displayName,
            system_prompt: fixPrompt.system,
            user_prompt: fixPrompt.user,
            engine: ai.engine,
            model: ai.model,
            json_fix: true,
          });
          continue;
        }
        // 過去のレビュー（指摘と結果の要約）。新しい順に最大10件。
        const past = await db
          .select()
          .from(schema.reviews)
          .where(
            and(
              eq(schema.reviews.characterId, c.id),
              inArray(schema.reviews.status, ["done", "no_change", "failed", "rejected"]),
            ),
          )
          .orderBy(asc(schema.reviews.id));
        const pastMine = past.filter((p) => p.id !== rev.id).slice(-10).reverse();
        const revRows = await db
          .select()
          .from(schema.settingRevisions)
          .where(eq(schema.settingRevisions.characterId, c.id));
        const revByReview = new Map(revRows.map((r) => [r.reviewId, r]));
        const pastLines: string[] = [];
        for (const p of pastMine) {
          const lines = [`- 指摘: ${p.feedback}`];
          const pr = revByReview.get(p.id);
          if (p.status === "done" && pr) {
            const brief = briefDiff(parseRevisionDiff(pr));
            lines.push(`  結果: 適用済み（${brief || "差分あり"}）${pr.revertedAt ? " ※その後取り消された" : ""}`);
          } else if (p.status === "no_change") {
            lines.push("  結果: 変更なし");
          } else if (p.status === "rejected") {
            // 却下された変更は、同じ変更を繰り返さないよう材料に残す。
            lines.push("  結果: 却下された（利用者が適用しなかった。同じ変更を繰り返さないこと）");
          } else {
            lines.push(`  結果: 見直し失敗（${p.failReason || "generation_error"}）`);
          }
          if (p.intent.trim()) lines.push(`  改訂の意図: ${p.intent.trim().slice(0, 200)}`);
          pastLines.push(lines.join("\n"));
        }
        // 自動レビュー: 材料は今回送られた利用者のメッセージ（batch_text）
        // を中心にし、方針は自動レビュー専用の固定文面を使う（手動レビューの
        // 方針である再現精度・冗長整理は混ぜない）。会話履歴は、なりきり時
        // は一切含めず、なりきりで無い時だけ文脈参考として直近1件を含む
        // （下の historyLine 算出を参照）。あわせて、
        // 直近の手動変更・取り消しの履歴を材料として渡し、それらを再反映
        // しないよう方針にも明記する。
        if (rev.reviewKind === "auto") {
          // なりきり時の自動レビューは、登録時の固定説明で判別する。材料は
          // なりきり文、方針はなりきり専用のものに置き換える。
          const isRoleplayAuto = rev.feedback === AUTO_REVIEW_ROLEPLAY_FEEDBACK;
          const manualLines: string[] = [];
          const revertedRevs = revRows
            .filter((r) => r.revertedAt)
            .sort((a, b) => b.id - a.id)
            .slice(0, 5);
          for (const rr of revertedRevs) {
            const brief = briefDiff(parseRevisionDiff(rr));
            manualLines.push(
              `- 取り消された改訂（${rr.revertedAt!.toISOString().slice(0, 10)}）: ${brief || "差分あり"}（この内容は再反映しないこと）`,
            );
          }
          const editLogs = await db
            .select()
            .from(schema.appLogs)
            .where(
              and(
                eq(schema.appLogs.kind, "settings"),
                eq(schema.appLogs.relatedType, "character"),
                eq(schema.appLogs.relatedId, c.id),
              ),
            )
            .orderBy(desc(schema.appLogs.id))
            .limit(5);
          for (const l of editLogs) {
            manualLines.push(`- 手動の変更（${l.createdAt.toISOString().slice(0, 10)}）: ${l.body}`);
          }
          // 会話履歴の材料: なりきり時は過去の
          // チャット履歴を一切送らない。なりきりで無い時は、文脈の参考
          // として直近1件だけを含める。対象は、この回の材料（batch）の
          // 先頭発言より前にある発言のうち最新の1件（直前のキャラ返信を
          // 含む）。batch の範囲は登録時と同じ規則（紐付くリクエストより
          // 前に完了したリクエストの upto_seq より後、紐付くリクエストの
          // upto_seq まで）で求める。反映の根拠にはしない（方針にも明記）。
          let historyLine: string | null = null;
          if (!isRoleplayAuto && rev.requestId != null) {
            const linkedRows = await db
              .select()
              .from(schema.replyRequests)
              .where(eq(schema.replyRequests.id, rev.requestId));
            const linkedReq = linkedRows[0];
            if (linkedReq) {
              const boundary = await lastDoneUpto(db, linkedReq.targetKind, linkedReq.targetId, {
                beforeRequestId: linkedReq.id,
              });
              if (rev.targetKind === "chat") {
                // batch の先頭は「その回の利用者発言」の最小 seq。前回の
                // 返信は利用者発言より後ろの seq を持つため、範囲内の全発言
                // から探すと返信が batch 側へ紛れる。発言者で絞ること。
                const firstRows = await db
                  .select({ seq: schema.messages.seq })
                  .from(schema.messages)
                  .where(
                    and(
                      eq(schema.messages.characterId, rev.targetId),
                      eq(schema.messages.speaker, "user"),
                      gt(schema.messages.seq, boundary),
                      lte(schema.messages.seq, linkedReq.uptoSeq),
                    ),
                  )
                  .orderBy(asc(schema.messages.seq))
                  .limit(1);
                const firstSeq = firstRows[0]?.seq;
                if (firstSeq != null && firstSeq > 1) {
                  const hrows = await db
                    .select()
                    .from(schema.messages)
                    .where(and(eq(schema.messages.characterId, rev.targetId), lt(schema.messages.seq, firstSeq)))
                    .orderBy(desc(schema.messages.seq))
                    .limit(1);
                  const h = hrows[0];
                  if (h) historyLine = h.speaker === "user" ? `利用者: ${h.body}` : `${c.displayName}: ${h.body}`;
                }
              } else {
                // batch の先頭は「その回の投稿」（話題提供、または利用者
                // 本人が書いた発言）の最小 seq。1対1側と同じ理由で絞る。
                const firstRows = await db
                  .select({ seq: schema.groupMessages.seq })
                  .from(schema.groupMessages)
                  .where(
                    and(
                      eq(schema.groupMessages.groupId, rev.targetId),
                      or(eq(schema.groupMessages.kind, "user"), eq(schema.groupMessages.userAuthored, 1)),
                      gt(schema.groupMessages.seq, boundary),
                      lte(schema.groupMessages.seq, linkedReq.uptoSeq),
                    ),
                  )
                  .orderBy(asc(schema.groupMessages.seq))
                  .limit(1);
                const firstSeq = firstRows[0]?.seq;
                if (firstSeq != null && firstSeq > 1) {
                  const hrows = await db
                    .select()
                    .from(schema.groupMessages)
                    .where(and(eq(schema.groupMessages.groupId, rev.targetId), lt(schema.groupMessages.seq, firstSeq)))
                    .orderBy(desc(schema.groupMessages.seq))
                    .limit(1);
                  const h = hrows[0];
                  if (h) historyLine = groupMessageLine(h);
                }
              }
            }
          }
          const { systemPrompt: autoSystemPrompt, userPrompt: autoUserPrompt } = buildAutoReviewPrompt({
            isRoleplay: isRoleplayAuto,
            sourceJson: c.sourceJson,
            batchText: rev.batchText,
            historyLine,
            manualLines,
            pastLines,
          });
          // 自動レビューの生記録（送った内容）: 仲介へ渡すプロンプト全文を、
          // 生成ログのプロンプト記録と同じ考え方で、組み立てたサーバ自身が
          // このレビューの記録へ保存する。レビューは pending の間だけここを
          // 通るため、最後に組み立てた内容（＝実際に送られた内容）が残る。
          const promptText = `--- システムプロンプト ---\n${autoSystemPrompt}\n\n--- ユーザープロンプト ---\n${autoUserPrompt}`;
          if (promptText !== rev.promptText) {
            await db
              .update(schema.reviews)
              .set({ promptText })
              .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "pending")));
          }
          items.push({
            review_id: rev.id,
            character_id: c.id,
            character_name: c.displayName,
            system_prompt: autoSystemPrompt,
            user_prompt: autoUserPrompt,
            engine: ai.engine,
            model: ai.model,
            json_fix: false,
          });
          continue;
        }
        // 指示書に沿って整理（review_kind = "tidy"）: 指示書に
        // 沿って全欄の整理（削除・移動・圧縮・重複排除・関係の一元化）を
        // 行う見直し。材料は現在の設定JSONと過去レビューの要約だけ。
        // 結果は completeReview が自動適用せず承認待ちにするため、ここでは
        // 通常レビューと同じ出力形式（修正後JSON全文＋改訂の意図／変更なし）
        // で返させる。プロンプト全文は再レビューと同じく生記録へ保存する。
        if (rev.reviewKind === "tidy") {
          const { systemPrompt: tidySystemPrompt, userPrompt: tidyUserPrompt } = buildTidyReviewPrompt({
            sourceJson: c.sourceJson,
            pastLines,
            feedback: rev.feedback,
          });
          const promptText = `--- システムプロンプト ---\n${tidySystemPrompt}\n\n--- ユーザープロンプト ---\n${tidyUserPrompt}`;
          if (promptText !== rev.promptText) {
            await db
              .update(schema.reviews)
              .set({ promptText })
              .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "pending")));
          }
          items.push({
            review_id: rev.id,
            character_id: c.id,
            character_name: c.displayName,
            system_prompt: tidySystemPrompt,
            user_prompt: tidyUserPrompt,
            engine: ai.engine,
            model: ai.model,
            json_fix: false,
          });
          continue;
        }
        // 再レビュー: 材料は親レビューの結果だけに限る。親レビューの
        // レスポンス・改訂の意図・変更内容・対象の発言（あれば）を渡し、
        // その他のチャット履歴（対象発言の前後の会話を含む）は渡さない。
        if (rev.reviewKind === "rereview") {
          const parentRows = rev.parentReviewId != null
            ? await db.select().from(schema.reviews).where(eq(schema.reviews.id, rev.parentReviewId))
            : [];
          const parent = parentRows[0];
          if (!parent) {
            await failReviewRow(
              db,
              rev,
              "generation_error",
              "再レビューの元になるレビューが見つかりませんでした。",
              { fromStatuses: ["pending"] },
            );
            continue;
          }
          const parentRev = revByReview.get(parent.id);
          const parentDiff = parentRev ? parseRevisionDiff(parentRev) : [];
          // 親レビューのレスポンス: 生記録（response_text）があるもの
          // （自動レビュー・再レビュー）はそれを、無いもの（手動レビュー）は
          // 見直しが返した設定JSON全文（改訂の after_json）をレスポンスとする。
          // 変更なしだった親には、返された設定JSONは無い。
          const parentResponse = parent.responseText.trim()
            ? parent.responseText
            : parentRev
              ? parentRev.afterJson
              : "（前回のレビューは「変更なし」で、設定JSONは返されませんでした）";
          // 対象の発言: 設定全体レビューには発言が無い。自動レビューが親の
          // 場合は、その回の利用者のメッセージ（batch_text）が対象。
          // 小説作品が親の場合は、対象シーンが選ばれていればその情報も含める。
          const parentSceneLines = parent.targetKind === "novel" ? await novelSceneContextLines(db, parent.id) : [];
          const parentTargetLines =
            parent.targetKind === "settings"
              ? ["（前回のレビューは特定の発言ではなく、キャラクターの設定全体に対する指摘でした。対象の発言はありません）"]
              : parent.targetKind === "novel"
                ? [
                    `（前回のレビューは完成した小説作品からの指摘でした。対象作品: ${parent.messageBody}。対象の発言はありません）`,
                    ...(parentSceneLines.length ? ["", "--- 対象シーンの情報 ---", ...parentSceneLines] : []),
                  ]
              : parent.reviewKind === "auto"
                ? parent.batchText.trim()
                  ? parent.batchText.split("\n")
                  : ["（対象のメッセージがありません）"]
                : [`${c.displayName}: ${parent.messageBody}`];
          const { systemPrompt: rereviewSystemPrompt, userPrompt: rereviewUserPrompt } = buildRereviewPrompt({
            sourceJson: c.sourceJson,
            parentTargetLines,
            parentFeedback: parent.feedback,
            parentResponse,
            parentIntent: parent.intent,
            parentDiff,
            feedback: rev.feedback,
          });
          // 再レビューの生記録（送った内容）: 自動レビューと同じ考え方で、
          // 組み立てたプロンプト全文をこのレビューの記録へ保存する。
          const promptText = `--- システムプロンプト ---\n${rereviewSystemPrompt}\n\n--- ユーザープロンプト ---\n${rereviewUserPrompt}`;
          if (promptText !== rev.promptText) {
            await db
              .update(schema.reviews)
              .set({ promptText })
              .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "pending")));
          }
          items.push({
            review_id: rev.id,
            character_id: c.id,
            character_name: c.displayName,
            system_prompt: rereviewSystemPrompt,
            user_prompt: rereviewUserPrompt,
            engine: ai.engine,
            model: ai.model,
            json_fix: false,
          });
          continue;
        }
        // 対象発言と前後の会話（前後3件まで）。設定全体レビュー
        // （target_kind = "settings"）には対象発言が無いため、その旨だけを渡す。
        let contextLines: string[] = [];
        if (rev.targetKind === "settings") {
          contextLines = ["（このレビューは特定の発言ではなく、キャラクターの設定全体に対する指摘です。対象の発言はありません）"];
        } else if (rev.targetKind === "novel") {
          // 小説作品からのレビュー: 対象は完成した小説作品での登場の仕方で、
          // 特定の発言は無い。作品タイトルは message_body の複写を使う。
          // 対象シーンが選ばれている場合は、そのシーンの情報も材料に含める。
          const sceneLines = await novelSceneContextLines(db, rev.id);
          contextLines = [
            `（このレビューは完成した小説作品からの指摘です。対象作品: ${rev.messageBody}。その作品での登場の仕方を踏まえた、キャラクターの設定に対する指摘として扱ってください。対象の発言はありません）`,
            ...(sceneLines.length ? ["", "--- 対象シーンの情報 ---", ...sceneLines] : ["対象シーン: 作品全体（特定のシーンは選ばれていません）"]),
          ];
        } else if (rev.targetKind === "chat") {
          const msgs = await db
            .select()
            .from(schema.messages)
            .where(eq(schema.messages.characterId, c.id))
            .orderBy(asc(schema.messages.seq));
          const idx = msgs.findIndex((m) => m.id === rev.messageId);
          const slice = idx >= 0 ? msgs.slice(Math.max(0, idx - 3), idx + 4) : [];
          contextLines = slice.map(
            (m) => `${m.id === rev.messageId ? "★対象 " : ""}${m.speaker === "user" ? "相手" : c.displayName}: ${m.body}`,
          );
        } else {
          const msgs = await db
            .select()
            .from(schema.groupMessages)
            .where(eq(schema.groupMessages.groupId, rev.targetId))
            .orderBy(asc(schema.groupMessages.seq));
          const idx = msgs.findIndex((m) => m.id === rev.messageId);
          const slice = idx >= 0 ? msgs.slice(Math.max(0, idx - 3), idx + 4) : [];
          contextLines = slice.map((m) =>
            m.kind === "narration"
              ? groupMessageLine(m)
              : `${m.id === rev.messageId ? "★対象 " : ""}${groupMessageLine(m)}`,
          );
        }
        if (!contextLines.length) contextLines = [`★対象 ${c.displayName}: ${rev.messageBody}`];
        const { systemPrompt, userPrompt } = buildManualReviewPrompt({
          sourceJson: c.sourceJson,
          pastLines,
          targetKind: rev.targetKind,
          contextLines,
          feedback: rev.feedback,
        });
        items.push({
          review_id: rev.id,
          character_id: c.id,
          character_name: c.displayName,
          system_prompt: systemPrompt,
          user_prompt: userPrompt,
          engine: ai.engine,
          model: ai.model,
          json_fix: false,
        });
      }
      return { items };
    },
  }),

  beginReview: defineAction({
    description: "仲介用: レビューを pending から processing へ遷移させます（状態を条件にした原子的遷移）。",
    request: z.object({ review_id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepReviewTimeouts(db);
      const reviewRows = await db
        .select()
        .from(schema.reviews)
        .where(eq(schema.reviews.id, args.review_id));
      const review = reviewRows[0];
      if (!review || review.status !== "pending") return { ok: false };
      if (!(await reviewSourceIsCurrent(ctx, db, review))) return { ok: false };
      const res = await db
        .update(schema.reviews)
        .set({ status: "processing", startedAt: new Date() })
        .where(and(eq(schema.reviews.id, args.review_id), eq(schema.reviews.status, "pending")))
        .returning({ id: schema.reviews.id });
      return { ok: res.length > 0 };
    },
  }),

  completeReview: defineAction({
    description: "仲介用: 見直し結果を書き戻します。変更がある場合は「修正後設定JSON全文＋「===改訂の意図===」以降の改訂の意図」、変更が無い場合は「===変更なし===」の行＋「===改訂の意図===」以降の変更しなかった理由（設定JSONは含めない）を受け付けます。processing のレビューにだけ受理され、JSONが返された場合は、JSONとして解釈でき・形式が avatar-profile で・名前とプロファイルIDが対象キャラと一致する場合のみ有効とします。意図はJSONから分離してレビューに保存し、履歴で差分・生データと並べて表示します。自動レビューでは、受け取った出力全文を検証より前にそのレビューの生記録（response_text）として原文のまま保存します。差分があれば経路によらず自動適用せず、承認待ち（status=awaiting_approval、outcome は awaiting_approval）として記録し、利用者の承認（approveReview）で初めて適用します。差分が無ければ「変更なし」と記録します。検証が形式違反（JSONとして解釈できない・avatar-profile形式でない・名前／IDの不一致など）だった場合は、失敗として確定せず、その出力を材料に形式だけを直す修正指示（json_fix=true の item）を自動で1回だけ追加実行し、outcome は json_fix_pending を返します。修正後も形式違反なら「失敗」として記録し設定は変更しません。",
    request: z.object({ review_id: z.number().int().positive(), output: z.string().max(200_000) }),
    response: z.object({ accepted: z.boolean(), outcome: z.string() }),
    // 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.reviews).where(eq(schema.reviews.id, args.review_id));
      const rev = rows[0];
      if (!rev || rev.status !== "processing") return { accepted: false, outcome: "" };
      if (!(await reviewSourceIsCurrent(ctx, db, rev))) return { accepted: false, outcome: "" };
      // 見直し結果が返ってきた＝そのエンジンのログインは生きているため、
      // 赤色表示用のログイン切れ記録を消す（形式違反でも
      // 生成自体は成功しているため、検証より前に消す）。
      if (args.output.trim()) await clearGlobalEngineAuthError(db);
      // 自動レビュー・再レビューの生記録（レスポンス）: 返ってきたレスポンス
      // 全文を、意図の分離やJSON検証より前に原文のまま保存する。検証で失敗
      // する結果でも、返ってきた内容そのものは履歴で確認できるようにする。
      // 再レビューのレスポンスは、次の再レビューの材料にもなる。
      if (rev.reviewKind === "auto" || rev.reviewKind === "rereview" || rev.reviewKind === "tidy") {
        await db.update(schema.reviews).set({ responseText: args.output }).where(eq(schema.reviews.id, rev.id));
      }
      // 生成前の自動レビュー: 紐付く返信リクエストが取り消されていたら、
      // 取り消された送信を材料にした見直し結果は設定へ適用しない
      // （変更なしとして記録する。リクエスト行自体が消えている場合も同様）。
      if (rev.reviewKind === "auto" && rev.requestId != null) {
        const reqRows = await db.select().from(schema.replyRequests).where(eq(schema.replyRequests.id, rev.requestId));
        const linked = reqRows[0];
        if (!linked || linked.status === "cancelled") {
          await markReviewNoChange(db, rev, "対象の送信が取り消されたため、見直しの結果は設定へ反映しませんでした。");
          invalidateGenerationQueries(ctx, { kind: "chat", id: rev.characterId }, [["pendingReviewApprovals"], ["reviewHistory"], ["conversationReviews"]]);
          return { accepted: true, outcome: "no_change" };
        }
      }
      const failWith = async (reason: string, detail = "") => {
        // JSON形式の自動修正: 見直し結果の形式違反
        // （JSONとして解釈できない・avatar-profile形式でない・名前／IDの
        // 不一致・設定を構築できない）は、失敗として確定せず、違反した
        // 出力と理由を保持してレビューを pending へ戻し、形式だけを直す
        // 修正指示を1回だけ自動実行する。修正後も形式違反なら、修正状態が
        // 保持されているためここへは入らず、従来通り failed に確定する。
        const jsonFormatReasons = ["invalid_json", "invalid_format", "name_mismatch", "id_mismatch", "invalid_profile"];
        if (jsonFormatReasons.includes(reason) && !parseJsonFixState(rev.jsonFixJson)) {
          const c0 = await findCharacter(db, rev.characterId);
          const res = await db
            .update(schema.reviews)
            .set({
              status: "pending",
              jsonFixJson: JSON.stringify({ output: args.output, error: detail || reason }),
              failReason: "",
              failDetail: "",
              kickCount: 0,
              lastKickAt: new Date(),
              startedAt: null,
              finishedAt: null,
            })
            .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "processing")))
            .returning({ id: schema.reviews.id });
          if (res.length) {
            await addAppLog(
              db,
              "review",
              `レビュー結果: ${c0?.displayName ?? "（削除済みのキャラクター）"}（JSON形式違反・修正指示を自動実行）`,
              `指摘: ${rev.feedback}\n結果: 見直し結果がJSON形式違反（理由: ${reason}）だったため、失敗として確定せず、形式だけを直す修正指示を自動で1回実行します。設定は変更されていません。${detail ? `\n詳細: ${detail}` : ""}\n--- 違反した出力 ---\n${args.output}`,
              "review",
              rev.id,
            );
            invalidateGenerationQueries(ctx, { kind: "chat", id: rev.characterId }, [["pendingReviewApprovals"], ["reviewHistory"], ["conversationReviews"]]);
            await kickMediator(ctx, db, 0, { force: true, dedupeKey: `chara-mediator-jsonfix-review-${rev.id}` });
            return { accepted: true, outcome: "json_fix_pending" };
          }
        }
        await failReviewRow(db, rev, reason, detail, {
          fromStatuses: ["processing"],
          logResult: `結果: 見直しに失敗しました（理由: ${reason}）。設定は変更されていません。`,
        });
        invalidateGenerationQueries(ctx, { kind: "chat", id: rev.characterId }, [["pendingReviewApprovals"], ["reviewHistory"], ["conversationReviews"]]);
        return { accepted: true, outcome: "failed" };
      };
      const c = await findCharacter(db, rev.characterId);
      if (!c) return failWith("character_not_found", "対象のキャラクターが見つかりませんでした。");
      // 改訂の意図の分離: 生成出力は「修正後JSON全文」の後に
      // 「===改訂の意図===」の行を挟んで意図の文章が続く形式。JSONの解釈前に
      // 区切り行で分け、意図はレビュー行へ保存して履歴に残す。区切り行が無い
      // 出力（この形式になる前の生成など）は意図なしとして従来通り扱う。
      let intent = "";
      let rawText = args.output.trim();
      {
        const lines = rawText.split("\n");
        const markerIdx = lines.findIndex((l) => l.trim() === INTENT_MARKER);
        if (markerIdx >= 0) {
          intent = lines.slice(markerIdx + 1).join("\n").trim().slice(0, 2000);
          rawText = lines.slice(0, markerIdx).join("\n").trim();
        }
      }
      // コードフェンスが付いていても中身を取り出す。
      let text = rawText;
      if (text.startsWith("```")) {
        const firstNl = text.indexOf("\n");
        if (firstNl >= 0) text = text.slice(firstNl + 1);
        if (text.endsWith("```")) text = text.slice(0, -3);
        text = text.trim();
      }
      // 「変更なし」の記録（変更なしマーカー形式と、JSONが返ったが差分が
      // 無い従来形式で共通）。設定は現在のまま、差分なしで記録する。
      const recordNoChange = async () => {
        await markReviewNoChange(db, rev, intent);
        await addAppLog(
          db,
          "review",
          `レビュー結果: ${c.displayName}（変更なし）`,
          `指摘: ${rev.feedback}\n結果: 見直しの結果、設定の変更はありませんでした。${intent ? `\n改訂の意図: ${intent}` : ""}`,
          // 結果ログはレビューIDへ紐付ける（getAppLogBody が改訂の差分・値を引くため）。
          "review",
          rev.id,
        );
        invalidateGenerationQueries(ctx, { kind: "chat", id: rev.characterId }, [["pendingReviewApprovals"], ["reviewHistory"], ["conversationReviews"]]);
        return { accepted: true, outcome: "no_change" };
      };
      // 変更なしの応答形式: 「===変更なし===」の行だけが返り、設定JSONは
      // 含まれない。この場合はJSONの検証を行わず「変更なし」として記録する。
      // マーカーとJSONの両方が含まれる出力は従来通りJSONとして扱う
      // （マーカー行だけでは変更なしと確定しない）。
      const declaresNoChange =
        text.split("\n").some((l) => l.trim() === NO_CHANGE_MARKER) && !text.includes("{");
      if (declaresNoChange) return recordNoChange();
      try {
        JSON.parse(text);
      } catch {
        return failWith("invalid_json", `生成結果をJSONとして解釈できませんでした。出力の先頭: ${text.slice(0, 300)}`);
      }
      const parsed = parseJsonRecord(text);
      if (!parsed) return failWith("invalid_json", "生成結果がJSONオブジェクトではありませんでした。");
      if (parsed["format"] !== "avatar-profile") return failWith("invalid_format", `生成結果の format が avatar-profile ではありませんでした（実際: ${String(parsed["format"] ?? "")}）。`);
      const outName = typeof parsed["name"] === "string" ? parsed["name"].trim() : "";
      if (!outName || outName !== c.name.trim()) return failWith("name_mismatch", `生成結果のキャラクター名「${outName}」が対象「${c.name.trim()}」と一致しませんでした。`);
      if (c.sourceProfileId && parsed["id"] !== c.sourceProfileId) return failWith("id_mismatch", "生成結果のプロファイルIDが元のものと一致しませんでした。");
      const beforeParsed: unknown = parseJsonRecord(c.sourceJson) ?? {};
      const diff: DiffEntry[] = [];
      collectDiff("", beforeParsed, parsed, diff);
      // 従来形式（設定JSON全文が返ったが差分が無い）も「変更なし」として記録する。
      if (!diff.length) return recordNoChange();
      const afterJson = JSON.stringify(parsed, null, 2);
      try {
        profileToParts(parsed);
      } catch (e) {
        return failWith("invalid_profile", `生成結果から設定を構築できませんでした: ${e instanceof Error ? e.message : String(e)}`);
      }
      const ins = await db
        .insert(schema.settingRevisions)
        .values({
          characterId: c.id,
          reviewId: rev.id,
          beforeJson: c.sourceJson,
          afterJson,
          diff: JSON.stringify(diff),
        })
        .returning({ id: schema.settingRevisions.id });
      if (!ins[0]) return failWith("generation_error");
      // レビュー結果の承認待ち: 差分があった見直しは
      // 経路によらず自動適用せず、改訂行（差分・変更前後のJSON）を
      // 記録した上で承認待ちにする。適用は利用者がメインページの
      // 確認待ちセルかレビュー履歴で差分を確認して承認した時
      // （approveReview。見直しの後に設定が変わっていたら適用を拒否
      // する）。却下は rejectReview。グッドレビューは見直し自体が
      // 無いため対象外で、差分が無い場合は上の no_change で終わる。
      const upd = await db
        .update(schema.reviews)
        .set({ status: "awaiting_approval", intent })
        .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "processing")))
        .returning({ id: schema.reviews.id });
      // 書き戻しの間にレビューが processing でなくなっていたら
      // （取り消し等）、承認待ちにはなっていないためログも出さない。
      if (!upd.length) return { accepted: false, outcome: "" };
      const diffPaths = diff.map((d) => d.path).join("、");
      const kindLabel = reviewKindLabelPrefix(rev.reviewKind);
      await addAppLog(
        db,
        "review",
        `レビュー結果: ${c.displayName}（${kindLabel}承認待ち）`,
        `指摘: ${rev.feedback}\n結果: 見直しが終わり、承認待ちです。メインページの確認待ちセルかレビュー履歴で差分と改訂の意図を確認して承認すると適用されます。変更項目: ${diffPaths}${intent ? `\n改訂の意図: ${intent}` : ""}`,
        // 結果ログはレビューIDへ紐付ける（getAppLogBody が改訂の差分・値を引くため）。
        "review",
        rev.id,
      );
      invalidateGenerationQueries(ctx, { kind: "chat", id: rev.characterId }, [["pendingReviewApprovals"], ["reviewHistory"], ["conversationReviews"]]);
      return { accepted: true, outcome: "awaiting_approval" };
    },
  }),

  failReview: defineAction({
    description: "仲介用: レビューの見直し失敗を記録します（理由: timeout / generation_error / rate_limited など）。detail には生成コマンドの終了コードとエラー出力の末尾を原文で渡してください（失敗原因の追跡用にそのまま保存されます）。engine にはその item の engine を渡してください（通知・ログにエンジン名を出すため）。pending・processing のレビューにだけ受理され、設定は変更しません。ただし理由が auth_error（生成AIのログイン切れ）の場合は失敗として確定せず、レビューは保留（ログイン待ち）としてキューに残り、再ログイン後に自動で再開します。理由が rate_limited（生成AIの使用量上限。Copilot のAIクレジット枯渇・Codex の使用量上限を含む）の場合も失敗として確定せず、レビューは制限待ちとしてキューに残り、detail に含まれるリセット時刻（解釈できなければ1時間後、クレジット枯渇らしい場合は24時間後）に自動で再開します。推敲用 item（polish=true）の失敗は failPolishRequest へ渡してください（誤ってこちらへ渡しても、推敲中リクエストについては同じ扱いになります）。",
    request: z.object({
      review_id: z.number().int().positive(),
      reason: z.string().trim().min(1).max(100),
      detail: z.string().max(2000).optional(),
      engine: z.enum(REPLY_ENGINES).optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rrows = await db.select().from(schema.reviews).where(eq(schema.reviews.id, args.review_id));
      const rev = rrows[0];
      if (!rev || (rev.status !== "pending" && rev.status !== "processing")) return { ok: false };
      if (!(await reviewSourceIsCurrent(ctx, db, rev))) return { ok: false };
      const ok =
        args.reason === "auth_error"
          ? await holdReviewForAuth(db, rev, (args.detail ?? "").trim(), args.engine)
          : args.reason === "rate_limited"
            ? await holdReviewForRateLimit(db, rev, (args.detail ?? "").trim(), args.engine)
            : await failReviewRow(db, rev, args.reason, (args.detail ?? "").trim(), {
                fromStatuses: ["pending", "processing"],
                logResult: `結果: 見直しに失敗しました（理由: ${args.reason}）。設定は変更されていません。`,
              });
      if (ok && args.reason === "auth_error") {
        // ログイン切れ（トークン切れ）は全体設定にかかわらず Claude へ通知する。
        const c = await findCharacter(db, rev.characterId);
        await notifyAuthFailure(db, `${c?.displayName ?? "キャラクター"}の設定見直し`, args.engine);
      }
      invalidateGenerationQueries(ctx, { kind: "chat", id: rev.characterId }, [["pendingReviewApprovals"], ["reviewHistory"], ["conversationReviews"]]);
      return { ok };
    },
  }),

  // ----------------------------------------------------- 通知の受け渡し（配送cron用・v2.3）

  getPendingNotifications: defineAction({
    description: "通知配送用: 未送信のClaude向け通知（返信到着・ログイン切れ）の一覧を返します。配送cron（chara-chat-notify-delivery）が読み取り、ackNotifications で受け渡し済みにした上で、各 text を原文のまま最終報告としてユーザーのチャットへ配送します。",
    request: z.object({}),
    response: z.object({ items: z.array(z.object({ id: z.string(), text: z.string() })) }),
    async handler(ctx) {
      const db = getDb(ctx);
      const items = await readNotifyOutbox(db);
      return { items: items.map((x) => ({ id: x.id, text: x.text })) };
    },
  }),

  ackNotifications: defineAction({
    description: "通知配送用: 通知を受け渡し済みにします（渡された id の通知を未送信キューから取り除きます）。配送cronが、通知文を最終報告へ含める前に呼びます。",
    request: z.object({ ids: z.array(z.string().min(1).max(100)).max(20) }),
    response: z.object({ removed: z.number() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const items = await readNotifyOutbox(db);
      const drop = new Set(args.ids);
      const kept = items.filter((x) => !drop.has(x.id));
      if (kept.length !== items.length) {
        await setMeta(db, NOTIFY_OUTBOX_KEY, JSON.stringify(kept));
      }
      return { removed: items.length - kept.length };
    },
  }),
};
