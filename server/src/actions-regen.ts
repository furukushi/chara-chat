import { defineAction, z } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, asc, eq, gt, inArray } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { targetLabel, ensureRegenerationPromptLog, appendRegenerationLog } from "./app-log";
import { getDb, getCharacterOrThrow, getGroupOrThrow, parseJsonStringArray, findCharacter, invalidateGenerationQueries } from "./core";
import type { Ctx } from "@hatch/space-sdk";
import type { Db } from "./core";
import {
conversationTargetState,
deleteConversationData,
deleteRegenerationsByIds,
} from "./conversation-deletion";
import { sweepTimeouts } from "./failures";
import { dedupeBucketKey, kickMediator } from "./mediator";
import { notifyAuthFailure } from "./notify";
import { looksLikeRefusal } from "./output-split";
import { sweepRegenTimeouts, regenFailureContext, isRegenLocked, resolveFrozenContext, renderRegenSystemPrompt, ensureOriginalRegeneration, parseRegenOutput, parseSettingsEntries, parseParsedLines, regenBatchInfo, setRegenLock, clearRegenLock, stripLegacyGuestInstructions, notifyRegenerationFailed } from "./regen";
import { REPLY_ENGINES, MODEL_NAME_MAX, MODEL_NAME_PATTERN, normalizeReplyAi, engineLabel, replyAiLabel, clearEngineAuthError } from "./reply-ai";
import { rateLimitResumeAt, formatResumeAt, normalizeGeminiQuotaFailure } from "./rate-limit";
import { formatFailureLog, redactFailureDetail } from "./failure-detail";
import { activeRequest } from "./requests";
import { regenCandidateOut, lastDoneUpto } from "./state-builders";
import {
createAutoVoiceJobsForReply,
readVoiceSettings,
resolveVoiceMode,
VOICE_JOB_TERMINAL_SCRUB,
} from "./voice";
import type { VoiceMode } from "./voice";

type RegenerationRow = typeof schema.regenerations.$inferSelect;

/**
 * 再生成の元対象・元リクエスト・元バッチが今も存在するか。
 * 無ければ生成エンジンへ渡さず、孤児行を取り消す。
 * 対象自体が消えている場合は、その会話の残存材料もまとめて消す。
 */
async function regenerationSourceIsCurrent(
  ctx: Ctx,
  db: Db,
  regen: RegenerationRow,
): Promise<boolean> {
  const targetState = await conversationTargetState(db, regen.targetKind, regen.targetId);
  if (targetState === "missing") {
    await deleteConversationData(ctx, db, regen.targetKind, regen.targetId);
    return false;
  }
  if (targetState === "dissolved") {
    await deleteRegenerationsByIds(db, [regen.id]);
    return false;
  }
  const reqRows = await db
    .select()
    .from(schema.replyRequests)
    .where(eq(schema.replyRequests.id, regen.requestId));
  const req = reqRows[0];
  if (
    !req ||
    req.targetKind !== regen.targetKind ||
    req.targetId !== regen.targetId ||
    req.status !== "done"
  ) {
    await deleteRegenerationsByIds(db, [regen.id]);
    return false;
  }
  const batch =
    regen.targetKind === "chat"
      ? await db
          .select({ id: schema.messages.id })
          .from(schema.messages)
          .where(
            and(
              eq(schema.messages.characterId, regen.targetId),
              eq(schema.messages.requestId, req.id),
              eq(schema.messages.speaker, "character"),
            ),
          )
          .limit(1)
      : await db
          .select({ id: schema.groupMessages.id })
          .from(schema.groupMessages)
          .where(
            and(
              eq(schema.groupMessages.groupId, regen.targetId),
              eq(schema.groupMessages.requestId, req.id),
            ),
          )
          .limit(1);
  if (!batch.length) {
    await deleteRegenerationsByIds(db, [regen.id]);
    return false;
  }
  return true;
}

/**
 * 既存の再生成待ち・保留中の仕事に保存された旧プロンプトから、旧
 * ゲスト候補・ゲスト登場ルールを取り除く。
 * 取り除けた場合は行のプロンプトも差し替えて返す。安全に取り除け
 * ない場合はその段を失敗として確定し（履歴は保持）、null を返す。
 */
async function sanitizePendingRegeneration(
  db: Db,
  regen: RegenerationRow,
): Promise<string | null> {
  const stripped = stripLegacyGuestInstructions(regen.systemPrompt);
  if (stripped === null) {
    const detail =
      "旧プロンプトのゲスト関連の指示を安全に取り除けないため、この再生成は実行できません。";
    await db
      .update(schema.regenerations)
      .set({ status: "failed", error: detail, finishedAt: new Date() })
      .where(eq(schema.regenerations.id, regen.id));
    await appendRegenerationLog(
      db,
      regen,
      "失敗",
      formatFailureLog({
        reason: "generation_error",
        engine: regen.engine,
        engineNote: regen.modelLabel,
        detail,
        context: regenFailureContext(regen),
      }),
    );
    await notifyRegenerationFailed(db, regen, "generation_error", detail);
    return null;
  }
  if (stripped !== regen.systemPrompt) {
    await db
      .update(schema.regenerations)
      .set({
        systemPrompt: stripped,
        promptText: `--- システムプロンプト ---\n${stripped}\n\n--- ユーザープロンプト ---\n${regen.userPrompt}`,
      })
      .where(eq(schema.regenerations.id, regen.id));
  }
  return stripped;
}

export const regenActions = {

  // ----------------------------------------------------- regeneration

  startRegeneration: defineAction({
    description: "再生成を開始します: レビューモード中の会話で、対象の生成バッチ（request_id）について、現在のキャラ設定と凍結した元の文脈で、指定した段数（1〜10）・段ごとのAI種別（antigravity / claude / muse / copilot / codex / gemini）とそのエンジンのモデル（選択肢に無いモデル名の自由入力も可。英数字と . _ - / : @ + のみ、100文字まで）で再生成を登録します。結果はチャットへ反映されず、再生成履歴にだけ保存されます（反映は adoptRegeneration）。自動生成・スケジュール生成のバッチも対象です。Web検索のON/OFFは元の生成のスナップショットから引き継ぎます（現在のチャット／グループ設定では決めません）。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      request_id: z.number().int().positive(),
      slots: z
        .array(
          z.object({
            engine: z.enum(REPLY_ENGINES),
            // モデルは選択肢の値に加え自由入力の文字列も受ける
            // （空文字・100文字超・制御文字・空白・シェルで
            // 特別な意味を持つ文字は弾く）。保存時に normalizeReplyAi で
            // 正規化する。
            model: z.string().trim().min(1).max(MODEL_NAME_MAX).regex(MODEL_NAME_PATTERN),
          }),
        )
        .min(1)
        .max(10),
    }),
    response: z.object({ ok: z.boolean(), session_id: z.string(), created: z.number() }),
    // 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      await sweepRegenTimeouts(db);
      // レビューモードの時だけ実行できる（画面のボタン表示条件と揃える）。
      let reviewMode = false;
      if (args.target_kind === "chat") {
        const c = await getCharacterOrThrow(db, args.target_id);
        reviewMode = c.reviewMode === 1;
      } else {
        const g = await getGroupOrThrow(db, args.target_id);
        if (g.status !== "active") throw new Error("解散したグループでは再生成できません。");
        reviewMode = g.reviewMode === 1;
      }
      if (!reviewMode) throw new Error("再生成はレビューモードの時だけ実行できます。");
      if (await isRegenLocked(db, args.target_kind, args.target_id)) {
        throw new Error("選び直しの適用中のため、再生成できません。少し待ってからお試しください。");
      }
      const reqRows = await db.select().from(schema.replyRequests).where(eq(schema.replyRequests.id, args.request_id));
      const req = reqRows[0];
      if (!req || req.targetKind !== args.target_kind || req.targetId !== args.target_id || req.status !== "done") {
        throw new Error("対象の生成バッチが見つかりません。");
      }
      const batch =
        args.target_kind === "chat"
          ? await db
              .select({ id: schema.messages.id })
              .from(schema.messages)
              .where(
                and(
                  eq(schema.messages.characterId, args.target_id),
                  eq(schema.messages.requestId, req.id),
                  eq(schema.messages.speaker, "character"),
                ),
              )
              .limit(1)
          : await db
              .select({ id: schema.groupMessages.id })
              .from(schema.groupMessages)
              .where(
                and(
                  eq(schema.groupMessages.groupId, args.target_id),
                  eq(schema.groupMessages.requestId, req.id),
                ),
              )
              .limit(1);
      if (!batch.length) throw new Error("対象の生成バッチが見つかりません。");
      // 実行は逐次（同時1セッション）: 同じ会話で実行中の再生成があれば始めない。
      const running = await db
        .select({ id: schema.regenerations.id })
        .from(schema.regenerations)
        .where(
          and(
            eq(schema.regenerations.targetKind, args.target_kind),
            eq(schema.regenerations.targetId, args.target_id),
            inArray(schema.regenerations.status, ["pending", "processing", "auth_wait", "rate_wait"]),
          ),
        );
      if (running.length) throw new Error("この会話では再生成が実行中です。終わるまでお待ちください。");
      const active = await activeRequest(db, args.target_kind, args.target_id);
      if (active) throw new Error("返信の生成中・返信待ちのため、再生成できません。");
      const frozen = await resolveFrozenContext(db, req);
      if (!frozen) throw new Error("この生成は文脈を復元できないため、再生成できません。");
      const rendered = await renderRegenSystemPrompt(db, frozen);
      if (!rendered) throw new Error("現在の設定でプロンプトを組み直せないため、再生成できません。");
      const original = await ensureOriginalRegeneration(db, req);
      if (!original) throw new Error("元の生成の記録を作れないため、再生成できません。");
      const existingRows = await db
        .select({ seqNo: schema.regenerations.seqNo })
        .from(schema.regenerations)
        .where(eq(schema.regenerations.requestId, req.id));
      const maxSeq = existingRows.reduce((a, r) => Math.max(a, r.seqNo), 0);
      const sessionId = `regen-${req.id}-${Date.now()}`;
      const promptText = `--- システムプロンプト ---\n${rendered.system_prompt}\n\n--- ユーザープロンプト ---\n${frozen.user_prompt}`;
      const settingsJson = JSON.stringify(rendered.entries);
      for (let i = 0; i < args.slots.length; i++) {
        const slot = normalizeReplyAi(args.slots[i]!.engine, args.slots[i]!.model);
        const modelLabel = replyAiLabel({ engine: slot.engine, model: slot.model });
        const ins = await db
          .insert(schema.regenerations)
          .values({
            requestId: req.id,
            targetKind: args.target_kind,
            targetId: args.target_id,
            sessionId,
            seqNo: maxSeq + 1 + i,
            engine: slot.engine,
            model: slot.model,
            modelLabel,
            nonIsolated: slot.engine === "muse" ? 1 : 0,
            // Web検索: 元の生成のスナップショットの
            // ON/OFFをそのまま引き継ぐ（現在のチャット設定では決めない）。
            webSearch: frozen.snapshot?.web_search ? 1 : 0,
            settingsJson,
            settingsHash: rendered.settings_hash,
            contextSnapshotId: frozen.context_snapshot_id,
            contextHash: frozen.context_hash,
            contextSource: frozen.context_source,
            promptText,
            systemPrompt: rendered.system_prompt,
            userPrompt: frozen.user_prompt,
            status: "pending",
            genParams: "指定なし",
            templateHash: rendered.template_hash,
          })
          .returning({ id: schema.regenerations.id });
        // 全体ログへ再生成のプロンプトを記録する（通常生成と
        // 同じく、材料が確定したこの時点でサーバ側が記録する）。
        if (ins[0]) {
          await ensureRegenerationPromptLog(db, {
            id: ins[0].id,
            targetKind: args.target_kind,
            targetId: args.target_id,
            modelLabel,
            promptText,
          });
        }
      }
      invalidateGenerationQueries(ctx, undefined, [["regenHistory"]]);
      // 仲介の起動は通常生成と同じ kickMediator 経路（再生成専用の dedupeKey で、
      // 実行中の通常仲介に潰されないようにする。beginRegeneration の原子的
      // 遷移があるため、二重に処理されることはない）。
      await kickMediator(ctx, db, 0, { force: true, dedupeKey: `chara-mediator-regen-${sessionId}` });
      return { ok: true, session_id: sessionId, created: args.slots.length };
    },
  }),

  getRegenerationWorkItems: defineAction({
    description: "仲介用: pending の再生成を最古の1件だけ返します（実行は逐次）。各 item の engine / model はその段で選ばれたAI種別とそのエンジンのモデルで、返信生成と同じ規則で処理してください（claude = 分離Claude Codeで生成し model を --model に渡す / copilot = 分離GitHub Copilot CLIで生成し、システムプロンプトとユーザープロンプトを区切り付きで連結して標準入力へ渡し model を --model に渡す / codex = 分離Codex CLIで生成し、システムプロンプトを model_instructions_file で分離して渡し model を -m に渡す（auto の時は -m を付けない） / gemini = Gemini APIアダプタで生成し、システムプロンプトを systemInstruction で分離して渡し model を --model に渡す（auto も --model auto と明示してよい） / antigravity = Antigravity CLIアダプタで生成し、システムプロンプトとユーザープロンプトを区切り付きで連結して渡し model を --model に渡す（auto も --model auto と明示してよい） / muse = 仲介エージェント自身が材料に従って文を考えて completeRegeneration へ代入する）。web_search は元の生成のスナップショットから引き継いだWeb検索ON/OFFで、返信生成と同じ規則で検索の有効化／無効化を生成コマンドへ反映してください（true の時は Claude Code は WebSearch / WebFetch だけを許可、Codex CLI は web_search=\"live\"、Gemini と Antigravity CLI は --web-search、Muse は仲介自身が検索してよい。GitHub Copilot は検索なし。false の時は検索を有効化せず、Codex CLI では web_search=\"disabled\" を明示し、Gemini と Antigravity CLI では --web-search を付けない）。結果は completeRegeneration / failRegeneration で書き戻し、通常の completeRequest / failRequest は使わないでください。",
    request: z.object({}),
    response: z.object({
      items: z.array(
        z.object({
          regeneration_id: z.number(),
          request_id: z.number(),
          target_kind: z.string(),
          target_name: z.string(),
          system_prompt: z.string(),
          user_prompt: z.string(),
          engine: z.string(),
          model: z.string(),
          // Web検索: 元の生成のスナップショットから
          // 引き継いだON/OFF。返信生成と同じ規則で、仲介がエンジン
          // ごとに検索の有効化／無効化を生成コマンドへ反映する。
          web_search: z.boolean(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = getDb(ctx);
      await sweepRegenTimeouts(db);
      const items = [];
      // 孤児の再生成は取り消して次の候補へ進み、最古の1件で詰まらない。
      for (;;) {
        const pendings = await db
          .select()
          .from(schema.regenerations)
          .where(eq(schema.regenerations.status, "pending"))
          .orderBy(asc(schema.regenerations.id))
          .limit(20);
        if (!pendings.length) break;
        let found = false;
        for (const r of pendings) {
          if (!(await regenerationSourceIsCurrent(ctx, db, r))) continue;
          const systemPrompt = await sanitizePendingRegeneration(db, r);
          if (systemPrompt === null) continue;
          items.push({
            regeneration_id: r.id,
            request_id: r.requestId,
            target_kind: r.targetKind,
            target_name: await targetLabel(db, r.targetKind, r.targetId, "request"),
            system_prompt: systemPrompt,
            user_prompt: r.userPrompt,
            engine: r.engine,
            model: r.model,
            web_search: r.webSearch === 1,
          });
          found = true;
          break;
        }
        if (found) break;
      }
      return { items };
    },
  }),

  beginRegeneration: defineAction({
    description: "仲介用: 再生成の段を pending から processing へ遷移させます（状態を条件にした原子的遷移。二重生成の防止）。",
    request: z.object({ regeneration_id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db
        .select()
        .from(schema.regenerations)
        .where(eq(schema.regenerations.id, args.regeneration_id));
      const regen = rows[0];
      if (!regen || regen.status !== "pending") return { ok: false };
      if (!(await regenerationSourceIsCurrent(ctx, db, regen))) return { ok: false };
      if ((await sanitizePendingRegeneration(db, regen)) === null) return { ok: false };
      const res = await db
        .update(schema.regenerations)
        .set({ status: "processing", startedAt: new Date() })
        .where(and(eq(schema.regenerations.id, args.regeneration_id), eq(schema.regenerations.status, "pending")))
        .returning({ id: schema.regenerations.id });
      return { ok: res.length > 0 };
    },
  }),

  completeRegeneration: defineAction({
    description: "仲介用: 再生成の結果の原文を書き戻します。processing の段にだけ受理され、結果はチャットへ反映されず再生成履歴にだけ保存されます（通常の completeRequest の経路は通りません）。解析は通常生成と同じ規則（1対1は段落分割と大声マーカー、グループは表示名分割・ナレーション・選択肢）で行われます。",
    request: z.object({
      regeneration_id: z.number().int().positive(),
      output: z.string().max(100_000),
    }),
    response: z.object({ accepted: z.boolean(), saved_messages: z.number() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.regenerations).where(eq(schema.regenerations.id, args.regeneration_id));
      const regen = rows[0];
      if (!regen || regen.status !== "processing") return { accepted: false, saved_messages: 0 };
      if (!(await regenerationSourceIsCurrent(ctx, db, regen))) {
        return { accepted: false, saved_messages: 0 };
      }
      const output = args.output.trim();
      const failMark = async (reason: string, detail = "") => {
        const safeDetail = redactFailureDetail(detail.trim());
        await db
          .update(schema.regenerations)
          .set({ status: "failed", error: safeDetail ? `${reason}: ${safeDetail}` : reason, finishedAt: new Date() })
          .where(eq(schema.regenerations.id, regen.id));
        await appendRegenerationLog(
          db,
          regen,
          "失敗",
          formatFailureLog({
            reason,
            engine: regen.engine,
            engineNote: regen.modelLabel,
            detail: safeDetail,
            context: regenFailureContext(regen),
            note: "生成結果の検証で失敗として確定しました。",
          }),
        );
        await notifyRegenerationFailed(db, regen, reason, safeDetail);
        invalidateGenerationQueries(ctx, undefined, [["regenHistory"]]);
        return { accepted: true, saved_messages: 0 };
      };
      if (!output) return failMark("generation_error", "生成コマンドの出力が空でした。");
      // 生成結果が返ってきた＝その段のエンジンのログインは生きている
      // ため、赤色表示用のログイン切れ記録を消す。
      await clearEngineAuthError(db, regen.engine);
      if (looksLikeRefusal(output)) return failMark("generation_error", "生成結果が拒否応答と判定されたため、保存しませんでした。");
      const parsed = await parseRegenOutput(db, regen, output);
      if (!parsed || !parsed.lines.length) return failMark("generation_error", "生成結果を発言として解析できませんでした。");
      await db
        .update(schema.regenerations)
        .set({
          status: "done",
          rawResponse: output,
          parsedJson: JSON.stringify(parsed.lines),
          choicesJson: JSON.stringify(parsed.choices.slice(0, 2)),
          finishedAt: new Date(),
        })
        .where(eq(schema.regenerations.id, regen.id));
      // 全体ログへ生レスポンスを追記する（プロンプトと同じログへ）。
      await appendRegenerationLog(db, regen, "生レスポンス", output);
      invalidateGenerationQueries(ctx, undefined, [["regenHistory"]]);
      return { accepted: true, saved_messages: parsed.lines.length };
    },
  }),

  failRegeneration: defineAction({
    description: "仲介用: 再生成の段の失敗を記録します（理由: timeout / generation_error / rate_limited / auth_error など）。engine にはその item の engine を渡してください（通知・ログにエンジン名を出すため。省略時はその段に保存された engine を使います）。pending・processing の段にだけ受理されます。失敗した段は履歴に「失敗」として残り、他の段は続行されます。auth_error は通常生成と同じく通知されます。ただし理由が auth_error（生成AIのログイン切れ）の場合は失敗として確定せず、その段は保留（ログイン待ち）としてキューに残り、再ログイン後に自動で再開します（他の段はそのまま続行されます）。理由が rate_limited（生成AIの使用量上限。Copilot のAIクレジット枯渇・Codex の使用量上限を含む）の場合も失敗として確定せず、その段は制限待ちとしてキューに残り、詳細に含まれるリセット時刻（解釈できなければ1時間後、クレジット枯渇らしい場合は24時間後）に自動で再開します。理由が quota_exhausted（Gemini APIのクレジット不足・クォータ枯渇など、クレジットを増やすか上限・課金設定を見直さない限り復帰しない使用制限）の場合は制限待ちにせず、その段を再試行せずエラーとして即座に止めます（Geminiの使用制限がこの種類と分かる detail の場合も、サーバ側で quota_exhausted へ読み替えます）。一時的なレート制限は従来通り rate_limited の制限待ちです。",
    request: z.object({
      regeneration_id: z.number().int().positive(),
      reason: z.string().trim().min(1).max(100),
      detail: z.string().max(2000).optional(),
      engine: z.enum(REPLY_ENGINES).optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.regenerations).where(eq(schema.regenerations.id, args.regeneration_id));
      const regen = rows[0];
      if (!regen || (regen.status !== "pending" && regen.status !== "processing")) return { ok: false };
      if (!(await regenerationSourceIsCurrent(ctx, db, regen))) return { ok: false };
      const { reason, detail: normalizedDetail } = normalizeGeminiQuotaFailure(
        args.engine ?? regen.engine,
        args.reason,
        (args.detail ?? "").trim(),
      );
      const detail = redactFailureDetail(normalizedDetail);
      if (reason === "auth_error") {
        // ログイン切れ保留: 失敗として残さず auth_wait にし、保留の開始
        // 時刻を finished_at へ記録する（再開判定に使う）。started_at は
        // 戻す（processing タイムアウトの見張りに掛からないように）。
        await db
          .update(schema.regenerations)
          .set({ status: "auth_wait", error: detail ? `${reason}: ${detail}` : reason, startedAt: null, finishedAt: new Date() })
          .where(eq(schema.regenerations.id, regen.id));
        // 全体ログへ保留を記録する（通常生成の保留記録と同じ扱い）。
        await appendRegenerationLog(
          db,
          regen,
          "保留",
          formatFailureLog({
            reason: "auth_error",
            engine: args.engine ?? regen.engine,
            engineNote: regen.modelLabel,
            detail,
            context: regenFailureContext(regen),
            note: `${engineLabel(args.engine ?? regen.engine)}のログイン切れ。失敗として確定せず保留し、再ログイン後に自動で再開します。`,
          }),
        );
      } else if (reason === "rate_limited") {
        // 使用量上限の制限待ち: 失敗として残さず rate_wait
        // にし、保留の開始時刻を finished_at へ記録する（再開予定時刻の
        // 算出に使う）。再開は releaseRateHeldRegenerations が担う。
        const now = Date.now();
        await db
          .update(schema.regenerations)
          .set({ status: "rate_wait", error: detail ? `${reason}: ${detail}` : reason, startedAt: null, finishedAt: new Date(now) })
          .where(eq(schema.regenerations.id, regen.id));
        await appendRegenerationLog(
          db,
          regen,
          "制限待ち",
          formatFailureLog({
            reason: "rate_limited",
            engine: args.engine ?? regen.engine,
            engineNote: regen.modelLabel,
            detail,
            context: [...regenFailureContext(regen), `再開予定: ${formatResumeAt(rateLimitResumeAt(detail, now))}（日本時間）`],
            note: `${engineLabel(args.engine ?? regen.engine)}の使用量上限。失敗として確定せず制限待ちにし、再開予定時刻に自動で再開します。`,
          }),
        );
      } else {
        await db
          .update(schema.regenerations)
          .set({ status: "failed", error: detail ? `${reason}: ${detail}` : reason, finishedAt: new Date() })
          .where(eq(schema.regenerations.id, regen.id));
        await appendRegenerationLog(
          db,
          regen,
          "失敗",
          formatFailureLog({
            reason: reason,
            engine: args.engine ?? regen.engine,
            engineNote: regen.modelLabel,
            detail,
            context: regenFailureContext(regen),
          }),
        );
      }
      if (reason === "auth_error") {
        const name = await targetLabel(db, regen.targetKind, regen.targetId, "request");
        await notifyAuthFailure(db, `${name}の再生成`, args.engine ?? regen.engine);
      } else if (reason !== "rate_limited") {
        await notifyRegenerationFailed(db, regen, reason, detail);
      }
      invalidateGenerationQueries(ctx, undefined, [["regenHistory"]]);
      return { ok: true };
    },
  }),

  getRegenerationHistory: defineAction({
    description: "再生成履歴を返します: 対象バッチの連番0（元の生成）と各再生成候補を、日時・モデル名・状態・採用状態つきで返します。あわせて、選び直した時に破棄される「続き」の発言数・バッチ数と、処理中／待機中の生成があるかどうかも返します（確認ウィンドウの表示判定用）。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      request_id: z.number().int().positive(),
    }),
    response: z.object({
      candidates: z.array(regenCandidateOut),
      following_message_count: z.number(),
      following_batch_count: z.number(),
      has_following: z.boolean(),
      has_active_following_requests: z.boolean(),
      running: z.boolean(),
      can_regenerate: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepRegenTimeouts(db);
      const reqRows = await db.select().from(schema.replyRequests).where(eq(schema.replyRequests.id, args.request_id));
      const req = reqRows[0];
      if (!req || req.targetKind !== args.target_kind || req.targetId !== args.target_id) {
        throw new Error("対象の生成バッチが見つかりません。");
      }
      await ensureOriginalRegeneration(db, req);
      const rows = await db
        .select()
        .from(schema.regenerations)
        .where(eq(schema.regenerations.requestId, req.id))
        .orderBy(asc(schema.regenerations.seqNo), asc(schema.regenerations.id));
      const candidates = rows.map((r) => ({
        id: r.id,
        seq_no: r.seqNo,
        engine: r.engine,
        model: r.model,
        model_label: r.modelLabel,
        non_isolated: r.nonIsolated === 1,
        web_search: r.webSearch === 1,
        status: r.status,
        error: r.error,
        created_at: (r.finishedAt ?? r.createdAt).toISOString(),
        adopted: r.adopted === 1,
        orphaned: r.orphaned === 1,
        context_source: r.contextSource,
        settings_sources: parseSettingsEntries(r.settingsJson).map((e) => e.source),
        messages: parseParsedLines(r.parsedJson).map((l) => ({
          kind: l.kind,
          speaker_name: l.speaker_name,
          body: l.body,
          is_loud: l.is_loud,
        })),
        choices: parseJsonStringArray(r.choicesJson),
      }));
      // 続きの範囲: バッチの最後の発言より後の全発言。
      let followingMessageCount = 0;
      let followingBatchCount = 0;
      let batchEnd = -1;
      if (args.target_kind === "chat") {
        const msgs = await db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.characterId, args.target_id))
          .orderBy(asc(schema.messages.seq));
        const batch = msgs.filter((m) => m.requestId === req.id && m.speaker === "character");
        if (batch.length) batchEnd = batch[batch.length - 1]!.seq;
        const following = msgs.filter((m) => m.seq > batchEnd);
        followingMessageCount = following.length;
        const reqIds = new Set(following.map((m) => m.requestId).filter((x): x is number => x != null));
        followingBatchCount = reqIds.size;
      } else {
        const msgs = await db
          .select()
          .from(schema.groupMessages)
          .where(eq(schema.groupMessages.groupId, args.target_id))
          .orderBy(asc(schema.groupMessages.seq));
        const batch = msgs.filter((m) => m.requestId === req.id);
        if (batch.length) batchEnd = batch[batch.length - 1]!.seq;
        const following = msgs.filter((m) => m.seq > batchEnd);
        followingMessageCount = following.length;
        const reqIds = new Set(following.map((m) => m.requestId).filter((x): x is number => x != null));
        followingBatchCount = reqIds.size;
      }
      const activeFollowing = await db
        .select({ id: schema.replyRequests.id })
        .from(schema.replyRequests)
        .where(
          and(
            eq(schema.replyRequests.targetKind, args.target_kind),
            eq(schema.replyRequests.targetId, args.target_id),
            gt(schema.replyRequests.id, req.id),
            inArray(schema.replyRequests.status, ["pending", "processing", "auth_wait", "rate_wait"]),
          ),
        );
      const runningRows = await db
        .select({ id: schema.regenerations.id })
        .from(schema.regenerations)
        .where(
          and(
            eq(schema.regenerations.targetKind, args.target_kind),
            eq(schema.regenerations.targetId, args.target_id),
            inArray(schema.regenerations.status, ["pending", "processing", "auth_wait", "rate_wait"]),
          ),
        );
      const info = await regenBatchInfo(db, args.target_kind, args.target_id, [req.id]);
      return {
        candidates,
        following_message_count: followingMessageCount,
        following_batch_count: followingBatchCount,
        has_following: followingMessageCount > 0 || activeFollowing.length > 0,
        has_active_following_requests: activeFollowing.length > 0,
        running: runningRows.length > 0,
        can_regenerate: info.get(req.id)?.can_regenerate ?? false,
      };
    },
  }),

  adoptRegeneration: defineAction({
    description: "再生成候補を選び直します: 対象バッチの発言を、その候補のテキストで丸ごと置き換えます（request_id は変えません）。バッチより後に続きが存在する場合は、その続き（後の利用者発言・自動生成分を含む全て）を破棄します。破棄の前に破棄記録へJSONで残し、続きの範囲の処理中／待機中リクエストは取り消します。続きの範囲のバッチの再生成候補とレビュー記録は削除せず「対象が破棄済み」の印を付けます。置き換え・破棄で消える発言の生成待ち／生成中の音声仕事は取り消します。そのチャットの音声が自動生成（実効モード auto）の場合は、通常の返信生成と同じく置き換え後のバッチの音声仕事を自動で作り、自動再生ONの端末では音声生成が終わるまで本文を伏せて音声生成待ちに戻します（声が無い・SE再生モード・ツール無しの分は仕事を作らず、そのまま表示・再生へ進みます）。再生成・スケジューラ・通知などの副作用は起こしません。",
    request: z.object({ regeneration_id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), discarded_messages: z.number(), discarded_batches: z.number() }),
    // 音声自動生成の可否判定（checkVoiceAvailability）と仲介起動時の
    // パス解決（resolveMediatorPaths）に privileged を使う。
    privileged: [privileged.checkVoiceAvailability, privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      await sweepRegenTimeouts(db);
      const rows = await db.select().from(schema.regenerations).where(eq(schema.regenerations.id, args.regeneration_id));
      const regen = rows[0];
      if (!regen) throw new Error("再生成の候補が見つかりません。");
      if (regen.status !== "done") throw new Error("生成が終わっていない候補は選び直せません。");
      if (regen.orphaned === 1) throw new Error("対象が破棄済みの候補は選び直せません。");
      const kind = regen.targetKind;
      const targetId = regen.targetId;
      // 排他制御: 対象バッチ以降のいずれかで再生成が実行中なら選び直せない
      // （保守的に、同じ会話の実行中再生成があれば全て不可とする）。
      const running = await db
        .select({ id: schema.regenerations.id })
        .from(schema.regenerations)
        .where(
          and(
            eq(schema.regenerations.targetKind, kind),
            eq(schema.regenerations.targetId, targetId),
            inArray(schema.regenerations.status, ["pending", "processing", "auth_wait", "rate_wait"]),
          ),
        );
      if (running.length) throw new Error("再生成の実行中は選び直しできません。終わるまでお待ちください。");
      if (await isRegenLocked(db, kind, targetId)) throw new Error("別の選び直しを適用中です。少し待ってからお試しください。");
      const reqRows = await db.select().from(schema.replyRequests).where(eq(schema.replyRequests.id, regen.requestId));
      const req = reqRows[0];
      if (!req) throw new Error("対象の生成バッチが見つかりません。");
      const lines = parseParsedLines(regen.parsedJson);
      if (!lines.length) throw new Error("候補のテキストが空のため、選び直せません。");
      await setRegenLock(db, kind, targetId);
      try {
        // バッチと続きの範囲を確定する。
        type BatchRow = { id: number; seq: number; createdAt: Date; segmentNo: number; noHistory: number };
        let allMsgs: { id: number; seq: number; requestId: number | null }[] = [];
        let batch: BatchRow[] = [];
        let followingJson: unknown[] = [];
        let followingIds: number[] = [];
        let followingReqIds: number[] = [];
        let batchStart = 0;
        let batchEnd = -1;
        // 破棄する続きの最大区間番号。現在の区間がその中にある場合は、
        // 採用後に現在の区間を入れ替えたバッチの区間へ戻す（戻さないと
        // 次の発言が消えた区間番号を持ち、不要な区切りの帯が出る）。
        let followingMaxSegment: number | null = null;
        // 音声自動生成の判定用（置き換え後のバッチへ仕事を作るか）。
        let targetVoiceMode: VoiceMode = "inherit";
        if (kind === "chat") {
          const msgs = await db
            .select()
            .from(schema.messages)
            .where(eq(schema.messages.characterId, targetId))
            .orderBy(asc(schema.messages.seq));
          allMsgs = msgs.map((m) => ({ id: m.id, seq: m.seq, requestId: m.requestId }));
          batch = msgs
            .filter((m) => m.requestId === req.id && m.speaker === "character")
            .map((m) => ({ id: m.id, seq: m.seq, createdAt: m.createdAt, segmentNo: m.segmentNo, noHistory: m.noHistory }));
          if (batch.length) {
            batchStart = batch[0]!.seq;
            batchEnd = batch[batch.length - 1]!.seq;
            const following = msgs.filter((m) => m.seq > batchEnd);
            followingIds = following.map((m) => m.id);
            followingReqIds = [...new Set(following.map((m) => m.requestId).filter((x): x is number => x != null))];
            followingMaxSegment = following.length ? Math.max(...following.map((m) => m.segmentNo)) : null;
            followingJson = following.map((m) => ({
              id: m.id, seq: m.seq, speaker: m.speaker, body: m.body, request_id: m.requestId,
              is_topic: m.isTopic === 1, segment_no: m.segmentNo, created_at: m.createdAt.toISOString(),
            }));
          }
        } else {
          const msgs = await db
            .select()
            .from(schema.groupMessages)
            .where(eq(schema.groupMessages.groupId, targetId))
            .orderBy(asc(schema.groupMessages.seq));
          allMsgs = msgs.map((m) => ({ id: m.id, seq: m.seq, requestId: m.requestId }));
          batch = msgs
            .filter((m) => m.requestId === req.id)
            .map((m) => ({ id: m.id, seq: m.seq, createdAt: m.createdAt, segmentNo: m.segmentNo, noHistory: m.noHistory }));
          if (batch.length) {
            batchStart = batch[0]!.seq;
            batchEnd = batch[batch.length - 1]!.seq;
            const following = msgs.filter((m) => m.seq > batchEnd);
            followingIds = following.map((m) => m.id);
            followingReqIds = [...new Set(following.map((m) => m.requestId).filter((x): x is number => x != null))];
            followingMaxSegment = following.length ? Math.max(...following.map((m) => m.segmentNo)) : null;
            followingJson = following.map((m) => ({
              id: m.id, seq: m.seq, kind: m.kind, character_id: m.characterId, speaker_name: m.speakerName,
              body: m.body, request_id: m.requestId, user_authored: m.userAuthored === 1,
              is_topic: m.isTopic === 1, segment_no: m.segmentNo, created_at: m.createdAt.toISOString(),
            }));
          }
        }
        if (!batch.length) throw new Error("対象バッチの発言が見つかりません。");
        void allMsgs;
        // 続きの範囲の処理中／待機中リクエスト（取り消す）。
        const activeFollowing = await db
          .select()
          .from(schema.replyRequests)
          .where(
            and(
              eq(schema.replyRequests.targetKind, kind),
              eq(schema.replyRequests.targetId, targetId),
              gt(schema.replyRequests.id, req.id),
              inArray(schema.replyRequests.status, ["pending", "processing", "auth_wait", "rate_wait"]),
            ),
          );
        const discardedBatches = followingReqIds.length;
        const newEnd = batchStart + lines.length - 1;
        const choices = parseJsonStringArray(regen.choicesJson).slice(0, 2);
        const stmts: BatchItem<"sqlite">[] = [];
        // 破棄記録（破棄対象の発言をJSON化して残す）。
        stmts.push(
          db.insert(schema.discardRecords).values({
            targetKind: kind,
            targetId,
            requestId: req.id,
            regenerationId: regen.id,
            discardedJson: JSON.stringify({
              messages: followingJson,
              cancelled_request_ids: activeFollowing.map((r) => r.id),
            }),
            messageCount: followingIds.length,
            batchCount: discardedBatches,
          }),
        );
        for (const r of activeFollowing) {
          stmts.push(
            db
              .update(schema.replyRequests)
              .set({ status: "cancelled", finishedAt: new Date() })
              .where(eq(schema.replyRequests.id, r.id)),
          );
        }
        // 続きの範囲のバッチの再生成候補とレビュー記録は、削除せず
        // 「対象が破棄済み」の印を付けて残す。
        if (followingReqIds.length) {
          stmts.push(
            db.update(schema.regenerations).set({ orphaned: 1 }).where(inArray(schema.regenerations.requestId, followingReqIds)),
          );
        }
        if (followingIds.length) {
          stmts.push(
            db
              .update(schema.reviews)
              .set({ orphaned: 1 })
              .where(
                and(
                  eq(schema.reviews.targetKind, kind),
                  eq(schema.reviews.targetId, targetId),
                  inArray(schema.reviews.messageId, followingIds),
                ),
              ),
          );
        }
        // 続きの発言の物理削除と、バッチ発言の削除。
        if (kind === "chat") {
          if (followingIds.length) {
            stmts.push(db.delete(schema.messages).where(inArray(schema.messages.id, followingIds)));
          }
          stmts.push(db.delete(schema.messages).where(inArray(schema.messages.id, batch.map((b) => b.id))));
          // 入れ替え後の発言: 元バッチの時刻・区間を引き継ぎ、並び順を維持する。
          lines.forEach((l, i) => {
            const orig = batch[Math.min(i, batch.length - 1)]!;
            stmts.push(
              db.insert(schema.messages).values({
                characterId: targetId,
                speaker: "character",
                body: l.body,
                isLoud: l.is_loud ? 1 : 0,
                seq: batchStart + i,
                requestId: req.id,
                noHistory: i === 0 ? orig.noHistory : 0,
                segmentNo: orig.segmentNo,
                createdAt: orig.createdAt,
              }),
            );
          });
          const c = await findCharacter(db, targetId);
          if (c) targetVoiceMode = c.voiceMode;
          if (c) {
            const upd: { nextSeq?: number; lastReadSeq?: number; currentSegmentNo?: number } = {};
            if (newEnd >= c.nextSeq) upd.nextSeq = newEnd + 1;
            // 既読位置が入れ替えたバッチ内や破棄された続きを指していたら、
            // 入れ替えたバッチの末尾へ寄せる。
            if (c.lastReadSeq >= batchStart) upd.lastReadSeq = newEnd;
            if (followingMaxSegment != null && c.currentSegmentNo === followingMaxSegment) {
              upd.currentSegmentNo = batch[batch.length - 1]!.segmentNo;
            }
            if (Object.keys(upd).length) {
              stmts.push(db.update(schema.characters).set(upd).where(eq(schema.characters.id, targetId)));
            }
          }
        } else {
          if (followingIds.length) {
            stmts.push(db.delete(schema.groupMessages).where(inArray(schema.groupMessages.id, followingIds)));
          }
          stmts.push(db.delete(schema.groupMessages).where(inArray(schema.groupMessages.id, batch.map((b) => b.id))));
          lines.forEach((l, i) => {
            const orig = batch[Math.min(i, batch.length - 1)]!;
            stmts.push(
              db.insert(schema.groupMessages).values({
                groupId: targetId,
                kind: (l.kind === "narration" ? "narration" : l.kind === "raw" ? "raw" : "character") as "character" | "raw" | "narration",
                characterId: l.character_id,
                // 過去のゲスト発言のアイコン表示用: 候補の parsed に
                // 残したゲストのキャラIDもそのまま引き継ぐ（旧候補の
                // parsed には無いため、その場合は null）。
                guestCharacterId: l.guest_character_id ?? null,
                speakerName: l.speaker_name,
                body: l.body,
                isLoud: l.is_loud ? 1 : 0,
                seq: batchStart + i,
                requestId: req.id,
                noHistory: i === 0 ? orig.noHistory : 0,
                segmentNo: orig.segmentNo,
                createdAt: orig.createdAt,
              }),
            );
          });
          const grows = await db.select().from(schema.groups).where(eq(schema.groups.id, targetId));
          const g = grows[0];
          if (g) targetVoiceMode = g.voiceMode;
          if (g) {
            const upd: { nextSeq?: number; lastReadSeq?: number; pendingChoices?: string; currentSegmentNo?: number } = {
              // 自参加の選択肢は、採用候補の選択肢で置き換える（無ければ消去）。
              pendingChoices: JSON.stringify(choices),
            };
            if (newEnd >= g.nextSeq) upd.nextSeq = newEnd + 1;
            if (g.lastReadSeq >= batchStart) upd.lastReadSeq = newEnd;
            if (followingMaxSegment != null && g.currentSegmentNo === followingMaxSegment) {
              upd.currentSegmentNo = batch[batch.length - 1]!.segmentNo;
            }
            stmts.push(db.update(schema.groups).set(upd).where(eq(schema.groups.id, targetId)));
          }
        }
        // 採用フラグの付け替え（同じバッチの他の候補は外す）。
        stmts.push(
          db.update(schema.regenerations).set({ adopted: 0 }).where(eq(schema.regenerations.requestId, req.id)),
          db
            .update(schema.regenerations)
            .set({ adopted: 1, adoptedAt: new Date() })
            .where(eq(schema.regenerations.id, regen.id)),
        );
        // 置き換え・破棄で消える発言の音声仕事は取り消す。残すと
        // 消えた本文の音声を生成し続け、自動生成分は同じバッチの
        // 表示保留の根拠にもなってしまう。
        const removedIds = [...batch.map((b) => b.id), ...followingIds];
        stmts.push(
          db
            .update(schema.voiceJobs)
            .set({
              ...VOICE_JOB_TERMINAL_SCRUB,
              status: "cancelled",
              errorKind: "stale",
              errorDetail: "選び直しで発言が置き換え・破棄されたため取り消しました",
              finishedAt: new Date(),
            })
            .where(
              and(
                eq(schema.voiceJobs.targetType, kind === "chat" ? "dm" : "group"),
                eq(schema.voiceJobs.targetId, targetId),
                inArray(schema.voiceJobs.messageId, removedIds),
                inArray(schema.voiceJobs.status, ["pending", "running"]),
              ),
            ),
        );
        // 音声自動生成の対象なら、通常の返信生成と同じく本文の
        // 置き換えと同じバッチで「仕事を作る直前」の印を立てる。
        // 自動再生ONの端末で、仕事作成前に新しい本文だけが見えて
        // 音声なしの自動再生が始まってしまう隙間を作らないため。
        // 保留の期限判定は finished_at 基準のため、古いバッチの
        // 選び直しでも印が効くよう finished_at も今へ寄せる
        // （このバッチの本文が確定した時刻として扱う）。
        const voiceSettings = await readVoiceSettings(db);
        const voiceAuto =
          voiceSettings.enabled && resolveVoiceMode(voiceSettings, targetVoiceMode) === "auto";
        if (voiceAuto) {
          stmts.push(
            db
              .update(schema.replyRequests)
              .set({ voiceAutoPending: 1, finishedAt: new Date() })
              .where(eq(schema.replyRequests.id, req.id)),
          );
        }
        const [first, ...rest] = stmts;
        if (first) await db.batch([first, ...rest]);
        // 置き換え後のバッチの音声を自動生成する。仕事が作れた分は
        // 生成待ち仕事自体が表示保留の根拠になり、作れなかった分
        // （声が無い・SE・ツール無し等）は印が下りてそのまま
        // 表示・自動再生へ進む。生成は仲介を起こしてすぐ始める。
        if (voiceAuto) {
          const created = await createAutoVoiceJobsForReply(ctx, db, kind, targetId, req.id);
          if (created > 0) {
            await kickMediator(ctx, db, 0, {
              force: true,
              dedupeKey: dedupeBucketKey("chara-mediator-voice"),
            });
          }
        }
        invalidateGenerationQueries(ctx, undefined, [["regenHistory"]]);
        return { ok: true, discarded_messages: followingIds.length, discarded_batches: discardedBatches };
      } finally {
        await clearRegenLock(db, kind, targetId);
      }
    },
  }),

  deleteBatchAndFollowing: defineAction({
    description: "レビューモード用: 対象の生成バッチと、その後の会話をすべて削除します。バッチのきっかけになった利用者発言（そのバッチのリクエスト対象になった送信メッセージ）も含め、その発言以降の全発言（後の利用者発言・自動生成分を含む）を物理削除し、削除の前に破棄記録へJSONで残します（選び直しを伴わない削除のため regeneration_id は 0 を記録します）。自動生成（origin=auto）のバッチにはきっかけの利用者発言が無いため、従来通りバッチ先頭から削除します。範囲より後の処理中／待機中リクエストは取り消し、範囲内のバッチの再生成候補とレビュー記録は削除せず「対象が破棄済み」の印を付けます。グループの自参加の選択肢は消去します。再生成・スケジューラ・通知などの副作用は起こしません。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      request_id: z.number().int().positive(),
    }),
    response: z.object({ ok: z.boolean(), deleted_messages: z.number(), deleted_batches: z.number() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      await sweepRegenTimeouts(db);
      const kind = args.target_kind;
      const targetId = args.target_id;
      const reqRows = await db.select().from(schema.replyRequests).where(eq(schema.replyRequests.id, args.request_id));
      const req = reqRows[0];
      if (!req || req.targetKind !== kind || req.targetId !== targetId) {
        throw new Error("対象の生成バッチが見つかりません。");
      }
      // 排他制御: 選び直しと同じく、同じ会話で再生成が実行中なら削除できない。
      const running = await db
        .select({ id: schema.regenerations.id })
        .from(schema.regenerations)
        .where(
          and(
            eq(schema.regenerations.targetKind, kind),
            eq(schema.regenerations.targetId, targetId),
            inArray(schema.regenerations.status, ["pending", "processing", "auth_wait", "rate_wait"]),
          ),
        );
      if (running.length) throw new Error("再生成の実行中は削除できません。終わるまでお待ちください。");
      if (await isRegenLocked(db, kind, targetId)) throw new Error("別の選び直しを適用中です。少し待ってからお試しください。");
      await setRegenLock(db, kind, targetId);
      try {
        // 削除範囲: バッチのきっかけになった利用者発言以降の全発言。により、その送信メッセージ
        // 自身も含めて削除する。きっかけ発言の特定は、リクエスト対象の
        // 定義（chatRequestTargets / groupRequestTargets と同じ範囲:
        // 前回 done の upto_seq より後〜このリクエストの upto_seq まで）を
        // 正とする。自動生成（origin="auto"）にはきっかけ発言が無いので
        // 対象にしない。範囲で特定できない場合は、バッチ直前に連続する
        // 利用者発言をきっかけとみなすフォールバックで補う。
        let deleteIds: number[] = [];
        let deleteReqIds: number[] = [];
        let deleteJson: unknown[] = [];
        let batchStart = -1;
        let deleteStart = -1;
        // 削除範囲の最大区間と、残る末尾発言の区間。現在の区間が
        // 削除範囲にある場合は、削除後に現在の区間を残る末尾へ戻す
        // （選び直しの採用と同じ理由）。
        let deleteMaxSegment: number | null = null;
        let remainingLastSegment = 1;
        const prevDoneUpto = await lastDoneUpto(db, kind, targetId, { beforeRequestId: req.id });
        if (kind === "chat") {
          const msgs = await db
            .select()
            .from(schema.messages)
            .where(eq(schema.messages.characterId, targetId))
            .orderBy(asc(schema.messages.seq));
          const batch = msgs.filter((m) => m.requestId === req.id && m.speaker === "character");
          if (!batch.length) throw new Error("対象バッチの発言が見つかりません。");
          batchStart = batch[0]!.seq;
          deleteStart = batchStart;
          if (req.origin !== "auto") {
            const triggers = msgs.filter(
              (m) => m.speaker === "user" && m.seq > prevDoneUpto && m.seq <= req.uptoSeq && m.seq < batchStart,
            );
            if (triggers.length) {
              deleteStart = Math.min(...triggers.map((m) => m.seq));
            } else {
              // フォールバック: バッチ直前に連続する利用者発言。
              const batchIdx = msgs.findIndex((m) => m.seq === batchStart);
              let i = batchIdx;
              while (i > 0) {
                const prev = msgs[i - 1]!;
                if (prev.speaker === "user" && prev.requestId == null) {
                  deleteStart = prev.seq;
                  i--;
                } else break;
              }
            }
          }
          const range = msgs.filter((m) => m.seq >= deleteStart);
          deleteMaxSegment = range.length ? Math.max(...range.map((m) => m.segmentNo)) : null;
          remainingLastSegment = msgs.filter((m) => m.seq < deleteStart).at(-1)?.segmentNo ?? 1;
          deleteIds = range.map((m) => m.id);
          deleteReqIds = [...new Set(range.map((m) => m.requestId).filter((x): x is number => x != null))];
          deleteJson = range.map((m) => ({
            id: m.id, seq: m.seq, speaker: m.speaker, body: m.body, request_id: m.requestId,
            is_topic: m.isTopic === 1, segment_no: m.segmentNo, created_at: m.createdAt.toISOString(),
          }));
        } else {
          const msgs = await db
            .select()
            .from(schema.groupMessages)
            .where(eq(schema.groupMessages.groupId, targetId))
            .orderBy(asc(schema.groupMessages.seq));
          const batch = msgs.filter((m) => m.requestId === req.id);
          if (!batch.length) throw new Error("対象バッチの発言が見つかりません。");
          batchStart = batch[0]!.seq;
          deleteStart = batchStart;
          const isUserOriginated = (m: (typeof msgs)[number]) =>
            (m.kind === "user" && m.aiAuthored !== 1) || (m.kind === "character" && m.userAuthored === 1);
          if (req.origin !== "auto") {
            const triggers = msgs.filter(
              (m) => isUserOriginated(m) && m.seq > prevDoneUpto && m.seq <= req.uptoSeq && m.seq < batchStart,
            );
            if (triggers.length) {
              deleteStart = Math.min(...triggers.map((m) => m.seq));
            } else {
              const batchIdx = msgs.findIndex((m) => m.seq === batchStart);
              let i = batchIdx;
              while (i > 0) {
                const prev = msgs[i - 1]!;
                if (isUserOriginated(prev) && prev.requestId == null) {
                  deleteStart = prev.seq;
                  i--;
                } else break;
              }
            }
          }
          const range = msgs.filter((m) => m.seq >= deleteStart);
          deleteMaxSegment = range.length ? Math.max(...range.map((m) => m.segmentNo)) : null;
          remainingLastSegment = msgs.filter((m) => m.seq < deleteStart).at(-1)?.segmentNo ?? 1;
          deleteIds = range.map((m) => m.id);
          deleteReqIds = [...new Set(range.map((m) => m.requestId).filter((x): x is number => x != null))];
          deleteJson = range.map((m) => ({
            id: m.id, seq: m.seq, kind: m.kind, character_id: m.characterId, speaker_name: m.speakerName,
            body: m.body, request_id: m.requestId, user_authored: m.userAuthored === 1,
            is_topic: m.isTopic === 1, segment_no: m.segmentNo, created_at: m.createdAt.toISOString(),
          }));
        }
        // 範囲より後の処理中／待機中リクエスト（取り消す）。
        const activeFollowing = await db
          .select()
          .from(schema.replyRequests)
          .where(
            and(
              eq(schema.replyRequests.targetKind, kind),
              eq(schema.replyRequests.targetId, targetId),
              gt(schema.replyRequests.id, req.id),
              inArray(schema.replyRequests.status, ["pending", "processing", "auth_wait", "rate_wait"]),
            ),
          );
        const stmts: BatchItem<"sqlite">[] = [];
        // 破棄記録（削除対象の発言をJSON化して残す）。
        stmts.push(
          db.insert(schema.discardRecords).values({
            targetKind: kind,
            targetId,
            requestId: req.id,
            regenerationId: 0,
            discardedJson: JSON.stringify({
              messages: deleteJson,
              cancelled_request_ids: activeFollowing.map((r) => r.id),
              via: "delete_button",
            }),
            messageCount: deleteIds.length,
            batchCount: deleteReqIds.length,
          }),
        );
        for (const r of activeFollowing) {
          stmts.push(
            db
              .update(schema.replyRequests)
              .set({ status: "cancelled", finishedAt: new Date() })
              .where(eq(schema.replyRequests.id, r.id)),
          );
        }
        // 範囲内のバッチの再生成候補とレビュー記録は、削除せず
        // 「対象が破棄済み」の印を付けて残す。
        if (deleteReqIds.length) {
          stmts.push(
            db.update(schema.regenerations).set({ orphaned: 1 }).where(inArray(schema.regenerations.requestId, deleteReqIds)),
          );
        }
        if (deleteIds.length) {
          stmts.push(
            db
              .update(schema.reviews)
              .set({ orphaned: 1 })
              .where(
                and(
                  eq(schema.reviews.targetKind, kind),
                  eq(schema.reviews.targetId, targetId),
                  inArray(schema.reviews.messageId, deleteIds),
                ),
              ),
          );
        }
        // 発言の物理削除と、既読位置・選択肢の後始末。
        if (kind === "chat") {
          stmts.push(db.delete(schema.messages).where(inArray(schema.messages.id, deleteIds)));
          const c = await findCharacter(db, targetId);
          if (c) {
            const upd: { lastReadSeq?: number; currentSegmentNo?: number } = {};
            if (c.lastReadSeq >= deleteStart) upd.lastReadSeq = deleteStart - 1;
            if (deleteMaxSegment != null && c.currentSegmentNo === deleteMaxSegment) {
              upd.currentSegmentNo = remainingLastSegment;
            }
            if (Object.keys(upd).length) {
              stmts.push(db.update(schema.characters).set(upd).where(eq(schema.characters.id, targetId)));
            }
          }
        } else {
          stmts.push(db.delete(schema.groupMessages).where(inArray(schema.groupMessages.id, deleteIds)));
          const grows = await db.select().from(schema.groups).where(eq(schema.groups.id, targetId));
          const g = grows[0];
          if (g) {
            const upd: { lastReadSeq?: number; pendingChoices: string; currentSegmentNo?: number } = {
              // 自参加の選択肢は、削除した末尾の生成に属するため消去する。
              pendingChoices: "[]",
            };
            if (g.lastReadSeq >= deleteStart) upd.lastReadSeq = deleteStart - 1;
            if (deleteMaxSegment != null && g.currentSegmentNo === deleteMaxSegment) {
              upd.currentSegmentNo = remainingLastSegment;
            }
            stmts.push(db.update(schema.groups).set(upd).where(eq(schema.groups.id, targetId)));
          }
        }
        const [first, ...rest] = stmts;
        if (first) await db.batch([first, ...rest]);
        invalidateGenerationQueries(ctx, undefined, [["regenHistory"]]);
        return { ok: true, deleted_messages: deleteIds.length, deleted_batches: deleteReqIds.length };
      } finally {
        await clearRegenLock(db, kind, targetId);
      }
    },
  }),

  exportRegenerations: defineAction({
    description: "分析用: 再生成の記録（regenerations）をJSONで書き出します。対象（target_kind / target_id）で絞れます。モデル名・設定スナップショットとハッシュ・文脈の出どころ・プロンプト全文・生レスポンス・解析後の発言列・採用状態まで含みます。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]).optional(),
      target_id: z.number().int().positive().optional(),
    }),
    response: z.object({ json: z.string(), count: z.number() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const conds = [];
      if (args.target_kind) conds.push(eq(schema.regenerations.targetKind, args.target_kind));
      if (args.target_id) conds.push(eq(schema.regenerations.targetId, args.target_id));
      const rows = await db
        .select()
        .from(schema.regenerations)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(asc(schema.regenerations.id))
        .limit(1000);
      const out = rows.map((r) => ({
        id: r.id,
        request_id: r.requestId,
        target_kind: r.targetKind,
        target_id: r.targetId,
        session_id: r.sessionId,
        seq_no: r.seqNo,
        engine: r.engine,
        model: r.model,
        model_label: r.modelLabel,
        non_isolated: r.nonIsolated === 1,
        web_search: r.webSearch === 1,
        settings: parseSettingsEntries(r.settingsJson),
        settings_hash: r.settingsHash,
        context_snapshot_id: r.contextSnapshotId,
        context_hash: r.contextHash,
        context_source: r.contextSource,
        prompt: r.promptText,
        raw_response: r.rawResponse,
        parsed: parseParsedLines(r.parsedJson),
        choices: parseJsonStringArray(r.choicesJson),
        status: r.status,
        error: r.error,
        gen_params: r.genParams,
        template_hash: r.templateHash,
        adopted: r.adopted === 1,
        adopted_at: r.adoptedAt ? r.adoptedAt.toISOString() : null,
        orphaned: r.orphaned === 1,
        started_at: r.startedAt ? r.startedAt.toISOString() : null,
        finished_at: r.finishedAt ? r.finishedAt.toISOString() : null,
        created_at: r.createdAt.toISOString(),
      }));
      return { json: JSON.stringify(out, null, 2), count: out.length };
    },
  }),
};
