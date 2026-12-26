// 音声読み上げのコア。
//
// 形の要点:
// - 吹き出し1個＝1仕事（voice_jobs）＝1 MP3（voice_assets）。内部は
//   ！・？・、・。などの区切り記号で分割し、アダプタ側で記号の後に
//   無音を挟んで結合する。間は声ごとに読点系・句点系を別々に
//   調整でき、既定はどちらも0.5秒（記号が連続しても1回分だけ。
//   キャラ毎には設定できない）。単体再生と連続再生（クライアント先読み）で、
//   連続再生では吹き出しの間も、前の吹き出しの末尾の記号に合わせた
//   設定値、区切り記号で終わらなければ0.4秒空ける。
// - 優先度は手動（返信の直後）と自動（再生成の後・小説の前）の2分割。
//   小説の空返し判定（getNovelWorkItems）は音声仕事を見ない（除外が正）。
// - 環境差はホスト側アダプタ（tools/tts-adapter-irodori.py）の入出力契約で
//   吸収する。同梱アダプタの実体は irodori-cpu 用。ツール無し環境はグレーアウト
//   ＋赤字の導入案内（Museへの頼み方付き）＋サーバ側拒否。
// - 書き戻しは仲介が completeVoiceJob へファイルとして渡す直接転送
//   （表紙画像の $file 経路と同じ。base64 を仲介の文脈に通さない）。
// - キャラ声設定は characters.voice_profile_json（設定JSONに入れない）。
// - 全体設定は meta の voice_* キー。チャット毎 voice_mode は
//   inherit/off/manual/auto。モブ・ナレーションはチャット毎に
//   全体に従う／読む／読まないで上書き可（「読まない」では手動ボタンも消す）。
// - キャラへの声の割当は手動で選ぶ（設定からの提案は無い）。
//   再生方法は未設定／読み上げ／SE再生で、
//   未設定が一番上でデフォルト。未設定の
//   キャラは読み上げを生成しない（手動・自動とも生成せず、生成
//   ボタンも出さない）。
//   個人チャットの音声設定メニューで手動・自動の時にだけ
//   「音声設定がありません」と表示する（チャット画面には出さない）。
// - キャラ毎に読み上げの代わりにSE再生モードを選べる。
//   SEの追加は全体設定の音声で読み上げとは別枠
//   （sound_effects＋blobs）。鳴らし方は台詞の文字数分（既定）／
//   一回だけで、前者はSE同士の再生間隔と間引く文字数（0=全文、
//   1=1・3・5…文字目だけ、2=1・4・7…文字目だけ。空白で数え直す）
//   を調整できる。SE再生でも
//   吹き出し内の区切り記号（改行含む）の後は設定したSE間隔の3倍の間を空け
//   （連続しても1回分だけ）、
//   文字は1文字ずつ表示する（間引いた文字も間引かなかった時と
//   同じ様に1文字ずつ出し、鳴らさないだけ。再生側の
//   client/src/voice.tsx が本文から刻みを組む）。SE再生は生成仕事を
//   作らず、音声生成ツールが無い環境でも再生できる。内蔵SE
//   「デフォルト(電子音)」はコードで合成して常時用意し、削除も名前の
//   編集もできない（ensureBuiltinSoundEffect）。
// - 声自体に種類・性別感は持たせない。
//   モブ／ナレーターといった役割（voice_roles）を別枠で用意し、
//   そちらでは使う声だけを選ぶ。特徴の選択肢は別に作らず、声の
//   説明文（caption）が特徴の正本で、モブの使い分けは選んだ声の
//   説明を読んで判断する。ナレーターは1つだけ。
// - 前処理（読み辞書・動作描写の除外・感情付けルール）はサーバ側で行い、
//   正規化済み入力を仕事へ固定する（cache_hash の材料を正確にするため。
//   アダプタ側は合成・結合・変換に専念する）。

import type { Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, asc, desc, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import * as schema from "./schema";
import { getDeviceMeta, getMetaMany, objRec, parseJsonRecord, strVal } from "./core";
import type { CharacterRow, Db, GroupRow } from "./core";
import { addAppLog } from "./app-log";
import { sha256Hex } from "./images-fetch";
import { notifyErrorStopped } from "./notify";

export const VOICE_TOOL_REQUIRED_MESSAGE =
  "音声生成ツールがこの環境に導入されていません。Museに「キャラクターチャットの音声読み上げに使えるよう、音声生成ツール（irodori-cpu）を導入して設定して」と頼んでください。";

// ------------------------------------------------------- 全体設定（meta）

export type VoiceEmotionLevel = "off" | "weak" | "standard";

/**
 * 読み上げの速さの既定（1.00は基本遅く感じられるため1.30）。
 * 未設定キャラ・新規プロファイル・
 * モブ／ナレーター枠の既定に使う。既に速さを保存しているキャラは
 * その値を保つ。
 */
export const VOICE_SPEED_DEFAULT = 1.3;

/** 役割枠の速さ（speed_x100）を生成用の倍率へ。範囲外は既定へ寄せる。 */
export function voiceRoleSpeed(role: VoiceRoleRow): number {
  const speed = role.speedX100 / 100;
  return Number.isFinite(speed) && speed >= 0.25 && speed <= 4 ? speed : VOICE_SPEED_DEFAULT;
}

/** 役割枠の感情付け。inherit は全体設定に従う。 */
export function voiceRoleEmotion(
  role: VoiceRoleRow,
  globalEmotion: VoiceEmotionLevel,
): VoiceEmotionLevel {
  return role.emotion === "inherit" ? globalEmotion : role.emotion;
}
export type VoiceMode = "inherit" | "off" | "manual" | "auto";
export type ResolvedVoiceMode = "off" | "manual" | "auto";
/**
 * 小説読み上げのフッター表示・「次へ」移動の単位。scene（シーン分け、既定）は番号も移動もシーン単位、
 * chunk（塊分け）は塊単位。生成の塊自体はどちらでも
 * シーンの境目で分ける。
 */
export type NovelPlaybackUnit = "scene" | "chunk";

/**
 * 区切り記号の後の間の既定（ms）。読点・句点とも現行の0.5秒。
 * 間は声ごとに設定する（voices.comma_pause_ms / period_pause_ms。
 * キャラ毎には設定できない）。生成時は使用する声の値を使い、
 * 次回生成分から効く。生成済み音声は作り直さない。小説側の間には
 * 効かない。
 */
export const VOICE_PAUSE_DEFAULT_MS = 500;
export const VOICE_PAUSE_MIN_MS = 0;
export const VOICE_PAUSE_MAX_MS = 2000;

/** 声の間の設定値を許容範囲へ寄せる（不正値は既定500）。 */
export function clampVoicePauseMs(value: number): number {
  if (!Number.isFinite(value)) return VOICE_PAUSE_DEFAULT_MS;
  return Math.min(VOICE_PAUSE_MAX_MS, Math.max(VOICE_PAUSE_MIN_MS, Math.round(value)));
}

/** 声ごとの読点・句点の間（ms）。 */
export function voicePauses(voice: VoiceRow): { commaPauseMs: number; periodPauseMs: number } {
  return {
    commaPauseMs: clampVoicePauseMs(voice.commaPauseMs),
    periodPauseMs: clampVoicePauseMs(voice.periodPauseMs),
  };
}

export interface VoiceSettings {
  enabled: boolean;
  /**
   * 自分の声: 自分で打ったテキストも
   * 読み上げるかの全体ON/OFF（既定OFF）。声は voice_roles の
   * purpose="self" 枠で指定し、チャット毎に個別の声へ変更できる
   * （characters / groups の self_voice_id）。
   */
  selfEnabled: boolean;
  // モブ・ナレーションの全体ON/OFFは無い。モブ・ナレーターの声が
  // 未設定なら読まず、設定されていれば
  // 読む（グループで「読まない」を明示した場合を除く）。
  /** デフォルトの音声設定（オフ／手動／自動）。チャット毎の音声設定が
   * 「全体に従う」の時にこの値になる。 */
  defaultMode: ResolvedVoiceMode;
  emotion: VoiceEmotionLevel;
  retentionDays: number;
  quotaMb: number;
  bitrateKbps: number;
  novelPlaybackUnit: NovelPlaybackUnit;
}

export const VOICE_META_KEYS = {
  enabled: "voice_ui_enabled",
  selfEnabled: "voice_self_enabled",
  // 旧「デフォルトで音声を自動生成する」ON/OFFと同じキーを使い続ける。
  // 旧値の解釈: "1"（ON）→自動、"0"・未設定（OFF）→手動。
  // 新値は "off" / "manual" / "auto" をそのまま保存する。
  defaultMode: "voice_auto_generate_default",
  emotion: "voice_emotion_level",
  retentionDays: "voice_retention_days",
  quotaMb: "voice_quota_mb",
  bitrate: "voice_bitrate",
  novelPlaybackUnit: "voice_novel_playback_unit",
} as const;

export async function readVoiceSettings(db: Db): Promise<VoiceSettings> {
  const m = await getMetaMany(db, Object.values(VOICE_META_KEYS));
  const bool = (key: string, fallback: boolean) => {
    const v = m.get(key);
    return v === undefined || v === "" ? fallback : v === "1";
  };
  const num = (key: string, fallback: number) => {
    const v = Number(m.get(key));
    return Number.isFinite(v) && v > 0 ? v : fallback;
  };
  const emotionRaw = m.get(VOICE_META_KEYS.emotion);
  return {
    enabled: bool(VOICE_META_KEYS.enabled, false),
    selfEnabled: bool(VOICE_META_KEYS.selfEnabled, false),
    defaultMode: ((): ResolvedVoiceMode => {
      const v = m.get(VOICE_META_KEYS.defaultMode);
      if (v === "off" || v === "manual" || v === "auto") return v;
      return v === "1" ? "auto" : "manual";
    })(),
    emotion: emotionRaw === "off" || emotionRaw === "standard" ? emotionRaw : "weak",
    retentionDays: num(VOICE_META_KEYS.retentionDays, 14),
    quotaMb: num(VOICE_META_KEYS.quotaMb, 500),
    bitrateKbps: num(VOICE_META_KEYS.bitrate, 32),
    // 既定はシーン分け。
    novelPlaybackUnit:
      m.get(VOICE_META_KEYS.novelPlaybackUnit) === "chunk" ? "chunk" : "scene",
  };
}

/** inherit の解決: デフォルトの音声設定（オフ／手動／自動）に従う。 */
export function resolveVoiceMode(settings: VoiceSettings, mode: VoiceMode): ResolvedVoiceMode {
  if (mode !== "inherit") return mode;
  return settings.defaultMode;
}

// ------------------------------------------------------- 自動再生の表示保留

export interface VoiceWithholdTarget {
  id: number;
  voiceMode: VoiceMode;
}

export interface VoiceWithheldBatches {
  /** 保留対象の生成バッチ（reply_requests.id）。 */
  batchIds: Set<number>;
  /** 仕事が直接指す発言。バッチを特定できない旧仕事の保険。 */
  messageIds: Set<number>;
}

export interface VoiceAutoplayWithheld {
  eligibleChatIds: Set<number>;
  eligibleGroupIds: Set<number>;
  chat: Map<number, VoiceWithheldBatches>;
  group: Map<number, VoiceWithheldBatches>;
}

// 音声の仕事自体は保持し、本文と未読の保留だけを打ち切る。
const VOICE_WITHHOLD_LIMIT_MS = 10 * 60 * 1000;

/**
 * 自動再生ONの端末で、音声自動生成が終わるまで本文を伏せる対象を返す。
 * 対象は「全体ON・この端末の自動再生ON・実効モード auto」のチャットで、
 * 保留バッチは自動生成の生成待ち／生成中仕事があるバッチと、返信保存
 * 直後でまだ仕事を作っている最中のバッチ（voice_auto_pending）。
 * 手動生成の仕事は対象にしない。
 */
export async function voiceAutoplayWithheldBatches(
  ctx: Ctx,
  db: Db,
  args: {
    deviceKey?: string;
    settings?: Promise<VoiceSettings>;
    chats: readonly VoiceWithholdTarget[];
    groups: readonly VoiceWithholdTarget[];
  },
): Promise<VoiceAutoplayWithheld> {
  const empty: VoiceAutoplayWithheld = {
    eligibleChatIds: new Set(),
    eligibleGroupIds: new Set(),
    chat: new Map(),
    group: new Map(),
  };
  const [settings, autoplayRaw] = await Promise.all([
    args.settings ?? readVoiceSettings(db),
    getDeviceMeta(db, "voice_autoplay", args.deviceKey),
  ]);
  if (!settings.enabled || autoplayRaw !== "1") return empty;
  const eligibleChatIds = new Set(
    args.chats
      .filter((c) => resolveVoiceMode(settings, c.voiceMode) === "auto")
      .map((c) => c.id),
  );
  const eligibleGroupIds = new Set(
    args.groups
      .filter((g) => resolveVoiceMode(settings, g.voiceMode) === "auto")
      .map((g) => g.id),
  );
  const result: VoiceAutoplayWithheld = {
    eligibleChatIds,
    eligibleGroupIds,
    chat: new Map(),
    group: new Map(),
  };
  if (!eligibleChatIds.size && !eligibleGroupIds.size) return result;

  const jobTargetConds = [
    ...(eligibleChatIds.size
      ? [
          and(
            eq(schema.voiceJobs.targetType, "dm"),
            inArray(schema.voiceJobs.targetId, [...eligibleChatIds]),
          ),
        ]
      : []),
    ...(eligibleGroupIds.size
      ? [
          and(
            eq(schema.voiceJobs.targetType, "group"),
            inArray(schema.voiceJobs.targetId, [...eligibleGroupIds]),
          ),
        ]
      : []),
  ];
  const markerTargetConds = [
    ...(eligibleChatIds.size
      ? [
          and(
            eq(schema.replyRequests.targetKind, "chat"),
            inArray(schema.replyRequests.targetId, [...eligibleChatIds]),
          ),
        ]
      : []),
    ...(eligibleGroupIds.size
      ? [
          and(
            eq(schema.replyRequests.targetKind, "group"),
            inArray(schema.replyRequests.targetId, [...eligibleGroupIds]),
          ),
        ]
      : []),
  ];
  const cutoff = new Date(Date.now() - VOICE_WITHHOLD_LIMIT_MS);
  const [jobs, markers] = await Promise.all([
    db
      .select({
        targetType: schema.voiceJobs.targetType,
        targetId: schema.voiceJobs.targetId,
        messageId: schema.voiceJobs.messageId,
        requestId: schema.voiceJobs.requestId,
      })
      .from(schema.voiceJobs)
      .where(
        and(
          eq(schema.voiceJobs.priority, "auto"),
          inArray(schema.voiceJobs.status, ["pending", "running"]),
          gt(schema.voiceJobs.createdAt, cutoff),
          or(...jobTargetConds),
        ),
      ),
    db
      .select({
        targetKind: schema.replyRequests.targetKind,
        targetId: schema.replyRequests.targetId,
        id: schema.replyRequests.id,
      })
      .from(schema.replyRequests)
      .where(
        and(
          eq(schema.replyRequests.voiceAutoPending, 1),
          gt(schema.replyRequests.finishedAt, cutoff),
          or(...markerTargetConds),
        ),
      ),
  ]);

  // ツールが使えない間は pending が進まない。SE の再生資格は残す。
  if (jobs.length || markers.length) {
    const tool = await ctx.executePrivileged(privileged.checkVoiceAvailability, {
      slug: ctx.slug,
      voice_files: [],
    }).catch(() => null);
    if (!tool?.tool_available) return result;
  }

  const entryFor = (kind: "chat" | "group", targetId: number): VoiceWithheldBatches => {
    const map = kind === "chat" ? result.chat : result.group;
    let entry = map.get(targetId);
    if (!entry) {
      entry = { batchIds: new Set(), messageIds: new Set() };
      map.set(targetId, entry);
    }
    return entry;
  };
  for (const marker of markers) {
    entryFor(marker.targetKind, marker.targetId).batchIds.add(marker.id);
  }
  for (const job of jobs) {
    const kind = job.targetType === "dm" ? "chat" : "group";
    const entry = entryFor(kind, job.targetId);
    entry.messageIds.add(job.messageId);
    if (job.requestId != null) {
      entry.batchIds.add(job.requestId);
      continue;
    }
    // 旧仕事では、バッチのきっかけになった自分の発言の仕事に
    // request_id が入っていない。その発言の直後の生成バッチを保留対象
    // として補う（新しい仕事では作成時にバッチIDを入れる）。
    if (kind === "chat") {
      const trigger = await db
        .select({ seq: schema.messages.seq })
        .from(schema.messages)
        .where(eq(schema.messages.id, job.messageId))
        .limit(1);
      if (!trigger[0]) continue;
      const next = await db
        .select({ requestId: schema.messages.requestId })
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.characterId, job.targetId),
            gt(schema.messages.seq, trigger[0].seq),
            sql`${schema.messages.requestId} is not null`,
          ),
        )
        .orderBy(asc(schema.messages.seq))
        .limit(1);
      if (next[0]?.requestId != null) entry.batchIds.add(next[0].requestId);
    } else {
      const trigger = await db
        .select({ seq: schema.groupMessages.seq })
        .from(schema.groupMessages)
        .where(eq(schema.groupMessages.id, job.messageId))
        .limit(1);
      if (!trigger[0]) continue;
      const next = await db
        .select({ requestId: schema.groupMessages.requestId })
        .from(schema.groupMessages)
        .where(
          and(
            eq(schema.groupMessages.groupId, job.targetId),
            gt(schema.groupMessages.seq, trigger[0].seq),
            sql`${schema.groupMessages.requestId} is not null`,
          ),
        )
        .orderBy(asc(schema.groupMessages.seq))
        .limit(1);
      if (next[0]?.requestId != null) entry.batchIds.add(next[0].requestId);
    }
  }
  return result;
}

export interface VoiceWithholdMessage {
  id: number;
  seq: number;
  requestId: number | null;
  /** 生成された発言か。自分の発言・議題カードは伏せない。 */
  generated: boolean;
}

/** 1チャット分の自動再生対象かどうかと、伏せる生成発言を返す。 */
export async function voiceAutoplayWithholdForTarget(
  ctx: Ctx,
  db: Db,
  args: {
    targetKind: "chat" | "group";
    targetId: number;
    voiceMode: VoiceMode;
    deviceKey?: string;
    settings: Promise<VoiceSettings>;
    messages: readonly VoiceWithholdMessage[];
  },
): Promise<{
  eligible: boolean;
  withheldMessageIds: number[];
  withheldRequestIds: number[];
  firstWithheldSeq: number | null;
}> {
  const target = { id: args.targetId, voiceMode: args.voiceMode };
  const withheld = await voiceAutoplayWithheldBatches(ctx, db, {
    deviceKey: args.deviceKey,
    settings: args.settings,
    chats: args.targetKind === "chat" ? [target] : [],
    groups: args.targetKind === "group" ? [target] : [],
  });
  const eligible =
    args.targetKind === "chat"
      ? withheld.eligibleChatIds.has(args.targetId)
      : withheld.eligibleGroupIds.has(args.targetId);
  const entry =
    args.targetKind === "chat"
      ? withheld.chat.get(args.targetId)
      : withheld.group.get(args.targetId);
  if (!eligible || !entry) {
    return {
      eligible,
      withheldMessageIds: [],
      withheldRequestIds: [],
      firstWithheldSeq: null,
    };
  }
  const withheldMessages = args.messages.filter(
    (m) =>
      m.generated &&
      (entry.messageIds.has(m.id) ||
        (m.requestId != null && entry.batchIds.has(m.requestId))),
  );
  return {
    eligible,
    withheldMessageIds: withheldMessages.map((m) => m.id),
    withheldRequestIds: [...entry.batchIds],
    firstWithheldSeq: withheldMessages.length
      ? Math.min(...withheldMessages.map((m) => m.seq))
      : null,
  };
}

// ------------------------------------------------------- 声の登録簿

export type VoiceRow = typeof schema.voices.$inferSelect;
export type VoiceRoleRow = typeof schema.voiceRoles.$inferSelect;
export type VoiceRolePurpose = VoiceRoleRow["purpose"];

// デフォルトの声項目は用意しない。
// 登録簿には任意に登録した声だけが入る。声自体に種類・性別感は
// 無く、モブ／ナレーターの使い分けは役割（voice_roles）側で
// 声を選んで決める。

export interface VoiceAvailability {
  toolAvailable: boolean;
  adapterAvailable: boolean;
  irodoriAvailable: boolean;
  ffmpegAvailable: boolean;
  ttsCmd: string;
  voiceDir: string;
  /** 登録済み声と、声ファイルが実在するか（available）。 */
  voices: (VoiceRow & { available: boolean })[];
  /** 声の役割（モブ／ナレーター）。 */
  roles: VoiceRoleRow[];
  /** 声フォルダ直下に在る .voice.gguf の一覧（未登録の声の発見用）。 */
  presentFiles: string[];
}

/**
 * 声フォルダに在るのに登録簿に無い声ファイル。
 * その環境で既に読み上げに使っている声などを、各環境で任意に
 * 登録できるようにするための一覧。声そのものはコードに埋め込まない。
 */
export function unregisteredVoiceFiles(availability: VoiceAvailability): string[] {
  const registered = new Set(availability.voices.map((v) => v.fileName));
  return availability.presentFiles.filter((f) => !registered.has(f));
}

/**
 * ツールと声ファイルの有無を privileged で判定する。
 * 呼び出し側アクションは privileged.checkVoiceAvailability の宣言が要る。
 * 判定に失敗した場合はツール無し側へ倒す（生成を誤って受けない）。
 */
export async function checkVoiceAvailability(ctx: Ctx, db: Db): Promise<VoiceAvailability> {
  const rows = await db.select().from(schema.voices).orderBy(asc(schema.voices.id));
  const roleRows = await db
    .select()
    .from(schema.voiceRoles)
    .orderBy(asc(schema.voiceRoles.sortOrder), asc(schema.voiceRoles.createdAt), asc(schema.voiceRoles.id));
  // 未設定キャラ用役割は使い分けの対象にしない（残っていても除く）。
  // 自分の声（self）はモブ・ナレーターと同じく残す。
  const roles = roleRows.filter(
    (r): r is VoiceRoleRow =>
      r.purpose === "mob" || r.purpose === "narrator" || r.purpose === "self",
  );
  try {
    const r = await ctx.executePrivileged(privileged.checkVoiceAvailability, {
      slug: ctx.slug,
      voice_files: rows.map((v) => v.fileName),
    });
    const existsByFile = new Map(r.files.map((f) => [f.file_name, f.exists]));
    return {
      toolAvailable: r.tool_available,
      adapterAvailable: r.adapter_available,
      irodoriAvailable: r.irodori_available,
      ffmpegAvailable: r.ffmpeg_available,
      ttsCmd: r.tts_cmd,
      voiceDir: r.voice_dir,
      voices: rows.map((v) => ({
        ...v,
        available: v.fileName !== "" && existsByFile.get(v.fileName) === true,
      })),
      roles,
      presentFiles: r.present_files,
    };
  } catch {
    return {
      toolAvailable: false,
      adapterAvailable: false,
      irodoriAvailable: false,
      ffmpegAvailable: false,
      ttsCmd: "",
      voiceDir: "",
      voices: rows.map((v) => ({
        ...v,
        available: false,
      })),
      roles,
      presentFiles: [],
    };
  }
}

// ------------------------------------------------------- サンプル音源

// キャラ音声設定で選んだ声を聴くための固定サンプル。
// 文は固定で、声ごとに1回だけ合成して voice_samples
// ＋blobs へ保存し、以降は即時再生する。キャラ毎の style・speed・
// seed は効かせない（声そのものの確認用）。seed は声の登録値が
// あればそれ、無ければ固定値を使う。
export const VOICE_SAMPLE_TEXT = "ボイスのサンプルです。";
const VOICE_SAMPLE_SEED = 20261218;

/** 用意済みサンプルの再生URL（voice_id → URL）。無い声は含まない。 */
export async function voiceSampleUrls(ctx: Ctx, db: Db): Promise<Map<string, string>> {
  const rows = await db.select().from(schema.voiceSamples);
  const urls = new Map<string, string>();
  for (const row of rows) {
    const url = await ctx.blobs.getUrl(row.blobKey).catch(() => null);
    if (url) urls.set(row.voiceId, url);
  }
  return urls;
}

/**
 * 実体ファイルのある声のうち、サンプルが無い（または声ファイルが
 * 変わった）分の固定サンプルを用意する。voiceId 指定時はその声だけ。
 * ツール無し環境では何もせず 0 を返す（画面側はグレーアウト済み）。
 * 呼び出し側アクションは privileged.synthesizeVoiceSample と
 * checkVoiceAvailability の宣言が要る。
 */
export async function prepareVoiceSamples(
  ctx: Ctx,
  db: Db,
  voiceId?: string,
): Promise<{ prepared: number; failed: number }> {
  const availability = await checkVoiceAvailability(ctx, db);
  if (!availability.toolAvailable) return { prepared: 0, failed: 0 };
  const settings = await readVoiceSettings(db);
  const existing = new Map(
    (await db.select().from(schema.voiceSamples)).map((r) => [r.voiceId, r]),
  );
  const targets = availability.voices.filter(
    (v) =>
      v.available &&
      (voiceId === undefined || v.id === voiceId) &&
      existing.get(v.id)?.voiceFile !== v.fileName,
  );
  let prepared = 0;
  let failed = 0;
  for (const voice of targets) {
    try {
      const r = await ctx.executePrivileged(privileged.synthesizeVoiceSample, {
        slug: ctx.slug,
        voice_id: voice.id,
        voice_file: voice.fileName,
        text: VOICE_SAMPLE_TEXT,
        seed: voice.seed ?? VOICE_SAMPLE_SEED,
        bitrate_kbps: settings.bitrateKbps,
      });
      if (!r.ok || !r.audio_base64) {
        failed++;
        // 失敗理由を残す（画面では再試行の案内だけのため、
        // 原因調査は全体ログでできるようにする）。
        await addAppLog(
          db,
          "settings",
          `声サンプルの用意に失敗: ${voice.displayName}（id: ${voice.id}）`,
          r.error || "理由不明",
        ).catch(() => undefined);
        continue;
      }
      const bytes = new Uint8Array(Buffer.from(r.audio_base64, "base64"));
      const isWav = r.mime === "audio/wav";
      const blobKey = `voice-sample/${voice.id}.${isWav ? "wav" : "mp3"}`;
      await ctx.blobs.put(blobKey, bytes, {
        contentType: isWav ? "audio/wav" : "audio/mpeg",
      });
      const values = {
        voiceId: voice.id,
        blobKey,
        voiceFile: voice.fileName,
        mime: isWav ? "audio/wav" : "audio/mpeg",
        durationMs: r.duration_ms,
        byteSize: bytes.length,
        createdAt: new Date(),
      };
      const prev = existing.get(voice.id);
      if (prev) {
        if (prev.blobKey !== blobKey) {
          await ctx.blobs.delete(prev.blobKey).catch(() => undefined);
        }
        await db
          .update(schema.voiceSamples)
          .set(values)
          .where(eq(schema.voiceSamples.voiceId, voice.id));
      } else {
        await db.insert(schema.voiceSamples).values(values);
      }
      prepared++;
    } catch (e) {
      failed++;
      await addAppLog(
        db,
        "settings",
        `声サンプルの用意に失敗: ${voice.displayName}（id: ${voice.id}）`,
        e instanceof Error ? e.message : String(e),
      ).catch(() => undefined);
    }
  }
  return { prepared, failed };
}

// 速度別サンプル: キャラ音声設定の速さ
// スライダーで選べる全速度（0.70〜1.40、0.05刻みの15段階）について、
// 「速度nの読み上げです」をその速度で合成し、声ごとに
// voice_speed_samples＋blobs へ固定保存する。固定サンプルと同じく
// キャラ毎の style・seed は効かせない（速度だけを比べるため）。
// seed は声の登録値、無ければ固定値。声ファイルか seed が変わった
// サンプルは現在の声のものではないため、再生URLへ含めず不足分と
// して作り直す。
export const VOICE_SPEED_SAMPLE_X100: readonly number[] = Array.from(
  { length: 15 },
  (_, i) => 70 + i * 5,
);

export function voiceSpeedSampleText(speedX100: number): string {
  return `速度${(speedX100 / 100).toFixed(2)}の読み上げです。`;
}

function voiceSampleSeed(voice: VoiceRow): number {
  return voice.seed ?? VOICE_SAMPLE_SEED;
}

/**
 * その声の用意済み速度別サンプルの再生URL（速度の昇順）。
 * 声ファイル・seed が現在の登録内容と食い違う分は含めない。
 */
export async function voiceSpeedSampleUrls(
  ctx: Ctx,
  db: Db,
  voice: VoiceRow,
): Promise<{ speed: number; url: string }[]> {
  const rows = await db
    .select()
    .from(schema.voiceSpeedSamples)
    .where(eq(schema.voiceSpeedSamples.voiceId, voice.id))
    .orderBy(asc(schema.voiceSpeedSamples.speedX100));
  const seed = voiceSampleSeed(voice);
  const samples: { speed: number; url: string }[] = [];
  for (const row of rows) {
    if (row.voiceFile !== voice.fileName || row.seed !== seed) continue;
    if (!VOICE_SPEED_SAMPLE_X100.includes(row.speedX100)) continue;
    const url = await ctx.blobs.getUrl(row.blobKey).catch(() => null);
    if (url) samples.push({ speed: row.speedX100 / 100, url });
  }
  return samples;
}

/**
 * その声の速度別サンプルの不足分を全て用意する（全サンプル生成）。
 * 既に用意済みの速度は作り直さない。ツール無し・声ファイル無しの
 * 場合は例外で拒否する（明示的に押された操作のため）。
 * 呼び出し側アクションは privileged.synthesizeVoiceSpeedSamples と
 * checkVoiceAvailability の宣言が要る。
 */
export async function prepareVoiceSpeedSamples(
  ctx: Ctx,
  db: Db,
  voiceId: string,
): Promise<{ prepared: number; failed: number; total: number; available: number }> {
  const availability = await checkVoiceAvailability(ctx, db);
  if (!availability.toolAvailable) throw new Error(VOICE_TOOL_REQUIRED_MESSAGE);
  const voice = availability.voices.find((v) => v.id === voiceId);
  if (!voice) throw new Error("選んだ声が登録されていません");
  if (!voice.available) throw new Error("声ファイルがありません");
  const settings = await readVoiceSettings(db);
  const seed = voiceSampleSeed(voice);
  const existing = new Map(
    (
      await db
        .select()
        .from(schema.voiceSpeedSamples)
        .where(eq(schema.voiceSpeedSamples.voiceId, voice.id))
    ).map((r) => [r.speedX100, r]),
  );
  const missing = VOICE_SPEED_SAMPLE_X100.filter((speedX100) => {
    const row = existing.get(speedX100);
    return !row || row.voiceFile !== voice.fileName || row.seed !== seed;
  });
  let prepared = 0;
  let failed = 0;
  if (missing.length) {
    const { results } = await ctx.executePrivileged(privileged.synthesizeVoiceSpeedSamples, {
      slug: ctx.slug,
      voice_id: voice.id,
      voice_file: voice.fileName,
      seed,
      bitrate_kbps: settings.bitrateKbps,
      items: missing.map((speedX100) => ({
        speed_x100: speedX100,
        text: voiceSpeedSampleText(speedX100),
      })),
    });
    for (const result of results) {
      if (!result.ok || !result.audio_base64) {
        failed++;
        continue;
      }
      const bytes = new Uint8Array(Buffer.from(result.audio_base64, "base64"));
      const isWav = result.mime === "audio/wav";
      const blobKey = `voice-speed-sample/${voice.id}/${result.speed_x100}.${isWav ? "wav" : "mp3"}`;
      await ctx.blobs.put(blobKey, bytes, {
        contentType: isWav ? "audio/wav" : "audio/mpeg",
      });
      const values = {
        voiceId: voice.id,
        speedX100: result.speed_x100,
        blobKey,
        voiceFile: voice.fileName,
        seed,
        mime: isWav ? "audio/wav" : "audio/mpeg",
        durationMs: result.duration_ms,
        byteSize: bytes.length,
        createdAt: new Date(),
      };
      const prev = existing.get(result.speed_x100);
      if (prev && prev.blobKey !== blobKey) {
        await ctx.blobs.delete(prev.blobKey).catch(() => undefined);
      }
      await db
        .insert(schema.voiceSpeedSamples)
        .values(values)
        .onConflictDoUpdate({
          target: [schema.voiceSpeedSamples.voiceId, schema.voiceSpeedSamples.speedX100],
          set: values,
        });
      prepared++;
    }
    // 応答に含まれなかった速度は失敗として数える。
    failed += missing.length - results.length;
  }
  const available = (await voiceSpeedSampleUrls(ctx, db, voice)).length;
  return { prepared, failed, total: VOICE_SPEED_SAMPLE_X100.length, available };
}

/** その声の速度別サンプルを blob ごと破棄する（声の変更・削除時）。 */
export async function deleteVoiceSpeedSamples(
  ctx: Ctx,
  db: Db,
  voiceId: string,
): Promise<void> {
  const rows = await db
    .select()
    .from(schema.voiceSpeedSamples)
    .where(eq(schema.voiceSpeedSamples.voiceId, voiceId));
  for (const row of rows) {
    await ctx.blobs.delete(row.blobKey).catch(() => undefined);
  }
  if (rows.length) {
    await db
      .delete(schema.voiceSpeedSamples)
      .where(eq(schema.voiceSpeedSamples.voiceId, voiceId));
  }
}

// ------------------------------------------------------- キャラ声設定

/**
 * キャラの音声の再生方法: unset = 未設定（デフォルト。一番上。
 * 読み上げは発生せず、設定画面では下の詳細も出さない）、
 * tts = 読み上げ、se = SE再生。
 */
export type CharacterVoiceMode = "unset" | "tts" | "se";
/** SE再生の鳴らし方: chars = 台詞の文字数分、once = 一回だけ。 */
export type SePlayMode = "chars" | "once";

/**
 * SE再生の鳴らし方の既定は台詞の文字数分（選択肢でも1番目に出す）。
 * 明示的に一回だけ（once）を選んだ保存値は
 * そのまま保つ。
 */
export const SE_PLAY_DEFAULT: SePlayMode = "chars";

/** SE同士の再生間隔の既定（ms）と許容範囲。 */
export const SE_INTERVAL_DEFAULT_MS = 90;
export const SE_INTERVAL_MIN_MS = 20;
export const SE_INTERVAL_MAX_MS = 1000;

/** SE再生で間引く文字数の既定（0=全文）と許容範囲。 */
export const SE_THIN_DEFAULT = 0;
export const SE_THIN_MIN = 0;
export const SE_THIN_MAX = 10;

export interface VoiceProfile {
  v: 1;
  // 再生方法: unset = 未設定
  // （デフォルト）、tts = 読み上げ、se = SE再生（読み上げの代わりに
  // 指定したSEを再生する）。旧形式（mode 無し）は、声が選ばれて
  // いれば読み上げ、無ければ未設定として扱う。
  mode: CharacterVoiceMode;
  // SE再生の指定: id は sound_effects の識別子（空なら未設定）、
  // play は台詞の文字数分（chars、既定）か一回だけ（once）か、interval_ms は
  // chars の時のSE同士の再生間隔、thin は chars の時に間引く文字数
  // （0=全文、1=1・3・5…文字目だけ、2=1・4・7…文字目だけ鳴らす。
  // 空白があると数え直す）。
  se: { id: string; play: SePlayMode; interval_ms: number; thin: number };
  // kind は assigned のみ（id が空なら未設定で、読み上げは生成しない）。
  // 旧形式の generic / custom / none（なし・読まない。廃止）は
  // 読み取り時に assigned へ寄せ、none は未設定として扱う。
  voice: { kind: "assigned"; id: string };
  style: string;
  speed: number;
  seed: number | null;
  reading: Record<string, string>;
  engine_opts: Record<string, unknown>;
  /** 旧・自動割当で入った声か（表示用。手動で変更できる）。 */
  auto_assigned: boolean;
}

export function parseVoiceProfile(json: string): VoiceProfile | null {
  if (!json.trim()) return null;
  const raw = parseJsonRecord(json);
  if (!raw) return null;
  const voice = objRec(raw["voice"]);
  const kindRaw = strVal(voice["kind"]);
  const readingRaw = objRec(raw["reading"]);
  const reading: Record<string, string> = {};
  for (const [k, v] of Object.entries(readingRaw)) {
    if (typeof v === "string" && k && v) reading[k] = v;
  }
  const speedRaw = Number(raw["speed"]);
  const seedRaw = raw["seed"];
  const seRaw = objRec(raw["se"]);
  const intervalRaw = Number(seRaw["interval_ms"]);
  const thinRaw = Number(seRaw["thin"]);
  return {
    v: 1,
    mode:
      raw["mode"] === "se"
        ? "se"
        : raw["mode"] === "unset"
          ? "unset"
          : raw["mode"] === "tts"
            ? "tts"
            : // 旧形式（mode 無し）: 声が選ばれていれば読み上げ、
              // 無ければ未設定（デフォルト）として扱う。
              strVal(voice["id"]) && kindRaw !== "none"
              ? "tts"
              : "unset",
    se: {
      id: strVal(seRaw["id"]),
      // 未指定・不正値は既定の文字数分。明示的な once は保つ。
      play: seRaw["play"] === "once" ? "once" : SE_PLAY_DEFAULT,
      interval_ms:
        Number.isFinite(intervalRaw) &&
        intervalRaw >= SE_INTERVAL_MIN_MS &&
        intervalRaw <= SE_INTERVAL_MAX_MS
          ? Math.round(intervalRaw)
          : SE_INTERVAL_DEFAULT_MS,
      thin: Number.isFinite(thinRaw)
        ? Math.min(SE_THIN_MAX, Math.max(SE_THIN_MIN, Math.round(thinRaw)))
        : SE_THIN_DEFAULT,
    },
    voice: {
      kind: "assigned",
      // 旧「なし（読まない）」は未設定へ寄せる。
      id: kindRaw === "none" ? "" : strVal(voice["id"]),
    },
    style: strVal(raw["style"]),
    speed:
      Number.isFinite(speedRaw) && speedRaw >= 0.25 && speedRaw <= 4
        ? speedRaw
        : VOICE_SPEED_DEFAULT,
    seed: typeof seedRaw === "number" && Number.isFinite(seedRaw) ? Math.trunc(seedRaw) : null,
    reading,
    engine_opts: objRec(raw["engine_opts"]),
    // 旧形式の suggested / confirmed（設定からの提案）は読み捨てる。
    // 提案だけ入っていたキャラは未設定に戻り、手動で選び直す。
    auto_assigned: raw["auto_assigned"] === true,
  };
}

export function emptyVoiceProfile(): VoiceProfile {
  return {
    v: 1,
    mode: "unset",
    se: { id: "", play: SE_PLAY_DEFAULT, interval_ms: SE_INTERVAL_DEFAULT_MS, thin: SE_THIN_DEFAULT },
    voice: { kind: "assigned", id: "" },
    style: "",
    speed: VOICE_SPEED_DEFAULT,
    seed: null,
    reading: {},
    engine_opts: {},
    auto_assigned: false,
  };
}

/**
 * 音声設定の状態: assigned = 設定あり（読み上げの声、またはSE再生の
 * SEが選ばれている）、unset = 未設定。未設定のキャラは読み上げを
 * 生成せず、SEも再生しない。
 */
export function voiceProfileState(
  profile: VoiceProfile | null,
): { state: "assigned" | "unset"; voiceId: string; mode: CharacterVoiceMode } {
  if (profile?.mode === "se") {
    return profile.se.id
      ? { state: "assigned", voiceId: profile.voice.id, mode: "se" }
      : { state: "unset", voiceId: profile.voice.id, mode: "se" };
  }
  if (profile?.mode === "unset") {
    return { state: "unset", voiceId: profile.voice.id, mode: "unset" };
  }
  if (profile?.voice.id) return { state: "assigned", voiceId: profile.voice.id, mode: "tts" };
  return { state: "unset", voiceId: "", mode: "unset" };
}

/**
 * SE再生（文字数分）で鳴らす回数（最低1回）。間引く文字数 thin が
 * 0 なら空白・改行を除いた全文字、1 なら1・3・5…文字目だけ、
 * 2 なら1・4・7…文字目だけ数える。空白があると数え直す。
 * 画面側の刻み・プレビューも同じ数え方。
 */
export function sePlayCount(body: string, thin: number = SE_THIN_DEFAULT): number {
  const step = Math.max(0, Math.round(thin)) + 1;
  let count = 0;
  let sinceReset = 0;
  for (const ch of body) {
    if (/\s/.test(ch)) {
      sinceReset = 0;
      continue;
    }
    if (sinceReset % step === 0) count++;
    sinceReset++;
  }
  return Math.max(1, count);
}

/**
 * 内蔵SE「デフォルト(電子音)」: どの環境でも
 * 使えるよう、外部ファイルに頼らずコードで合成して用意する。削除も
 * 名前の編集もできない（画面では編集・削除ボタンを出さず、サーバ側
 * でも拒否する）。音は差し替えサンプル（基準880Hzの-14半音＝
 * 約392Hz、0.08秒、44100Hzモノラル。矩形波0.35＋三角波0.35＋
 * 正弦波0.30に一次ローパス係数0.18、減衰 (1-t)^1.4、8bit量子化、
 * 音量0.5）とサンプル単位で一致する合成にする。-6半音（約622Hz）は
 * 連続すると高い印象のため、試聴1番目（-12半音、440Hz）より少し低い
 * -14半音にする。
 */
export const BUILTIN_SE_ID = "builtin_default_electronic";
export const BUILTIN_SE_NAME = "デフォルト(電子音)";
// 音を差し替える時は版を上げる。既存行の blobKey がこれと食い違えば
// ensureBuiltinSoundEffect が新しい音で入れ替え、古い実体を消す
// （再生URLも変わるため、端末側のキャッシュに古い音が残らない）。
const BUILTIN_SE_BLOB_KEY = `sound-effect/${BUILTIN_SE_ID}-v2.wav`;

/** 内蔵SEのWAV（16ビットPCM）を合成する。 */
function builtinSeWavBytes(): Uint8Array {
  const sampleRate = 44100;
  const durationSec = 0.08;
  const frames = Math.round(sampleRate * durationSec);
  const freq = 880 * 2 ** (-14 / 12);
  const bytes = new Uint8Array(44 + frames * 2);
  const view = new DataView(bytes.buffer);
  const writeText = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeText(0, "RIFF");
  view.setUint32(4, 36 + frames * 2, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeText(36, "data");
  view.setUint32(40, frames * 2, true);
  let lowpassed = 0;
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate;
    const phase = (freq * t) % 1;
    const square = phase < 0.5 ? 1 : -1;
    const triangle = 2 * Math.abs(2 * phase - 1) - 1;
    const sine = Math.sin(2 * Math.PI * phase);
    const mixed = 0.35 * square + 0.35 * triangle + 0.3 * sine;
    lowpassed += 0.18 * (mixed - lowpassed);
    const decayed = lowpassed * (1 - t / durationSec) ** 1.4;
    // 8bit量子化してから音量0.5（採用サンプルと同じ順序）。
    const quantized = Math.round(decayed * 127) / 127;
    const sample = Math.max(-1, Math.min(1, quantized * 0.5));
    view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
  }
  return bytes;
}

/**
 * 内蔵SEが登録簿とblobsに在ることを保証する。無い環境（新規・別環境）
 * ではその場で合成して入れるため、どの環境でも常時使える。名前が
 * 固定名と食い違う行は固定名へ戻す。blobKey が現行の版と食い違う
 * 行（音の差し替え前）は新しい音で入れ替え、古い実体を消す。
 * checkBlob の時は実体が消えていれば合成し直す。
 */
export async function ensureBuiltinSoundEffect(
  ctx: Ctx,
  db: Db,
  opts?: { checkBlob?: boolean },
): Promise<void> {
  const rows = await db
    .select()
    .from(schema.soundEffects)
    .where(eq(schema.soundEffects.id, BUILTIN_SE_ID));
  const row = rows[0];
  if (!row) {
    const bytes = builtinSeWavBytes();
    await ctx.blobs.put(BUILTIN_SE_BLOB_KEY, bytes, { contentType: "audio/wav" });
    await db
      .insert(schema.soundEffects)
      .values({
        id: BUILTIN_SE_ID,
        displayName: BUILTIN_SE_NAME,
        blobKey: BUILTIN_SE_BLOB_KEY,
        mime: "audio/wav",
        byteSize: bytes.length,
        // 音声の重複再生の既定は重複なし（既存DBの列デフォルトに頼らない）。
        overlapPlayback: 0,
      })
      .onConflictDoNothing({ target: schema.soundEffects.id });
    return;
  }
  if (row.blobKey !== BUILTIN_SE_BLOB_KEY) {
    // 音の差し替え（版上げ）: 新しい実体を置いてから行を向け替え、
    // 古い実体を消す。名前も固定名へ揃える。
    const bytes = builtinSeWavBytes();
    await ctx.blobs.put(BUILTIN_SE_BLOB_KEY, bytes, { contentType: "audio/wav" });
    await db
      .update(schema.soundEffects)
      .set({
        displayName: BUILTIN_SE_NAME,
        blobKey: BUILTIN_SE_BLOB_KEY,
        mime: "audio/wav",
        byteSize: bytes.length,
      })
      .where(eq(schema.soundEffects.id, BUILTIN_SE_ID));
    await ctx.blobs.delete(row.blobKey).catch(() => undefined);
    return;
  }
  if (row.displayName !== BUILTIN_SE_NAME) {
    await db
      .update(schema.soundEffects)
      .set({ displayName: BUILTIN_SE_NAME })
      .where(eq(schema.soundEffects.id, BUILTIN_SE_ID));
  }
  if (opts?.checkBlob) {
    const head = await ctx.blobs.head(row.blobKey).catch(() => null);
    if (!head) {
      const bytes = builtinSeWavBytes();
      await ctx.blobs.put(row.blobKey, bytes, { contentType: "audio/wav" });
      if (row.byteSize !== bytes.length || row.mime !== "audio/wav") {
        await db
          .update(schema.soundEffects)
          .set({ byteSize: bytes.length, mime: "audio/wav" })
          .where(eq(schema.soundEffects.id, BUILTIN_SE_ID));
      }
    }
  }
}

/**
 * SEの一覧と再生URL。全体設定・キャラ音声設定で共用する。内蔵SEを
 * 先頭に置き、利用者が追加したSEは登録順に続ける。
 */
export async function soundEffectsOut(ctx: Ctx, db: Db) {
  await ensureBuiltinSoundEffect(ctx, db, { checkBlob: true });
  const rows = await db
    .select()
    .from(schema.soundEffects)
    .orderBy(asc(schema.soundEffects.createdAt), asc(schema.soundEffects.id));
  const sorted = [
    ...rows.filter((r) => r.id === BUILTIN_SE_ID),
    ...rows.filter((r) => r.id !== BUILTIN_SE_ID),
  ];
  return Promise.all(
    sorted.map(async (r) => ({
      id: r.id,
      display_name: r.displayName,
      mime: r.mime,
      byte_size: r.byteSize,
      // 音声の重複再生（SEごとの設定）。true なら間隔ごとに重ねて
      // 鳴らし、false なら次のSEが始まる時に前のSEを停止する。
      overlap: r.overlapPlayback === 1,
      // 内蔵SEは削除も名前の編集もできない（重複再生は変更できる）。
      builtin: r.id === BUILTIN_SE_ID,
      url: await ctx.blobs.getUrl(r.blobKey).catch(() => null),
    })),
  );
}

// 特徴（性別感・年齢感）の語判定（モブの初回割当にだけ使う。
// 実行時の自動判別で声をぶれ
// させないため、決めた割当は保存して固定する）。役割側に特徴の
// 選択肢は無く、声の説明文（caption）が特徴の正本。pickVoiceRole は
// 話者・キャラ側の特徴と、枠で選んだ声の説明文から読んだ特徴を
// 照らして使い分ける。
const FEMALE_WORDS = ["女性", "少女", "女子", "女の子", "彼女", "母", "姉", "妹", "娘", "婆", "姫", "女王", "巫女", "メイド", "女"];
const MALE_WORDS = ["男性", "少年", "男子", "男の子", "彼", "父", "兄", "弟", "爺", "王子", "執事", "男"];
const AGE_WORDS: { age: Exclude<VoiceTraits["ageGroup"], "any">; words: string[] }[] = [
  { age: "elderly", words: ["老人", "老婆", "年配", "高齢", "長老", "おばあ", "おじい", "婆", "爺"] },
  { age: "child", words: ["子供", "子ども", "幼い", "幼児", "小学生", "女の子", "男の子"] },
  { age: "young", words: ["少年", "少女", "若い", "若者", "青年", "中学生", "高校生", "大学生"] },
  { age: "adult", words: ["大人", "成人", "社会人", "会社員"] },
];

export interface VoiceTraits {
  gender: "female" | "male" | "any";
  ageGroup: "child" | "young" | "adult" | "elderly" | "any";
}

export function guessVoiceTraits(text: string): VoiceTraits {
  let female = 0;
  let male = 0;
  for (const w of FEMALE_WORDS) if (text.includes(w)) female++;
  for (const w of MALE_WORDS) if (text.includes(w)) male++;
  const gender: VoiceTraits["gender"] = female > male ? "female" : male > female ? "male" : "any";
  let ageGroup: VoiceTraits["ageGroup"] = "any";
  let best = 0;
  for (const entry of AGE_WORDS) {
    const hits = entry.words.filter((w) => text.includes(w)).length;
    if (hits > best) {
      best = hits;
      ageGroup = entry.age;
    }
  }
  return { gender, ageGroup };
}

function hashCode(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export interface PickedVoiceRole {
  role: VoiceRoleRow;
  voice: VoiceRow & { available: boolean };
}

/**
 * 役割の使い分け: 指定の場面（モブ）の枠のうち、
 * 声が選ばれていて実体のあるものから選ぶ。枠に特徴の選択肢は無く、
 * 声の説明文（caption。表示名も補助に見る）から読んだ特徴と、
 * 話者・キャラ側の特徴を照らして合う声を選ぶ。合う声が無い時は
 * その場面の枠全体から選ぶ（汎用プールと同じ倒し方）。
 * 同点が複数ある時は seedText のハッシュで振り分ける。
 */
export function pickVoiceRole(
  availability: VoiceAvailability,
  purpose: VoiceRolePurpose,
  traits: VoiceTraits,
  seedText: string,
): PickedVoiceRole | null {
  const candidates: (PickedVoiceRole & { score: number })[] = [];
  for (const role of availability.roles) {
    if (role.purpose !== purpose || !role.voiceId) continue;
    const voice = availability.voices.find((v) => v.id === role.voiceId);
    if (!voice || !voice.available) continue;
    const voiceTraits = guessVoiceTraits(`${voice.displayName} ${voice.caption}`);
    let score = 0;
    if (traits.gender !== "any") {
      score += voiceTraits.gender === traits.gender ? 4 : voiceTraits.gender === "any" ? 2 : -4;
    } else if (voiceTraits.gender === "any") {
      score += 2;
    }
    if (traits.ageGroup !== "any") {
      score += voiceTraits.ageGroup === traits.ageGroup ? 2 : voiceTraits.ageGroup === "any" ? 1 : -2;
    } else if (voiceTraits.ageGroup === "any") {
      score += 1;
    }
    candidates.push({ role, voice, score });
  }
  if (!candidates.length) return null;
  const best = Math.max(...candidates.map((c) => c.score));
  const top = candidates.filter((c) => c.score === best);
  const picked = top[hashCode(seedText) % top.length] ?? top[0]!;
  return { role: picked.role, voice: picked.voice };
}

/** ナレーター役割（1つだけ。声が選ばれていなければ null 扱いは呼び出し側）。 */
export function narratorRole(availability: VoiceAvailability): VoiceRoleRow | null {
  return availability.roles.find((r) => r.purpose === "narrator") ?? null;
}

/** 自分の声の枠。ナレーターと同じく1つだけ。 */
export function selfRole(availability: VoiceAvailability): VoiceRoleRow | null {
  return availability.roles.find((r) => r.purpose === "self") ?? null;
}

// ------------------------------------------------------- 本文の前処理

// 前処理の版。2 = 区切り記号（！・？・、・。など）ごとに分割し、
// 記号の後に1秒の間を入れる形。
// 3 = 記号の後の間が0.5秒の形。間を読点・句点で別々に声ごとに
// 設定できるようにしても、版は上げない
// （設定変更で生成済み音声を stale にせず、次回生成分から効かせるため）。
// 版が古い生成済み音声は stale として再生成でき、自動生成では
// 作り直さない。
export const VOICE_PREPROCESS_VERSION = 3;
// 小説だけの前処理の版。小説は文を単位に合成し、
// 間を区切りの強さで変える形にしたため、旧形式（区切り記号ごと・
// 一律0.5秒）で生成した小説の音声は stale として再生成できる。
// チャットの版（3）は上げない（既存の吹き出し音声を stale にしない）。
// 5 = 感情付けの指示を台詞の区間だけに効かせる形（地の文に
// 「怒」「泣」等の語があるだけで指示が付くと、声質まで変わるため）。
// 合成単位の上限は72字（長い単位ほど声が漂いやすい）。
// 旧形式の塊は stale になり、生成ボタンで作り直せる。
export const NOVEL_VOICE_PREPROCESS_VERSION = 5;
/**
 * 区切り記号の後に空ける間の既定（ms）。声が特定できない経路の
 * フォールバックで、通常は使用する声の設定値（読点・句点別）を使う。
 */
export const VOICE_DELIMITER_PAUSE_MS = VOICE_PAUSE_DEFAULT_MS;
/** 連続再生で、区切り記号で終わらない吹き出しの後に空ける間（ms）。 */
export const CONTINUOUS_GAP_MS = 400;
// 小説の間の付け方（出来る限り自然に）。
// チャットは区切り記号ごとに声ごとの設定の間（既定0.5秒）だが、小説の朗読では読点で
// 0.5秒止まるとぶつ切りになるため、文を単位に合成して TTS 自身の
// 読点の抑揚に任せ、挟む無音は区切りの強さで段階を付ける。
// 合成結果の前後に残す無音（アダプタ側40msずつ）が上乗せされる。
/** 長い文を読点などで割った時の間（ms）。 */
export const NOVEL_PAUSE_CLAUSE_MS = 180;
/** 文の終わりの間（ms）。 */
export const NOVEL_PAUSE_SENTENCE_MS = 380;
/** 段落の終わりの間（ms）。 */
export const NOVEL_PAUSE_PARAGRAPH_MS = 650;
/** 空行を挟む段落の終わりの間（ms）。 */
export const NOVEL_PAUSE_BLANK_MS = 800;
/** シーンの境目・章タイトルの後の間（ms）。 */
export const NOVEL_PAUSE_SCENE_MS = 950;

// 会話を区切る記号。連続した記号はまとめて1つの区切りとして扱い、
// 間は記号の数によらず1回分だけ空ける。間の長さは声ごとに
// 読点系（，,；;：:）と句点系（！？!?．.…‥と改行）を別々に
// 調整できる。記号が混ざって連続する
// 場合は句点系を優先する。
const COMMA_DELIMITER_CHARS = new Set([..."、，,；;：:"]);
const PERIOD_DELIMITER_CHARS = new Set([..."。！？!?．.…‥"]);
const DELIMITER_CHARS = new Set([...COMMA_DELIMITER_CHARS, ...PERIOD_DELIMITER_CHARS]);
/** 区間の後に空ける間の種類。none は本文末尾など、後ろに区間が無い場合。 */
export type SpeechPauseKind = "comma" | "period" | "none";
const pauseKindRank = (kind: SpeechPauseKind) => (kind === "period" ? 2 : kind === "comma" ? 1 : 0);
const strongerPauseKind = (a: SpeechPauseKind, b: SpeechPauseKind): SpeechPauseKind =>
  pauseKindRank(a) >= pauseKindRank(b) ? a : b;
// 区切り記号の直後に付く閉じ括弧・閉じ引用符は、前の区間へ含める
// （「行くよ！」次の文、の 」 が次の区間の頭に残らないように）。
const CLOSER_CHARS = new Set([..."」』）)】〕〉》”’\"'"]);

function isDigitChar(ch: string | undefined): boolean {
  return ch !== undefined && /[0-9０-９]/.test(ch);
}

/** text[i] が区切り記号か。小数点・時刻・桁区切り（3.14、12:30、1,000）は区切らない。 */
function isDelimiterAt(text: string, i: number): boolean {
  const ch = text[i];
  if (ch === undefined || !DELIMITER_CHARS.has(ch)) return false;
  if (
    (ch === "." || ch === "．" || ch === "," || ch === "，" || ch === ":" || ch === "：") &&
    isDigitChar(text[i - 1]) &&
    isDigitChar(text[i + 1])
  ) {
    return false;
  }
  return true;
}

/**
 * 読み上げ本文を区切り記号ごとに分割し、各区間の後に空ける間の
 * 種類（読点系／句点系）も返す。区切り記号の連続（！？、…など）と
 * 直後の閉じ括弧は前の区間へまとめ、間は1回分だけ空ける（混ざる
 * 場合は句点系を優先）。改行は句点系の区切りとして扱う。記号だけの
 * 区間は単独で合成せず前後へ寄せ、その間の種類は寄せ先へ引き継ぐ。
 * 区切り記号の無い長い区間は合成の安定のため100字で割り、割った
 * 境目の間は読点系にする。
 */
export function splitSpeechSegmentsWithPauseKinds(
  text: string,
): { text: string; pauseKind: SpeechPauseKind }[] {
  const raw: { text: string; pauseKind: SpeechPauseKind }[] = [];
  let current = "";
  const push = (pauseKind: SpeechPauseKind) => {
    const segment = current.trim();
    if (segment) raw.push({ text: segment, pauseKind });
    current = "";
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\n") {
      push("period");
      continue;
    }
    current += ch;
    if (isDelimiterAt(text, i)) {
      let pauseKind: SpeechPauseKind = PERIOD_DELIMITER_CHARS.has(ch) ? "period" : "comma";
      // 連続する区切り記号と閉じ括弧をまとめて同じ区間へ含める。
      while (i + 1 < text.length) {
        const next = text[i + 1]!;
        if (isDelimiterAt(text, i + 1)) {
          pauseKind = strongerPauseKind(
            pauseKind,
            PERIOD_DELIMITER_CHARS.has(next) ? "period" : "comma",
          );
          current += next;
          i++;
        } else if (CLOSER_CHARS.has(next)) {
          current += next;
          i++;
        } else {
          break;
        }
      }
      push(pauseKind);
    }
  }
  push("none");
  // 記号だけの区間（冒頭の「……」等）は単独で合成せず、前後の区間へ寄せる。
  const merged: { text: string; pauseKind: SpeechPauseKind }[] = [];
  let prefix = "";
  for (const segment of raw) {
    // [笑い] のような感情マーカーだけの区間も単独で合成せず寄せる。
    if (/[\p{L}\p{N}]/u.test(segment.text.replace(/\[[^\]]*\]/g, ""))) {
      merged.push({ text: prefix + segment.text, pauseKind: segment.pauseKind });
      prefix = "";
    } else if (merged.length) {
      const prev = merged[merged.length - 1]!;
      prev.text += segment.text;
      prev.pauseKind = strongerPauseKind(prev.pauseKind, segment.pauseKind);
    } else {
      prefix += segment.text;
    }
  }
  if (prefix) {
    if (merged.length) merged[merged.length - 1]!.text += prefix;
    else merged.push({ text: prefix, pauseKind: "none" });
  }
  // 区切り記号の無い長い区間は100字で割る（空白があればそこで割る）。
  const segments: { text: string; pauseKind: SpeechPauseKind }[] = [];
  for (const segment of merged) {
    let rest = segment.text;
    while (rest.length > 100) {
      const cut = Math.max(rest.lastIndexOf(" ", 100), rest.lastIndexOf("　", 100));
      const at = cut > 30 ? cut : 100;
      segments.push({ text: rest.slice(0, at).trim(), pauseKind: "comma" });
      rest = rest.slice(at).trim();
    }
    if (rest) segments.push({ text: rest, pauseKind: segment.pauseKind });
  }
  return segments;
}

/** 区切り記号ごとの分割（間の種類が要らない呼び出し向け）。 */
export function splitSpeechSegments(text: string): string[] {
  return splitSpeechSegmentsWithPauseKinds(text).map((s) => s.text);
}

// ------------------------------------------------------- 小説の文分割
//
// 小説は「約500字の塊」の境目も、塊の中の合成単位も、文の境目に
// そろえる。500字は目安で、文の途中で
// 切るより少し超えて文を読み切る方が自然なため。例外は文自体が
// 塊の上限を超える場合だけで、その時は読点などの節の境目で割り、
// 節の境目も無い時だけ字数で割る。

const OPEN_BRACKET_CHARS = new Set([..."「『（(【〔〈《“‘"]);
const SENTENCE_END_CHARS = new Set([..."。！？!?"]);

/**
 * 段落を文へ分ける。文末記号（！？）の連続と直後の閉じ括弧は
 * 前の文へ含める（「行くよ！」の 」 が次の文の頭に残らない）。
 * 引用の中の文末では切らず（「行くよ。待ってて。」は1文として
 * 扱い、合成単位の長さ調整は節分割側で行う）、「…」と彼は言った
 * の様に閉じ括弧の後に「と」が続く場合も同じ文に含める。
 * 文末記号の無い段落（見出し・台詞だけの行など）はそのまま1文。
 */
export function splitNovelSentences(paragraph: string): string[] {
  const sentences: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < paragraph.length; i++) {
    const ch = paragraph[i]!;
    if (OPEN_BRACKET_CHARS.has(ch)) {
      depth++;
      continue;
    }
    if (CLOSER_CHARS.has(ch)) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    const isEnd =
      SENTENCE_END_CHARS.has(ch) ||
      // … は閉じ括弧・文末・段落末が続く時だけ文の終わりとして扱う
      // （「彼は……黙った。」の途中の … では切らない）。
      ((ch === "…" || ch === "‥") &&
        (i + 1 >= paragraph.length ||
          CLOSER_CHARS.has(paragraph[i + 1]!) ||
          SENTENCE_END_CHARS.has(paragraph[i + 1]!)));
    if (!isEnd) continue;
    // 文末記号の連続と閉じ括弧をまとめて取り込む。
    let j = i;
    while (j + 1 < paragraph.length) {
      const next = paragraph[j + 1]!;
      if (SENTENCE_END_CHARS.has(next) || next === "…" || next === "‥") {
        j++;
      } else if (CLOSER_CHARS.has(next)) {
        depth = Math.max(0, depth - 1);
        j++;
      } else {
        break;
      }
    }
    const after = paragraph[j + 1];
    // 引用の中の文末、または「…」と彼は言った／「…」、彼は… の様に
    // 文が続く場合は切らない。
    if (depth > 0 || after === "と" || after === "、" || after === "，") {
      i = j;
      continue;
    }
    const sentence = paragraph.slice(start, j + 1).trim();
    if (sentence) sentences.push(sentence);
    start = j + 1;
    i = j;
  }
  const rest = paragraph.slice(start).trim();
  if (rest) sentences.push(rest);
  return sentences;
}

export interface NovelTextPiece {
  text: string;
  /** この小片の終わりが文の終わりか、節（読点など）か、字数での強制分割か。 */
  endKind: "sentence" | "clause" | "hard";
}

/**
 * 長い文を節の境目（読点・中黒・セミコロン・引用の中の文末など）で
 * 割る。切り位置は目安の字数に近い所を選び、引用の外（括弧の深さ0）
 * と文末での切りを優先する。節の境目が範囲内に無い時だけ字数で割る
 * （文の途中でも切れてしまうのはこの場合だけ）。
 */
export function splitLongNovelSentence(
  text: string,
  opts: { targetChars: number; minChars: number; maxChars: number },
): NovelTextPiece[] {
  const pieces: NovelTextPiece[] = [];
  let rest = text.trim();
  while (rest.length > opts.maxChars) {
    // 切り候補: 区切り記号の直後（閉じ括弧・連続記号は取り込む）。
    let depth = 0;
    let bestAt = -1;
    let bestScore = Number.POSITIVE_INFINITY;
    let bestKind: "sentence" | "clause" = "clause";
    for (let i = 0; i < rest.length; i++) {
      const ch = rest[i]!;
      if (OPEN_BRACKET_CHARS.has(ch)) depth++;
      else if (CLOSER_CHARS.has(ch)) depth = Math.max(0, depth - 1);
      const isSentenceEnd = SENTENCE_END_CHARS.has(ch);
      const isClause =
        ch === "、" || ch === "，" || ch === "," || ch === "；" || ch === ";" ||
        ch === "：" || ch === ":" || ch === "…" || ch === "‥" || ch === "・" ||
        ch === " " || ch === "　";
      if (!isSentenceEnd && !isClause) continue;
      if ((ch === "," || ch === "，" || ch === ":" || ch === "：") &&
          isDigitChar(rest[i - 1]) && isDigitChar(rest[i + 1])) {
        continue;
      }
      let j = i;
      while (j + 1 < rest.length) {
        const next = rest[j + 1]!;
        if (SENTENCE_END_CHARS.has(next) || next === "…" || next === "‥" ||
            next === "、" || next === "，") {
          j++;
        } else if (CLOSER_CHARS.has(next)) {
          depth = Math.max(0, depth - 1);
          j++;
        } else {
          break;
        }
      }
      const at = j + 1;
      if (at < opts.minChars || at > opts.maxChars || at >= rest.length) {
        i = j;
        continue;
      }
      // 目安への近さで選び、文末と引用の外を優先する。
      const score =
        Math.abs(at - opts.targetChars) +
        (isSentenceEnd ? -40 : 0) +
        (depth > 0 ? 60 : 0);
      if (score < bestScore) {
        bestScore = score;
        bestAt = at;
        bestKind = isSentenceEnd ? "sentence" : "clause";
      }
      i = j;
    }
    if (bestAt > 0) {
      pieces.push({ text: rest.slice(0, bestAt).trim(), endKind: bestKind });
      rest = rest.slice(bestAt).trim();
    } else {
      pieces.push({ text: rest.slice(0, opts.targetChars).trim(), endKind: "hard" });
      rest = rest.slice(opts.targetChars).trim();
    }
  }
  if (rest) pieces.push({ text: rest, endKind: "sentence" });
  return pieces.filter((p) => p.text);
}

/**
 * 連続再生でこの吹き出しの後に空ける間（ms）。吹き出しが読点系で
 * 終わっていれば読点の間、句点系で終わっていれば句点の間（どちらも
 * その吹き出しで使う声の設定、記号が連続しても1回分で混ざる場合は
 * 句点系を優先）、
 * 区切り記号で終わらなければ0.4秒。末尾の閉じ括弧・動作描写の
 * 括弧は取り除いて判定する。
 */
export function continuousGapAfterMs(
  body: string,
  pauses: { commaPauseMs: number; periodPauseMs: number } = {
    commaPauseMs: VOICE_DELIMITER_PAUSE_MS,
    periodPauseMs: VOICE_DELIMITER_PAUSE_MS,
  },
): number {
  let text = body.trim();
  for (;;) {
    const stripped = text
      .replace(/[（(][^（）()]*[）)]$/u, "")
      .replace(/[\s」』）)】〕〉》”’"']+$/u, "")
      .trim();
    if (stripped === text) break;
    text = stripped;
  }
  // 末尾の区切り記号の連続を見て、句点系が混ざれば句点の間にする。
  let kind: SpeechPauseKind = "none";
  for (let i = text.length - 1; i >= 0; i--) {
    const ch = text[i]!;
    if (!DELIMITER_CHARS.has(ch)) break;
    kind = strongerPauseKind(kind, PERIOD_DELIMITER_CHARS.has(ch) ? "period" : "comma");
  }
  if (kind === "period") return pauses.periodPauseMs;
  if (kind === "comma") return pauses.commaPauseMs;
  return CONTINUOUS_GAP_MS;
}

// 動作描写として識別できる語（括弧内の一律削除はしない）。
const ACTION_WORDS = [
  "笑う", "微笑", "頷", "うなず", "ため息", "見つめ", "振り向", "首を傾", "泣", "怒", "驚",
  "照れ", "震え", "立ち上が", "座", "歩", "走", "抱きしめ", "手を伸ば", "目を閉じ", "息を吐",
  "肩をすくめ", "腕を組", "頬を膨ら", "ためら", "ささや", "小声", "叫", "震", "汗", "赤面",
  "目を逸ら", "目をそら", "俯", "うつむ", "見上げ", "見下ろ", "指をさ", "手を振", "拍手",
];

export interface PreparedSpeech {
  sentences: string[];
  /** 各区間の後に挟む無音（ms）。最後の区間は0。 */
  pausesMs: number[];
  /** 全区間共通の話し方指示（区間ごとの指示が無いアダプタ向け）。 */
  instructions: string;
  /** 区間ごとの話し方指示（sentences と同じ並び）。 */
  instructionsList: string[];
  styleLabel: string;
}

/** 感情付けルール（弱は明示的な記号中心、標準は語彙ルールも足す）。 */
function emotionPhrases(
  text: string,
  noteText: string,
  emotion: VoiceEmotionLevel,
  isLoud: boolean,
  laugh: boolean,
): { labels: string[]; phrases: string[] } {
  const labels: string[] = [];
  const phrases: string[] = [];
  if (emotion === "off") return { labels, phrases };
  if (isLoud) {
    labels.push("大声");
    phrases.push("大きな声で叫ぶように");
  }
  if (/[！!]{2,}/.test(text)) {
    labels.push("強め");
    phrases.push("強めに、感情を込めて");
  } else if (emotion === "standard" && /[！!]/.test(text)) {
    labels.push("元気");
    phrases.push("元気よく");
  }
  if (/[？?]/.test(text)) {
    labels.push("疑問");
    phrases.push("疑問の抑揚で");
  }
  if (/…|\.\.\./.test(text)) {
    labels.push("ためらい");
    phrases.push("ためらいながら");
  }
  if (laugh || /[wｗ]{2,}/.test(text)) {
    labels.push("笑い");
    phrases.push("笑いながら");
  }
  if (emotion === "standard") {
    if (/ささや|小声/.test(noteText)) {
      labels.push("ささやき");
      phrases.push("ささやくように");
    }
    if (/泣/.test(noteText)) {
      labels.push("泣きそう");
      phrases.push("泣きそうに");
    }
    if (/怒|叫/.test(noteText)) {
      labels.push("怒り");
      phrases.push("怒って");
    }
    if (/照れ|赤面/.test(noteText)) {
      labels.push("照れ");
      phrases.push("照れながら");
    }
    if (/〜|～/.test(text)) {
      labels.push("伸ばし");
      phrases.push("語尾を伸ばして");
    }
  }
  return { labels, phrases };
}

/**
 * 小説の合成単位を組む。読点では切らず
 * 文を単位にし（読点の抑揚はTTS自身に任せる）、短い文は同じ段落の
 * 中でまとめて抑揚の材料を増やす。長い文だけ読点などの節で割る。
 * 間は節＜文＜段落＜空行＜シーンの順に長くする。段落の境目は
 * 改行、空行は \u0002、シーン・章タイトルの境目は \u0003 で
 * 渡ってくる（塊の組み立て側 splitNovelVoiceChunks と対応）。
 */
function buildNovelSegments(text: string): { sentences: string[]; pausesMs: number[] } {
  const breakPause = [0, NOVEL_PAUSE_PARAGRAPH_MS, NOVEL_PAUSE_BLANK_MS, NOVEL_PAUSE_SCENE_MS];
  const sentences: string[] = [];
  const pausesMs: number[] = [];
  const parts = text.split(/(\u0003|\u0002|\n)/);
  for (let p = 0; p < parts.length; p += 2) {
    const block = (parts[p] ?? "").trim();
    if (!block) continue;
    const delimiter = parts[p + 1];
    const breakLevel = delimiter === "\u0003" ? 3 : delimiter === "\u0002" ? 2 : delimiter === "\n" ? 1 : 0;
    const segments: NovelTextPiece[] = [];
    let acc = "";
    const flushAcc = () => {
      if (acc.trim()) segments.push({ text: acc.trim(), endKind: "sentence" });
      acc = "";
    };
    for (const sentence of splitNovelSentences(block)) {
      // 合成単位の上限は72字。長い地の文の単位ほど声が本来の声から
      // 漂って聞こえるため、台詞に近い短さにする。
      if (sentence.length > 72) {
        flushAcc();
        segments.push(
          ...splitLongNovelSentence(sentence, { targetChars: 56, minChars: 28, maxChars: 72 }),
        );
      } else if (
        acc &&
        (acc.length >= 48 ||
          acc.length + sentence.length > 72 ||
          // ！・？を含む文は感情付けが混ざらないよう単独で合成する
          // （ごく短い文だけは前後とまとめて材料を増やす）。
          (acc.length >= 15 && (/[！!？?]/.test(acc) || /[！!？?]/.test(sentence))))
      ) {
        flushAcc();
        acc = sentence;
      } else {
        acc += sentence;
      }
    }
    flushAcc();
    // 記号だけの区間（……だけの行など）は単独で合成せず前後へ寄せる。
    const merged: NovelTextPiece[] = [];
    let prefix = "";
    for (const segment of segments) {
      if (/[\p{L}\p{N}]/u.test(segment.text.replace(/\[[^\]]*\]/g, ""))) {
        merged.push({ text: prefix + segment.text, endKind: segment.endKind });
        prefix = "";
      } else if (merged.length) {
        merged[merged.length - 1]!.text += segment.text;
      } else {
        prefix += segment.text;
      }
    }
    if (prefix && merged.length) merged[merged.length - 1]!.text += prefix;
    merged.forEach((segment, i) => {
      sentences.push(segment.text);
      pausesMs.push(
        i < merged.length - 1
          ? segment.endKind === "sentence"
            ? NOVEL_PAUSE_SENTENCE_MS
            : NOVEL_PAUSE_CLAUSE_MS
          : breakPause[breakLevel]!,
      );
    });
  }
  if (pausesMs.length) pausesMs[pausesMs.length - 1] = 0;
  return { sentences, pausesMs };
}

/**
 * 読み上げ用本文の前処理と感情付けルール。
 * - URL・絵文字・強調記号・ルビ記法を除去／読みへ変換する。
 * - 括弧内の動作描写は、識別できるものだけ既定で読まない
 *   （補足・読み仮名・心内語は残す）。readActionDesc=true なら全て読む。
 * - 読み辞書を適用する（長い表記から）。
 * - 感情付けは全体設定のオフ／弱／標準。弱は明示的な記号中心、
 *   標準は語彙ルールも足す。効いたルールは styleLabel に残す。
 */
export function prepareSpeech(
  body: string,
  opts: {
    readActionDesc: boolean;
    reading: Record<string, string>;
    emotion: VoiceEmotionLevel;
    isLoud: boolean;
    style: string;
    /**
     * 合成単位の切り方。既定（チャット）は区切り記号ごとで、間は
     * 使用する声の読点系・句点系の設定（commaPauseMs /
     * periodPauseMs、既定どちらも500ms。）。novel は文単位で、
     * 間は区切りの強さで変える（小説側は対象外）。
     */
    segmentMode?: "delimiter" | "novel";
    commaPauseMs?: number;
    periodPauseMs?: number;
  },
): PreparedSpeech {
  let text = body;
  // ルビ記法: ｜漢字《かんじ》 → かんじ、漢字《かんじ》 → かんじ。
  text = text.replace(/[｜|]?[^\s《》｜|]+《([^》]+)》/g, "$1");
  // URL・強調・見出し記号。
  text = text.replace(/https?:\/\/\S+/g, "");
  text = text.replace(/[*_`#]+/g, "");
  // 絵文字・記号類（読み上げに不要なもの）。
  text = text.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "");

  // 括弧内の扱い。動作描写として識別できる区間は、読まない設定なら
  // 本文から外し、感情ルールの材料としてだけ残す。
  const actionNotes: string[] = [];
  text = text.replace(/[（(]([^（）()]{1,60})[）)]/g, (_whole, inner: string) => {
    const trimmed = inner.trim();
    if (/^(笑|苦笑|微笑|爆笑)$/.test(trimmed)) {
      actionNotes.push("笑い");
      return opts.emotion === "off" ? "" : "[笑い]";
    }
    const isAction = ACTION_WORDS.some((w) => trimmed.includes(w));
    if (isAction) {
      actionNotes.push(trimmed);
      return opts.readActionDesc ? trimmed : "";
    }
    // 補足・心内語などは括弧を外して読む。
    return trimmed;
  });

  // 読み辞書（長い表記から先に置き換える）。
  const entries = Object.entries(opts.reading).sort((a, b) => b[0].length - a[0].length);
  for (const [from, to] of entries) {
    if (from) text = text.split(from).join(to);
  }

  if (opts.segmentMode === "novel") {
    // 段落・空行・シーンの境目を間へ変えるため、改行の本数を
    // 潰さず印へ置き換えて残す（buildNovelSegments が読む）。
    text = text.replace(/\n{3,}/g, "\u0003").replace(/\n{2}/g, "\u0002");
  }
  text = text.replace(/[ \t　]+/g, " ").replace(/\n{2,}/g, "\n").trim();

  if (opts.segmentMode === "novel") {
    // 小説は文単位で合成し、感情付けも文ごとに効かせる。塊全体へ
    // 効かせると、1つの「？」で約500字全部が疑問の抑揚になるため。
    const { sentences, pausesMs } = buildNovelSegments(text);
    const labels: string[] = [];
    const instructionsList = sentences.map((sentence) => {
      // 感情付けの指示は台詞（「」『』を含む区間）だけに効かせる。
      // 地の文に「怒」「泣」等の語や
      // 「…」「！」があるだけで指示が付くと、ナレーション部分の
      // 声質まで本来の声と違って聞こえる。語彙ルールの材料
      // （noteText）も渡さず、台詞内の記号（！・？・…）だけを見る。
      const isDialogue = /[「『]/.test(sentence);
      const found = isDialogue
        ? emotionPhrases(sentence, "", opts.emotion, opts.isLoud, sentence.includes("[笑い]"))
        : { labels: [] as string[], phrases: [] as string[] };
      for (const label of found.labels) {
        if (!labels.includes(label)) labels.push(label);
      }
      return [opts.style.trim(), ...found.phrases].filter(Boolean).join("。");
    });
    return {
      sentences,
      pausesMs,
      // 区間ごとの指示を読めないアダプタ向けは話し方だけ渡す。
      instructions: opts.style.trim(),
      instructionsList,
      styleLabel: labels.join("・"),
    };
  }

  const { labels, phrases } = emotionPhrases(
    text,
    actionNotes.join(" "),
    opts.emotion,
    opts.isLoud,
    actionNotes.includes("笑い"),
  );
  const instructions = [opts.style.trim(), ...phrases].filter(Boolean).join("。");

  // 区間分割: ！・？・、・。などの区切り記号ごとに切り、アダプタが
  // 区間と区間の間に無音を挟む。間は使用する声の読点系・句点系の設定で
  // 別々に調整でき、記号が連続しても1回分だけ（混ざる場合は句点系。
  // 短い区間もまとめない）。
  const segments = splitSpeechSegmentsWithPauseKinds(text);
  const sentences = segments.map((s) => s.text);
  const commaPauseMs = opts.commaPauseMs ?? VOICE_DELIMITER_PAUSE_MS;
  const periodPauseMs = opts.periodPauseMs ?? VOICE_DELIMITER_PAUSE_MS;
  return {
    sentences,
    pausesMs: segments.map((s, i) =>
      i >= segments.length - 1 ? 0 : s.pauseKind === "comma" ? commaPauseMs : periodPauseMs,
    ),
    instructions,
    instructionsList: sentences.map(() => instructions),
    styleLabel: labels.join("・"),
  };
}

// ------------------------------------------------------- 話者と声の解決

export type VoiceTargetKind = "chat" | "group";
export type VoiceSkipReason =
  | ""
  | "fixed_skip"
  | "read_skip"
  | "voice_unset"
  | "no_voice"
  | "voice_missing"
  | "se_missing"
  | "empty_text"
  | "mode_off";

export interface SpeakerResolution {
  eligible: boolean;
  reason: VoiceSkipReason;
  /** tts = 読み上げ、se = SE再生（キャラのみ。生成仕事は作らない）。 */
  kind: CharacterVoiceMode;
  /** kind=se の時のSE指定。 */
  seId: string;
  sePlay: SePlayMode;
  seIntervalMs: number;
  /** 間引く文字数（chars の時。0=全文）。 */
  seThin: number;
  voiceId: string;
  speakerLabel: string;
  style: string;
  speed: number;
  seed: number | null;
  reading: Record<string, string>;
  /**
   * 感情付けの指定（モブ／ナレーター枠で全体設定と別に指定した
   * 場合）。無い場合は全体設定に従う
   * （キャラは全体設定）。
   */
  emotion?: VoiceEmotionLevel;
  /** モブ割当を保存する必要がある場合の保存処理（仕事作成時のみ実行）。 */
  assign?: () => Promise<void>;
}

interface ResolveContext {
  db: Db;
  settings: VoiceSettings;
  availability: VoiceAvailability;
  /** true の時だけモブ割当の保存処理を返す。 */
  allowAssign: boolean;
  /**
   * 解決の用途。auto（自動生成）の時だけ、ナレーションは全体設定が
   * 「読まない」側なら対象外にする。state（ボタン表示・連続再生の
   * バッチ）と manual（手動生成。単体・まとめて生成とも）では、
   * 生成できる限りナレーションも対象にする。
   */
  purpose?: "state" | "manual" | "auto";
}

/** キャラ（参加者・過去のゲスト発言のキャラ・1対1相手）の声を解決する。 */
async function resolveCharacterVoice(
  rc: ResolveContext,
  character: CharacterRow,
): Promise<SpeakerResolution> {
  const profile = parseVoiceProfile(character.voiceProfileJson);
  const base: SpeakerResolution = {
    eligible: false,
    reason: "",
    kind: profile?.mode ?? "unset",
    seId: profile?.se.id ?? "",
    sePlay: profile?.se.play ?? SE_PLAY_DEFAULT,
    seIntervalMs: profile?.se.interval_ms ?? SE_INTERVAL_DEFAULT_MS,
    seThin: profile?.se.thin ?? SE_THIN_DEFAULT,
    voiceId: "",
    speakerLabel: character.displayName,
    style: profile?.style ?? "",
    speed: profile?.speed ?? VOICE_SPEED_DEFAULT,
    seed: profile?.seed ?? null,
    reading: profile?.reading ?? {},
  };
  const { state, voiceId, mode } = voiceProfileState(profile);
  if (mode === "unset") {
    // 未設定（デフォルト）: 読み上げは発生しない。
    return { ...base, reason: "voice_unset" };
  }
  if (mode === "se") {
    // SE再生モード: 読み上げの代わりに
    // 指定したSEを再生する。生成仕事は作らず、SEの実在確認は
    // 呼び出し側（getVoiceState）で行う。SE未選択は未設定として扱う。
    if (state === "assigned") return { ...base, eligible: true };
    return { ...base, reason: "voice_unset" };
  }
  if (state === "assigned") {
    const voice = rc.availability.voices.find((v) => v.id === voiceId);
    if (!voice) return { ...base, reason: "voice_missing", voiceId };
    // 現在の方式のモデルが無い声は生成せず表示する（他方式へ落とさない）。
    if (!voice || !voice.available) {
      return { ...base, reason: "voice_missing", voiceId };
    }
    return { ...base, eligible: true, voiceId };
  }
  // 未設定は原則として読み上げを生成しない（手動・自動とも）。
  // 生成ボタンも出さない。
  return { ...base, reason: "voice_unset" };
}

/** モブ（過去の未照合ゲスト発言を含む）の声を解決する（初回割当を保存して固定）。 */
async function resolveMobVoice(
  rc: ResolveContext,
  group: GroupRow,
  speakerName: string,
): Promise<SpeakerResolution> {
  const base: SpeakerResolution = {
    eligible: false,
    reason: "",
    kind: "tts",
    seId: "",
    sePlay: SE_PLAY_DEFAULT,
    seIntervalMs: SE_INTERVAL_DEFAULT_MS,
    seThin: SE_THIN_DEFAULT,
    voiceId: "",
    speakerLabel: speakerName,
    style: "",
    speed: VOICE_SPEED_DEFAULT,
    seed: null,
    reading: {},
  };
  // 役割枠の話し方・速さ・感情付けを
  // 解決結果へ反映する。枠が無い経路（グループの上書き・旧割当）は
  // 既定の速さと全体の感情付けのまま。
  const withRole = (role: VoiceRoleRow | undefined): SpeakerResolution =>
    role
      ? {
          ...base,
          style: role.style,
          speed: voiceRoleSpeed(role),
          emotion: voiceRoleEmotion(role, rc.settings.emotion),
        }
      : base;
  // グループで「読まない」を明示した時だけ読まない。全体設定は無く、
  // モブの声が未設定なら下の使い分けで候補が無く読まない。
  if (group.mobVoice === "skip") {
    return { ...base, reason: "read_skip" };
  }
  const overrides = parseJsonRecord(group.voiceOverridesJson) ?? {};
  const overrideId = strVal(overrides[speakerName]);
  if (overrideId) {
    const voice = rc.availability.voices.find((v) => v.id === overrideId);
    if (!voice || !voice.available) {
      return { ...base, reason: "voice_missing", voiceId: overrideId };
    }
    return { ...base, eligible: true, voiceId: overrideId };
  }
  const assigned = await rc.db
    .select()
    .from(schema.mobVoiceAssignments)
    .where(
      and(
        eq(schema.mobVoiceAssignments.groupId, group.id),
        eq(schema.mobVoiceAssignments.speakerName, speakerName),
      ),
    );
  if (assigned[0]) {
    // 役割で割り当てたモブは、役割の現在の声に追随する。
    // 役割が無い旧割当は、割当時点の声をそのまま使う。
    const role = assigned[0].roleId
      ? rc.availability.roles.find((r) => r.id === assigned[0]!.roleId)
      : undefined;
    const voiceId = role ? role.voiceId : assigned[0].voiceId;
    const voice = rc.availability.voices.find((v) => v.id === voiceId);
    if (voice && voice.available) {
      return { ...withRole(role), eligible: true, voiceId: voice.id };
    }
    // 割り当てた声の実体が無くなった場合は、黙って別声へ置き換えず表示する。
    return { ...base, reason: "voice_missing", voiceId };
  }
  // モブ用役割から、話者名の特徴に合う声を使い分ける。
  const picked = pickVoiceRole(
    rc.availability,
    "mob",
    guessVoiceTraits(speakerName),
    `mob:${group.id}:${speakerName}`,
  );
  if (!picked) {
    // モブの声が未設定なら読まない（ボタンも出さない）。声は設定
    // されているのに実体ファイルが無い時だけ表示する。
    const anyRoleSet = rc.availability.roles.some(
      (r) => r.purpose === "mob" && r.voiceId,
    );
    return { ...base, reason: anyRoleSet ? "voice_missing" : "read_skip" };
  }
  const assign = rc.allowAssign
    ? async () => {
        await rc.db
          .insert(schema.mobVoiceAssignments)
          .values({
            groupId: group.id,
            speakerName,
            voiceId: picked.voice.id,
            roleId: picked.role.id,
          })
          .onConflictDoNothing();
      }
    : undefined;
  return { ...withRole(picked.role), eligible: true, voiceId: picked.voice.id, assign };
}

export type MessageRow = typeof schema.messages.$inferSelect;
export type GroupMessageRow = typeof schema.groupMessages.$inferSelect;

/**
 * 自分で打ったテキストか。
 * 個人チャットの利用者発言と、グループの利用者発言・なりきり発言
 * （利用者本人が書いたキャラの台詞）が対象。「自動」の議題投稿
 * （is_topic）と、AIが書いた利用者の続き発言（ai_authored）は
 * 自分で打ったものではないため対象にしない。
 * 返信バッチの直前に連続する分をバッチ先頭へ含める判定に使う。
 * 声の解決では、なりきり発言だけは自分の声ではなく、なりきった
 * キャラの音声設定で解決する（resolveSpeaker）。
 */
export function isUserTypedMessage(
  targetKind: VoiceTargetKind,
  message:
    | Pick<MessageRow, "speaker" | "isTopic">
    | Pick<GroupMessageRow, "kind" | "userAuthored" | "isTopic" | "aiAuthored">,
): boolean {
  if (targetKind === "chat") {
    const m = message as Pick<MessageRow, "speaker" | "isTopic">;
    return m.speaker === "user" && m.isTopic !== 1;
  }
  const m = message as Pick<
    GroupMessageRow,
    "kind" | "userAuthored" | "isTopic" | "aiAuthored"
  >;
  if (m.kind === "character" && m.userAuthored === 1) return true;
  return m.kind === "user" && m.isTopic !== 1 && m.aiAuthored !== 1;
}

/** なりきり発言か（利用者本人が書いたキャラの台詞）。 */
export function isRoleplayGroupMessage(
  message: Pick<GroupMessageRow, "kind" | "userAuthored">,
): boolean {
  return message.kind === "character" && message.userAuthored === 1;
}

/**
 * 自分の声を解決する。全体設定で自分の声が
 * ONの時だけ読み、声は全体設定の自分の声枠か、チャット毎の個別指定
 * （self_voice_id。null = 全体に従う、"" = 個別だが未設定で読まない）
 * で決める。話し方・速さ・感情付けは個別指定でも全体の枠に従う
 * （チャット毎に変えられるのは声だけ）。声が未設定なら読まず
 * （ボタンも出さない）、選んだ声の実体が無ければ表示する。
 */
function resolveSelfVoice(
  rc: ResolveContext,
  target: CharacterRow | GroupRow,
): SpeakerResolution {
  const base: SpeakerResolution = {
    eligible: false,
    reason: "fixed_skip",
    kind: "tts",
    seId: "",
    sePlay: SE_PLAY_DEFAULT,
    seIntervalMs: SE_INTERVAL_DEFAULT_MS,
    seThin: SE_THIN_DEFAULT,
    voiceId: "",
    speakerLabel: "自分",
    style: "",
    speed: VOICE_SPEED_DEFAULT,
    seed: null,
    reading: {},
  };
  if (!rc.settings.selfEnabled) return base;
  const role = selfRole(rc.availability);
  const voiceId = target.selfVoiceId ?? role?.voiceId ?? "";
  if (!voiceId) return { ...base, reason: "read_skip" };
  const voice = rc.availability.voices.find((v) => v.id === voiceId);
  if (!voice || !voice.available) {
    return { ...base, reason: "voice_missing", voiceId };
  }
  return {
    ...base,
    eligible: true,
    reason: "",
    voiceId: voice.id,
    style: role?.style ?? "",
    speed: role ? voiceRoleSpeed(role) : VOICE_SPEED_DEFAULT,
    emotion: role ? voiceRoleEmotion(role, rc.settings.emotion) : rc.settings.emotion,
  };
}

/**
 * 吹き出し1個の話者と声を解決する。自分で打ったテキストは自分の声が
 * ONの時だけ読み、議題投稿・raw は固定で読まない。
 * ただしなりきり発言は、そのキャラの発言として扱い、自分の声の
 * ON/OFF・個別指定によらず、なりきったキャラの音声設定（声・
 * 話し方・速さ・読み辞書・SE再生モード）で解決する。キャラの音声が未設定なら生成せず、自分の声へは
 * 落とさない。AIが書いた同じキャラの台詞と同じ扱いになる。
 */
export async function resolveSpeaker(
  rc: ResolveContext,
  targetKind: VoiceTargetKind,
  target: CharacterRow | GroupRow,
  message: MessageRow | GroupMessageRow,
  characterById: Map<number, CharacterRow>,
): Promise<SpeakerResolution> {
  const fixed: SpeakerResolution = {
    eligible: false,
    reason: "fixed_skip",
    kind: "tts",
    seId: "",
    sePlay: SE_PLAY_DEFAULT,
    seIntervalMs: SE_INTERVAL_DEFAULT_MS,
    seThin: SE_THIN_DEFAULT,
    voiceId: "",
    speakerLabel: "",
    style: "",
    speed: VOICE_SPEED_DEFAULT,
    seed: null,
    reading: {},
  };
  if (targetKind === "chat") {
    const m = message as MessageRow;
    if (m.speaker !== "character") {
      return isUserTypedMessage("chat", m) ? resolveSelfVoice(rc, target) : fixed;
    }
    return resolveCharacterVoice(rc, target as CharacterRow);
  }
  const group = target as GroupRow;
  const m = message as GroupMessageRow;
  if (isUserTypedMessage("group", m) && !isRoleplayGroupMessage(m)) {
    return resolveSelfVoice(rc, group);
  }
  if (m.kind === "user" || m.kind === "raw") return fixed;
  if (m.kind === "narration") {
    // 全体設定は無く、ナレーターの声が設定されていれば読む
    // （手動・連続再生・まとめて生成・自動生成とも。、
    // で「ナレーションを読み上げる」を削除）。グループで
    // 明示的に「読まない」を選んだ時だけボタンも出さない。
    if (group.narrationVoice === "skip") {
      return { ...fixed, reason: "read_skip", speakerLabel: "ナレーション" };
    }
    // ナレーター役割は1つだけ。声が未設定なら読まず（ボタンも
    // 出さない）、選んだ声の実体が無ければ黙って別声へ置き換えず
    // 表示する。
    const role = narratorRole(rc.availability);
    if (!role?.voiceId) {
      return { ...fixed, reason: "read_skip", speakerLabel: "ナレーション" };
    }
    const voice = rc.availability.voices.find((v) => v.id === role.voiceId);
    if (!voice || !voice.available) {
      return {
        ...fixed,
        reason: "voice_missing",
        voiceId: role.voiceId,
        speakerLabel: "ナレーション",
      };
    }
    return {
      eligible: true,
      reason: "",
      kind: "tts",
      seId: "",
      sePlay: SE_PLAY_DEFAULT,
      seIntervalMs: SE_INTERVAL_DEFAULT_MS,
      seThin: SE_THIN_DEFAULT,
      voiceId: voice.id,
      speakerLabel: "ナレーション",
      // ナレーター枠の話し方・速さ・感情付け。
      style: role.style,
      speed: voiceRoleSpeed(role),
      seed: null,
      reading: {},
      emotion: voiceRoleEmotion(role, rc.settings.emotion),
    };
  }
  const characterId = m.characterId ?? m.guestCharacterId;
  if (characterId != null) {
    const character = characterById.get(characterId);
    if (character) return resolveCharacterVoice(rc, character);
  }
  return resolveMobVoice(rc, group, m.speakerName || "モブ");
}

/**
 * 吹き出し下に音声ボタン（生成／生成中／再生／再試行、または
 * SE・声が無い旨の表示）が出る見込みの発言ID。
 * チャット画面は本文を先に描き、音声状態（getVoiceState）は
 * 後から届くため、ボタンが遅れて出ると吹き出し列の高さが増えて
 * スクロール位置がずれる。本文と同じ応答でこの見込みを渡し、
 * 画面側が読み込み中だけ同じ大きさのスケルトンで枠を確保する。
 * 判定は resolveSpeaker の分類に合わせるが、声ファイル・
 * 音声生成ツールの実在確認（privileged）はしない。登録簿に
 * 声・SEがあるかまでで判定するため、実体が無い環境では
 * スケルトンが消える分だけずれる（通常の環境では一致する）。
 */
export async function voiceButtonExpectedMessageIds(
  db: Db,
  targetKind: VoiceTargetKind,
  target: CharacterRow | GroupRow,
  messages: readonly (MessageRow | GroupMessageRow)[],
  settings: VoiceSettings,
  characterById?: ReadonlyMap<number, CharacterRow>,
): Promise<number[]> {
  if (!messages.length || !settings.enabled || resolveVoiceMode(settings, target.voiceMode) === "off") {
    return [];
  }
  const [voiceRows, seRows, roleRows] = await Promise.all([
    db.select({ id: schema.voices.id }).from(schema.voices),
    db.select({ id: schema.soundEffects.id }).from(schema.soundEffects),
    db.select().from(schema.voiceRoles),
  ]);
  const voiceIds = new Set(voiceRows.map((v) => v.id));
  const seIds = new Set(seRows.map((s) => s.id));
  // 内蔵SEは未用意の環境でも getVoiceState 側で用意されるため常に対象。
  seIds.add(BUILTIN_SE_ID);
  const roleVoiceId = (purpose: VoiceRolePurpose) =>
    roleRows.find((r) => r.purpose === purpose)?.voiceId ?? "";
  const characterExpected = (character: CharacterRow): boolean => {
    const profile = parseVoiceProfile(character.voiceProfileJson);
    const { state, voiceId, mode } = voiceProfileState(profile);
    if (state !== "assigned") return false;
    return mode === "se" ? seIds.has(profile?.se.id ?? "") : voiceIds.has(voiceId);
  };
  const selfExpected = (): boolean => {
    if (!settings.selfEnabled) return false;
    const voiceId = target.selfVoiceId ?? roleVoiceId("self");
    return voiceId !== "" && voiceIds.has(voiceId);
  };
  const group = targetKind === "group" ? (target as GroupRow) : null;
  const mobAssignments = group
    ? await db
        .select()
        .from(schema.mobVoiceAssignments)
        .where(eq(schema.mobVoiceAssignments.groupId, group.id))
    : [];
  const mobAssignmentByName = new Map(mobAssignments.map((a) => [a.speakerName, a]));
  const mobOverrides = group ? (parseJsonRecord(group.voiceOverridesJson) ?? {}) : {};
  const mobExpected = (speakerName: string): boolean => {
    if (!group || group.mobVoice === "skip") return false;
    const overrideId = strVal(mobOverrides[speakerName]);
    if (overrideId) return voiceIds.has(overrideId);
    const assigned = mobAssignmentByName.get(speakerName);
    if (assigned) {
      const role = assigned.roleId
        ? roleRows.find((r) => r.id === assigned.roleId)
        : undefined;
      return voiceIds.has(role ? role.voiceId : assigned.voiceId);
    }
    return roleRows.some(
      (r) => r.purpose === "mob" && r.voiceId !== "" && voiceIds.has(r.voiceId),
    );
  };
  // getVoiceState は最新1000件までしか返さないため、期待IDも同じ上限に揃える。
  const targetMessages = messages.length > 1000 ? messages.slice(-1000) : messages;
  const expected: number[] = [];
  for (const message of targetMessages) {
    let shows = false;
    if (targetKind === "chat") {
      const m = message as MessageRow;
      shows =
        m.speaker === "character"
          ? characterExpected(target as CharacterRow)
          : isUserTypedMessage("chat", m) && selfExpected();
    } else if (group) {
      const m = message as GroupMessageRow;
      if (isUserTypedMessage("group", m) && !isRoleplayGroupMessage(m)) {
        shows = selfExpected();
      } else if (m.kind === "narration") {
        shows =
          group.narrationVoice !== "skip" && voiceIds.has(roleVoiceId("narrator"));
      } else if (m.kind !== "user" && m.kind !== "raw") {
        const characterId = m.characterId ?? m.guestCharacterId;
        const character =
          characterId != null ? characterById?.get(characterId) : undefined;
        shows = character
          ? characterExpected(character)
          : mobExpected(m.speakerName || "モブ");
      }
    }
    if (shows) expected.push(message.id);
  }
  return expected;
}

// ------------------------------------------------------- 仕事の作成

export interface VoiceJobPayload {
  sentences: string[];
  /** 区間（sentences）と区間の間にアダプタが挟む無音（ms）。 */
  pause_ms: number;
  /**
   * 区間ごとの無音（ms、sentences と同じ並びで各区間の後）。
   * 小説の様に区切りで間を変える場合に使う。無い旧形式の仕事と
   * 読めないアダプタは pause_ms 一律で結合する。
   */
  pauses_ms?: number[];
  instructions: string;
  /** 区間ごとの話し方指示（sentences と同じ並び）。小説で使う。 */
  instructions_list?: string[];
  style_label: string;
  emotion_level: VoiceEmotionLevel;
  voice_id: string;
  voice_file: string;
  speed: number;
  seed: number;
  bitrate_kbps: number;
  preprocess_version: number;
}

export async function bodyHashOf(body: string): Promise<string> {
  return sha256Hex(body);
}

async function cacheHashOf(payload: VoiceJobPayload): Promise<string> {
  return sha256Hex(JSON.stringify(payload));
}

export interface CreateVoiceJobsResult {
  created: number;
  skipped: { message_id: number; reason: string }[];
}

/**
 * 吹き出し列へ音声仕事を作る。全体OFF・ツール無し・モード off は
 * サーバ側で拒否する（例外）。既に生成済み（本文が同じで保持期限内）
 * の音声がある・待ち仕事がある吹き出しは飛ばす。声・速さ・感情付け
 * 等の設定が生成時と変わっていても、生成済みは作り直さない
 * （モードを全体に従うへ切り替えた時に、自動生成が生成済み分まで
 * 再度始まらないようにするため）。
 * force の時だけ生成済みでも作り直す（別テイク・本文変更後の再生成）。
 */
export async function createVoiceJobs(
  ctx: Ctx,
  db: Db,
  args: {
    targetKind: VoiceTargetKind;
    targetId: number;
    messageIds?: number[];
    requestId?: number;
    priority: "manual" | "auto";
    force?: boolean;
    /** チャットの全部（最初から最後まで）を対象にする。 */
    all?: boolean;
  },
): Promise<CreateVoiceJobsResult> {
  const settings = await readVoiceSettings(db);
  if (!settings.enabled) throw new Error("音声読み上げがオフです");
  const availability = await checkVoiceAvailability(ctx, db);
  if (!availability.toolAvailable) throw new Error(VOICE_TOOL_REQUIRED_MESSAGE);

  let target: CharacterRow | GroupRow;
  let messages: (MessageRow | GroupMessageRow)[];
  if (args.targetKind === "chat") {
    const rows = await db.select().from(schema.characters).where(eq(schema.characters.id, args.targetId));
    if (!rows[0]) throw new Error("キャラクターが見つかりません");
    target = rows[0];
    messages = await db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.characterId, args.targetId))
      .orderBy(asc(schema.messages.seq));
  } else {
    const rows = await db.select().from(schema.groups).where(eq(schema.groups.id, args.targetId));
    if (!rows[0]) throw new Error("グループが見つかりません");
    if (rows[0].status !== "active") throw new Error("解散したグループの音声は生成できません");
    target = rows[0];
    messages = await db
      .select()
      .from(schema.groupMessages)
      .where(eq(schema.groupMessages.groupId, args.targetId))
      .orderBy(asc(schema.groupMessages.seq));
  }
  const resolvedMode = resolveVoiceMode(settings, target.voiceMode);
  if (resolvedMode === "off") throw new Error("このチャットの音声はオフです");
  if (args.priority === "auto" && resolvedMode !== "auto") {
    return { created: 0, skipped: [] };
  }

  // 対象の絞り込み: 全部 > messageIds 指定 > requestId 指定 > 直近バッチ。
  // バッチ指定（まとめて生成・自動生成）では、バッチのきっかけになった
  // 直前の自分で打った発言（request_id を持たず連続する分）も対象に
  // 含める（自分の声。なりきり発言はキャラの声で解決する。
  // 読むかどうかは解決側で決める）。
  const withPrecedingSelf = (
    batch: (MessageRow | GroupMessageRow)[],
  ): (MessageRow | GroupMessageRow)[] => {
    const first = batch[0];
    if (!first) return batch;
    const start = messages.findIndex((m) => m.id === first.id);
    if (start <= 0) return batch;
    const preceding: (MessageRow | GroupMessageRow)[] = [];
    for (let i = start - 1; i >= 0; i--) {
      const prev = messages[i]!;
      if (prev.requestId != null || !isUserTypedMessage(args.targetKind, prev)) break;
      preceding.unshift(prev);
    }
    return [...preceding, ...batch];
  };
  let targets = messages;
  if (args.all) {
    targets = messages;
  } else if (args.messageIds?.length) {
    const wanted = new Set(args.messageIds);
    targets = messages.filter((m) => wanted.has(m.id));
  } else if (args.requestId != null) {
    targets = withPrecedingSelf(messages.filter((m) => m.requestId === args.requestId));
  } else {
    // 直近の生成バッチ（request_id を持つ最後の発言のバッチ）。
    const withRequest = messages.filter((m) => m.requestId != null);
    const last = withRequest[withRequest.length - 1];
    targets = last
      ? withPrecedingSelf(messages.filter((m) => m.requestId === last.requestId))
      : [];
  }
  // 上限は暴走防止の2000件だけにする。バッチ指定を先頭20件で切ると、
  // 20件を超える生成分（直前の自分の発言込み）では末尾の吹き出しが
  // 自動生成でも「まとめて生成」でも対象に入らず、音声が生成されない。
  targets = targets.slice(0, 2000);

  const characterRows = await db.select().from(schema.characters);
  const characterById = new Map(characterRows.map((c) => [c.id, c]));
  const targetType = args.targetKind === "chat" ? "dm" : "group";
  const readActionDesc =
    target.voiceActionDesc === "read"
      ? true
      : target.voiceActionDesc === "skip"
        ? false
        : false;
  const groupReading =
    args.targetKind === "group"
      ? (() => {
          const raw = parseJsonRecord((target as GroupRow).voiceReadingJson) ?? {};
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(raw)) if (typeof v === "string" && k && v) out[k] = v;
          return out;
        })()
      : {};

  const skipped: { message_id: number; reason: string }[] = [];
  let created = 0;
  for (const message of targets) {
    const resolution = await resolveSpeaker(
      { db, settings, availability, allowAssign: true, purpose: args.priority },
      args.targetKind,
      target,
      message,
      characterById,
    );
    if (!resolution.eligible) {
      if (resolution.reason !== "fixed_skip") {
        skipped.push({ message_id: message.id, reason: resolution.reason });
      }
      continue;
    }
    // SE再生モードのキャラは読み上げを生成しない。
    if (resolution.kind === "se") {
      skipped.push({ message_id: message.id, reason: "se_mode" });
      continue;
    }
    const voice = availability.voices.find((v) => v.id === resolution.voiceId);
    if (!voice) {
      skipped.push({ message_id: message.id, reason: "voice_missing" });
      continue;
    }
    // 感情付けはモブ／ナレーター枠で指定があればそれを、無ければ
    // 全体設定を使う。
    const emotion = resolution.emotion ?? settings.emotion;
    const prepared = prepareSpeech(message.body, {
      readActionDesc,
      reading: { ...groupReading, ...resolution.reading },
      emotion,
      isLoud: message.isLoud === 1,
      style: resolution.style,
      // 読点・句点の間は使用する声ごとの設定。
      // キャラ・モブ・ナレーター・自分のテキスト等、声を使う全経路で
      // その声の値を使い、仕事を作る時点の値で固定する。生成済み
      // 音声は設定変更で作り直さない。
      ...voicePauses(voice),
    });
    if (!prepared.sentences.length) {
      skipped.push({ message_id: message.id, reason: "empty_text" });
      continue;
    }
    const payload: VoiceJobPayload = {
      sentences: prepared.sentences,
      // pauses_ms を読めないアダプタ向けのフォールバックは句点の間。
      pause_ms: voicePauses(voice).periodPauseMs,
      pauses_ms: prepared.pausesMs,
      instructions: prepared.instructions,
      instructions_list: prepared.instructionsList,
      style_label: prepared.styleLabel,
      emotion_level: emotion,
      voice_id: voice.id,
      voice_file: voice.fileName,
      speed: resolution.speed,
      seed: resolution.seed ?? (hashCode(`${voice.id}:${resolution.speakerLabel}`) % 100000),
      bitrate_kbps: settings.bitrateKbps,
      preprocess_version: VOICE_PREPROCESS_VERSION,
    };
    const cacheHash = await cacheHashOf(payload);
    const bodyHash = await bodyHashOf(message.body);
    if (!args.force) {
      const asset = await db
        .select()
        .from(schema.voiceAssets)
        .where(and(eq(schema.voiceAssets.targetType, targetType), eq(schema.voiceAssets.messageId, message.id)));
      // 生成済み判定は本文の一致と保持期限だけで行う。cache_hash
      // （声・速さ・感情付け等の生成条件）まで一致を求めると、
      // 設定を少し変えた後の自動生成・まとめて生成で生成済み分まで
      // 作り直してしまう。本文が変わった分（stale）と期限切れ分は
      // 生成し直す。前処理の版が古い分（区切り記号の間が0.5秒でない
      // 旧音声）は、手動のまとめて生成・再生成でだけ
      // 作り直し、自動生成では作り直さない。
      if (
        asset[0] &&
        asset[0].bodyHash === bodyHash &&
        asset[0].expiresAt.getTime() > Date.now() &&
        (asset[0].preprocessVersion >= VOICE_PREPROCESS_VERSION || args.priority === "auto")
      ) {
        skipped.push({ message_id: message.id, reason: "already" });
        continue;
      }
    }
    const active = await db
      .select({ id: schema.voiceJobs.id })
      .from(schema.voiceJobs)
      .where(
        and(
          eq(schema.voiceJobs.targetType, targetType),
          eq(schema.voiceJobs.messageId, message.id),
          inArray(schema.voiceJobs.status, ["pending", "running"]),
        ),
      )
      .limit(1);
    if (active.length) {
      skipped.push({ message_id: message.id, reason: "queued" });
      continue;
    }
    if (resolution.assign) await resolution.assign();
    await db.insert(schema.voiceJobs).values({
      targetType,
      targetId: args.targetId,
      messageId: message.id,
      // バッチ指定では、きっかけになった自分の発言（request_id を
      // 持たない）にもそのバッチIDを入れる。自動再生の表示保留で、
      // 自分の発言の音声生成中も生成バッチ全体を伏せられるようにする。
      requestId: args.requestId ?? message.requestId,
      priority: args.priority,
      status: "pending",
      bodyHash,
      voiceId: voice.id,
      speakerLabel: resolution.speakerLabel,
      payloadJson: JSON.stringify({ ...payload, cache_hash: cacheHash }),
    });
    created++;
  }
  return { created, skipped };
}

/**
 * 返信が生成されたタイミングの自動生成。
 * チャットを開いた時ではなく、返信の保存直後（completeRequest）に
 * そのバッチ分だけ仕事を作る（既にあるチャットは自動生成しない）。
 * 実効モードが auto でない・全体OFF・ツール無しの場合は何もしない
 * （返信の保存自体は失敗させない）。バッチのきっかけになった直前の
 * 自分で打った発言も対象に含まれる（自分の声がONなら自分の声で、
 * なりきり発言はなりきったキャラの声で生成する）。
 * 呼び出し側アクションは privileged.checkVoiceAvailability の宣言が要る。
 */
export async function createAutoVoiceJobsForReply(
  ctx: Ctx,
  db: Db,
  targetKind: VoiceTargetKind,
  targetId: number,
  requestId: number,
): Promise<number> {
  try {
    const result = await createVoiceJobs(ctx, db, {
      targetKind,
      targetId,
      requestId,
      priority: "auto",
    });
    return result.created;
  } catch {
    return 0;
  } finally {
    // 返信保存直後に立てた「仕事を作る直前」の印を下ろす。仕事が
    // 作れた分は生成待ち仕事自体が表示保留の根拠になり、作れなかった
    // 分（声が無い・ツール無し等）はここで本文を表示してよい。
    await db
      .update(schema.replyRequests)
      .set({ voiceAutoPending: 0 })
      .where(eq(schema.replyRequests.id, requestId))
      .catch(() => undefined);
  }
}

/**
 * 終了済み音声仕事に残す必要の無い本文・話者・生成条件を消す値。
 * 完了・失敗・キャンセルの全遷移で共通に使い、既存行は
 * sweepVoiceJobs が同じ形へ掃除する。
 */
export const VOICE_JOB_TERMINAL_SCRUB = {
  payloadJson: "{}",
  speakerLabel: "",
  claimToken: "",
  claimedAt: null,
  bodyHash: "",
  voiceId: "",
} as const;

/**
 * キャラを未設定に戻した時に、そのキャラの生成待ち仕事を取り消す
 * （未設定キャラの読み上げを発生させないため。生成中の仕事は
 * completeVoiceJob 側で破棄する）。
 */
export async function cancelPendingVoiceJobsForCharacter(
  db: Db,
  characterId: number,
): Promise<void> {
  const values = {
    ...VOICE_JOB_TERMINAL_SCRUB,
    status: "cancelled" as const,
    errorKind: "voice_unset",
    errorDetail: "音声設定が未設定のため取り消しました",
    finishedAt: new Date(),
  };
  // 自分の声の仕事（自分で打った発言）はキャラの未設定化では
  // 取り消さない。個人チャットはキャラ発言分だけを
  // 対象にする。グループの自分の発言はキャラIDを持たないため
  // 対象に入らず、なりきり発言はキャラの声で生成する仕事なので
  // AIが書いた台詞と同じく対象に含める。
  const dmMessageIds = (
    await db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.characterId, characterId),
          eq(schema.messages.speaker, "character"),
        ),
      )
  ).map((r) => r.id);
  for (let i = 0; i < dmMessageIds.length; i += 500) {
    await db
      .update(schema.voiceJobs)
      .set(values)
      .where(
        and(
          eq(schema.voiceJobs.status, "pending"),
          eq(schema.voiceJobs.targetType, "dm"),
          inArray(schema.voiceJobs.messageId, dmMessageIds.slice(i, i + 500)),
        ),
      );
  }
  const groupMessageIds = (
    await db
      .select({ id: schema.groupMessages.id })
      .from(schema.groupMessages)
      .where(
        or(
          eq(schema.groupMessages.characterId, characterId),
          eq(schema.groupMessages.guestCharacterId, characterId),
        ),
      )
  ).map((r) => r.id);
  for (let i = 0; i < groupMessageIds.length; i += 500) {
    await db
      .update(schema.voiceJobs)
      .set(values)
      .where(
        and(
          eq(schema.voiceJobs.status, "pending"),
          eq(schema.voiceJobs.targetType, "group"),
          inArray(schema.voiceJobs.messageId, groupMessageIds.slice(i, i + 500)),
        ),
      );
  }
}

// ------------------------------------------------------- 仕事の取得・完了

const VOICE_CLAIM_TIMEOUT_MS = 10 * 60 * 1000;
const VOICE_MAX_ATTEMPTS = 3;

/**
 * 音声仕事が失敗確定したことの通知（全体設定「エラーが出た時にMuseに
 * 通知する」、既定 ON）。同じ対象・同じ理由の繰り返し（小説の塊ごと等）は
 * 30分に1件までに抑える。自動再試行が残っている段階では呼ばない。
 */
export async function notifyVoiceJobFailed(
  db: Db,
  job: { targetType: string; targetId: number },
  errorKind: string,
  detail: string,
): Promise<void> {
  let what = "音声生成";
  if (job.targetType === "dm") {
    const rows = await db.select().from(schema.characters).where(eq(schema.characters.id, job.targetId));
    what = `${rows[0]?.displayName ?? "（削除済みのキャラクター）"}（1対1）の音声生成`;
  } else if (job.targetType === "group") {
    const rows = await db.select().from(schema.groups).where(eq(schema.groups.id, job.targetId));
    what = `グループ「${rows[0]?.name ?? "（削除済みのグループ）"}」の音声生成`;
  } else if (job.targetType === "novel") {
    const rows = await db.select().from(schema.novels).where(eq(schema.novels.id, job.targetId));
    what = `小説「${rows[0]?.title || "（タイトル未定）"}」の音声生成`;
  }
  await notifyErrorStopped(db, {
    key: `voice:${job.targetType}:${job.targetId}:${errorKind}`,
    what,
    reason: errorKind,
    detail,
    hint: "画面の再試行ボタンからやり直せます。",
    dedupeWindowMs: 30 * 60 * 1000,
  });
}

/** 取得期限を過ぎた running を pending へ戻す（試行上限で failed）。 */
export async function reclaimStaleVoiceJobs(db: Db): Promise<void> {
  const stale = await db
    .select()
    .from(schema.voiceJobs)
    .where(
      and(
        eq(schema.voiceJobs.status, "running"),
        lt(schema.voiceJobs.claimedAt, new Date(Date.now() - VOICE_CLAIM_TIMEOUT_MS)),
      ),
    );
  for (const job of stale) {
    if (job.attempts >= VOICE_MAX_ATTEMPTS) {
      const failed = await db
        .update(schema.voiceJobs)
        .set({ ...VOICE_JOB_TERMINAL_SCRUB, status: "failed", errorKind: "timeout", errorDetail: "音声生成が時間内に完了しませんでした", finishedAt: new Date() })
        .where(and(eq(schema.voiceJobs.id, job.id), eq(schema.voiceJobs.status, "running")))
        .returning({ id: schema.voiceJobs.id });
      if (failed.length) {
        await notifyVoiceJobFailed(db, job, "timeout", "音声生成が時間内に完了しませんでした");
      }
    } else {
      await db
        .update(schema.voiceJobs)
        .set({ status: "pending", claimToken: "", claimedAt: null })
        .where(and(eq(schema.voiceJobs.id, job.id), eq(schema.voiceJobs.status, "running")));
    }
  }
}

export type VoiceJobRow = typeof schema.voiceJobs.$inferSelect;

/**
 * 音声仕事の元対象と元本文が今も一致するか。
 * 会話削除・本文変更後に、保存済み payload を音声生成ツールへ
 * 渡さないための取得時確認。小説も作品と塊本文を確認する。
 */
export async function voiceJobSourceIsCurrent(
  db: Db,
  job: VoiceJobRow,
  bodyCache?: Map<string, string | null>,
): Promise<boolean> {
  let payload: { sentences?: unknown };
  try {
    payload = JSON.parse(job.payloadJson) as { sentences?: unknown };
  } catch {
    return false;
  }
  if (
    !Array.isArray(payload.sentences) ||
    payload.sentences.length === 0 ||
    payload.sentences.some((sentence) => typeof sentence !== "string" || sentence === "")
  ) {
    return false;
  }

  let body: string | null;
  if (job.targetType === "dm") {
    const chars = await db
      .select({ id: schema.characters.id })
      .from(schema.characters)
      .where(eq(schema.characters.id, job.targetId));
    if (!chars[0]) return false;
    const rows = await db
      .select({ body: schema.messages.body })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.id, job.messageId),
          eq(schema.messages.characterId, job.targetId),
        ),
      );
    body = rows[0]?.body ?? null;
  } else if (job.targetType === "group") {
    const groups = await db
      .select({ status: schema.groups.status })
      .from(schema.groups)
      .where(eq(schema.groups.id, job.targetId));
    if (!groups[0] || groups[0].status !== "active") return false;
    const rows = await db
      .select({ body: schema.groupMessages.body })
      .from(schema.groupMessages)
      .where(
        and(
          eq(schema.groupMessages.id, job.messageId),
          eq(schema.groupMessages.groupId, job.targetId),
        ),
      );
    body = rows[0]?.body ?? null;
  } else {
    const decoded = decodeNovelChunkMessageId(job.messageId);
    if (!decoded || decoded.novelId !== job.targetId) return false;
    const novels = await db
      .select({ id: schema.novels.id })
      .from(schema.novels)
      .where(eq(schema.novels.id, job.targetId));
    if (!novels[0]) return false;
    const cacheKey = `${job.targetType}:${job.messageId}`;
    if (bodyCache?.has(cacheKey)) {
      body = bodyCache.get(cacheKey) ?? null;
    } else {
      body = await currentMessageBody(db, job.targetType, job.messageId);
      bodyCache?.set(cacheKey, body);
    }
  }
  return body != null && job.bodyHash !== "" && (await bodyHashOf(body)) === job.bodyHash;
}

async function cancelStaleVoiceJob(db: Db, jobId: number): Promise<void> {
  await db
    .update(schema.voiceJobs)
    .set({
      ...VOICE_JOB_TERMINAL_SCRUB,
      status: "cancelled",
      errorKind: "stale",
      errorDetail: "対象が削除または変更されたため取り消しました",
      finishedAt: new Date(),
    })
    .where(and(eq(schema.voiceJobs.id, jobId), eq(schema.voiceJobs.status, "pending")));
}

/**
 * 優先度ごとに音声仕事をまとめて取得（claim）する。
 * 自動分は返信・レビュー・再生成の待ちがある間は取り出さない
 * （優先度: 手動＝返信の直後、自動＝再生成の後・小説の前）。
 * 小説の空返し判定は音声を見ないため、自動音声が小説を止めることはない。
 * 取得前に元対象・元本文を確認し、消えた仕事は取り消して次へ進む。
 */
export async function claimVoiceJobs(
  db: Db,
  priority: "manual" | "auto",
  limit: number,
): Promise<VoiceJobRow[]> {
  await reclaimStaleVoiceJobs(db);
  if (priority === "auto") {
    const busyReplies = await db
      .select({ id: schema.replyRequests.id })
      .from(schema.replyRequests)
      .where(inArray(schema.replyRequests.status, ["pending", "processing"]))
      .limit(1);
    const busyReviews = await db
      .select({ id: schema.reviews.id })
      .from(schema.reviews)
      .where(inArray(schema.reviews.status, ["pending", "processing"]))
      .limit(1);
    const busyRegens = await db
      .select({ id: schema.regenerations.id })
      .from(schema.regenerations)
      .where(inArray(schema.regenerations.status, ["pending", "processing"]))
      .limit(1);
    if (busyReplies.length || busyReviews.length || busyRegens.length) return [];
  }

  // 1回の取得でアダプタへ渡す総量を抑える（小説読み上げ）。
  // 小説の塊は1件で約500字あり、20件まとめて渡すと合成に長く掛かって
  // 仲介（返信など）を塞ぐ。文の総字数が上限を超えたらそこで切り、
  // 残りは次の取得で処理する（最低1件は必ず渡す）。
  const CLAIM_CHAR_BUDGET = 4000;
  const candidates: VoiceJobRow[] = [];
  const seen = new Set<number>();
  const bodyCache = new Map<string, string | null>();
  let charTotal = 0;
  let budgetReached = false;

  while (candidates.length < limit && !budgetReached) {
    const fetchLimit = Math.min(500, Math.max(limit * 4, 40) + seen.size);
    const pendings = await db
      .select()
      .from(schema.voiceJobs)
      .where(and(eq(schema.voiceJobs.status, "pending"), eq(schema.voiceJobs.priority, priority)))
      .orderBy(asc(schema.voiceJobs.id))
      .limit(fetchLimit);
    const fresh = pendings.filter((job) => !seen.has(job.id));
    if (!fresh.length) break;
    for (const job of fresh) {
      if (candidates.length >= limit) break;
      seen.add(job.id);
      if (!(await voiceJobSourceIsCurrent(db, job, bodyCache))) {
        await cancelStaleVoiceJob(db, job.id);
        continue;
      }
      let chars = 0;
      try {
        const payload = JSON.parse(job.payloadJson) as { sentences?: string[] };
        chars = (payload.sentences ?? []).reduce((sum, t) => sum + t.length, 0);
      } catch {
        chars = 0;
      }
      if (candidates.length > 0 && charTotal + chars > CLAIM_CHAR_BUDGET) {
        budgetReached = true;
        break;
      }
      candidates.push(job);
      charTotal += chars;
    }
  }

  const claimed: VoiceJobRow[] = [];
  for (const job of candidates) {
    const token = `${job.id}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const res = await db
      .update(schema.voiceJobs)
      .set({ status: "running", claimToken: token, claimedAt: new Date(), attempts: job.attempts + 1 })
      .where(and(eq(schema.voiceJobs.id, job.id), eq(schema.voiceJobs.status, "pending")))
      .returning();
    if (res[0]) claimed.push(res[0]);
  }
  return claimed;
}

/** 対象メッセージの現在の本文（無ければ null）。小説は塊の現在の本文。 */
export async function currentMessageBody(
  db: Db,
  targetType: "dm" | "group" | "novel",
  messageId: number,
): Promise<string | null> {
  if (targetType === "novel") {
    const decoded = decodeNovelChunkMessageId(messageId);
    if (!decoded) return null;
    const chapters = await loadNovelVoiceChapters(db, decoded.novelId);
    const chapter = chapters?.find((c) => c.chapterNo === decoded.chapterNo);
    return chapter?.chunks[decoded.chunkIndex]?.text ?? null;
  }
  if (targetType === "dm") {
    const rows = await db.select({ body: schema.messages.body }).from(schema.messages).where(eq(schema.messages.id, messageId));
    return rows[0]?.body ?? null;
  }
  const rows = await db
    .select({ body: schema.groupMessages.body })
    .from(schema.groupMessages)
    .where(eq(schema.groupMessages.id, messageId));
  return rows[0]?.body ?? null;
}

// ------------------------------------------------------- 掃除（保持・上限・孤児）

/**
 * 期限切れ・総量上限超過・対象消滅の音声を blob ごと掃除する。
 * signalAll に相乗りする主経路。再実行可能で、生成中・
 * 生成直後（1時間以内）の音声は容量掃除の対象にしない。
 */
export async function sweepVoiceAssets(ctx: Ctx, db: Db): Promise<number> {
  const settings = await readVoiceSettings(db);
  const now = Date.now();
  const assets = await db.select().from(schema.voiceAssets).orderBy(asc(schema.voiceAssets.createdAt));
  if (!assets.length) return 0;
  const dmIds = assets.filter((a) => a.targetType === "dm").map((a) => a.messageId);
  const groupIds = assets.filter((a) => a.targetType === "group").map((a) => a.messageId);
  const novelIds = [...new Set(assets.filter((a) => a.targetType === "novel").map((a) => a.targetId))];
  const existingDm = new Set(
    dmIds.length
      ? (await db.select({ id: schema.messages.id }).from(schema.messages).where(inArray(schema.messages.id, dmIds))).map((r) => r.id)
      : [],
  );
  const existingGroup = new Set(
    groupIds.length
      ? (await db.select({ id: schema.groupMessages.id }).from(schema.groupMessages).where(inArray(schema.groupMessages.id, groupIds))).map((r) => r.id)
      : [],
  );
  const existingNovels = new Set(
    novelIds.length
      ? (await db.select({ id: schema.novels.id }).from(schema.novels).where(inArray(schema.novels.id, novelIds))).map((r) => r.id)
      : [],
  );
  const toDelete = new Set<number>();
  for (const a of assets) {
    if (a.targetType === "novel") {
      // 小説の音声は保持期限・総量上限の掃除対象にしない
      // （全章分を作るのに時間が掛かるため、期限で消えると作り直しになる）。
      // 作品自体が消えた時だけ孤児として消す。
      if (!existingNovels.has(a.targetId)) toDelete.add(a.id);
      continue;
    }
    const exists = a.targetType === "dm" ? existingDm.has(a.messageId) : existingGroup.has(a.messageId);
    // 期限切れは6時間の猶予を置いてから消す（再生中を壊さないため）。
    if (!exists || a.expiresAt.getTime() + 6 * 60 * 60 * 1000 < now) toDelete.add(a.id);
  }
  // 総量上限: 古い順に消す。生成直後1時間以内のものは保護する。
  let total = assets
    .filter((a) => !toDelete.has(a.id) && a.targetType !== "novel")
    .reduce((sum, a) => sum + a.byteSize, 0);
  const quotaBytes = settings.quotaMb * 1024 * 1024;
  for (const a of assets) {
    if (total <= quotaBytes) break;
    if (toDelete.has(a.id) || a.targetType === "novel") continue;
    if (now - a.createdAt.getTime() < 60 * 60 * 1000) continue;
    toDelete.add(a.id);
    total -= a.byteSize;
  }
  let deleted = 0;
  for (const a of assets) {
    if (!toDelete.has(a.id)) continue;
    try {
      await ctx.blobs.delete(a.blobKey);
    } catch {
      // blob 実体が残る間は行も残し、次回掃除で再試行する。
      continue;
    }
    await db.delete(schema.voiceAssets).where(eq(schema.voiceAssets.id, a.id));
    deleted++;
  }
  return deleted;
}

/**
 * 音声仕事の保持期限掃除。
 * 終了済み行からは本文・話者・生成条件を消し、保持期限を過ぎた
 * 終了済み／古い pending を削除する。running は先に stale 回収し、
 * 期限だけで直接は消さない。
 */
export async function sweepVoiceJobs(db: Db, nowMs: number = Date.now()): Promise<number> {
  await reclaimStaleVoiceJobs(db);
  const settings = await readVoiceSettings(db);
  const cutoff = new Date(nowMs - settings.retentionDays * 24 * 60 * 60 * 1000);

  await db
    .update(schema.voiceJobs)
    .set(VOICE_JOB_TERMINAL_SCRUB)
    .where(
      and(
        inArray(schema.voiceJobs.status, ["succeeded", "failed", "cancelled"]),
        sql`(${schema.voiceJobs.payloadJson} != '{}'
          OR ${schema.voiceJobs.speakerLabel} != ''
          OR ${schema.voiceJobs.claimToken} != ''
          OR ${schema.voiceJobs.bodyHash} != ''
          OR ${schema.voiceJobs.voiceId} != '')`,
      ),
    );

  const expiredTerminal = await db
    .delete(schema.voiceJobs)
    .where(
      and(
        inArray(schema.voiceJobs.status, ["succeeded", "failed", "cancelled"]),
        sql`COALESCE(${schema.voiceJobs.finishedAt}, ${schema.voiceJobs.createdAt}) < ${cutoff.getTime()}`,
      ),
    )
    .returning({ id: schema.voiceJobs.id });
  const expiredPending = await db
    .delete(schema.voiceJobs)
    .where(and(eq(schema.voiceJobs.status, "pending"), lt(schema.voiceJobs.createdAt, cutoff)))
    .returning({ id: schema.voiceJobs.id });
  return expiredTerminal.length + expiredPending.length;
}

/**
 * 未処理の音声仕事があり、今すぐ処理できるか（仲介起動の判定用）。
 * 音声OFF・ツール利用不可の間は pending が残っていても false にし、
 * 定期実行が仲介を起動し続けないようにする。再び有効化されれば
 * 同じ pending を処理できる。
 * 呼び出し側アクションは privileged.checkVoiceAvailability の宣言が要る。
 */
export async function hasPendingVoiceJobs(ctx: Ctx, db: Db): Promise<boolean> {
  const settings = await readVoiceSettings(db);
  if (!settings.enabled) return false;
  const rows = await db
    .select({ id: schema.voiceJobs.id })
    .from(schema.voiceJobs)
    .where(eq(schema.voiceJobs.status, "pending"))
    .limit(1);
  if (!rows.length) return false;
  const availability = await checkVoiceAvailability(ctx, db);
  return availability.toolAvailable;
}

/** 直近の失敗仕事（表示用に最新1件だけ返すための取得）。 */
export async function latestVoiceJobsForTarget(
  db: Db,
  targetType: "dm" | "group",
  targetId: number,
): Promise<VoiceJobRow[]> {
  const [recent, active] = await Promise.all([
    db
      .select()
      .from(schema.voiceJobs)
      .where(and(eq(schema.voiceJobs.targetType, targetType), eq(schema.voiceJobs.targetId, targetId)))
      .orderBy(desc(schema.voiceJobs.id))
      .limit(200),
    // 生成待ち・生成中は、直近200件から外れていても必ず含める。
    // 自動再生の表示保留や「音声生成中」表示が、仕事の多さで
    // 生成中を見失わないため。
    db
      .select()
      .from(schema.voiceJobs)
      .where(
        and(
          eq(schema.voiceJobs.targetType, targetType),
          eq(schema.voiceJobs.targetId, targetId),
          inArray(schema.voiceJobs.status, ["pending", "running"]),
        ),
      )
      .orderBy(desc(schema.voiceJobs.id)),
  ]);
  const byId = new Map<number, VoiceJobRow>();
  for (const job of [...recent, ...active]) byId.set(job.id, job);
  return [...byId.values()].sort((a, b) => b.id - a.id);
}

// ------------------------------------------------------- 小説の読み上げ
//
// 本文ページの設定で音声設定（未設定か生成するボイス。
// SEは指定できない。速さなどは通常のキャラと同じ）を有効化すると、
// ヘッダーにその章の音声生成・再生ボタン、目次の各章セルと上部に
// 全章の音声生成ボタンが出る。
//
// 小説の文章は量が多いため、章まるごと1仕事にはせず、章本文を
// 約500字の塊に小分けして1塊＝1仕事＝1 MP3 にする。500字は目安で、
// 塊の境目は段落・文の終わりにそろえ、文の途中では切らない
// （合成単位も文にし、間は区切りの強さで
// 変える）。シーンの境目では必ず塊を分ける（短いシーンは
// そのシーンだけの塊になり、次のシーンとは混ざらない。フッターの
// 「次へ」をシーン単位で移動できるようにするため）。
// 小分けの方が融通が効く: 出来た塊から順に再生でき、
// 失敗・中断はその塊だけ作り直せばよく、本文を直した章も変わった
// 塊だけが stale になる。全文一気だと1章で数十分の合成を1仕事で
// 抱え、失敗時に全てやり直しになる。仕事・生成済み音声はチャットと
// 同じ voice_jobs /
// voice_assets を target_type="novel" で共用し、message_id には
// 作品ID・章番号・塊番号を畳んだ識別子を入れる。塊の本文は保存せず、
// 現在の章本文から決定的に切り直して照合する（本文変更で塊が
// ずれれば body_hash が合わず stale になる）。保持期限・総量上限の
// 掃除対象にはしない（全章分は生成に時間が掛かるため）。

export interface NovelVoiceProfile {
  v: 1;
  voice: { kind: "assigned"; id: string };
  style: string;
  speed: number;
  seed: number | null;
  reading: Record<string, string>;
  /** 感情付け。inherit は全体設定に従う（モブ／ナレーター枠と同じ）。 */
  emotion: "inherit" | VoiceEmotionLevel;
}

export function parseNovelVoiceProfile(json: string): NovelVoiceProfile | null {
  if (!json.trim()) return null;
  const raw = parseJsonRecord(json);
  if (!raw) return null;
  const voice = objRec(raw["voice"]);
  const readingRaw = objRec(raw["reading"]);
  const reading: Record<string, string> = {};
  for (const [k, v] of Object.entries(readingRaw)) {
    if (typeof v === "string" && k && v) reading[k] = v;
  }
  const speedRaw = Number(raw["speed"]);
  const seedRaw = raw["seed"];
  const emotionRaw = raw["emotion"];
  return {
    v: 1,
    voice: { kind: "assigned", id: strVal(voice["id"]) },
    style: strVal(raw["style"]),
    speed:
      Number.isFinite(speedRaw) && speedRaw >= 0.25 && speedRaw <= 4
        ? speedRaw
        : VOICE_SPEED_DEFAULT,
    seed: typeof seedRaw === "number" && Number.isFinite(seedRaw) ? Math.trunc(seedRaw) : null,
    reading,
    emotion:
      emotionRaw === "off" || emotionRaw === "weak" || emotionRaw === "standard"
        ? emotionRaw
        : "inherit",
  };
}

export function emptyNovelVoiceProfile(): NovelVoiceProfile {
  return {
    v: 1,
    voice: { kind: "assigned", id: "" },
    style: "",
    speed: VOICE_SPEED_DEFAULT,
    seed: null,
    reading: {},
    emotion: "inherit",
  };
}

/**
 * 塊の目安の字数。約500字で1〜2分の音声になり、合成も1分前後で済む。
 * 500字ちょうどで切るのではなく、段落・文の境目まで読み切るため
 * 塊は目安を超えることがある（上限は NOVEL_VOICE_CHUNK_MAX_CHARS）。
 */
export const NOVEL_VOICE_CHUNK_CHARS = 500;
/** 塊の上限の字数。文がこれを超える場合だけ節（読点など）で割る。 */
export const NOVEL_VOICE_CHUNK_MAX_CHARS = 750;

export interface NovelVoiceChunk {
  text: string;
  /** 次の塊へ移る時に空ける間（ms）。境目の強さで決まる。 */
  gapAfterMs: number;
  /** 章の中で何番目のシーンか（0始まり）。章タイトルだけの塊は0。 */
  sceneIndex: number;
  /**
   * この塊がシーンの分かれ目（そのシーンの最初の塊）か。
   * フッターの「次へ」をシーン単位で移動する時の行き先になる。
   * 章タイトルと最初のシーンが同じ塊に
   * 入る場合はその塊が true。
   */
  sceneStart: boolean;
}

/**
 * 塊の識別子（voice_jobs / voice_assets の message_id）。
 * 作品ID×10^10 ＋ 章番号×10^5 ＋ 塊番号（章が無い作品は章番号0）。
 * JS の安全整数の範囲に収まる（作品IDが約90万まで）。
 */
export function novelChunkMessageId(novelId: number, chapterNo: number, chunkIndex: number): number {
  return novelId * 10_000_000_000 + chapterNo * 100_000 + chunkIndex;
}

export function decodeNovelChunkMessageId(
  messageId: number,
): { novelId: number; chapterNo: number; chunkIndex: number } | null {
  if (!Number.isSafeInteger(messageId) || messageId <= 0) return null;
  const novelId = Math.floor(messageId / 10_000_000_000);
  const rest = messageId - novelId * 10_000_000_000;
  const chapterNo = Math.floor(rest / 100_000);
  const chunkIndex = rest - chapterNo * 100_000;
  if (novelId <= 0) return null;
  return { novelId, chapterNo, chunkIndex };
}

/**
 * 章本文（章タイトル＋生成済みシーン本文の並び）を約500字の塊へ
 * 小分けする。
 *
 * 500字ちょうどでは切らない。塊の境目は段落の終わりを優先し、
 * 長い段落では文の終わり、それでも上限（750字）を超える文だけ
 * 読点などの節で割る。節の境目も無い文だけ字数で割るため、
 * 文章の途中で切れるのはその場合だけになる。
 * シーンの境目では必ず塊を分ける。
 * 短いシーンはそのシーンだけの塊になり、次のシーンとは混ざらない
 * （章タイトルだけは最初のシーンと同じ塊に入る）。各塊には
 * シーン番号と、シーンの分かれ目の塊かどうかを持たせ、フッターの
 * 番号表示と「次へ」移動をシーン単位にできるようにする。
 *
 * 段落は1行を1段落とする（本文表示と同じ）。空行を挟む段落と
 * シーンの境目は強い区切りとして、塊本文へ改行の本数で残す
 * （段落=\n、空行=\n\n、シーン・章タイトル=\n\n\n。合成側が
 * 間の長さへ変える）。決定的な切り方にし、同じ本文からは常に
 * 同じ塊が得られる（body_hash 照合の前提）。
 */
export function splitNovelVoiceChunks(title: string, sceneBodies: string[]): NovelVoiceChunk[] {
  // breakBefore: 0=同じ段落の続き、1=段落、2=空行、3=シーン・タイトル。
  // sceneStart はそのシーンの最初の段落（空行2行以上の強い区切りは
  // シーンの境目ではないため含めない）。
  interface Paragraph {
    text: string;
    breakBefore: number;
    sceneIndex: number;
    sceneStart: boolean;
    isTitle: boolean;
  }
  const paragraphs: Paragraph[] = [];
  if (title.trim()) {
    paragraphs.push({
      text: title.trim(),
      breakBefore: 0,
      sceneIndex: 0,
      sceneStart: false,
      isTitle: true,
    });
  }
  sceneBodies.forEach((body, sceneIndex) => {
    let blankLines = 0;
    let firstInScene = true;
    for (const line of body.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) {
        blankLines++;
        continue;
      }
      const breakBefore = !paragraphs.length
        ? 0
        : firstInScene && (sceneIndex > 0 || title.trim())
          ? 3
          : blankLines >= 2
            ? 3
            : blankLines === 1
              ? 2
              : 1;
      paragraphs.push({
        text: trimmed,
        breakBefore,
        sceneIndex,
        sceneStart: firstInScene,
        isTitle: false,
      });
      firstInScene = false;
      blankLines = 0;
    }
  });

  // 段落を小片へ。段落が上限以下なら段落のまま1小片にし、塊の
  // 境目が段落の終わりに来るようにする。長い段落は文を束ね、
  // 上限を超える文だけ節で割る。
  interface Piece {
    text: string;
    breakBefore: number;
    endKind: string;
    sceneIndex: number;
    sceneStart: boolean;
    isTitle: boolean;
  }
  const pieces: Piece[] = [];
  for (const para of paragraphs) {
    if (para.text.length <= NOVEL_VOICE_CHUNK_MAX_CHARS) {
      pieces.push({
        text: para.text,
        breakBefore: para.breakBefore,
        endKind: "paragraph",
        sceneIndex: para.sceneIndex,
        sceneStart: para.sceneStart,
        isTitle: para.isTitle,
      });
      continue;
    }
    let current = "";
    let currentBreak = para.breakBefore;
    // シーン先頭の印は、この段落から作る最初の小片だけに付ける。
    let sceneStartPending = para.sceneStart;
    const takeSceneStart = () => {
      const value = sceneStartPending;
      sceneStartPending = false;
      return value;
    };
    const flush = (endKind: string) => {
      if (current.trim()) {
        pieces.push({
          text: current.trim(),
          breakBefore: currentBreak,
          endKind,
          sceneIndex: para.sceneIndex,
          sceneStart: takeSceneStart(),
          isTitle: para.isTitle,
        });
      }
      current = "";
      currentBreak = 0;
    };
    for (const sentence of splitNovelSentences(para.text)) {
      if (sentence.length > NOVEL_VOICE_CHUNK_MAX_CHARS) {
        const sentenceBreak = current ? 0 : currentBreak;
        flush("sentence");
        const parts = splitLongNovelSentence(sentence, {
          targetChars: NOVEL_VOICE_CHUNK_CHARS,
          minChars: 250,
          maxChars: NOVEL_VOICE_CHUNK_MAX_CHARS,
        });
        parts.forEach((part, i) => {
          pieces.push({
            text: part.text,
            breakBefore: i === 0 ? sentenceBreak : 0,
            endKind: i === parts.length - 1 ? "sentence" : part.endKind,
            sceneIndex: para.sceneIndex,
            sceneStart: takeSceneStart(),
            isTitle: para.isTitle,
          });
        });
        currentBreak = 0;
        continue;
      }
      if (
        current &&
        current.length + sentence.length > NOVEL_VOICE_CHUNK_CHARS &&
        !(current.length < 300 && current.length + sentence.length <= NOVEL_VOICE_CHUNK_MAX_CHARS)
      ) {
        flush("sentence");
      }
      current += sentence;
    }
    flush("paragraph");
  }

  // 小片を約500字まで束ねる。次の小片を入れると目安を超える場合は
  // そこで塊を閉じる（境目は段落・文の終わりになる）。ただし塊が
  // 短いまま終わらないよう、短い塊では上限まで次の小片を取り込む。
  // シーンの境目では字数によらず必ず塊を分ける（章タイトルだけが
  // 入っている塊へは最初のシーンを取り込む）。
  const joiner = ["", "\n", "\n\n", "\n\n\n"];
  const breakPause = [0, NOVEL_PAUSE_PARAGRAPH_MS, NOVEL_PAUSE_BLANK_MS, NOVEL_PAUSE_SCENE_MS];
  const chunks: NovelVoiceChunk[] = [];
  let current: Piece[] = [];
  let currentChars = 0;
  const closeChunk = (next: Piece | undefined) => {
    if (!current.length) return;
    const text = current
      .map((piece, i) => (i === 0 ? piece.text : joiner[piece.breakBefore]! + piece.text))
      .join("");
    const last = current[current.length - 1]!;
    const gapAfterMs = !next
      ? NOVEL_PAUSE_PARAGRAPH_MS
      : next.breakBefore > 0
        ? breakPause[next.breakBefore]!
        : last.endKind === "sentence" || last.endKind === "paragraph"
          ? NOVEL_PAUSE_SENTENCE_MS
          : NOVEL_PAUSE_CLAUSE_MS;
    const firstBody = current.find((piece) => !piece.isTitle);
    chunks.push({
      text,
      gapAfterMs,
      sceneIndex: firstBody?.sceneIndex ?? 0,
      // 章タイトルだけの塊も章の分かれ目として扱い、「次へ」で
      // 最初のシーンの塊へ移れるようにする。
      sceneStart:
        current[0]!.sceneStart ||
        (current[0]!.isTitle && (current.length === 1 || current[1]!.sceneStart)),
    });
    current = [];
    currentChars = 0;
  };
  pieces.forEach((piece, pieceIndex) => {
    // シーンの境目で必ず分ける。
    // 章タイトルだけの塊へは最初のシーンを取り込む。
    if (piece.sceneStart && current.some((p) => !p.isTitle)) {
      closeChunk(piece);
    }
    const added = piece.text.length + (current.length ? piece.breakBefore : 0);
    if (
      current.length &&
      currentChars + added > NOVEL_VOICE_CHUNK_CHARS &&
      !(currentChars < 280 && currentChars + added <= 800) &&
      // 段落の終わり・最後の小片は、少し超えても取り込んで
      // 短い塊が残らないようにする。
      !(
        currentChars + added <= 600 &&
        (piece.endKind === "paragraph" || pieceIndex === pieces.length - 1)
      )
    ) {
      closeChunk(piece);
    }
    current.push(piece);
    currentChars += piece.text.length + (current.length > 1 ? piece.breakBefore : 0);
  });
  closeChunk(undefined);
  return chunks;
}

export interface NovelVoiceChapter {
  /** 章番号。章が無い作品は全体で0。 */
  chapterNo: number;
  /** 読み上げの冒頭に入れる章タイトル（第N章「…」の形）。 */
  title: string;
  /** 目次・ヘッダー表示用の章タイトル。 */
  label: string;
  chunks: NovelVoiceChunk[];
  totalChars: number;
  /** 本文のある生成済みシーンの数（フッターのシーン番号表示用）。 */
  sceneCount: number;
}

/**
 * 作品の章ごとの読み上げ塊を現在の本文から組み立てる。
 * 生成済み（done）シーンだけを対象にし、本文が無い章は塊0件。
 * 作品が無ければ null。
 */
export async function loadNovelVoiceChapters(
  db: Db,
  novelId: number,
): Promise<NovelVoiceChapter[] | null> {
  const novelRows = await db.select().from(schema.novels).where(eq(schema.novels.id, novelId));
  const novel = novelRows[0];
  if (!novel) return null;
  const chapterRows = await db
    .select()
    .from(schema.novelChapters)
    .where(eq(schema.novelChapters.novelId, novelId))
    .orderBy(asc(schema.novelChapters.chapterNo));
  const sceneRows = await db
    .select()
    .from(schema.novelScenes)
    .where(eq(schema.novelScenes.novelId, novelId))
    .orderBy(asc(schema.novelScenes.sceneNo));
  const doneScenes = sceneRows.filter((s) => s.status === "done" && s.body.trim());
  if (!chapterRows.length) {
    const title = novel.title.trim();
    const chunks = doneScenes.length
      ? splitNovelVoiceChunks(title, doneScenes.map((s) => s.body))
      : [];
    return [
      {
        chapterNo: 0,
        title,
        label: title || "全体",
        chunks,
        totalChars: chunks.reduce((sum, c) => sum + c.text.length, 0),
        sceneCount: doneScenes.length,
      },
    ];
  }
  return chapterRows.map((ch) => {
    const scenes = doneScenes.filter((s) => s.chapterId === ch.id);
    const stripped = ch.title
      .replace(/^第[0-9０-９]+章[\s　]*[：:]?[\s　]*/, "")
      .trim();
    const label = `第${ch.chapterNo}章「${stripped || ch.title}」`;
    const chunks = scenes.length
      ? splitNovelVoiceChunks(label, scenes.map((s) => s.body))
      : [];
    return {
      chapterNo: ch.chapterNo,
      title: label,
      label,
      chunks,
      totalChars: chunks.reduce((sum, c) => sum + c.text.length, 0),
      sceneCount: scenes.length,
    };
  });
}

export type NovelVoiceChunkStatus = "none" | "queued" | "running" | "ready" | "stale" | "failed";

export interface NovelVoiceChunkState {
  index: number;
  status: NovelVoiceChunkStatus;
  /**
   * 生成仕事の状態。既存音声がある塊（ready/stale）の再生成中も
   * status は既存音声側を保つため、生成待ち・生成中はこちらで示す
   * （生成ウィンドウのセルの表示用）。
   */
  job_status: "none" | "queued" | "running";
  audio_url: string | null;
  duration_ms: number;
  chars: number;
  /**
   * 塊の本文の先頭行（章タイトルを除く）。生成ウィンドウのセルに
   * 見出しとして1行だけ表示し、残りは画面側で省略する。
   */
  heading: string;
  /** 塊の本文の行数（章タイトルと空行を除く）。 */
  lines: number;
  /**
   * 塊の本文の先頭の抜粋（章タイトルを除く）。再生中の場所へ
   * 本文表示を追随させるため、画面側が本文中から探す目印に使う。
   */
  start_snippet: string;
  /** 次の塊へ移る時に空ける間（ms）。境目の強さで決まる。 */
  gap_after_ms: number;
  /** 章の中で何番目のシーンか（0始まり）。 */
  scene_index: number;
  /** シーンの分かれ目の塊（そのシーンの最初の塊）か。 */
  scene_start: boolean;
  error_kind: string;
}

export interface NovelVoiceChapterState {
  chapter_no: number | null;
  label: string;
  total_chunks: number;
  ready_count: number;
  queued_count: number;
  failed_count: number;
  total_chars: number;
  /** 本文のある生成済みシーンの数。 */
  total_scenes: number;
  chunks: NovelVoiceChunkState[];
}

/**
 * 小説読み上げの状態（章ごとの塊の生成状態と再生URL）。
 * 音声設定が未設定・全体OFFでも章の形は返す（画面側でボタンの
 * 出し分けをする）。
 */
export async function novelVoiceState(
  ctx: Ctx,
  db: Db,
  novelId: number,
): Promise<{
  profile: NovelVoiceProfile | null;
  chapters: NovelVoiceChapterState[];
} | null> {
  const novelRows = await db.select().from(schema.novels).where(eq(schema.novels.id, novelId));
  const novel = novelRows[0];
  if (!novel) return null;
  const profile = parseNovelVoiceProfile(novel.voiceProfileJson);
  const chapters = (await loadNovelVoiceChapters(db, novelId)) ?? [];
  const assets = await db
    .select()
    .from(schema.voiceAssets)
    .where(and(eq(schema.voiceAssets.targetType, "novel"), eq(schema.voiceAssets.targetId, novelId)));
  const assetByMessage = new Map(assets.map((a) => [a.messageId, a]));
  const jobs = await db
    .select()
    .from(schema.voiceJobs)
    .where(and(eq(schema.voiceJobs.targetType, "novel"), eq(schema.voiceJobs.targetId, novelId)))
    .orderBy(desc(schema.voiceJobs.id))
    .limit(2000);
  const jobByMessage = new Map<number, (typeof jobs)[number]>();
  for (const job of jobs) {
    if (!jobByMessage.has(job.messageId)) jobByMessage.set(job.messageId, job);
  }
  const out: NovelVoiceChapterState[] = [];
  for (const chapter of chapters) {
    const chunks: NovelVoiceChunkState[] = [];
    let queuedCount = 0;
    for (let index = 0; index < chapter.chunks.length; index++) {
      const chunk = chapter.chunks[index]!;
      const text = chunk.text;
      const messageId = novelChunkMessageId(novelId, chapter.chapterNo, index);
      const asset = assetByMessage.get(messageId);
      const job = jobByMessage.get(messageId);
      let status: NovelVoiceChunkStatus = "none";
      let audioUrl: string | null = null;
      let durationMs = 0;
      let errorKind = "";
      // 生成待ちの数は仕事で数え、塊の状態は既存音声を優先する。
      // 旧形式（stale）の塊を再生成しても、状態を queued に
      // 置き換えない（生成済みの数が減り、再生対象からも一時的に
      // 外れてしまうため）。既存音声は新しい音声が出来るまで
      // 再生できるままにする。
      if (job && (job.status === "pending" || job.status === "running")) {
        queuedCount++;
      }
      const jobStatus: NovelVoiceChunkState["job_status"] =
        job && job.status === "pending"
          ? "queued"
          : job && job.status === "running"
            ? "running"
            : "none";
      if (asset) {
        durationMs = asset.durationMs;
        audioUrl = await ctx.blobs.getUrl(asset.blobKey).catch(() => null);
        status =
          asset.bodyHash !== (await bodyHashOf(text)) ||
          asset.preprocessVersion < NOVEL_VOICE_PREPROCESS_VERSION
            ? "stale"
            : "ready";
      } else if (job && (job.status === "pending" || job.status === "running")) {
        status = job.status === "pending" ? "queued" : "running";
      } else if (job && job.status === "failed") {
        status = "failed";
        errorKind = job.errorKind;
      }
      // 先頭の塊は章タイトルから始まるため、タイトルの段落を除いた
      // 本文の先頭を目印にする（本文表示に章タイトルの文は無い）。
      const snippetSource =
        index === 0 && text.includes("\n\n\n")
          ? text.slice(text.indexOf("\n\n\n") + 3)
          : text;
      const bodyLines = snippetSource
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      chunks.push({
        index,
        status,
        job_status: jobStatus,
        audio_url: audioUrl,
        duration_ms: durationMs,
        chars: text.length,
        heading: (bodyLines[0] ?? "").slice(0, 120),
        lines: bodyLines.length,
        start_snippet: snippetSource.split("\n")[0]?.slice(0, 40) ?? "",
        gap_after_ms: chunk.gapAfterMs,
        scene_index: chunk.sceneIndex,
        scene_start: chunk.sceneStart,
        error_kind: errorKind,
      });
    }
    out.push({
      chapter_no: chapter.chapterNo === 0 ? null : chapter.chapterNo,
      label: chapter.label,
      total_chunks: chunks.length,
      ready_count: chunks.filter((c) => c.status === "ready" || c.status === "stale").length,
      queued_count: queuedCount,
      failed_count: chunks.filter((c) => c.status === "failed").length,
      total_chars: chapter.totalChars,
      total_scenes: chapter.sceneCount,
      chunks,
    });
  }
  return { profile, chapters: out };
}

/**
 * 小説の章（chapterNo 指定時）または全章の読み上げ仕事を作る。
 * 生成済み（本文が同じ）・生成待ちの塊は飛ばし、force の時だけ
 * 生成済みも作り直す。chunkIndex 指定時はその塊だけを対象にし、
 * 生成済みでも作り直す（生成ウィンドウの各セルの再生成）。全体OFF・ツール無し・声未設定は例外で拒否。
 */
export async function createNovelVoiceJobs(
  ctx: Ctx,
  db: Db,
  args: {
    novelId: number;
    chapterNo?: number | null;
    chunkIndex?: number;
    force?: boolean;
  },
): Promise<{ created: number; skipped: number }> {
  const settings = await readVoiceSettings(db);
  if (!settings.enabled) throw new Error("音声読み上げがオフです");
  const availability = await checkVoiceAvailability(ctx, db);
  if (!availability.toolAvailable) throw new Error(VOICE_TOOL_REQUIRED_MESSAGE);
  const novelRows = await db.select().from(schema.novels).where(eq(schema.novels.id, args.novelId));
  const novel = novelRows[0];
  if (!novel) throw new Error("小説が見つかりません");
  const profile = parseNovelVoiceProfile(novel.voiceProfileJson);
  if (!profile?.voice.id) throw new Error("小説の音声設定が未設定です");
  const voice = availability.voices.find((v) => v.id === profile.voice.id);
  if (!voice?.available) throw new Error("選んだ声のファイルがありません");
  const chapters = (await loadNovelVoiceChapters(db, args.novelId)) ?? [];
  const targets =
    args.chapterNo === undefined
      ? chapters
      : chapters.filter((c) => c.chapterNo === (args.chapterNo ?? 0));
  const emotion = profile.emotion === "inherit" ? settings.emotion : profile.emotion;
  let created = 0;
  let skipped = 0;
  for (const chapter of targets) {
    for (let index = 0; index < chapter.chunks.length; index++) {
      if (args.chunkIndex !== undefined && index !== args.chunkIndex) continue;
      const text = chapter.chunks[index]!.text;
      const messageId = novelChunkMessageId(args.novelId, chapter.chapterNo, index);
      // 小説本文の括弧内（心内語・補足など）も本文として読む。
      // 合成単位は文で、間は区切りの強さで変える。
      const prepared = prepareSpeech(text, {
        readActionDesc: true,
        reading: profile.reading,
        emotion,
        isLoud: false,
        style: profile.style,
        segmentMode: "novel",
      });
      if (!prepared.sentences.length) {
        skipped++;
        continue;
      }
      const payload: VoiceJobPayload = {
        sentences: prepared.sentences,
        // 区間ごとの間を読めないアダプタ向けの既定（文の間）。
        pause_ms: NOVEL_PAUSE_SENTENCE_MS,
        pauses_ms: prepared.pausesMs,
        instructions: prepared.instructions,
        instructions_list: prepared.instructionsList,
        style_label: prepared.styleLabel,
        emotion_level: emotion,
        voice_id: voice.id,
        voice_file: voice.fileName,
        speed: profile.speed,
        seed:
          profile.seed ??
          (hashCode(`novel:${args.novelId}:${voice.id}`) % 100000),
        bitrate_kbps: settings.bitrateKbps,
        preprocess_version: NOVEL_VOICE_PREPROCESS_VERSION,
      };
      const cacheHash = await cacheHashOf(payload);
      const bodyHash = await bodyHashOf(text);
      // 塊指定（セルの再生成）は生成済みでも作り直す。
      if (!args.force && args.chunkIndex === undefined) {
        const asset = await db
          .select()
          .from(schema.voiceAssets)
          .where(
            and(
              eq(schema.voiceAssets.targetType, "novel"),
              eq(schema.voiceAssets.messageId, messageId),
            ),
          );
        if (
          asset[0] &&
          asset[0].bodyHash === bodyHash &&
          asset[0].preprocessVersion >= NOVEL_VOICE_PREPROCESS_VERSION
        ) {
          skipped++;
          continue;
        }
      }
      const active = await db
        .select({ id: schema.voiceJobs.id })
        .from(schema.voiceJobs)
        .where(
          and(
            eq(schema.voiceJobs.targetType, "novel"),
            eq(schema.voiceJobs.messageId, messageId),
            inArray(schema.voiceJobs.status, ["pending", "running"]),
          ),
        )
        .limit(1);
      if (active.length) {
        skipped++;
        continue;
      }
      await db.insert(schema.voiceJobs).values({
        targetType: "novel",
        targetId: args.novelId,
        messageId,
        requestId: null,
        priority: "manual",
        status: "pending",
        bodyHash,
        voiceId: voice.id,
        speakerLabel: chapter.label,
        payloadJson: JSON.stringify({ ...payload, cache_hash: cacheHash }),
      });
      created++;
    }
  }
  return { created, skipped };
}

/** 小説の音声設定を未設定に戻した時に生成待ちを取り消す。 */
export async function cancelPendingNovelVoiceJobs(db: Db, novelId: number): Promise<void> {
  await db
    .update(schema.voiceJobs)
    .set({
      ...VOICE_JOB_TERMINAL_SCRUB,
      status: "cancelled",
      errorKind: "voice_unset",
      errorDetail: "小説の音声設定が未設定のため取り消しました",
      finishedAt: new Date(),
    })
    .where(
      and(
        eq(schema.voiceJobs.status, "pending"),
        eq(schema.voiceJobs.targetType, "novel"),
        eq(schema.voiceJobs.targetId, novelId),
      ),
    );
}
