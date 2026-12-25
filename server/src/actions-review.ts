import { defineAction, z } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, asc, eq, inArray } from "drizzle-orm";
import * as schema from "./schema";
import { okResponse } from "./action-shared";
import { addAppLog } from "./app-log";
import { getDb, getCharacterOrThrow, findCharacter, parseJsonRecord } from "./core";
import { parseAvatarProfile } from "./profile";
import { sweepReviewTimeouts, reviewHistoryEntryOut, reviewHistoryEntry, applyProfileToCharacter, reviewKindLabelPrefix } from "./reviews";
import { collectDiff, parseRevisionDiff, type DiffEntry } from "./diff";
import { SETTINGS_GUIDE, TIDY_REVIEW_FEEDBACK } from "./settings-guide";
import { runSignalAll } from "./signal";
import { countGarbleInValue, garbleDetail, garbleRepairNote, isSmallGarble, repairGarbledValue } from "./json-fix";
import { notifyErrorStopped } from "./notify";
export const reviewActions = {

  submitReview: defineAction({
    description: "レビューを登録します: キャラの発言（1対1またはグループ）を指定し、グッド／バッドの評価とあわせて保存します。バッドは従来通り設定と異なっている点の指摘（必須）を保存し、見直し処理の開始は signalAll と同一の共通経路（runSignalAll）を通します（設計書 v1.5）。見直しで差分が出た場合は自動適用せず承認待ち（status=awaiting_approval）になり、利用者が承認して初めて設定へ適用されます。グッドは良かった理由（feedback、必須: プルダウンのプリセット文言か「自分で入力」の自由記入）を記録するだけで設定の見直しは行わず、レビューは status=good で即完了し、見直しの対象にはなりません。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      message_id: z.number().int().positive(),
      // グッド／バッドの二択: 送信前に利用者が選ぶ評価。
      verdict: z.enum(["good", "bad"]),
      // バッドでは改善点の指摘、グッドでは良かった理由。どちらも必須で、
      // ハンドラで検証する（グッドの理由は後から集計できるよう必ず残す）。
      feedback: z.string().trim().max(2000),
    }),
    response: z.object({ review_id: z.number() }),
    // 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepReviewTimeouts(db);
      if (args.verdict === "bad" && !args.feedback) {
        throw new Error("指摘を入力してください。");
      }
      if (args.verdict === "good" && !args.feedback) {
        throw new Error("良かった理由を選んでください。");
      }
      let characterId: number;
      let messageBody: string;
      if (args.target_kind === "chat") {
        const rows = await db.select().from(schema.messages).where(eq(schema.messages.id, args.message_id));
        const m = rows[0];
        if (!m || m.characterId !== args.target_id || m.speaker !== "character") {
          throw new Error("レビュー対象の発言が見つかりません（キャラクターの発言だけが対象です）");
        }
        characterId = m.characterId;
        messageBody = m.body;
      } else {
        const rows = await db.select().from(schema.groupMessages).where(eq(schema.groupMessages.id, args.message_id));
        const m = rows[0];
        if (!m || m.groupId !== args.target_id || m.kind !== "character" || m.characterId == null) {
          throw new Error("レビュー対象の発言が見つかりません（キャラクターの発言だけが対象です）");
        }
        characterId = m.characterId;
        messageBody = m.body;
      }
      const crows = await db.select().from(schema.characters).where(eq(schema.characters.id, characterId));
      if (!crows[0]) throw new Error("対象のキャラクターが見つかりません");
      const isGood = args.verdict === "good";
      const ins = await db
        .insert(schema.reviews)
        .values({
          characterId,
          targetKind: args.target_kind,
          targetId: args.target_id,
          messageId: args.message_id,
          messageBody,
          feedback: args.feedback,
          verdict: args.verdict,
          // グッドは記録専用: 見直しを走らせないため pending にはせず、
          // 登録時点で完了状態（good）にする。バッドは従来通り pending。
          status: isGood ? "good" : "pending",
          ...(isGood ? { finishedAt: new Date() } : {}),
        })
        .returning({ id: schema.reviews.id });
      // 全体ログ: レビューの登録を、グッド／バッドの
      // 区別が分かる形で記録する。
      await addAppLog(
        db,
        "review",
        isGood ? `レビュー登録（グッド）: ${crows[0].displayName}` : `レビュー登録（バッド）: ${crows[0].displayName}`,
        isGood
          ? `対象の発言: ${messageBody}\n評価: グッド（設定の見直しは行いません）${args.feedback ? `\n良かった点: ${args.feedback}` : "\n良かった点: （記入なし）"}`
          : `対象の発言: ${messageBody}\n評価: バッド\n指摘: ${args.feedback}`,
        "character",
        characterId,
      );
      ctx.invalidateQueries();
      if (!isGood) {
        // 見直しの開始も signalAll と同一の共通経路を通す（未処理レビューが走査対象）。
        // グッドは見直しの対象が無いため起動しない。
        await runSignalAll(ctx, db);
      }
      return { review_id: ins[0]!.id };
    },
  }),

  submitSettingsReview: defineAction({
    description: "設定全体へのレビューを登録します: 特定の発言ではなく、キャラクターの設定全体に対する指摘を保存します。見直し・差分記録は通常のレビューと同一の流れで処理され、差分があれば承認待ちになって承認後に適用されます（取り消しも承認後）。",
    request: z.object({
      character_id: z.number().int().positive(),
      feedback: z.string().trim().min(1).max(2000),
    }),
    response: z.object({ review_id: z.number() }),
    // 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepReviewTimeouts(db);
      const crows = await db.select().from(schema.characters).where(eq(schema.characters.id, args.character_id));
      const c = crows[0];
      if (!c) throw new Error("対象のキャラクターが見つかりません");
      const ins = await db
        .insert(schema.reviews)
        .values({
          characterId: c.id,
          targetKind: "settings",
          // 設定全体レビューでは対象はキャラ自身。発言は無いため messageId は null、
          // messageBody は空（履歴表示側は target_kind で見分ける）。
          targetId: c.id,
          messageId: null,
          messageBody: "",
          feedback: args.feedback,
          status: "pending",
        })
        .returning({ id: schema.reviews.id });
      await addAppLog(
        db,
        "review",
        `レビュー登録: ${c.displayName}`,
        `対象: 設定全体\n指摘: ${args.feedback}`,
        "character",
        c.id,
      );
      ctx.invalidateQueries();
      // 見直しの開始も signalAll と同一の共通経路を通す（未処理レビューが走査対象）。
      await runSignalAll(ctx, db);
      return { review_id: ins[0]!.id };
    },
  }),

  getSettingsGuide: defineAction({
    description: "キャラ設定の指示書（settings-guide.ts の SETTINGS_GUIDE 正本）の本文を返します。レビュー画面の「指示書に沿って整理」欄で、整理を実行する前に指示書の内容を確認するために使います。返る文面はレビュー・整理・生成用プロンプトで使われるものそのままです。",
    request: z.object({}),
    response: z.object({ guide: z.string() }),
    async handler() {
      return { guide: SETTINGS_GUIDE };
    },
  }),

  submitTidyReview: defineAction({
    description: "「指示書に沿って整理」を登録します: キャラ設定の指示書（settings-guide.ts）に沿って全欄の整理（削除・移動・圧縮・重複排除・関係の一元化）を行う見直しを登録します。整理は削除や移動を伴うため結果は自動適用せず、差分と改訂の意図を承認待ち（status=awaiting_approval）としてレビュー履歴に残し、approveReview で承認して初めて適用します（却下は rejectReview）。承認待ち自体は全レビュー共通の扱いです。同じキャラで整理が実行中・承認待ちの間は登録できません。",
    request: z.object({
      character_id: z.number().int().positive(),
    }),
    response: z.object({ review_id: z.number() }),
    // 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepReviewTimeouts(db);
      const crows = await db.select().from(schema.characters).where(eq(schema.characters.id, args.character_id));
      const c = crows[0];
      if (!c) throw new Error("対象のキャラクターが見つかりません");
      if (!c.sourceJson.trim()) {
        throw new Error("このキャラクターは設定データ（avatar-profile形式）を保持していないため、整理できません。");
      }
      // 二重登録の防止: 実行中・保留中・承認待ちの整理がある間は登録しない
      // （承認待ちの結果が古い設定を前提にしているため、重ねると適用時の
      // 前提が崩れる）。
      const active = await db
        .select({ id: schema.reviews.id, status: schema.reviews.status })
        .from(schema.reviews)
        .where(
          and(
            eq(schema.reviews.characterId, c.id),
            eq(schema.reviews.reviewKind, "tidy"),
            inArray(schema.reviews.status, ["pending", "processing", "auth_wait", "rate_wait", "awaiting_approval"]),
          ),
        );
      if (active.length) {
        throw new Error(
          active[0]!.status === "awaiting_approval"
            ? "承認待ちの整理があります。メインページの確認待ちセルかレビュー履歴で確認して、承認または却下してください。"
            : "整理が実行中です。終わってからレビュー履歴で確認してください。",
        );
      }
      const ins = await db
        .insert(schema.reviews)
        .values({
          characterId: c.id,
          reviewKind: "tidy",
          targetKind: "settings",
          targetId: c.id,
          messageId: null,
          messageBody: "",
          feedback: TIDY_REVIEW_FEEDBACK,
          status: "pending",
        })
        .returning({ id: schema.reviews.id });
      await addAppLog(
        db,
        "review",
        `レビュー登録（指示書整理）: ${c.displayName}`,
        `対象: 設定全体\n内容: ${TIDY_REVIEW_FEEDBACK}（結果は自動適用せず、承認待ちにします）`,
        "character",
        c.id,
      );
      ctx.invalidateQueries();
      await runSignalAll(ctx, db);
      return { review_id: ins[0]!.id };
    },
  }),

  // レビュー結果の承認・却下: レビューによる設定変更は
  // 経路によらず全て承認待ち（status=awaiting_approval）になり、承認
  // して初めて設定へ適用される。手動レビュー・設定全体レビュー・
  // 再レビュー・小説からのレビュー・指示書に沿って整理で共通。
  approveReview: defineAction({
    description: "承認待ちのレビュー結果を承認して設定へ適用します。レビューによる設定変更は、手動レビュー・設定全体レビュー・再レビュー・小説からのレビュー・指示書に沿って整理のいずれでも、差分があれば承認待ちになり、この承認で初めて適用されます。レビューの後に設定が変わっていた場合は、古い結果で上書きしないよう適用を拒否します（その場合は却下してレビューをやり直してください）。適用後はレビュー履歴から取り消せます。同じキャラで承認待ちの間待たされていた次のレビューがあれば、承認後に見直しが始まります。",
    request: z.object({ review_id: z.number().int().positive() }),
    response: okResponse,
    // 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.reviews).where(eq(schema.reviews.id, args.review_id));
      const rev = rows[0];
      if (!rev || rev.status !== "awaiting_approval") {
        throw new Error("承認待ちのレビューが見つかりません");
      }
      const revRows = await db
        .select()
        .from(schema.settingRevisions)
        .where(eq(schema.settingRevisions.reviewId, rev.id));
      const revision = revRows[0];
      if (!revision) throw new Error("レビューの結果が見つかりません");
      const c = await findCharacter(db, rev.characterId);
      if (!c) throw new Error("キャラクターが見つかりません");
      // 前提の確認: レビュー結果は見直し時点の設定（before_json）を前提に
      // 作られている。その後に手動編集・レビュー適用・取り込みで設定が
      // 変わっていたら、見直し後のJSONで上書きするとその変更が消える
      // ため拒否する。
      if (c.sourceJson !== revision.beforeJson) {
        throw new Error("レビューの後に設定が変わっているため、このレビュー結果は適用できません。却下して、もう一度レビューを実行してください。");
      }
      const profile = parseAvatarProfile(revision.afterJson);
      if (!profile) throw new Error("レビュー結果の設定JSONを読み取れませんでした");
      // 文字化け対策の導入前に承認待ちになった結果等、化けた設定は
      // そのまま適用しない（却下して見直しをやり直す）。
      if (countGarbleInValue(profile).chars) {
        throw new Error("レビュー結果の設定に文字化けが含まれているため、適用できません。却下して、もう一度レビューを実行してください。");
      }
      // 先に条件付き更新で承認を確定させる（却下側と同じ形）。同時に
      // 承認・却下が走った場合は0件になり、設定へ触れずに中止する。
      const res = await db
        .update(schema.reviews)
        .set({ status: "done", finishedAt: new Date() })
        .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "awaiting_approval")))
        .returning({ id: schema.reviews.id });
      if (!res.length) throw new Error("承認待ちのレビューが見つかりません");
      try {
        await applyProfileToCharacter(db, c, profile, revision.afterJson);
      } catch (e) {
        // 適用に失敗したら承認待ちへ戻し、再試行・却下できるようにする。
        await db
          .update(schema.reviews)
          .set({ status: "awaiting_approval", finishedAt: null })
          .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "done")));
        throw e;
      }
      const diffPaths = parseRevisionDiff(revision).map((d) => d.path).join("、");
      const kindLabel = reviewKindLabelPrefix(rev.reviewKind);
      await addAppLog(
        db,
        "review",
        `レビュー結果: ${c.displayName}（${kindLabel}承認して適用）`,
        `指摘: ${rev.feedback}\n結果: 承認され、設定へ適用されました。変更項目: ${diffPaths}${rev.intent ? `\n改訂の意図: ${rev.intent}` : ""}`,
        "review",
        rev.id,
      );
      await addAppLog(
        db,
        "settings",
        `キャラ設定を変更: ${c.displayName}`,
        `レビュー結果を承認して適用しました。変更項目: ${diffPaths}`,
        "review",
        rev.id,
      );
      ctx.invalidateQueries();
      // 承認待ちの間待たされていた同じキャラの次のレビューを開始させる。
      await runSignalAll(ctx, db);
      return { ok: true };
    },
  }),

  rejectReview: defineAction({
    description: "承認待ちのレビュー結果を却下します。設定は変更されず、差分と改訂の意図はレビュー履歴に却下として残ります。同じキャラで承認待ちの間待たされていた次のレビューがあれば、却下後に見直しが始まります。",
    request: z.object({ review_id: z.number().int().positive() }),
    response: okResponse,
    // 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.reviews).where(eq(schema.reviews.id, args.review_id));
      const rev = rows[0];
      if (!rev || rev.status !== "awaiting_approval") {
        throw new Error("承認待ちのレビューが見つかりません");
      }
      const res = await db
        .update(schema.reviews)
        .set({ status: "rejected", finishedAt: new Date() })
        .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "awaiting_approval")))
        .returning({ id: schema.reviews.id });
      if (!res.length) throw new Error("承認待ちのレビューが見つかりません");
      const c = await findCharacter(db, rev.characterId);
      const kindLabel = reviewKindLabelPrefix(rev.reviewKind);
      await addAppLog(
        db,
        "review",
        `レビュー結果: ${c?.displayName ?? "（削除済みのキャラクター）"}（${kindLabel}却下）`,
        `指摘: ${rev.feedback}\n結果: 却下されました。設定は変更されていません。${rev.intent ? `\n改訂の意図: ${rev.intent}` : ""}`,
        "review",
        rev.id,
      );
      ctx.invalidateQueries();
      // 承認待ちの間待たされていた同じキャラの次のレビューを開始させる。
      await runSignalAll(ctx, db);
      return { ok: true };
    },
  }),

  listPendingReviewApprovals: defineAction({
    description: "承認待ちのレビュー結果（status=awaiting_approval）を古い順に全キャラ分返します。メインページのタブ下に「〇〇のレビュー結果の確認待ちです」のセルを表示し、押すと差分・改訂の意図を確認して approveReview で承認（適用）／ rejectReview で却下するための一覧です。各エントリの形はレビュー履歴（getReviewHistory）と同じで、character_name と差分（revision.diff）を含みます。あわせて、進行中のレビュー（review_kind が manual / rereview / tidy で status が pending / processing / auth_wait / rate_wait。発言・設定全体・小説へのレビュー、再レビュー、「指示書に沿って整理」の全て）を in_progress として古い順に返し、メインページのタブ下に「「〇〇」をレビュー中です」「「〇〇」の設定全体をレビュー中です」「小説レビューで「〇〇」の設定を見直し中です」「「〇〇」を再レビュー中です」「「〇〇」の設定を指示書に沿って整理中です」のセル（ログイン待ち・制限待ちは理由添え）を出すために使います。in_progress の各エントリは id・character_id・character_name・review_kind・target_kind・status だけの軽い形です。自動レビュー（review_kind=auto、廃止済み）と自動作成の履歴（review_kind=auto_create）は進行中には含みません（自動作成の作成中・見直し中は listCharacterCreateDrafts 側のセルで出します）。",
    request: z.object({}),
    response: z.object({
      reviews: z.array(reviewHistoryEntryOut),
      in_progress: z.array(
        z.object({
          id: z.number(),
          character_id: z.number(),
          character_name: z.string(),
          review_kind: z.string(),
          target_kind: z.string(),
          status: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = getDb(ctx);
      // 見直し開始から10分を超えたレビューは失敗に確定させてから返す
      // （終わっているのに進行中セルが残らないように）。
      await sweepReviewTimeouts(db);
      const rows = await db
        .select()
        .from(schema.reviews)
        .where(eq(schema.reviews.status, "awaiting_approval"))
        .orderBy(asc(schema.reviews.id));
      // 進行中: 登録済みで見直しが終わっていないレビュー全種別
      // （承認待ちの間待たされている pending も含む）。自動レビューは
      // 廃止済みで実行されず、自動作成の履歴行は完了分だけのため除く。
      const inProgressRows = await db
        .select({
          id: schema.reviews.id, characterId: schema.reviews.characterId, reviewKind: schema.reviews.reviewKind,
          targetKind: schema.reviews.targetKind, status: schema.reviews.status,
        })
        .from(schema.reviews)
        .where(
          and(
            inArray(schema.reviews.reviewKind, ["manual", "rereview", "tidy"]),
            inArray(schema.reviews.status, ["pending", "processing", "auth_wait", "rate_wait"]),
          ),
        )
        .orderBy(asc(schema.reviews.id));
      const charIds = [...new Set([...rows, ...inProgressRows].map((r) => r.characterId))];
      const chars = charIds.length
        ? await db.select({ id: schema.characters.id, displayName: schema.characters.displayName }).from(schema.characters).where(inArray(schema.characters.id, charIds))
        : [];
      const nameById = new Map(chars.map((c) => [c.id, c.displayName]));
      const revRows = rows.length
        ? await db
            .select()
            .from(schema.settingRevisions)
            .where(inArray(schema.settingRevisions.reviewId, rows.map((r) => r.id)))
        : [];
      const revByReview = new Map(revRows.map((r) => [r.reviewId, r]));
      return {
        reviews: rows.map((r) =>
          reviewHistoryEntry(r, revByReview.get(r.id), nameById.get(r.characterId) ?? "（削除済みのキャラクター）"),
        ),
        in_progress: inProgressRows.map((r) => ({
          id: r.id,
          character_id: r.characterId,
          character_name: nameById.get(r.characterId) ?? "（削除済みのキャラクター）",
          review_kind: r.reviewKind,
          target_kind: r.targetKind,
          status: r.status,
        })),
      };
    },
  }),

  submitReReview: defineAction({
    description: "再レビューを登録します: 終了したレビュー（変更あり・変更なし）を親として、そのレビューの結果に対する再見直しの要望を保存します。見直しの材料は親レビューのレスポンス・改訂の意図・変更内容・対象の発言（あれば）だけで、その他のチャット履歴は渡しません。見直し・差分記録は通常のレビューと同一の流れで処理され、差分があれば承認待ちになって承認後に適用されます（取り消しも承認後）。",
    request: z.object({
      review_id: z.number().int().positive(),
      feedback: z.string().trim().min(1).max(2000),
    }),
    response: z.object({ review_id: z.number() }),
    // 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepReviewTimeouts(db);
      const prows = await db.select().from(schema.reviews).where(eq(schema.reviews.id, args.review_id));
      const parent = prows[0];
      if (!parent) throw new Error("再レビューの元になるレビューが見つかりません");
      if (parent.status !== "done" && parent.status !== "no_change") {
        throw new Error("再レビューは、見直しが終わったレビュー（変更あり・変更なし）に対してだけ行えます");
      }
      const crows = await db.select().from(schema.characters).where(eq(schema.characters.id, parent.characterId));
      const c = crows[0];
      if (!c) throw new Error("対象のキャラクターが見つかりません");
      const ins = await db
        .insert(schema.reviews)
        .values({
          characterId: parent.characterId,
          reviewKind: "rereview",
          parentReviewId: parent.id,
          // 対象は親レビューと同一（発言の複写も引き継ぐ）。材料の組み立ては
          // getReviewWorkItems が親レビューから行う。
          targetKind: parent.targetKind,
          targetId: parent.targetId,
          messageId: parent.messageId,
          messageBody: parent.messageBody,
          batchText: parent.batchText,
          feedback: args.feedback,
          status: "pending",
        })
        .returning({ id: schema.reviews.id });
      await addAppLog(
        db,
        "review",
        `再レビュー登録: ${c.displayName}`,
        `元のレビュー: #${parent.id}（${parent.status === "done" ? "変更あり" : "変更なし"}）\n要望: ${args.feedback}`,
        "character",
        c.id,
      );
      ctx.invalidateQueries();
      // 見直しの開始も signalAll と同一の共通経路を通す（未処理レビューが走査対象）。
      await runSignalAll(ctx, db);
      return { review_id: ins[0]!.id };
    },
  }),

  getReviewHistory: defineAction({
    description: "キャラクターごとのレビュー履歴を新しい順に返します（種別・対象発言の抜粋・指摘・状態・改訂の意図・差分・変更前後の設定JSON全文・取り消し状態つき）。各エントリにはグッド／バッドの区別（verdict。手動の発言レビューだけが good / bad を持ち、それ以外は空）も含まれます。グッドのレビューは status=good で、設定の見直し・改訂は行われていません。intent は見直し生成が出力した改訂の意図（変更なしの場合は変更しなかった理由）で、この機能より前のレビューでは空です。target_kind が settings のものは特定の発言ではなく設定全体へのレビューで、message_body は空です。review_kind が auto のものは自動レビューで、対象は batch_text（その回に送られた利用者のメッセージの複写）です。review_kind が rereview のものは再レビューで、parent_review_id が元のレビューを指します。review_kind が tidy のものは「指示書に沿って整理」です。差分があった見直しは種別によらず自動適用されず status=awaiting_approval（承認待ち）で止まります（差分と改訂の意図を確認して approveReview で承認すると適用され status=done、rejectReview で却下すると status=rejected。差分が無ければ no_change）。自動レビューと再レビューには生記録として prompt_text（見直しAIへ送ったプロンプト全文）と response_text（返ってきたレスポンス全文）も含まれます（手動レビュー・設定全体レビューでは常に空）。承認後の適用と履歴からの取り消しは全種別で同じ扱いです。",
    request: z.object({ character_id: z.number().int().positive() }),
    response: z.object({
      character: z.object({ id: z.number(), name: z.string(), display_name: z.string() }),
      reviews: z.array(reviewHistoryEntryOut),
    }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepReviewTimeouts(db);
      const c = await getCharacterOrThrow(db, args.character_id);
      const rows = await db
        .select()
        .from(schema.reviews)
        .where(eq(schema.reviews.characterId, c.id))
        .orderBy(asc(schema.reviews.id));
      const revRows = await db
        .select()
        .from(schema.settingRevisions)
        .where(eq(schema.settingRevisions.characterId, c.id));
      const revByReview = new Map(revRows.map((r) => [r.reviewId, r]));
      const reviews = [...rows].reverse().map((r) => reviewHistoryEntry(r, revByReview.get(r.id), c.displayName));
      return { character: { id: c.id, name: c.name, display_name: c.displayName }, reviews };
    },
  }),

  getConversationReviewHistory: defineAction({
    description: "会話（1対1チャットまたはグループ）に対するレビュー履歴を新しい順に返します。その会話の発言を対象にしたレビューと、その会話で走った自動レビュー・再レビューが対象で、キャラをまたいで返します（character_name つき）。設定全体へのレビューは含みません。各エントリには対象の発言のID（message_id。対象の発言が無いレビューでは null）が含まれ、会話画面では対象の発言ごとに絞り込んで表示します。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
    }),
    response: z.object({
      reviews: z.array(reviewHistoryEntryOut),
    }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepReviewTimeouts(db);
      const rows = await db
        .select()
        .from(schema.reviews)
        .where(and(eq(schema.reviews.targetKind, args.target_kind), eq(schema.reviews.targetId, args.target_id)))
        .orderBy(asc(schema.reviews.id));
      if (!rows.length) return { reviews: [] };
      const charIds = [...new Set(rows.map((r) => r.characterId))];
      const chars = await db.select().from(schema.characters).where(inArray(schema.characters.id, charIds));
      const nameById = new Map(chars.map((c) => [c.id, c.displayName]));
      const revRows = await db
        .select()
        .from(schema.settingRevisions)
        .where(inArray(schema.settingRevisions.characterId, charIds));
      const revByReview = new Map(revRows.map((r) => [r.reviewId, r]));
      const reviews = [...rows]
        .reverse()
        .map((r) => reviewHistoryEntry(r, revByReview.get(r.id), nameById.get(r.characterId) ?? "（削除済みのキャラクター）"));
      return { reviews };
    },
  }),

  revertRevision: defineAction({
    description: "適用済みの設定改訂を取り消します: その改訂の変更前JSONでキャラクター設定を上書きして戻し、取り消した事実を履歴に残します（設計書 v1.5）。",
    request: z.object({ revision_id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.settingRevisions).where(eq(schema.settingRevisions.id, args.revision_id));
      const rev = rows[0];
      if (!rev) throw new Error("改訂が見つかりません");
      if (rev.revertedAt) throw new Error("この改訂はすでに取り消し済みです");
      const c = await findCharacter(db, rev.characterId);
      if (!c) throw new Error("キャラクターが見つかりません");
      try {
        JSON.parse(rev.beforeJson);
      } catch {
        throw new Error("変更前の設定JSONを読み取れませんでした");
      }
      const profile = parseAvatarProfile(rev.beforeJson);
      // 形式検証は従来通り profileToParts（applyProfileToCharacter 内）でも行われる。
      if (!profile) throw new Error("avatar-profile 形式ではないJSONです（アバター総合管理アプリの書き出しを使ってください）");
      await applyProfileToCharacter(db, c, profile, rev.beforeJson);
      await db
        .update(schema.settingRevisions)
        .set({ revertedAt: new Date() })
        .where(eq(schema.settingRevisions.id, rev.id));
      await addAppLog(db, "settings", `キャラ設定を変更: ${c.displayName}`, "レビューによる設定改訂を取り消し、変更前の設定に戻しました。", "character", c.id);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // 文字化け対策の導入前に確認待ちになった設定の後始末（導入時に1回だけ
  // 実行する保守用）。少量の文字化けは元の設定から復元・除去して差分を
  // 作り直し、承認待ちのまま正しい内容で確認できるようにする。多量の
  // 文字化けは承認対象から外し、失敗として記録する（元の設定は壊さない）。
  // 自動作成の下書きも同じ扱いで、多量なら失敗にして作り直しを促す。
  // 何度実行しても、文字化けが無ければ何もしない。
  repairGarbledPendingSettings: defineAction({
    description: "保守用: 文字化け対策の導入前に確認待ちになったレビュー結果・自動作成下書きのうち、設定に文字化け（置換文字）を含むものを修復します。少量なら該当箇所だけ元の設定から復元または除去して差分を作り直し、多量なら承認対象から外して失敗として記録します。元のキャラクター設定は変更しません。結果は全体ログへ残ります。",
    request: z.object({}),
    response: z.object({ repaired: z.number(), failed: z.number() }),
    async handler(ctx) {
      const db = getDb(ctx);
      let repaired = 0;
      let failed = 0;
      const pendingReviews = await db
        .select()
        .from(schema.reviews)
        .where(eq(schema.reviews.status, "awaiting_approval"));
      for (const rev of pendingReviews) {
        const revRows = await db
          .select()
          .from(schema.settingRevisions)
          .where(eq(schema.settingRevisions.reviewId, rev.id));
        const revision = revRows[0];
        if (!revision) continue;
        const after = parseJsonRecord(revision.afterJson);
        if (!after) continue;
        const g = countGarbleInValue(after);
        if (!g.chars) continue;
        const c = await findCharacter(db, rev.characterId);
        const name = c?.displayName ?? "（削除済みのキャラクター）";
        if (isSmallGarble(g)) {
          const before = parseJsonRecord(revision.beforeJson) ?? {};
          const fixed = repairGarbledValue(after, before);
          const diff: DiffEntry[] = [];
          collectDiff("", before, fixed, diff);
          const stillPending = await db
            .select({ id: schema.reviews.id })
            .from(schema.reviews)
            .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "awaiting_approval")));
          if (!stillPending.length) continue;
          const revUpd = await db
            .update(schema.settingRevisions)
            .set({ afterJson: JSON.stringify(fixed, null, 2), diff: JSON.stringify(diff) })
            .where(eq(schema.settingRevisions.id, revision.id))
            .returning({ id: schema.settingRevisions.id });
          if (!revUpd.length) continue;
          if (!diff.length) {
            await db
              .update(schema.reviews)
              .set({ status: "no_change", finishedAt: new Date() })
              .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "awaiting_approval")));
          }
          await addAppLog(
            db,
            "review",
            `レビュー結果: ${name}（文字化けを修復）`,
            `結果: 確認待ちの設定に少量の文字化けがあったため、該当箇所だけを修復して差分を作り直しました。${diff.length ? "承認待ちのまま、正しい内容で確認できます。" : "修復の結果、設定の変更は無くなりました。"}${garbleRepairNote(g)}`,
            "review",
            rev.id,
          );
          repaired += 1;
        } else {
          const upd = await db
            .update(schema.reviews)
            .set({ status: "failed", failReason: "garbled", failDetail: garbleDetail(g), finishedAt: new Date() })
            .where(and(eq(schema.reviews.id, rev.id), eq(schema.reviews.status, "awaiting_approval")))
            .returning({ id: schema.reviews.id });
          if (!upd.length) continue;
          await addAppLog(
            db,
            "review",
            `レビュー結果: ${name}（文字化け・失敗）`,
            `結果: 確認待ちの設定に多量の文字化けがあったため、承認対象から外して失敗として記録しました。設定は変更されていません。もう一度レビューを実行してください。\n詳細: ${garbleDetail(g)}`,
            "review",
            rev.id,
          );
          await notifyErrorStopped(db, {
            key: `review:${rev.id}`,
            what: `${name}のレビューでの設定見直し`,
            reason: "garbled",
            detail: garbleDetail(g),
            hint: "設定は変更されていません。もう一度レビューを実行してください。",
          });
          failed += 1;
        }
      }
      const pendingDrafts = await db
        .select()
        .from(schema.characterCreateDrafts)
        .where(eq(schema.characterCreateDrafts.status, "awaiting_approval"));
      for (const d of pendingDrafts) {
        const profile = parseJsonRecord(d.profileJson);
        if (!profile) continue;
        const g = countGarbleInValue(profile);
        if (!g.chars) continue;
        if (isSmallGarble(g)) {
          const fixed = repairGarbledValue(profile, {});
          const upd = await db
            .update(schema.characterCreateDrafts)
            .set({ profileJson: JSON.stringify(fixed, null, 2) })
            .where(and(eq(schema.characterCreateDrafts.id, d.id), eq(schema.characterCreateDrafts.status, "awaiting_approval")))
            .returning({ id: schema.characterCreateDrafts.id });
          if (!upd.length) continue;
          await addAppLog(
            db,
            "settings",
            `キャラクター自動作成: ${d.name}（文字化けを修復）`,
            `結果: 確認待ちの設定に少量の文字化けがあったため、該当箇所だけを除去して修復しました。確認待ちのまま、正しい内容で確認できます。${garbleRepairNote(g)}`,
            "character_create_draft",
            d.id,
          );
          repaired += 1;
        } else {
          const upd = await db
            .update(schema.characterCreateDrafts)
            .set({ status: "failed", failReason: "garbled", failDetail: garbleDetail(g), finishedAt: new Date() })
            .where(and(eq(schema.characterCreateDrafts.id, d.id), eq(schema.characterCreateDrafts.status, "awaiting_approval")))
            .returning({ id: schema.characterCreateDrafts.id });
          if (!upd.length) continue;
          await addAppLog(
            db,
            "settings",
            `キャラクター自動作成: ${d.name}（文字化け・失敗）`,
            `結果: 確認待ちの設定に多量の文字化けがあったため、承認対象から外して失敗として記録しました。入力は残っています。作り直してください。\n詳細: ${garbleDetail(g)}`,
            "character_create_draft",
            d.id,
          );
          await notifyErrorStopped(db, {
            key: `character-create:${d.id}:${d.attemptId}:failed`,
            what: `キャラクター自動作成「${d.name}」の生成`,
            reason: "garbled",
            detail: garbleDetail(g),
            hint: "入力は残っています。作り直してください。",
          });
          failed += 1;
        }
      }
      if (repaired || failed) ctx.invalidateQueries();
      return { repaired, failed };
    },
  }),
};
