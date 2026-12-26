import { historyWindow, messageCount } from "./history-window";
import { defineAction, z } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, asc, eq, gt, gte, inArray } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { flavorTitle } from "./flavor";
import { okResponse } from "./action-shared";
import { autoReviewOut, autoReviewsForTarget, reviewedMessageIds } from "./auto-review";
import { getDb, getCharacterOrThrow, getGroupOrThrow, getTargetOrThrow, findCharacter } from "./core";
import type { CharacterRow } from "./core";
import { sweepTimeouts } from "./failures";
import { parseFlavors, registerFlavorHistory, readFlavorHistory } from "./flavor-history";
import { regenBatchInfo, isRegenLocked } from "./regen";
import { applyMarkRead, resolveRequestState, resolveInfoAndDraft, activeRequest, guardDestructive } from "./requests";
import { FLAVOR_TEXT_MAX, FLAVOR_MAX_PER_TARGET } from "./schedule-io";
import { createRandomGroup } from "./scheduling";
import { recordUserPost, runSignalAll, finishPost } from "./signal";
import { requestInfoOut, draftOut, regenBatchOut, groupMemberRows, charImageUrl, lastDoneUpto, segmentDateLabels } from "./state-builders";
import { effectiveFriendliness, rollGaugeLevel } from "./friendliness";
import { effectiveTone } from "./tone";
import { isTopicPending } from "./topics";
import { deleteConversationData } from "./conversation-deletion";
import { voiceAutoplayWithholdForTarget, voiceButtonExpectedMessageIds } from "./voice";
export const groupActions = {

  createGroup: defineAction({
    description: "1〜8人のキャラクターでグループチャットを作成します（なりきり機能で利用者自身も参加できるため、1人から作成できます）。モブの許可（allow_mobs）とナレーションの許可（allow_narration）、Web検索の許可（web_search。true の時は返信生成で生成するAIが必要に応じてWeb検索できます。既定は false）も作成時に指定できます。auto_title=true（名前おまかせ）の時は、返信が生成されるたびに、その掛け合いの内容を要約したタイトルがグループ名として代入され直します。member_friendliness_overrides を渡すと、作成と同時にメンバー別の友好度上書き（1〜5）も保存できます（未指定のメンバーは全体レベルに従います）。tone_level / member_tone_overrides も同様に、友好度とは独立した第2のゲージ「トーン（シリアス⇔コメディ）」の全体レベルとメンバー別上書きを作成時に保存できます。friendliness_random / tone_random=true のゲージは、レベル指定を使わず作成時点で 1〜5 を振って決めた具体値を保存します。",
    request: z.object({
      name: z.string().trim().max(60).default(""),
      character_ids: z.array(z.number().int().positive()).min(1).max(8),
      // 旧ゲスト許可（機能削除済み）。互換のため受け取るが無視する。
      allow_guests: z.boolean().optional(),
      allow_mobs: z.boolean().default(false),
      allow_narration: z.boolean().default(false),
      // Web検索: 作成時に指定できる。既定オフ。
      web_search: z.boolean().default(false),
      auto_title: z.boolean().default(false),
      // 友好度: グループ全体の雰囲気レベル 1〜5。既定 3（ふつう）。
      friendliness_level: z.number().int().min(1).max(5).default(3),
      // 友好度のランダム: true の時は friendliness_level を
      // 使わず、この作成の時点で 1〜5 を振って決めた具体値をグループへ保存
      // する（グループ側にランダム設定自体は残らない）。未指定は false。
      friendliness_random: z.boolean().default(false),
      // 友好度のメンバー別上書き: 作成時にメンバーごと
      // の上書きも受け取る。後方互換のため任意（未指定・空配列なら従来どおり
      // 全員 friendliness_override=null＝全体に従う）。character_ids に含まれ
      // ないキャラへの指定は無視し、重複した場合は最後の指定を採用する。
      member_friendliness_overrides: z
        .array(
          z.object({
            character_id: z.number().int().positive(),
            level: z.number().int().min(1).max(5),
          }),
        )
        .max(8)
        .default([]),
      // トーン: グループ全体のシリアス⇔コメディレベル 1〜5。
      // 既定 3（ふつう）。友好度とは完全に独立。
      tone_level: z.number().int().min(1).max(5).default(3),
      // トーンのランダム: 友好度のランダムと同じ規則。
      // true の時は作成時点で 1〜5 を振って決めた具体値を保存する。
      tone_random: z.boolean().default(false),
      // トーンのメンバー別上書き: 友好度の上書きと同形式。
      // 未指定・空配列なら全員 tone_override=null＝全体に従う。
      member_tone_overrides: z
        .array(
          z.object({
            character_id: z.number().int().positive(),
            level: z.number().int().min(1).max(5),
          }),
        )
        .max(8)
        .default([]),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const ids = [...new Set(args.character_ids)];
      if (ids.length < 1) throw new Error("キャラクターは1人以上選んでください");
      const chars: CharacterRow[] = [];
      for (const id of ids) {
        chars.push(await getCharacterOrThrow(db, id));
      }
      const name = args.name || chars.map((c) => c.displayName).join("・").slice(0, 60);
      // ランダム有効のゲージは、グループが作られるこの時点で 1〜5 を振って
      // 決める。グループへは決まった具体値だけを保存する（従来どおり）。
      const friendlinessLevel = args.friendliness_random ? rollGaugeLevel() : args.friendliness_level;
      const toneLevel = args.tone_random ? rollGaugeLevel() : args.tone_level;
      const ins = await db
        .insert(schema.groups)
        .values({ name, status: "active", allowGuests: 0, allowMobs: args.allow_mobs ? 1 : 0, allowNarration: args.allow_narration ? 1 : 0, webSearchEnabled: args.web_search ? 1 : 0, autoTitle: args.auto_title ? 1 : 0, friendlinessLevel, toneLevel })
        .returning({ id: schema.groups.id });
      const gid = ins[0]!.id;
      // メンバー別上書きの解決: 参加メンバーへの指定だけを採用する。
      const overrideById = new Map<number, number>();
      for (const o of args.member_friendliness_overrides) {
        if (ids.includes(o.character_id)) overrideById.set(o.character_id, o.level);
      }
      // トーンのメンバー別上書きも同じ規則で解決する（友好度とは独立）。
      const toneOverrideById = new Map<number, number>();
      for (const o of args.member_tone_overrides) {
        if (ids.includes(o.character_id)) toneOverrideById.set(o.character_id, o.level);
      }
      for (const id of ids) {
        await db.insert(schema.groupMembers).values({ groupId: gid, characterId: id, friendlinessOverride: overrideById.get(id) ?? null, toneOverride: toneOverrideById.get(id) ?? null });
      }
      ctx.invalidateQueries();
      return { id: gid };
    },
  }),

  // ランダム作成。
  // スケジュールの新規チャット型と同じサーバ側の共通経路（createRandomGroup）で
  // グループを作成する。条件はボタン専用に固定: 対象は全キャラ（カテゴリ指定
  // なし）、人数は3〜8人からランダム、モブ/ナレーションの可否は
  // ランダム、フレーバーなし。作成のみで、生成（返信リクエスト）は開始しない。
  // 友好度: 全体レベルも 1〜5 からランダムに決める。
  // トーンも同様に
  // 1〜5 からランダムに決める（友好度とは独立に振る）。
  // Web検索はランダムにしない: 返信が遅くなり使用量枠を
  // 消費し、検索の言葉が外部へ送られるため、利用者が明示的にオンに
  // したチャット／グループだけで有効にする（ここでは常にオフ）。
  createRandomGroupNow: defineAction({
    description: "登録済みの全キャラクターからランダムに3〜8人を選び、モブ/ナレーションの可否と全体の友好度（1〜5）、全体のトーン（1〜5）もランダムに決めて、グループチャットをその場で1件作成します（スケジュールの新規チャット型と共通の作成経路）。作成のみで会話の生成は開始しません。キャラクターが3人未満の場合は作成せずエラーを返します。",
    request: z.object({}),
    response: z.object({ id: z.number() }),
    async handler(ctx) {
      const db = getDb(ctx);
      const allChars = await db.select().from(schema.characters).orderBy(asc(schema.characters.id));
      const created = await createRandomGroup(db, {
        population: allChars,
        minMembers: 3,
        maxMembers: 8,
        allowMobs: Math.random() < 0.5 ? 1 : 0,
        allowNarration: Math.random() < 0.5 ? 1 : 0,
        webSearchEnabled: 0,
        friendlinessLevel: 1 + Math.floor(Math.random() * 5),
        toneLevel: 1 + Math.floor(Math.random() * 5),
        flavors: [],
        name: null,
      });
      if (!created) {
        throw new Error(`グループを自動作成するにはキャラクターが3人以上必要です（現在${allChars.length}人）。キャラを追加してください。`);
      }
      ctx.invalidateQueries();
      return { id: created.groupId };
    },
  }),

  getGroupState: defineAction({
    description: "グループチャットの参加者・ログ・リクエスト状態を返します。members には現在の参加者（in_group=true）に加え、参加者変更で外れた元参加者も in_group=false で含めます（過去の発言の名前・画像の参照用。生成には参加しません）。過去のゲスト発言（ゲスト機能は削除済みで新規生成では出ません）には、guest_character_id と、そのキャラの画像URL・テーマカラー（guest_image_url / guest_theme_color）が付く場合があります（過去発言のアイコン表示用）。device_key を渡し、その端末で新しい返信の自動再生がONかつこのグループの音声が自動生成の場合は、voice_autoplay_eligible=true と、音声自動生成が終わるまで表示を伏せる発言・バッチ（voice_withheld_message_ids / voice_withheld_request_ids）を返し、既読化も保留バッチの手前で止めます。voice_button_message_ids は、吹き出し下に音声ボタンが出る見込みの発言IDで、音声状態の読み込み中に画面側がスケルトンで枠を確保してスクロール位置のずれを防ぐために使います。",
    request: z.object({
      recent: z.boolean().optional(),
      history_before: z.number().int().positive().optional(),
      history_from: z.number().int().positive().optional(),
      group_id: z.number().int().positive(),
      device_key: z.string().max(128).optional(),
    }),
    response: z.object({
      has_older: z.boolean(),
      group: z.object({ id: z.number(), name: z.string(), status: z.string() }),
      // お気に入り: グループ設定メニューの登録／解除の現在値。
      is_favorite: z.boolean(),
      // 友好度: グループ全体の雰囲気レベル 1〜5（既定 3）。
      // 画面のインジケーターと設定シートの初期値に使う。
      friendliness_level: z.number(),
      // トーン: グループ全体のシリアス⇔コメディレベル 1〜5
      // （既定 3）。友好度とは独立。用途は友好度と同じ。
      tone_level: z.number(),
      // 名前おまかせ: true の時は、返信が生成されるたびに掛け合いの要約
      // タイトルがグループ名として代入され直す。
      auto_title: z.boolean(),
      // フレーバー: このグループで指定されているフレーバー一式（貼られた
      // テキストそのままの配列）。生成時は全件が絶対のルールとして含まれる。
      flavors: z.array(z.string()),
      // なりきり設定: なりきり中のキャラID（未設定は null）と、
      // 「なりきりキャラの台詞」の扱い（true = AIも演じる / false = 自分だけが演じる）。
      roleplay_character_id: z.number().nullable(),
      roleplay_continue: z.boolean(),
      // 自分も会話に入る: なりきり未選択の時だけ効く参加設定。
      // self_join = 参加する / self_name = 参加者としての名前（空は名前なし）/
      // self_profile = 参加者としての短い設定（空は設定なし）。
      self_join: z.boolean(),
      self_name: z.string(),
      self_profile: z.string(),
      // 直近の生成で提示された「次の返事の候補」（最大2件）。利用者が何か
      // 送信すると消え、次の生成で新しい候補に置き換わる。
      pending_choices: z.array(z.string()),
      // モブの許可: true の時、生成で名前のない人々が場面に応じて
      // 混じることがある。
      allow_mobs: z.boolean(),
      // ナレーションの許可: true の時、生成で会話の背景説明・場面転換・
      // 時間経過の説明（ナレーション）が入ることがある。
      allow_narration: z.boolean(),
      // Web検索: true の時、返信生成で生成するAIが
      // 必要に応じてWeb検索して調べられる。既定オフ。
      web_search_enabled: z.boolean(),
      // 履歴の使用設定: false の間は生成に過去の履歴を含めない。
      use_history: z.boolean(),
      // レビューモードの保持状態: 1対1と同じくグループごとに保存された ON/OFF。
      review_mode: z.boolean(),
      members: z.array(
        z.object({
          character_id: z.number(),
          name: z.string(),
          display_name: z.string(),
          image_url: z.string().nullable(),
          theme_color: z.string(),
          // present: キャラ本体がアプリ内にまだ存在するか（削除済みは false）。
          present: z.boolean(),
          // in_group: 現在このグループに参加しているか。参加者変更で外れた
          // 元参加者は false で、過去の発言の名前・画像の参照用にだけ含める。
          in_group: z.boolean(),
          // 友好度のメンバー別上書き: 1〜5、未設定は null。
          // 元参加者（in_group=false）では常に null。
          friendliness_override: z.number().nullable(),
          // 実効レベル（上書き ?? 全体レベル）。元参加者では全体レベルを返す。
          effective_friendliness: z.number(),
          // トーンのメンバー別上書き: 友好度と同形式。
          tone_override: z.number().nullable(),
          effective_tone: z.number(),
        }),
      ),
      messages: z.array(
        z.object({
          id: z.number(),
          kind: z.string(),
          character_id: z.number().nullable(),
          // 過去のゲスト発言のアイコン表示用（ゲスト機能は削除済み）。
          // 新規発言では全て null / ""。
          guest_character_id: z.number().nullable(),
          guest_image_url: z.string().nullable(),
          guest_theme_color: z.string(),
          speaker_name: z.string(),
          body: z.string(),
          seq: z.number(),
          // 生成リクエストとの紐付け（自動レビューの結果表示用）: 生成された
          // 発言はその回のリクエストIDを持ち、利用者の発言は null。
          request_id: z.number().nullable(),
          split_status: z.string(),
          // なりきり発言かどうか: 利用者本人が書いたキャラ発言。
          user_authored: z.boolean(),
          // AIが書いた利用者の続き発言かどうか: kind="user" の
          // 行のうち、生成の中でAIが続きとして書いた行。表示は利用者自身の
          // 発言と同一で、画面側は送信取り消しの対象判定から外すために使う。
          ai_authored: z.boolean(),
          // 区間と区切り線: 1対1と同じ意味。
          segment_no: z.number(),
          no_history: z.boolean(),
          segment_date: z.string().nullable(),
          created_at: z.string(),
          // 自動議題の投稿かどうかと、その出所。
          is_topic: z.boolean(),
          topic_source: z.string(),
          // 大声の発言かどうか: kind="character" の発言だけに付く。
          is_loud: z.boolean(),
        }),
      ),
      request: requestInfoOut,
      draft: draftOut,
      // 自動議題: 自動投稿の設定と、議題の準備中かどうか。
      auto_topic_enabled: z.boolean(),
      // 関係ない話題の頻度: 「自動設定」の現在値。
      auto_topic_unrelated: z.enum(["none", "sometimes", "often", "always"]),
      auto_topic_request: z.string(),
      topic_pending: z.boolean(),
      // 自動レビュー: このグループで走った自動レビューの結果。
      // 発言の request_id と突き合わせて、その回のバッチの後に結果ボタンを出す。
      auto_reviews: z.array(autoReviewOut),
      // レビュー対象になった発言のID一覧: 対象の発言の
      // 吹き出しの下に「レビュー履歴」ボタンを出すために使う。
      reviewed_message_ids: z.array(z.number()),
      // 再生成のバッチ情報: 1対1と同じ。
      regen_batches: z.array(regenBatchOut),
      // 自動再生の表示保留: 1対1と同じ。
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
      const g = await getGroupOrThrow(db, args.group_id);
      const memberRows = await groupMemberRows(db, g.id);
      // メンバー要素の組み立て（現参加者・元参加者で共通）。
      const memberElement = async (
        characterId: number,
        c: CharacterRow | null,
        inGroup: boolean,
        override: number | null = null,
        toneOv: number | null = null,
      ) => ({
        character_id: characterId,
        name: c?.name ?? "（削除済み）",
        display_name: c?.displayName ?? "（削除済み）",
        image_url: c ? await charImageUrl(ctx, c) : null,
        theme_color: c?.themeColor ?? "",
        present: !!c,
        in_group: inGroup,
        friendliness_override: inGroup ? override : null,
        effective_friendliness: effectiveFriendliness(inGroup ? override : null, g.friendlinessLevel),
        tone_override: inGroup ? toneOv : null,
        effective_tone: effectiveTone(inGroup ? toneOv : null, g.toneLevel),
      });
      const members = [];
      for (const m of memberRows) {
        members.push(await memberElement(m.characterId, m.character, true, m.friendlinessOverride, m.toneOverride));
      }
      const log = schema.groupMessages;
      const owner = eq(log.groupId, g.id);
      const [window, done] = await Promise.all([
        historyWindow(db, "group", g.id, g.lastReadSeq, args),
        lastDoneUpto(db, "group", g.id),
      ]);
      const [msgs, counts] = await Promise.all([
        db.select().from(log).where(and(owner, gte(log.seq, window.from))).orderBy(log.seq),
        db.select({ count: messageCount }).from(log).where(and(owner, gt(log.seq, done), eq(log.kind, "user"), eq(log.aiAuthored, 0))),
      ]);
      // 元参加者の参照: 参加者変更で外れたキャラは会話には参加しないが、
      // 過去の発言の名前・画像は引き続き参照できるよう、発言履歴に残っている
      // キャラを in_group=false で members に含める。生成の対象にはならない
      // （生成材料は groupMemberRows の現在参加者だけから作る）。
      const knownIds = new Set(members.map((m) => m.character_id));
      const formerIds: number[] = [];
      for (const m of msgs) {
        if (m.characterId != null && !knownIds.has(m.characterId) && !formerIds.includes(m.characterId)) {
          formerIds.push(m.characterId);
        }
      }
      if (formerIds.length) {
        const formerChars = await db
          .select()
          .from(schema.characters)
          .where(inArray(schema.characters.id, formerIds));
        const formerById = new Map(formerChars.map((c) => [c.id, c]));
        for (const fid of formerIds) {
          members.push(await memberElement(fid, formerById.get(fid) ?? null, false));
        }
      }
      // 過去のゲスト発言のアイコン表示用に、guest_character_id の
      // キャラの画像・テーマカラーをまとめて解決する。members には
      // 含めない（参加者・元参加者の一覧とは別物として扱うため）。
      const guestInfoById = new Map<number, { image_url: string | null; theme_color: string }>();
      const guestIds = [...new Set(msgs.map((m) => m.guestCharacterId).filter((x): x is number => x != null))];
      if (guestIds.length) {
        const guestChars = await db
          .select()
          .from(schema.characters)
          .where(inArray(schema.characters.id, guestIds));
        for (const gc of guestChars) {
          guestInfoById.set(gc.id, { image_url: await charImageUrl(ctx, gc), theme_color: gc.themeColor });
        }
      }
      const voiceWithhold = await voiceAutoplayWithholdForTarget(ctx, db, {
        targetKind: "group",
        targetId: g.id,
        voiceMode: g.voiceMode,
        deviceKey: args.device_key,
        messages: msgs.map((m) => ({
          id: m.id,
          seq: m.seq,
          requestId: m.requestId,
          generated:
            m.isTopic !== 1 &&
            m.userAuthored !== 1 &&
            (m.kind === "character" || m.kind === "narration" || m.aiAuthored === 1),
        })),
      });
      // 既読化: 1対1と同様、状態取得で既読にする。ただし自動再生の
      // 表示保留中は、伏せている返信を既読にしない。
      const maxSeq = msgs.length ? msgs[msgs.length - 1]!.seq : 0;
      const readUpto =
        voiceWithhold.firstWithheldSeq != null
          ? Math.min(maxSeq, voiceWithhold.firstWithheldSeq - 1)
          : maxSeq;
      await applyMarkRead(db, "group", g.id, g.lastReadSeq, readUpto);
      const { active, latest } = await resolveRequestState(db, "group", g.id);
      const { info, draft } = await resolveInfoAndDraft(db, "group", g.id, active, latest, counts[0]?.count ?? 0);
      const segDates = segmentDateLabels(msgs);
      // 音声ボタンが出る見込みの発言（スケルトン表示用）。
      // 話者キャラは参加者・元参加者・過去のゲスト発言の分をまとめて引く。
      const speakerIds = [
        ...new Set(
          msgs
            .map((m) => m.characterId ?? m.guestCharacterId)
            .filter((x): x is number => x != null),
        ),
      ];
      const speakerChars = speakerIds.length
        ? await db
            .select()
            .from(schema.characters)
            .where(inArray(schema.characters.id, speakerIds))
        : [];
      const voiceButtonMessageIds = await voiceButtonExpectedMessageIds(
        db,
        "group",
        g,
        msgs,
        new Map(speakerChars.map((c) => [c.id, c])),
      );
      return {
        has_older: window.more,
        group: { id: g.id, name: g.name, status: g.status },
        is_favorite: g.isFavorite === 1,
        friendliness_level: g.friendlinessLevel,
        tone_level: g.toneLevel,
        auto_title: g.autoTitle === 1,
        flavors: parseFlavors(g.flavors),
        roleplay_character_id: g.roleplayCharacterId,
        roleplay_continue: g.roleplayContinue === 1,
        self_join: g.selfJoin === 1,
        self_name: g.selfName,
        self_profile: g.selfProfile,
        pending_choices: parseFlavors(g.pendingChoices).slice(0, 2),
        allow_mobs: g.allowMobs === 1,
        allow_narration: g.allowNarration === 1,
        web_search_enabled: g.webSearchEnabled === 1,
        use_history: g.useHistory === 1,
        review_mode: g.reviewMode === 1,
        members,
        messages: msgs.map((m) => ({
          id: m.id,
          kind: m.kind,
          character_id: m.characterId,
          guest_character_id: m.guestCharacterId ?? null,
          guest_image_url: m.guestCharacterId != null ? (guestInfoById.get(m.guestCharacterId)?.image_url ?? null) : null,
          guest_theme_color: m.guestCharacterId != null ? (guestInfoById.get(m.guestCharacterId)?.theme_color ?? "") : "",
          speaker_name: m.speakerName,
          body: m.body,
          seq: m.seq,
          request_id: m.requestId,
          split_status: m.splitStatus,
          user_authored: m.userAuthored === 1,
          ai_authored: m.aiAuthored === 1,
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
        auto_topic_enabled: g.autoTopicEnabled === 1,
        auto_topic_unrelated: g.autoTopicUnrelated,
        auto_topic_request: g.autoTopicRequest,
        topic_pending: await isTopicPending(db, "group", g.id),
        auto_reviews: await autoReviewsForTarget(db, "group", g.id),
        reviewed_message_ids: await reviewedMessageIds(db, "group", g.id),
        regen_batches: [
          ...(await regenBatchInfo(db, "group", g.id, msgs.map((m) => m.requestId).filter((x): x is number => x != null))).entries(),
        ].map(([request_id, v]) => ({ request_id, can_regenerate: v.can_regenerate, has_history: v.has_history, has_regen: v.has_regen, running: v.running })),
        // 画面を直接復元した場合も、この取得で既読にする前の未読位置を使う。
        first_unread_seq: msgs.find((m) =>
          m.seq > g.lastReadSeq && m.isTopic !== 1 && (m.kind === "character" || m.kind === "narration" || m.aiAuthored === 1) && m.userAuthored !== 1
        )?.seq ?? null,
        voice_autoplay_eligible: voiceWithhold.eligible,
        voice_withheld_message_ids: voiceWithhold.withheldMessageIds,
        voice_withheld_request_ids: voiceWithhold.withheldRequestIds,
        voice_button_message_ids: voiceButtonMessageIds,
      };
    },
  }),

  setGroupRoleplay: defineAction({
    description: "グループチャットの「なりきり」設定を保存します。なりきるキャラ（参加中のキャラから選択。null で解除）と、「なりきりキャラの台詞」の扱い（continue_mode=true: AIも演じる＝AIがなりきりキャラの台詞も書いて続ける / false: 自分だけが演じる＝AIは他のキャラだけで返信し、なりきりキャラの台詞は書かない）を設定します。どちらの場合も、利用者が発言したらAIは返信します。あわせて「自分も会話に入る」参加設定（self_join / self_name / self_profile、任意）も保存します: self_join=true の間は、なりきりキャラが未選択の時だけ、利用者の発言が会話の参加者の発言として扱われます（なりきりが優先）。self_name は参加者としての名前（空は名前なし）、self_profile は参加者としての短い設定（生成時に名前と一緒に提示され、キャラクターの返事に影響します）。スケジュール（自動生成）の対象グループでも設定でき、スケジュールによる会話ではなりきり設定を無視して全参加キャラが通常通り発言します（手動の会話では従来通りなりきりが効きます）。",
    request: z.object({
      group_id: z.number().int().positive(),
      character_id: z.number().int().positive().nullable(),
      continue_mode: z.boolean(),
      // 「自分も会話に入る」: なりきり設定シートから一緒に
      // 保存する。未指定の呼び出し（旧クライアント）では変更しない。
      self_join: z.boolean().optional(),
      self_name: z.string().trim().max(30).optional(),
      self_profile: z.string().trim().max(100).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const g = await getGroupOrThrow(db, args.group_id);
      if (g.status !== "active") throw new Error("解散したグループではなりきり設定を変更できません");
      if (args.character_id !== null) {
        // スケジュールの対象グループでもなりきりを設定できる。
        // スケジュールによる会話ではなりきり設定を無視する。
        const links = await db
          .select()
          .from(schema.groupMembers)
          .where(and(eq(schema.groupMembers.groupId, g.id), eq(schema.groupMembers.characterId, args.character_id)));
        if (!links[0]) throw new Error("そのキャラクターはこのグループに参加していません");
        await getCharacterOrThrow(db, args.character_id);
      }
      await db
        .update(schema.groups)
        .set({
          roleplayCharacterId: args.character_id,
          roleplayContinue: args.continue_mode ? 1 : 0,
          ...(args.self_join !== undefined ? { selfJoin: args.self_join ? 1 : 0 } : {}),
          ...(args.self_name !== undefined ? { selfName: args.self_name } : {}),
          ...(args.self_profile !== undefined ? { selfProfile: args.self_profile } : {}),
        })
        .where(eq(schema.groups.id, g.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  renameGroup: defineAction({
    description: "グループチャットの名前を変更します。参加者・会話履歴・なりきり設定には影響しません。一覧・グループ画面の表示に即時反映されます。auto_title（名前おまかせ）を渡した場合はその設定も一緒に保存します（おまかせ中は、返信が生成されるたびに掛け合いの要約タイトルで名前が上書きされます）。",
    request: z.object({
      group_id: z.number().int().positive(),
      name: z.string().trim().min(1).max(60),
      auto_title: z.boolean().optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const g = await getGroupOrThrow(db, args.group_id);
      if (g.status !== "active") throw new Error("解散したグループの名前は変更できません");
      await db
        .update(schema.groups)
        .set({ name: args.name, ...(args.auto_title !== undefined ? { autoTitle: args.auto_title ? 1 : 0 } : {}) })
        .where(eq(schema.groups.id, g.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateGroupMembers: defineAction({
    description: "グループチャットの参加キャラクターを変更します（1〜8人）。会話履歴は保持されます。なりきり中のキャラクターが参加者から外れた場合は、なりきり設定を未選択（解除）にします。返信待ち・生成中は変更できません。",
    request: z.object({
      group_id: z.number().int().positive(),
      character_ids: z.array(z.number().int().positive()).min(1).max(8),
    }),
    response: z.object({ ok: z.literal(true), roleplay_cleared: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; roleplay_cleared: boolean }> {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      const g = await getGroupOrThrow(db, args.group_id);
      if (g.status !== "active") throw new Error("解散したグループの参加者は変更できません");
      const ids = [...new Set(args.character_ids)];
      for (const id of ids) {
        await getCharacterOrThrow(db, id);
      }
      const active = await activeRequest(db, "group", g.id);
      if (active) throw new Error("返信待ち・生成中は参加者を変更できません。返信が届いてからお試しください。");
      // 友好度のメンバー別上書き: 差し替え後も参加し続ける
      // メンバーの上書きは保持する。外れたメンバーの上書きは行ごと消える。
      // トーンのメンバー別上書きも同じ規則で保持する。
      const beforeRows = await groupMemberRows(db, g.id);
      const overrideById = new Map(beforeRows.map((m) => [m.characterId, m.friendlinessOverride]));
      const toneOverrideById = new Map(beforeRows.map((m) => [m.characterId, m.toneOverride]));
      await db.delete(schema.groupMembers).where(eq(schema.groupMembers.groupId, g.id));
      for (const id of ids) {
        await db.insert(schema.groupMembers).values({ groupId: g.id, characterId: id, friendlinessOverride: overrideById.get(id) ?? null, toneOverride: toneOverrideById.get(id) ?? null });
      }
      // なりきり元のキャラが参加者から外れたら、なりきりは未選択に戻す。
      const roleplayCleared = g.roleplayCharacterId != null && !ids.includes(g.roleplayCharacterId);
      if (roleplayCleared) {
        await db.update(schema.groups).set({ roleplayCharacterId: null }).where(eq(schema.groups.id, g.id));
      }
      ctx.invalidateQueries();
      return { ok: true, roleplay_cleared: roleplayCleared };
    },
  }),

  setGroupFriendliness: defineAction({
    description: "グループチャット全体の友好度レベル（1〜5）を保存します。1=殺伐（ギスギス）、2=ピリピリ、3=ふつう（従来どおり）、4=和やか、5=和気あいあい。メンバー別上書きがあるメンバーには影響しません（実効レベルは上書きが優先）。1対1チャットには影響しません。",
    request: z.object({
      group_id: z.number().int().positive(),
      level: z.number().int().min(1).max(5),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const g = await getGroupOrThrow(db, args.group_id);
      if (g.status !== "active") throw new Error("解散したグループの設定は変更できません");
      await db.update(schema.groups).set({ friendlinessLevel: args.level }).where(eq(schema.groups.id, g.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setMemberFriendliness: defineAction({
    description: "グループチャットのメンバー別友好度上書きを保存します。override は 1〜5、または null（未設定＝グループ全体の友好度に従う）。対象はそのグループの現在の参加者だけです。実効レベルは override ?? 全体レベル で決まります。",
    request: z.object({
      group_id: z.number().int().positive(),
      character_id: z.number().int().positive(),
      override: z.number().int().min(1).max(5).nullable(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const g = await getGroupOrThrow(db, args.group_id);
      if (g.status !== "active") throw new Error("解散したグループの設定は変更できません");
      const links = await db
        .select()
        .from(schema.groupMembers)
        .where(and(eq(schema.groupMembers.groupId, g.id), eq(schema.groupMembers.characterId, args.character_id)));
      if (!links[0]) throw new Error("そのキャラクターはこのグループに参加していません");
      await db
        .update(schema.groupMembers)
        .set({ friendlinessOverride: args.override })
        .where(and(eq(schema.groupMembers.groupId, g.id), eq(schema.groupMembers.characterId, args.character_id)));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setGroupTone: defineAction({
    description: "グループチャット全体のトーンレベル（1〜5）を保存します。1=シリアス、2=ややシリアス、3=ふつう（従来どおり）、4=ややコメディ、5=コメディ。友好度とは独立した第2のゲージで、友好度には影響しません。メンバー別上書きがあるメンバーには影響しません（実効レベルは上書きが優先）。1対1チャットには影響しません。",
    request: z.object({
      group_id: z.number().int().positive(),
      level: z.number().int().min(1).max(5),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const g = await getGroupOrThrow(db, args.group_id);
      if (g.status !== "active") throw new Error("解散したグループの設定は変更できません");
      await db.update(schema.groups).set({ toneLevel: args.level }).where(eq(schema.groups.id, g.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setMemberTone: defineAction({
    description: "グループチャットのメンバー別トーン上書きを保存します。override は 1〜5、または null（未設定＝グループ全体のトーンに従う）。対象はそのグループの現在の参加者だけです。実効レベルは override ?? 全体レベル で決まります。友好度の上書きとは独立です。",
    request: z.object({
      group_id: z.number().int().positive(),
      character_id: z.number().int().positive(),
      override: z.number().int().min(1).max(5).nullable(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const g = await getGroupOrThrow(db, args.group_id);
      if (g.status !== "active") throw new Error("解散したグループの設定は変更できません");
      const links = await db
        .select()
        .from(schema.groupMembers)
        .where(and(eq(schema.groupMembers.groupId, g.id), eq(schema.groupMembers.characterId, args.character_id)));
      if (!links[0]) throw new Error("そのキャラクターはこのグループに参加していません");
      await db
        .update(schema.groupMembers)
        .set({ toneOverride: args.override })
        .where(and(eq(schema.groupMembers.groupId, g.id), eq(schema.groupMembers.characterId, args.character_id)));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setGroupGuestMob: defineAction({
    description: "グループチャットのモブ・ナレーション設定を保存します（アクション名は互換のため従来のまま）。allow_mobs=true の時は名前のない一般の人々（住民・生徒・兵士などの一般名詞）が、生成の場面に応じて会話に混じることがあります（混じらないこともあります）。参加者以外の名前のあるキャラクターは登場しません。allow_narration=true の時は、会話の背景説明・場面転換・時間経過の説明（ナレーション）が入ることがあります。web_search は任意で、渡した時だけWeb検索設定も一緒に保存します（省略時は現在のWeb検索設定を変えません。画面ではWeb検索はオプション設定から取り出され、設定吹き出しの単体項目で切り替えます。Web検索だけを変える時は setWebSearch を使ってください）。参加者・会話履歴には影響しません。",
    request: z.object({
      group_id: z.number().int().positive(),
      // 旧ゲスト許可（機能削除済み）。互換のため受け取るが無視する。
      allow_guests: z.boolean().optional(),
      allow_mobs: z.boolean(),
      allow_narration: z.boolean(),
      web_search: z.boolean().optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const g = await getGroupOrThrow(db, args.group_id);
      if (g.status !== "active") throw new Error("解散したグループの設定は変更できません");
      // web_search 省略時は現在のWeb検索設定を保持する（オプション設定シートの保存で単体項目側の切り替えを上書きしないため）。
      const patch: { allowGuests: number; allowMobs: number; allowNarration: number; webSearchEnabled?: number } = {
        allowGuests: 0,
        allowMobs: args.allow_mobs ? 1 : 0,
        allowNarration: args.allow_narration ? 1 : 0,
      };
      if (args.web_search !== undefined) patch.webSearchEnabled = args.web_search ? 1 : 0;
      await db
        .update(schema.groups)
        .set(patch)
        .where(eq(schema.groups.id, g.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setFlavors: defineAction({
    description: "1対1チャット／グループチャットのフレーバー一式を保存します（旧「背景情報」の置き換え）。フレーバーはフレーバーツールの出力テキストをそのまま貼った文字列で、複数指定できます。生成（通常・自動の両方）では全件がシステムプロンプトへ常時含まれ、絶対のルールとして扱われます（過去の掛け合いが沿っていなくても今後は必ず優先され、キャラクター自身は内容を認識しておらず台詞で直接口にしません）。今回の保存で新しく指定されたフレーバー（そのチャットで今まで指定されていなかったもの）は、アプリ全体で共有するフレーバー履歴へ登録されます（最大10件・同一内容は重複登録しません）。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      flavors: z.array(z.string().trim().min(1).max(FLAVOR_TEXT_MAX)).max(FLAVOR_MAX_PER_TARGET),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const next = [...new Set(args.flavors)];
      const t = await getTargetOrThrow(db, args.target_kind, args.target_id, "解散したグループの設定は変更できません");
      // 履歴へ登録するのは、このチャットで新しく指定されたものだけ。
      // すでに指定されていたフレーバーの使い回しでは登録しない。
      const before = new Set(parseFlavors(t.row.flavors));
      await db.update(t.table).set({ flavors: JSON.stringify(next) }).where(eq(t.idCol, t.row.id));
      await registerFlavorHistory(db, next.filter((f) => !before.has(f)));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getFlavorHistory: defineAction({
    description: "フレーバー履歴（アプリ全体で共有・最大10件・新しい順）を返します。各項目は貼られたテキスト全文と、その先頭行から作った見出しです。履歴の項目を選ぶと、そのフレーバーをチャットへ追加できます。履歴へ登録されるのは、フレーバーが新しく指定された時だけです。",
    request: z.object({}),
    response: z.object({
      items: z.array(z.object({ text: z.string(), title: z.string() })),
    }),
    async handler(ctx) {
      const db = getDb(ctx);
      const history = await readFlavorHistory(db);
      return { items: history.map((text) => ({ text, title: flavorTitle(text) })) };
    },
  }),

  setUseHistory: defineAction({
    description: "1対1チャット／グループチャットの「過去の履歴を使う」設定を保存します（設計書 v3.2）。使う→使わないへ切り替えた時だけ、その時点を境界として記録し（境界はその時点の最大 seq）、新しい区間を開始します（区間番号を +1）。使わない間は生成の文脈に過去の履歴を一切含めず、履歴なし生成が完了するたびにその回が新しい区間になって区切りの帯が付きます（スケジュール生成も同じ）。使うへ戻しても境界・区間はそのままで、参照範囲は境界から今までの発言に限ります。すでに同じ値の場合は何も変えません。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      use_history: z.boolean(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const t = await getTargetOrThrow(db, args.target_kind, args.target_id, "解散したグループの設定は変更できません");
      const row = t.row;
      if ((row.useHistory === 1) === args.use_history) return { ok: true };
      if (args.use_history) {
        await db.update(t.table).set({ useHistory: 1 }).where(eq(t.idCol, row.id));
      } else {
        await db
          .update(t.table)
          .set({
            useHistory: 0,
            historyBoundarySeq: Math.max(0, row.nextSeq - 1),
            currentSegmentNo: row.currentSegmentNo + 1,
          })
          .where(eq(t.idCol, row.id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setReviewMode: defineAction({
    description: "1対1チャット／グループチャットのレビューモード ON/OFF を保存します。レビューモードはチャットごとに保持され、一度 ON にしたら利用者が OFF にするまで ON のままです（画面を離れて戻っても維持されます）。レビューモードは再生成・バッチ削除などの表示条件に使うもので、送信の扱いは ON/OFF で変わりません（送信時の自動レビューは廃止済み）。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      review_mode: z.boolean(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const t = await getTargetOrThrow(db, args.target_kind, args.target_id, "解散したグループの設定は変更できません");
      await db
        .update(t.table)
        .set({ reviewMode: args.review_mode ? 1 : 0 })
        .where(eq(t.idCol, t.row.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setWebSearch: defineAction({
    description: "1対1チャット／グループチャットのWeb検索 ON/OFF を保存します。オンの間は、そのチャット／グループの返信生成で、生成するAIが必要に応じてWeb検索して調べられます（検索しないと分からない事を調べるための設定です）。代償として返信が遅くなり、使用量枠も余分に消費します。検索の言葉は外部へ送られ、結果が誤ることもあります。GitHub Copilot では検索できず、オンでも検索なしで生成されます。既定はオフで、チャット／グループごとに保持されます。レビューの見直し・小説の生成には影響しません。再生成は元の生成時点のON/OFFを引き継ぎます。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      web_search_enabled: z.boolean(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const t = await getTargetOrThrow(db, args.target_kind, args.target_id, "解散したグループの設定は変更できません");
      await db
        .update(t.table)
        .set({ webSearchEnabled: args.web_search_enabled ? 1 : 0 })
        .where(eq(t.idCol, t.row.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  markChatRead: defineAction({
    description: "1対1チャットを既読にします。upto_seq を省略するとその時点の最新発言まで、指定するとその seq までだけ既読にします（自動再生の表示保留中など、まだ表示していない返信を既読にしないため）。会話画面を開いた時にクライアントが呼び、一覧へ戻った直後から新着バッジが消えた状態で表示されるようにします。",
    request: z.object({
      character_id: z.number().int().positive(),
      upto_seq: z.number().int().min(0).max(100000000).optional(),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = getDb(ctx);
      const c = await getCharacterOrThrow(db, args.character_id);
      const msgs = await db
        .select({ seq: schema.messages.seq })
        .from(schema.messages)
        .where(eq(schema.messages.characterId, c.id));
      const maxSeq = msgs.reduce((m, r) => Math.max(m, r.seq), 0);
      await applyMarkRead(db, "chat", c.id, c.lastReadSeq, Math.min(maxSeq, args.upto_seq ?? maxSeq));
      return { ok: true as const };
    },
  }),

  markGroupRead: defineAction({
    description: "グループチャットを既読にします。upto_seq を省略するとその時点の最新発言まで、指定するとその seq までだけ既読にします（自動再生の表示保留中など、まだ表示していない返信を既読にしないため）。会話画面を開いた時にクライアントが呼び、一覧へ戻った直後から新着バッジが消えた状態で表示されるようにします。",
    request: z.object({
      group_id: z.number().int().positive(),
      upto_seq: z.number().int().min(0).max(100000000).optional(),
    }),
    response: okResponse,
    async handler(ctx, args) {
      const db = getDb(ctx);
      const g = await getGroupOrThrow(db, args.group_id);
      const msgs = await db
        .select({ seq: schema.groupMessages.seq })
        .from(schema.groupMessages)
        .where(eq(schema.groupMessages.groupId, g.id));
      const maxSeq = msgs.reduce((m, r) => Math.max(m, r.seq), 0);
      await applyMarkRead(db, "group", g.id, g.lastReadSeq, Math.min(maxSeq, args.upto_seq ?? maxSeq));
      return { ok: true as const };
    },
  }),

  exportChatText: defineAction({
    description: "1対1チャットの全履歴を、コピーペースト用のプレーンテキスト（時系列順）で返します。show_names が true（既定）の時は「発言者名:内容」の形、false の時は内容だけを返します。要約や抜粋はしません。",
    request: z.object({
      character_id: z.number().int().positive(),
      show_names: z.boolean().optional(),
    }),
    response: z.object({ text: z.string() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const c = await getCharacterOrThrow(db, args.character_id);
      const msgs = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.characterId, c.id))
        .orderBy(asc(schema.messages.seq));
      const showNames = args.show_names ?? true;
      const lines = msgs.map((m) =>
        showNames ? `${m.speaker === "user" ? "あなた" : c.displayName}:${m.body}` : m.body,
      );
      return { text: lines.join("\n") };
    },
  }),

  exportGroupText: defineAction({
    description: "グループチャットの全履歴を、コピーペースト用のプレーンテキスト（時系列順）で返します。show_names が true（既定）の時は「発言者名:内容」の形、false の時は内容だけを返します（ナレーション・原文行はどちらの場合も文面のまま）。分割できなかった出力も原文のまま含めます。要約や抜粋はしません。",
    request: z.object({
      group_id: z.number().int().positive(),
      show_names: z.boolean().optional(),
    }),
    response: z.object({ text: z.string() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      await getGroupOrThrow(db, args.group_id);
      const msgs = await db
        .select()
        .from(schema.groupMessages)
        .where(eq(schema.groupMessages.groupId, args.group_id))
        .orderBy(asc(schema.groupMessages.seq));
      const showNames = args.show_names ?? true;
      const lines = msgs.map((m) => {
        if (!showNames) return m.body;
        if (m.kind === "user") return `あなた:${m.body}`;
        if (m.kind === "character") return `${m.speakerName}:${m.body}`;
        // ナレーションは発言者名を付けず、その文面のまま1行として出す。
        // raw も原文のまま。
        return m.body;
      });
      return { text: lines.join("\n") };
    },
  }),

  postGroupPrompt: defineAction({
    description: "グループチャットに話題・指示（プロンプト）を投稿します。保存と同一アクションの中で掛け合いリクエストを作成・統合し、signalAll と同一の共通経路（runSignalAll）で生成の仲介を開始します（v1.4: 自動生成 / v1.4.1: 起動経路を signalAll と統一）。戻し下書きがあれば消去します。なりきり設定が有効な時は、投稿はそのキャラの発言（利用者本人が書いた発言として記録）になり、「なりきりキャラの台詞」の設定にかかわらずAIが返信するリクエストを作成します（v1.19 / v1.20）。「自分だけが演じる」で他の参加キャラがいない場合だけ、AIが書けるキャラがいないためリクエストは作成しません。投稿はレビューモードの ON/OFF に関係なく常に同じ扱いで、返信生成が直接始まります（レビューモード中の自動レビューは廃止済み）。",
    request: z.object({
      group_id: z.number().int().positive(),
      body: z.string().trim().min(1).max(2000),
    }),
    response: z.object({ seq: z.number(), request_id: z.number() }),
    // 仲介手順文のパス解決に privileged を使う。
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      const g = await getGroupOrThrow(db, args.group_id);
      if (g.status !== "active") throw new Error("解散したグループには投稿できません");
      // 選び直しの適用ロック中は新規生成を受け付けない。
      if (await isRegenLocked(db, "group", g.id)) throw new Error("再生成の選び直しを適用中のため投稿できません。少し待ってからお試しください。");
      // 返信待ち（pending / 生成中）がある間は投稿できない（二重送信の防止）。
      // ただし pending の自動生成（auto）がある場合は、その auto を取り消して
      // 通常返信を優先する。processing 中の auto は取り消さず、
      // 完了後に通常側が処理される（投稿自体は生成中のため従来通り不可）。
      let active = await activeRequest(db, "group", g.id);
      if (active && active.origin === "auto" && active.status === "pending") {
        const res = await db
          .update(schema.replyRequests)
          .set({ status: "cancelled", finishedAt: new Date() })
          .where(and(eq(schema.replyRequests.id, active.id), eq(schema.replyRequests.status, "pending")))
          .returning({ id: schema.replyRequests.id });
        if (res.length) active = null;
      }
      if (active) throw new Error("返信待ちの発言があるため投稿できません。掛け合いが届いてから投稿してください。");
      // なりきり: なりきり中のキャラが設定されていれば、投稿は
      // 話題ではなくそのキャラ本人の発言として保存する（user_authored=1）。
      // 「なりきりキャラの台詞」の設定にかかわらず、AIが返信するリクエストを作る。
      // 違いは生成時にAIがなりきりキャラの台詞まで書くかどうかだけ
      // （getWorkItems のプロンプトで切り替える）。
      if (g.roleplayCharacterId != null) {
        const rc = await findCharacter(db, g.roleplayCharacterId);
        if (rc) {
          const seq = g.nextSeq;
          const stmts: [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]] = [
            db.insert(schema.groupMessages).values({
              groupId: g.id,
              kind: "character",
              characterId: rc.id,
              speakerName: rc.displayName,
              body: args.body,
              seq,
              userAuthored: 1,
              segmentNo: g.currentSegmentNo,
            }),
            db
              .update(schema.groups)
              // 利用者が発言したら、自動議題の連続自動投稿の数え直しをする。
              // あわせて、前回の生成で提示された返事の選択肢は消す（利用者が
              // 何か送信したらその回の選択肢は消える）。
              .set({ nextSeq: seq + 1, lastReadSeq: Math.max(g.lastReadSeq, seq), autoTopicCount: 0, pendingChoices: "[]" })
              .where(eq(schema.groups.id, g.id)),
          ];
          await db.batch(stmts);
          await recordUserPost(db, "group", g.id, {
            title: `送信: グループ「${g.name}」`,
            body: args.body,
            relatedType: "group",
            relatedId: g.id,
          });
          let requestId = 0;
          {
            const memberRows = await groupMemberRows(db, g.id);
            const others = memberRows.filter((m) => m.character && m.characterId !== rc.id);
            // 「AIも演じる」(roleplayContinue=1) ではAIがなりきりキャラの台詞も
            // 書けるため、他の参加キャラがいなくても（1人グループでも）返信できる。
            // 「自分だけが演じる」(0) ではAIが書けるのは他のキャラだけなので、
            // 他の参加キャラがいる時だけリクエストを作る。
            if (g.roleplayContinue === 1 || others.length > 0) {
              const ins = await db
                .insert(schema.replyRequests)
                .values({ targetKind: "group", targetId: g.id, uptoSeq: seq, status: "pending" })
                .returning({ id: schema.replyRequests.id });
              requestId = ins[0]!.id;
            }
          }
          ctx.invalidateQueries();
          // 直前に pending を作成済みの対象は、runSignalAll での再判定を省略
          // する（B-2）。このリクエストの upto_seq は最新の発言（なりきり発言
          // 自身）の seq で、未返信の通常話題の末尾 seq はそれより大きくなら
          // ないため、全走査の pending 分岐（前進のみ）でも結果は変わらない。
          // リクエストを作成しない場合（1人グループ＋「自分だけが演じる」）は
          // 起動する仕事が無いため、合図は実行しない（自動レビュー廃止後は
          // 単独レビューの登録も無い）。
          if (requestId) await runSignalAll(ctx, db, { kind: "group", targetId: g.id, requestId });
          return { seq, request_id: requestId };
        }
        // なりきり先のキャラが削除されていたら、設定を解除して通常投稿として扱う。
        await db.update(schema.groups).set({ roleplayCharacterId: null }).where(eq(schema.groups.id, g.id));
      }
      const seq = g.nextSeq;
      const stmts: [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]] = [
        db.insert(schema.groupMessages).values({ groupId: g.id, kind: "user", speakerName: "", body: args.body, seq, segmentNo: g.currentSegmentNo }),
        // 利用者が発言したら、自動議題の連続自動投稿の数え直しをする。
        // あわせて、前回の生成で提示された返事の選択肢は消す。
        db.update(schema.groups).set({ nextSeq: seq + 1, autoTopicCount: 0, pendingChoices: "[]" }).where(eq(schema.groups.id, g.id)),
      ];
      await db.batch(stmts);
      const requestId = await finishPost(ctx, db, "group", g.id, {
        title: `送信: グループ「${g.name}」`,
        body: args.body,
        relatedType: "group",
        relatedId: g.id,
      });
      return { seq, request_id: requestId };
    },
  }),

  deleteGroup: defineAction({
    description: "グループと掛け合い・生成記録・関連する全体ログ・レビュー履歴・音声を削除します。生成中は実行できません。",
    request: z.object({ group_id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      await getGroupOrThrow(db, args.group_id);
      await guardDestructive(db, "group", args.group_id);
      await deleteConversationData(ctx, db, "group", args.group_id);
      await db.batch([
        db.delete(schema.groupMembers).where(eq(schema.groupMembers.groupId, args.group_id)),
        db.delete(schema.groups).where(eq(schema.groups.id, args.group_id)),
      ]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
};
