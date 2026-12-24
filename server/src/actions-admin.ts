import { defineAction, z } from "@hatch/space-sdk";
import { and, asc, eq, ne } from "drizzle-orm";
import * as schema from "./schema";
import { checkAvatarToolAvailable, deviceKeyArg, okResponse } from "./action-shared";
import { APP_LOG_KINDS, APP_LOG_LIMIT } from "./app-log";
import { deviceMetaKey, getDb, getDeviceMeta, getMeta, setMeta } from "./core";
import {
AVATAR_LINK_KEY,
AVATAR_TOOL_REQUIRED_MESSAGE,
GROUP_AUTO_DELETE_KEY,
GROUP_RETENTION_DAY_OPTIONS,
GROUP_RETENTION_DAYS_KEY,
POLISH_AFTER_GENERATION_KEY,
readGlobalPrefs,
resetGroupRetentionSweep,
} from "./global-prefs";
import {
  CHARACTER_INPUT_DRAFT_META_KEY,
  clearSubmittedAutoInputDraft,
  readAutoInputDraft,
} from "./character-input-draft";
import { collectQueueItems, cancelQueueItem } from "./queue";
import { runSignalAll } from "./signal";
import { diffEntryOut, parseRevisionDiff } from "./diff";
import type { DiffEntry } from "./diff";
import { registerFlavorHistory } from "./flavor-history";
import { privileged } from "@space/privileged";
import { REPLY_ENGINES, MODEL_NAME_MAX, MODEL_NAME_PATTERN, readReplyAiSettings, readEngineAuthErrors, readEngineLoginVerified, recordEngineLoginVerified, REPLY_ENGINE_KEY, CLAUDE_MODEL_KEY, COPILOT_MODEL_KEY, CODEX_MODEL_KEY, GEMINI_MODEL_KEY, ANTIGRAVITY_MODEL_KEY } from "./reply-ai";
import { scheduleOutSchema, scheduleToOut, scheduleInputSchema, validateScheduleInput, scheduleInputToValues, scheduleRowToInput } from "./schedule-io";
import { NOTIFY_ERROR_KEY } from "./notify";
// アプリ全体のテーマカラー。保存値・応答・検証で共用する。
const THEME_COLORS = ["default", "light", "light2", "dark", "dark2"] as const;
type ThemeColor = (typeof THEME_COLORS)[number];
const THEME_COLOR_META_KEY = "pref_theme_color";
// 再読み込み後に元の画面へ戻るための控え（デバイス別 meta）。
const LAST_VIEW_META_KEY = "last_view";
// キャラクターを追加ページの入力途中の控え（meta）のキーは
// character-input-draft.ts（自動作成の受付時の消去と共用）。
// モデル名（選択肢の値と自由入力の両方）。検証の正は reply-ai.ts の
// isValidModelName と同じ形（空文字・100文字超・制御文字・空白・
// シェルで特別な意味を持つ文字を弾く）。
const modelNameSchema = z.string().trim().min(1).max(MODEL_NAME_MAX).regex(MODEL_NAME_PATTERN);
// エンジンごとの実行可否（赤色表示用）。available は binary・
// credentials・auth_error の全てが問題ない時だけ true。
const engineStatusSchema = z.object({
  available: z.boolean(),
  binary: z.boolean(),
  credentials: z.boolean(),
  auth_error: z.boolean(),
});

export const adminActions = {

  // ----------------------------------------------------- scheduling

  listSchedules: defineAction({
    description: "スケジューリング（自動生成）の一覧を返します。各スケジュールの設定値と対象グループ名に加え、対象に選べるグループ（解散しておらず、なりきり設定が有効でないグループ）の一覧も、グループ一覧と同じ最終活動の新しい順で返します。",
    request: z.object({}),
    response: z.object({
      schedules: z.array(scheduleOutSchema),
      eligible_groups: z.array(z.object({ id: z.number(), name: z.string() })),
    }),
    async handler(ctx) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.schedules).orderBy(asc(schema.schedules.id));
      const groupRows = await db.select().from(schema.groups).orderBy(asc(schema.groups.id));
      const groupNameById = new Map(groupRows.map((g) => [g.id, g.name]));
      // 対象グループの選択肢は、グループ一覧と同じく最終活動の新しい順
      // （最終発言時刻の降順、同点はID昇順）に並べる。最終活動の定義も
      // 一覧側（homeStatsBulk）と同一: 全発言の最新 createdAt、発言が
      // 無ければグループ作成時刻。
      const msgTimes = await db
        .select({ groupId: schema.groupMessages.groupId, createdAt: schema.groupMessages.createdAt })
        .from(schema.groupMessages);
      const lastActivityByGroup = new Map<number, number>();
      for (const m of msgTimes) {
        const t = m.createdAt.getTime();
        const cur = lastActivityByGroup.get(m.groupId);
        if (cur === undefined || t > cur) lastActivityByGroup.set(m.groupId, t);
      }
      const eligible = groupRows
        .filter((g) => g.status === "active" && g.roleplayCharacterId == null)
        .map((g) => ({
          id: g.id,
          name: g.name,
          lastActivity: lastActivityByGroup.get(g.id) ?? g.createdAt.getTime(),
        }))
        .sort((a, b) => b.lastActivity - a.lastActivity || a.id - b.id)
        .map(({ id, name }) => ({ id, name }));
      return {
        schedules: rows.map((s) => scheduleToOut(s, s.targetGroupId != null ? (groupNameById.get(s.targetGroupId) ?? null) : null)),
        eligible_groups: eligible,
      };
    },
  }),

  createSchedule: defineAction({
    privileged: [privileged.resolveMediatorPaths],
    description: "自動生成のスケジュールを新規作成します。対象は既存グループ（なりきり設定が有効なグループは選べません）か、毎回新規チャット（カテゴリからランダム抽選。カテゴリ未指定の場合は全キャラから抽選）のどちらかです。新規チャット型では friendliness_level（全体の友好度 1〜5、既定 3）と tone_level（全体のトーン 1〜5、既定 3、友好度とは独立）を指定でき、作成されるグループへそのまま引き継がれます（メンバー別上書きはスケジュール側では決まらないため持ちません）。friendliness_random / tone_random=true のゲージは「ランダム」として保存され、発火してグループを作るたびに 1〜5 を振り直します（レベル側はランダム解除時に戻る固定値として保持されます）。新規チャット型では web_search（Web検索の許可、既定 false）も指定でき、作成されるグループへ引き継がれます（既存グループ型はグループ側の設定に従います）。「冒頭に議題を自動投稿」がオンの場合は、発火時に通常の冒頭生成の代わりに、「自動」ボタンと同じ議題の生成・投稿を行い、そこから掛け合いを始めます。",
    request: scheduleInputSchema,
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      await validateScheduleInput(db, args);
      const ins = await db
        .insert(schema.schedules)
        .values(scheduleInputToValues(args))
        .returning({ id: schema.schedules.id });
      // 新規チャット型で指定されたフレーバーは「新しく指定された」ものとして
      // フレーバー履歴へ登録する（すでに履歴にある同一内容は登録されない）。
      if (args.target_type === "new") await registerFlavorHistory(db, args.flavors);
      ctx.invalidateQueries();
      // 保存時点で発火時刻を過ぎている分は、予備の巡回を待たずその場で判定する。
      if (args.enabled) await runSignalAll(ctx, db);
      return { id: ins[0]!.id };
    },
  }),

  updateSchedule: defineAction({
    privileged: [privileged.resolveMediatorPaths],
    description: "自動生成のスケジュールの設定を保存します（名前・有効/無効・頻度・曜日・時刻・対象・カテゴリ・人数・モブ/ナレーション/Web検索・冒頭に議題を自動投稿・フレーバー）。発火済みスロットの記録（last_fired_slot）と前回生成グループは保持されます。",
    request: scheduleInputSchema.extend({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.schedules).where(eq(schema.schedules.id, args.id));
      if (!rows[0]) throw new Error("スケジュールが見つかりません");
      await validateScheduleInput(db, args);
      await db
        .update(schema.schedules)
        .set({ ...scheduleInputToValues(args), updatedAt: new Date() })
        .where(eq(schema.schedules.id, args.id));
      // 作成時と同様、新規チャット型で新しく指定されたフレーバーは履歴へ登録する。
      if (args.target_type === "new") await registerFlavorHistory(db, args.flavors);
      ctx.invalidateQueries();
      if (args.enabled) await runSignalAll(ctx, db);
      return { ok: true };
    },
  }),

  deleteSchedule: defineAction({
    description: "自動生成のスケジュールを削除します。作成済みのグループや会話履歴には影響しません。",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      await db.delete(schema.schedules).where(eq(schema.schedules.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setScheduleEnabled: defineAction({
    privileged: [privileged.resolveMediatorPaths],
    description: "自動生成のスケジュールの有効/無効を切り替えます。有効化する時は、対象グループのなりきり設定などを再検証します。",
    request: z.object({ id: z.number().int().positive(), enabled: z.boolean() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.schedules).where(eq(schema.schedules.id, args.id));
      const s = rows[0];
      if (!s) throw new Error("スケジュールが見つかりません");
      if (args.enabled) {
        await validateScheduleInput(db, { ...scheduleRowToInput(s), enabled: true });
      }
      await db
        .update(schema.schedules)
        .set({ enabled: args.enabled ? 1 : 0, updatedAt: new Date() })
        .where(eq(schema.schedules.id, s.id));
      ctx.invalidateQueries();
      // 有効化時点で発火時刻を過ぎている分はその場で判定する。
      if (args.enabled) await runSignalAll(ctx, db);
      return { ok: true };
    },
  }),

  // ----------------------------------------------------- app logs

  listAppLogs: defineAction({
    description: "全体ログの見出し一覧を新しい順に最大500件返します（種別・見出し・時刻のみ。本文は getAppLogBody で個別に取得します）。kind を渡すと、その種別のログだけに絞り込みます（保持上限は全種別合算の最新500件で、絞り込みはその中から行います）。",
    request: z.object({
      kind: z.enum(APP_LOG_KINDS).optional(),
    }),
    response: z.object({
      logs: z.array(
        z.object({
          id: z.number(),
          kind: z.string(),
          title: z.string(),
          created_at: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db
        .select({ id: schema.appLogs.id, kind: schema.appLogs.kind, title: schema.appLogs.title, createdAt: schema.appLogs.createdAt })
        .from(schema.appLogs)
        .orderBy(asc(schema.appLogs.id));
      const logs = [...rows]
        .reverse()
        .slice(0, APP_LOG_LIMIT)
        .filter((r) => args.kind === undefined || r.kind === args.kind)
        .map((r) => ({
          id: r.id,
          kind: r.kind,
          title: r.title,
          created_at: r.createdAt.toISOString(),
        }));
      return { logs };
    },
  }),

  exportAppLogs: defineAction({
    description: "全体ログの全件（保持上限の最新500件、新しい順）を見出しと本文つきで返します。全体ログ画面の「全てのログをファイルでダウンロード」が使い、クライアント側で1つのテキストファイルに整形して保存します。種別の絞り込みは行わず、保持している全てを返します。",
    request: z.object({}),
    response: z.object({
      logs: z.array(
        z.object({
          id: z.number(),
          kind: z.string(),
          title: z.string(),
          body: z.string(),
          created_at: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = getDb(ctx);
      const rows = await db
        .select({ id: schema.appLogs.id, kind: schema.appLogs.kind, title: schema.appLogs.title, body: schema.appLogs.body, createdAt: schema.appLogs.createdAt })
        .from(schema.appLogs)
        .orderBy(asc(schema.appLogs.id));
      const logs = [...rows]
        .reverse()
        .slice(0, APP_LOG_LIMIT)
        .map((r) => ({
          id: r.id,
          kind: r.kind,
          title: r.title,
          body: r.body,
          created_at: r.createdAt.toISOString(),
        }));
      return { logs };
    },
  }),

  // ----------------------------------------------------- 生成待ちキュー

  listQueue: defineAction({
    description: "現在生成待ち（pending）・処理中（processing）・ログイン待ち（auth_wait）・制限待ち（rate_wait）のものを全種別まとめて古い順に返します。対象は返信生成（reply_requests）、レビュー見直し（reviews、自動レビュー含む）、再生成（regenerations の候補 seq>=1）、議題作成（meta の topic_pending）、小説生成（novel_work_items）、キャラクター自動作成（character_create_drafts）の種別です。各項目には種別・項目ID（id。topic では対象ID）・対象種別（target_kind）・対象の表示名・状態（pending / processing / auth_wait / rate_wait）・由来（manual / auto / schedule）・投入時刻・再開予定時刻（resume_at。制限待ちの時だけ入り、それ以外は空）と、ログイン待ち・制限待ちの理由表示用エンジン（engine。分からない時・保留でない時は空）が入ります。auth_wait は生成AI（Antigravity CLI / Claude / GitHub Copilot / Codex CLI / Gemini）のログイン切れ・APIキー未設定や無効で失敗とせず保留している状態で、再ログイン・キー設定後に自動で再開します（画面では Gemini の時だけ「APIキー認証待ち」と出します）。rate_wait は生成AIの使用量上限（Copilot のAIクレジット枯渇・Codex の使用量上限を含む）で失敗とせず保留している状態で、resume_at の時刻に自動で再開します。待ちが無ければ items は空です。",
    request: z.object({}),
    response: z.object({
      items: z.array(
        z.object({
          kind: z.enum(["reply", "review", "regen", "topic", "novel", "voice", "character_create"]),
          id: z.number(),
          target_kind: z.string(),
          target_label: z.string(),
          detail: z.string(),
          status: z.enum(["pending", "processing", "auth_wait", "rate_wait"]),
          origin: z.enum(["manual", "auto", "schedule"]),
          created_at: z.string(),
          resume_at: z.string(),
          engine: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = getDb(ctx);
      return { items: await collectQueueItems(db) };
    },
  }),

  cancelQueueItem: defineAction({
    description: "生成待ちキューの1項目を取りやめます（キュー画面の項目ごとのキャンセルボタン用）。kind と id（topic の場合は target_kind と対象ID）で項目を指定します。返信生成を取りやめた場合は「送信を取り消す」と同じ扱いで、対象の利用者発言を取り除いて本文を戻し下書きへ保存します（処理中だった場合は生成結果は破棄され反映されません）。レビュー・再生成・議題作成の取りやめは、その仕事を取りやめるだけで会話データには影響しません。キャラクター自動作成の取りやめは下書きごと削除します。既に終わっていた項目では cancelled=false を返します。",
    request: z.object({
      kind: z.enum(["reply", "review", "regen", "topic", "novel", "voice", "character_create"]),
      id: z.number().int().positive(),
      target_kind: z.string().max(32),
    }),
    response: z.object({ cancelled: z.boolean() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const cancelled = await cancelQueueItem(db, args);
      if (cancelled) ctx.invalidateQueries();
      return { cancelled };
    },
  }),

  cancelAllQueueItems: defineAction({
    description: "生成待ちキューの全項目を取りやめます（キュー画面の「全てキャンセル」ボタン用。確認は画面側で行います）。各項目の扱いは cancelQueueItem と同じです。取りやめた件数を返します。",
    request: z.object({}),
    response: z.object({ cancelled_count: z.number() }),
    async handler(ctx) {
      const db = getDb(ctx);
      const items = await collectQueueItems(db);
      let cancelled = 0;
      for (const it of items) {
        if (await cancelQueueItem(db, it)) cancelled++;
      }
      if (cancelled) ctx.invalidateQueries();
      return { cancelled_count: cancelled };
    },
  }),

  // ----------------------------------------------------- 全体設定

  getGlobalSettings: defineAction({
    description: "全体設定を返します。notify_reply は「返信が届いたらMuseに通知する」の ON/OFF です（既定は OFF）。notify_error は「エラーが出た時にMuseに通知する」の ON/OFF です（既定は ON）。ON の時は、ログイン切れ・JSON形式エラー・小説の形式違反による要対応など、あらゆるエラーで自動再試行・自動修正を使い切って処理が止まった時にMuseへ通知します（再試行・修正・制限待ちの自動再開が残っている間は通知しません）。reply_engine は「返信を考えるAI」（muse = 見張り役のClaudeが自分で考える、未保存時の既定はこちらで画面でも一番上 / antigravity = 分離Antigravity CLI（agy。Google AI Pro等のサブスクリプション枠） / claude = 分離Claude Code / codex = 分離Codex CLI / gemini = Gemini API（APIキー方式） / copilot = 分離GitHub Copilot CLI。muse の下は表示名のアルファベット順）で、全チャット・グループ共通です。claude_model は reply_engine が claude の時に使うモデル（sonnet = 既定 / opus / haiku / auto = モデルを指定せず Claude Code 側の既定の選択に任せる）、copilot_model は reply_engine が copilot の時に使うモデル（auto = 既定でCopilot側の自動選択 / claude-sonnet-5.5 / gpt-6-luna 等）、codex_model は reply_engine が codex の時に使うモデル（auto = 既定でモデルを指定せずCodex側の既定モデル / gpt-6.1-terra / gpt-6-astra / gpt-6.3-astra / gpt-6.1-sol）、gemini_model は reply_engine が gemini の時に使うモデル（auto = 既定モデル gemini-3.8-flash / gemini-4-hydrogen / gemini-4-neon / gemini-4-carbon / gemini-3.8-flash / gemini-3.5-flash-lite。自由入力も可）、antigravity_model は reply_engine が antigravity の時に使うモデル（auto = モデルを指定せずAntigravity CLI側の既定モデル / gemini-4-neon-high / gemini-4-carbon-medium 等の努力量込みスラッグ。自由入力も可）です。Antigravity CLIは未ログイン・ログイン切れでログイン待ち、契約枠の上限で制限待ちになります（AIクレジットの超過課金は使いません）。Gemini のAPIキーは接続ヘルパー（環境変数 CHARA_CHAT_GEMINI_HELPER_PATH か宣言既定値。キーはヘルパー側で代理交換され、実キーは読まない）が在ればそれを使い、無い環境では環境変数 GEMINI_API_KEY か ~/.config/chara-chat/gemini-api-key（環境変数 CHARA_CHAT_GEMINI_API_KEY_PATH で上書き可）から読み、キー未設定・無効はログイン待ち、レート制限・quota は制限待ちになります。レビューの見直し（手動・自動・再レビュー）と、作品ごとにAI指定の無い小説の生成も reply_engine と各モデルに従います。小説のリサーチ（事前・構想後とも）は、Web検索が可能なエンジンではそのエンジンで検索を有効化して実行され、GitHub Copilot の時だけ仲介が検索します。「自動」の議題作成と小説の表紙は reply_engine の影響を受けません。モデルは選択肢に無い文字列も自由入力で保存でき（英数字と . _ - / : @ + のみ、100文字まで）、生成時はそのまま --model / -m へ渡されます。engine_status は Antigravity CLI / Claude / GitHub Copilot / Codex CLI / Gemini の実行可否で、binary（解決済みバイナリが見つかるか。Gemini は同梱アダプタの有無、Antigravity CLI は同梱アダプタと agy バイナリの有無）・credentials（認証情報が在るか。本体のログイン情報・生成専用フォルダへのコピー済み認証情報・ログイン設定済み記録（markEngineLoginVerified、または生成成功）のいずれかがあれば有り。Claude は長期トークンファイル（~/.config/chara-chat/claude-oauth-token）だけでも有り、Gemini はAPIキー（環境変数 GEMINI_API_KEY かキーファイル）か接続ヘルパー（環境変数 CHARA_CHAT_GEMINI_HELPER_PATH か宣言既定値）があれば有り。中身は読まない）・auth_error（最後の生成がログイン切れだったか）・available（全て問題なければ true）を返します。選択中のエンジンが未導入・未ログイン・ログイン切れの場合は画面で赤色警告を出し、選択していないエンジンの警告は出しませんが、選択自体は禁止されません。Muse は常時実行可能として扱い、engine_status には含みません。theme_color はアプリ全体のテーマカラー（default = デフォルト（システムのライト／ダークに合わせ、ダーク側は dark と同じ色） / light = ライト / light2 = ライト2（薄クリーム色） / dark = ダーク / dark2 = ダーク2（紫系）、未保存時と、廃止した「システムに従う」が保存されている場合は default）で、デバイスごとに保持されます。device_key（端末側で作るデバイス識別子のハッシュ）を渡すとそのデバイスの値を返し、デバイス別の値が無い端末では従来の全体共通の値を返します。group_auto_delete_enabled はグループタブ「設定」の「チャット保持期間」欄にある「古いグループチャットを自動削除」の ON/OFF（既定 OFF。全体設定の欄からは移設済み）、group_retention_days はその保持期間（7 / 30 / 60 / 90 / 180日、既定 90日）で、ON の時は最終活動（最後の発言時刻、発言が無ければ作成時刻）から保持期間を過ぎたグループが定期処理で削除されます（お気に入り・既存グループ型スケジュールの対象・生成待ち／生成中のグループは除外）。avatar_link_enabled は「アバター管理との連携」の ON/OFF（既定 OFF。ただし設定未保存でも既存データがある環境では従来どおり ON として明示保存され、既存の状態が維持されます）で、OFF の時は一括取り込み・カテゴリ反映の仲介を開始せず、受け口（importCharactersBulk）も拒否します（手動のJSON取り込みは OFF でも使えます）。avatar_tool_available は連携先のアバター管理ツール（アバター総合管理アプリのスペース）がこの実行環境にあるかどうかで、false の時は画面で「アバター管理との連携」と「アバター管理から一括取り込み」を選択できない形（グレーアウト、説明は「アバター管理ツールが必要です」のみ）で出し、連携を ON にする保存も拒否されます。polish_after_generation は「生成後に推敲する」の ON/OFF（既定 OFF）で、ON の時は1対1・グループ返信の生成後に同じ生成エンジンで推敲パスを1回実行し、フォーマット崩れ・文章の破綻・キャラ設定との矛盾・他キャラ（特になりきり先）のセリフ混入をチェックして補正した最終文を保存します（推敲完了まで生成完了とみなさず、通知・音声自動生成も推敲後の文に対して行われます。推敲自体が失敗した場合は原文で完了し、ログイン待ち・制限待ちは既存生成と同様に保留されます。小説生成は対象外です。その分、生成に時間がかかります）。",
    request: z.object({
      device_key: deviceKeyArg,
      // 起動直後のテーマカラー取得など、エンジン・連携ツールの実在判定が
      // 不要な経路では false を渡して privileged 呼び出しを省略する。
      include_availability: z.boolean().optional(),
    }),
    response: z.object({
      notify_reply: z.boolean(),
      // エラーが出た時にMuseに通知する（既定 ON）。
      notify_error: z.boolean(),
      reply_engine: z.enum(REPLY_ENGINES),
      claude_model: z.string().max(MODEL_NAME_MAX),
      copilot_model: z.string().max(MODEL_NAME_MAX),
      codex_model: z.string().max(MODEL_NAME_MAX),
      gemini_model: z.string().max(MODEL_NAME_MAX),
      antigravity_model: z.string().max(MODEL_NAME_MAX),
      engine_status: z.object({
        claude: engineStatusSchema,
        copilot: engineStatusSchema,
        codex: engineStatusSchema,
        gemini: engineStatusSchema,
        antigravity: engineStatusSchema,
      }),
      theme_color: z.enum(THEME_COLORS),
      group_auto_delete_enabled: z.boolean(),
      group_retention_days: z.union([z.literal(7), z.literal(30), z.literal(60), z.literal(90), z.literal(180)]),
      avatar_link_enabled: z.boolean(),
      // アバター管理ツール（連携先スペース）がこの実行環境にあるか。
      // 無い時は連携トグルと一括取り込みを選択できない形で出す。
      avatar_tool_available: z.boolean(),
      // 生成後に推敲する（既定 OFF）。
      polish_after_generation: z.boolean(),
    }),
    // 実行可否の判定（バイナリ・認証情報ファイルの有無）とアバター
    // 管理ツールの有無判定に privileged を使う。
    privileged: [privileged.checkEngineAvailability, privileged.checkAvatarManagerAvailability],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const includeAvailability = args.include_availability !== false;
      const [ai, themeRaw, prefs, authErrors, loginVerified, notifyRaw] = await Promise.all([
        readReplyAiSettings(db),
        getDeviceMeta(db, THEME_COLOR_META_KEY, args.device_key),
        readGlobalPrefs(db),
        readEngineAuthErrors(db),
        readEngineLoginVerified(db),
        getMeta(db, "pref_notify_reply"),
      ]);
      const notifyErrorRaw = await getMeta(db, NOTIFY_ERROR_KEY);
      // 廃止した「システムに従う」（system）が保存されている場合は
      // デフォルトとして扱う。
      const themeColor: ThemeColor = (THEME_COLORS as readonly string[]).includes(themeRaw ?? "")
        ? (themeRaw as ThemeColor)
        : "default";
      // 実行可否（赤色表示用）: privileged でバイナリ・認証情報ファイルの
      // 有無を判定し、ログイン切れ記録（meta）と合わせて返す。判定に
      // 失敗した場合は警告を出さない側（binary / credentials = true）へ
      // 倒す（ログイン切れ記録だけはそのまま出す）。
      let availability = {
        claude: { binary: true, credentials: true },
        copilot: { binary: true, credentials: true },
        codex: { binary: true, credentials: true },
        gemini: { binary: true, credentials: true },
        antigravity: { binary: true, credentials: true },
      };
      let avatarToolAvailable = true;
      if (includeAvailability) {
        const [availRes, avatarRes] = await Promise.all([
          ctx
            .executePrivileged(privileged.checkEngineAvailability, { slug: ctx.slug })
            .catch(() => availability),
          checkAvatarToolAvailable(ctx),
        ]);
        availability = availRes;
        avatarToolAvailable = avatarRes;
      }
      const statusOf = (
        a: { binary: boolean; credentials: boolean },
        authError: boolean,
        verified: boolean,
      ) => {
        const credentials = a.credentials || verified;
        return {
          available: a.binary && credentials && !authError,
          binary: a.binary,
          credentials,
          auth_error: authError,
        };
      };
      return {
        notify_reply: notifyRaw === "1",
        notify_error: notifyErrorRaw !== "0",
        reply_engine: ai.engine,
        claude_model: ai.claudeModel,
        copilot_model: ai.copilotModel,
        codex_model: ai.codexModel,
        gemini_model: ai.geminiModel,
        antigravity_model: ai.antigravityModel,
        engine_status: {
          claude: statusOf(availability.claude, authErrors.claude, loginVerified.claude),
          copilot: statusOf(availability.copilot, authErrors.copilot, loginVerified.copilot),
          codex: statusOf(availability.codex, authErrors.codex, loginVerified.codex),
          gemini: statusOf(availability.gemini, authErrors.gemini, loginVerified.gemini),
          antigravity: statusOf(availability.antigravity, authErrors.antigravity, loginVerified.antigravity),
        },
        theme_color: themeColor,
        group_auto_delete_enabled: prefs.groupAutoDeleteEnabled,
        group_retention_days: prefs.groupRetentionDays,
        avatar_link_enabled: prefs.avatarLinkEnabled,
        avatar_tool_available: avatarToolAvailable,
        polish_after_generation: prefs.polishAfterGeneration,
      };
    },
  }),

  saveGlobalSettings: defineAction({
    description: "全体設定を保存します。notify_reply=true で、返信が届いた時にMuseへ通知メッセージを送るようになります。notify_error は「エラーが出た時にMuseに通知する」（既定 ON）で、ログイン切れ・JSON形式エラー・小説の形式違反による要対応など、自動再試行・自動修正を使い切って処理が止まった時の通知を切り替えます。reply_engine / claude_model / copilot_model / codex_model / gemini_model / antigravity_model は「返信を考えるAI」の選択で、モデルは選択肢に無い文字列も自由入力で保存できます（英数字と . _ - / : @ + のみ、100文字まで。空文字・制御文字を含む値は弾かれます）、モデルは選択肢に無い文字列も自由入力で保存でき（英数字と . _ - / : @ + のみ、100文字まで）、生成時はそのまま --model / -m へ渡されます。engine_status は Antigravity CLI / Claude / GitHub Copilot / Codex CLI / Gemini の実行可否で、binary（解決済みバイナリが見つかるか。Gemini は同梱アダプタの有無、Antigravity CLI は同梱アダプタと agy バイナリの有無）・credentials（認証情報が在るか。本体のログイン情報・生成専用フォルダへのコピー済み認証情報・ログイン設定済み記録（markEngineLoginVerified、または生成成功）のいずれかがあれば有り。Claude は長期トークンファイル（~/.config/chara-chat/claude-oauth-token）だけでも有り、Gemini はAPIキー（環境変数 GEMINI_API_KEY かキーファイル）か接続ヘルパー（環境変数 CHARA_CHAT_GEMINI_HELPER_PATH か宣言既定値）があれば有り。中身は読まない）・auth_error（最後の生成がログイン切れだったか）・available（全て問題なければ true）を返します。選択中のエンジンが未導入・未ログイン・ログイン切れの場合は画面で赤色警告を出し、選択していないエンジンの警告は出しませんが、選択自体は禁止されません。Muse は常時実行可能として扱い、engine_status には含みません。theme_color はアプリ全体のテーマカラーの選択で、device_key で指定されたデバイス用として保存されます（他のデバイスには影響しません。device_key を省略すると全体共通の値として保存されます）。省略した項目は現在の値を維持します。group_auto_delete_enabled / group_retention_days（7 / 30 / 60 / 90 / 180）はグループタブ「設定」の「チャット保持期間」欄の古いグループの自動削除と保持期間、avatar_link_enabled はアバター管理との連携の ON/OFF、polish_after_generation は「生成後に推敲する」の ON/OFF（既定 OFF。ON の時は1対1・グループ返信の生成後に同じ生成エンジンで推敲して補正した最終文を保存するため、生成に時間がかかります。小説生成は対象外です）です。自動削除まわりを変更すると、次の定期処理（signalAll）で即座に判定されます。",
    request: z.object({
      notify_reply: z.boolean().optional(),
      notify_error: z.boolean().optional(),
      reply_engine: z.enum(REPLY_ENGINES).optional(),
      claude_model: modelNameSchema.optional(),
      copilot_model: modelNameSchema.optional(),
      codex_model: modelNameSchema.optional(),
      gemini_model: modelNameSchema.optional(),
      antigravity_model: modelNameSchema.optional(),
      theme_color: z.enum(THEME_COLORS).optional(),
      group_auto_delete_enabled: z.boolean().optional(),
      group_retention_days: z
        .union([z.literal(7), z.literal(30), z.literal(60), z.literal(90), z.literal(180)])
        .optional(),
      avatar_link_enabled: z.boolean().optional(),
      polish_after_generation: z.boolean().optional(),
      device_key: deviceKeyArg,
    }),
    response: okResponse,
    // アバター管理ツールの有無判定（連携を ON にできるかの確認）に
    // privileged を使う。
    privileged: [privileged.checkAvatarManagerAvailability],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      if (args.notify_reply !== undefined) {
        await setMeta(db, "pref_notify_reply", args.notify_reply ? "1" : "0");
      }
      if (args.notify_error !== undefined) {
        await setMeta(db, NOTIFY_ERROR_KEY, args.notify_error ? "1" : "0");
      }
      if (args.reply_engine !== undefined) await setMeta(db, REPLY_ENGINE_KEY, args.reply_engine);
      if (args.claude_model !== undefined) await setMeta(db, CLAUDE_MODEL_KEY, args.claude_model);
      if (args.copilot_model !== undefined) await setMeta(db, COPILOT_MODEL_KEY, args.copilot_model);
      if (args.codex_model !== undefined) await setMeta(db, CODEX_MODEL_KEY, args.codex_model);
      if (args.gemini_model !== undefined) await setMeta(db, GEMINI_MODEL_KEY, args.gemini_model);
      if (args.antigravity_model !== undefined) await setMeta(db, ANTIGRAVITY_MODEL_KEY, args.antigravity_model);
      if (args.theme_color !== undefined) {
        await setMeta(db, deviceMetaKey(THEME_COLOR_META_KEY, args.device_key), args.theme_color);
      }
      if (args.group_auto_delete_enabled !== undefined) {
        await setMeta(db, GROUP_AUTO_DELETE_KEY, args.group_auto_delete_enabled ? "1" : "0");
      }
      if (args.group_retention_days !== undefined) {
        // 選択肢外の値が保存されることはスキーマで防いでいるが、
        // 保存形式の正として選択肢に含まれることもここで確かめる。
        if ((GROUP_RETENTION_DAY_OPTIONS as readonly number[]).includes(args.group_retention_days)) {
          await setMeta(db, GROUP_RETENTION_DAYS_KEY, String(args.group_retention_days));
        }
      }
      if (args.group_auto_delete_enabled !== undefined || args.group_retention_days !== undefined) {
        await resetGroupRetentionSweep(db);
      }
      if (args.polish_after_generation !== undefined) {
        await setMeta(db, POLISH_AFTER_GENERATION_KEY, args.polish_after_generation ? "1" : "0");
      }
      if (args.avatar_link_enabled !== undefined) {
        // アバター管理ツールが無い環境では連携を ON にできない
        // （画面でも選択できない形で出す。OFF への変更は常に可能）。
        if (args.avatar_link_enabled && !(await checkAvatarToolAvailable(ctx))) {
          throw new Error(AVATAR_TOOL_REQUIRED_MESSAGE);
        }
        await setMeta(db, AVATAR_LINK_KEY, args.avatar_link_enabled ? "1" : "0");
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // ログイン設定の完了記録。アプリ画面の警告文に従って Muse が
  // 対象AIへログイン（Gemini はAPIキー設定）し、動作確認まで済ませた
  // 後に呼ぶ。これにより未ログイン警告が消え、ログイン切れ記録も
  // 解除される。認証情報ファイルの有無判定が実行環境の制約で
  // ファイルを見つけられない場合でも、設定済みの状態を画面へ
  // 正しく出すための記録で、ログインそのものはこのアクションでは
  // 行わない。verified=false で記録を消す（ログアウト時など）。
  markEngineLoginVerified: defineAction({
    description: "生成AI（antigravity = Antigravity CLI / claude = Claude Code / codex = Codex CLI / copilot = GitHub Copilot CLI / gemini = Gemini APIキー）のログイン設定が完了し動作確認も済んだことを記録します。アプリ画面の未ログイン警告に従って Muse が対象AIへログイン（Gemini はAPIキー設定）した後に呼んでください。記録すると未ログイン警告とログイン切れ記録が解除されます。ログインそのものはこのアクションでは行いません。verified=false で記録を消します。",
    request: z.object({
      engine: z.enum(["antigravity", "claude", "codex", "copilot", "gemini"]),
      verified: z.boolean().optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      await recordEngineLoginVerified(db, args.engine, args.verified ?? true);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // ----------------------------------------------------- 画面の控え

  // 再読み込み後に元の画面へ戻るための控え。埋め込み表示では
  // ブラウザ側ストレージが保持されない場合があるため、現在の画面を
  // デバイス別 meta へも記録する。画面側が遷移時と表示中の定期更新で
  // 記録し、起動直後に5分以内の控えだけを復元する。
  recordLastView: defineAction({
    description: "現在の画面（個人／グループ／小説などの表示位置）をデバイス別に記録します。再読み込み後に元の画面へ戻るための控えで、表示内容や会話には影響しません。",
    request: z.object({
      device_key: deviceKeyArg,
      view_json: z.string().max(500),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      if (!args.device_key) return { ok: true };
      const db = getDb(ctx);
      await setMeta(
        db,
        deviceMetaKey(LAST_VIEW_META_KEY, args.device_key),
        JSON.stringify({ view_json: args.view_json, at: Date.now() }),
      );
      return { ok: true };
    },
  }),

  getLastView: defineAction({
    description: "recordLastView で記録した画面の控えと、記録からの経過ミリ秒を返します。控えが無い場合は view_json が空文字、age_ms が null です。",
    request: z.object({ device_key: deviceKeyArg }),
    response: z.object({
      view_json: z.string(),
      age_ms: z.number().nullable(),
    }),
    async handler(ctx, args) {
      if (!args.device_key) return { view_json: "", age_ms: null };
      const db = getDb(ctx);
      // デバイス別の控えだけを見る（全体共通へのフォールバックはしない。
      // 他のデバイスの画面へ飛ばされないため）。
      const raw = await getMeta(db, deviceMetaKey(LAST_VIEW_META_KEY, args.device_key));
      try {
        const parsed = JSON.parse(raw) as { view_json?: unknown; at?: unknown };
        if (typeof parsed.view_json !== "string" || typeof parsed.at !== "number") {
          return { view_json: "", age_ms: null };
        }
        return { view_json: parsed.view_json, age_ms: Math.max(0, Date.now() - parsed.at) };
      } catch {
        return { view_json: "", age_ms: null };
      }
    },
  }),

  // ----------------------------------------------------- キャラ入力の控え

  // キャラクターを追加ページ（自動で作成する／手動で作成する／
  // 取り込んで作成）の入力途中の内容。入力中にアプリを離れて
  // 再読み込みされても復帰できるよう、画面側が入力のたびに
  // （少し遅らせて）保存し、ページを開いた時に読み戻す。
  // 中身の組み立てと検証は画面側が行い、ここでは JSON 文字列の
  // まま meta へ保持するだけ。空文字の保存で控えを消す
  // （作成・取り込みの完了時と、復帰した入力を消す時）。
  saveCharacterInputDraft: defineAction({
    description: "キャラクターを追加ページの入力途中の内容（自動作成の名前・説明・画像、手動作成の全項目、取り込みJSON）を控えとして保存します。入力中にアプリを離れても、次に開いた時に続きから入力できるようにするためのもので、キャラクターの登録は行いません。空文字を保存すると控えを消します。",
    request: z.object({
      draft_json: z.string().max(8_000_000),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      if (args.draft_json) {
        // 壊れた控えを残さないよう、JSONオブジェクトであることだけ確認する。
        let parsed: unknown;
        try {
          parsed = JSON.parse(args.draft_json);
        } catch {
          throw new Error("入力の控えを保存できませんでした");
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("入力の控えを保存できませんでした");
        }
      }
      const db = getDb(ctx);
      await setMeta(db, CHARACTER_INPUT_DRAFT_META_KEY, args.draft_json);
      return { ok: true };
    },
  }),

  getCharacterInputDraft: defineAction({
    description: "saveCharacterInputDraft で保存したキャラクターを追加ページの入力途中の控えを返します。控えが無い場合は draft_json が空文字です。控えの自動作成分と名前・説明・画像が一致する自動作成の下書き（作り直しを除く）が既に登録されている場合は、送信済みの入力として自動作成分だけを消して返します。",
    request: z.object({}),
    response: z.object({
      draft_json: z.string(),
    }),
    async handler(ctx) {
      const db = getDb(ctx);
      const raw = await getMeta(db, CHARACTER_INPUT_DRAFT_META_KEY);
      // 送信済みなのに控えに残った自動作成の入力を読み戻し時に消す。
      // 受付確定時にも消すが、応答が届かなかった場合や、この対策より
      // 前に残った分も、入力画面へ戻った時に残って見えないようにする。
      const auto = readAutoInputDraft(raw);
      if (auto?.name && auto.description) {
        const rows = await db
          .select({
            description: schema.characterCreateDrafts.description,
            imageBase64: schema.characterCreateDrafts.imageBase64,
            targetCharacterId: schema.characterCreateDrafts.targetCharacterId,
          })
          .from(schema.characterCreateDrafts)
          .where(
            and(
              eq(schema.characterCreateDrafts.name, auto.name),
              ne(schema.characterCreateDrafts.status, "approved"),
            ),
          );
        const submitted = rows.some(
          (r) =>
            r.targetCharacterId === null &&
            r.description === auto.description &&
            r.imageBase64 === auto.imageBase64,
        );
        if (submitted) {
          const cleared = clearSubmittedAutoInputDraft(
            raw,
            auto.name,
            auto.description,
            auto.imageBase64,
          );
          if (cleared !== null) {
            await setMeta(db, CHARACTER_INPUT_DRAFT_META_KEY, cleared);
            return { draft_json: cleared };
          }
        }
      }
      return { draft_json: raw };
    },
  }),

  getAppLogBody: defineAction({
    description: "全体ログ1件の本文を返します（一覧で見出しを開いた時に呼びます）。レビューによる設定適用のログでは、適用された改訂（項目ごとの変更前→変更後の差分と、変更前後の設定JSON全文）も review_revision としてあわせて返し、ログ側でもレビュー履歴と同等の内容（何の値が入ったか・差分）が見られるようにします。改訂と結び付かないログでは review_revision は null です。レビューに紐付くログでは、そのレビューに生記録（見直しAIへ送ったプロンプト全文と返ってきたレスポンス全文）が残っている場合（自動レビュー分）、review_record としてあわせて返します。記録が無いレビューのログでは review_record は null です。レビューへ紐付けられるログでは review_target（そのレビューのIDと状態）も返し、全体ログ側でもレビュー履歴と同じ再レビュー欄（再レビューの送信と「変更前に戻す」）を出せるようにします。紐付けられないログでは review_target は null です。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      id: z.number(),
      kind: z.string(),
      title: z.string(),
      body: z.string(),
      created_at: z.string(),
      review_revision: z
        .object({
          id: z.number(),
          diff: z.array(diffEntryOut),
          before_json: z.string(),
          after_json: z.string(),
          reverted_at: z.string().nullable(),
        })
        .nullable(),
      review_record: z
        .object({
          prompt_text: z.string(),
          response_text: z.string(),
        })
        .nullable(),
      review_target: z
        .object({
          review_id: z.number(),
          status: z.string(),
        })
        .nullable(),
    }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.appLogs).where(eq(schema.appLogs.id, args.id));
      const r = rows[0];
      if (!r) throw new Error("ログが見つかりません");
      // レビュー適用ログ → 改訂（差分・変更前後の値）の解決。
      // 新しいログは related が ("review", レビューID) で改訂へ直接引ける。
      // それ以前のログ（related が ("character", キャラID)）は、本文の
      // 「変更項目:」一覧と改訂の差分項目が完全一致し、記録時刻も近い
      // 改訂がちょうど1件だけある場合に限り、その改訂として扱う
      // （曖昧な場合は結び付けない）。
      let revisionRow: typeof schema.settingRevisions.$inferSelect | undefined;
      if (r.relatedType === "review" && r.relatedId != null) {
        const revRows = await db
          .select()
          .from(schema.settingRevisions)
          .where(eq(schema.settingRevisions.reviewId, r.relatedId));
        revisionRow = revRows[0];
      } else if (
        r.relatedType === "character" &&
        r.relatedId != null &&
        ((r.kind === "review" && r.title.endsWith("（適用）")) ||
          (r.kind === "settings" && r.body.startsWith("レビューの見直しで設定が自動適用されました。変更項目:")))
      ) {
        const m = /変更項目: ([^\n]+)/.exec(r.body);
        if (m) {
          const pathsText = m[1]!.trim();
          const candidates = await db
            .select()
            .from(schema.settingRevisions)
            .where(eq(schema.settingRevisions.characterId, r.relatedId));
          const matched = candidates.filter((cand) => {
            if (Math.abs(cand.createdAt.getTime() - r.createdAt.getTime()) > 120_000) return false;
            return parseRevisionDiff(cand).map((x) => x.path).join("、") === pathsText;
          });
          if (matched.length === 1) revisionRow = matched[0];
        }
      }
      let reviewRevision: {
        id: number;
        diff: DiffEntry[];
        before_json: string;
        after_json: string;
        reverted_at: string | null;
      } | null = null;
      if (revisionRow) {
        reviewRevision = {
          id: revisionRow.id,
          diff: parseRevisionDiff(revisionRow),
          before_json: revisionRow.beforeJson,
          after_json: revisionRow.afterJson,
          reverted_at: revisionRow.revertedAt ? revisionRow.revertedAt.toISOString() : null,
        };
      }
      // レビュー生記録の解決: レビューIDへ紐付くログでは、そのレビューに
      // 記録されているプロンプト／レスポンス（自動レビュー分）を、レビュー
      // 履歴と同じ形で返せるようにする。記録が無い（手動レビュー等）場合は
      // null のままにし、画面側も何も表示しない。
      let reviewRecord: { prompt_text: string; response_text: string } | null = null;
      if (r.relatedType === "review" && r.relatedId != null) {
        const reviewRows = await db
          .select({ promptText: schema.reviews.promptText, responseText: schema.reviews.responseText })
          .from(schema.reviews)
          .where(eq(schema.reviews.id, r.relatedId));
        const rr = reviewRows[0];
        if (rr && (rr.promptText || rr.responseText)) {
          reviewRecord = { prompt_text: rr.promptText, response_text: rr.responseText };
        }
      }
      // 再レビュー欄用の対象レビュー解決: レビューへ紐付くログ（結果ログ・
      // 適用に伴う設定変更ログ）では、そのレビューのIDと状態を返し、
      // 全体ログ側でもレビュー履歴と同じ再レビュー欄（変更前に戻す含む）を
      // 出せるようにする。紐付け以前の過去ログは、改訂が引けた場合に限り
      // その改訂のレビューを対象とする。
      let reviewTarget: { review_id: number; status: string } | null = null;
      const targetReviewId =
        r.relatedType === "review" && r.relatedId != null ? r.relatedId : (revisionRow?.reviewId ?? null);
      if (targetReviewId != null) {
        const trows = await db
          .select({ id: schema.reviews.id, status: schema.reviews.status })
          .from(schema.reviews)
          .where(eq(schema.reviews.id, targetReviewId));
        const tr = trows[0];
        if (tr) reviewTarget = { review_id: tr.id, status: tr.status };
      }
      return {
        id: r.id,
        kind: r.kind,
        title: r.title,
        body: r.body,
        created_at: r.createdAt.toISOString(),
        review_revision: reviewRevision,
        review_record: reviewRecord,
        review_target: reviewTarget,
      };
    },
  }),
};
