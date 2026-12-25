// 音声読み上げのアクション。
// 音声読み上げの設計に基づく。コア処理は voice.ts。
// 仲介向けは getVoiceWorkItems / completeVoiceJob / failVoiceJob で、
// 音声データは completeVoiceJob へファイルとして渡す直接転送
// （表紙画像の $file 経路と同じ。base64 を仲介の文脈に通さない）。

import { defineAction, z } from "@hatch/space-sdk";
import type { Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, desc, eq, gte, inArray } from "drizzle-orm";
import * as schema from "./schema";
import { deviceKeyArg, okResponse } from "./action-shared";
import { addAppLog } from "./app-log";
import { elapsedContext, formatFailureLog, redactFailureDetail } from "./failure-detail";
import { deviceMetaKey, getCharacterOrThrow, getDb, getDeviceMeta, getGroupOrThrow, parseJsonRecord, setMeta, invalidateScopedQueries } from "./core";
import type { CharacterRow, Db, GroupRow } from "./core";
import { DEFAULT_DECLARED_VOICES } from "./env-defaults";
import { sha256Hex } from "./images-fetch";
import { charImageUrl } from "./state-builders";
import { sniffAudioKind } from "./audio-format";
import { dedupeBucketKey, kickMediator } from "./mediator";
import {
BUILTIN_SE_ID,
BUILTIN_SE_NAME,
SE_INTERVAL_DEFAULT_MS,
SE_INTERVAL_MAX_MS,
SE_INTERVAL_MIN_MS,
SE_PLAY_DEFAULT,
SE_THIN_DEFAULT,
SE_THIN_MAX,
SE_THIN_MIN,
VOICE_META_KEYS,
VOICE_PAUSE_MAX_MS,
VOICE_PAUSE_MIN_MS,
VOICE_PREPROCESS_VERSION,
VOICE_SPEED_DEFAULT,
bodyHashOf,
cancelPendingNovelVoiceJobs,
continuousGapAfterMs,
createNovelVoiceJobs,
emptyNovelVoiceProfile,
isUserTypedMessage,
novelVoiceState, cancelPendingVoiceJobsForCharacter,
checkVoiceAvailability,
claimVoiceJobs,
createVoiceJobs,
deleteVoiceSpeedSamples,
ensureBuiltinSoundEffect,
emptyVoiceProfile,
latestVoiceJobsForTarget,
parseVoiceProfile,
prepareVoiceSamples,
prepareVoiceSpeedSamples,
readVoiceSettings,
resolveSpeaker,
resolveVoiceMode,
sePlayCount,
soundEffectsOut,
unregisteredVoiceFiles,
voicePauses,
voiceProfileState,
voiceSampleUrls,
voiceSpeedSampleUrls,
VOICE_JOB_TERMINAL_SCRUB,
hasPendingVoiceJobs,
sweepVoiceJobs,
voiceJobSourceIsCurrent,
notifyVoiceJobFailed
} from "./voice";
import type { VoiceAvailability, VoiceJobPayload, VoiceProfile } from "./voice";

const voiceOut = z.object({
  id: z.string(),
  display_name: z.string(),
  // 声ファイル（.voice.gguf。声フォルダからの相対名）。
  file_name: z.string(),
  caption: z.string(),
  seed: z.number().nullable(),
  // 声ごとの読点・句点の間（ms）。
  comma_pause_ms: z.number(),
  period_pause_ms: z.number(),
  // 声ファイルが実在するか。無い声は一覧・選択欄で
  // 「声ファイルがありません」と表示し、生成しない。
  available: z.boolean(),
  // 固定サンプル「ボイスのサンプルです」の再生URL。用意前は null
  // （prepareVoiceSamples で用意する）。
  sample_url: z.string().nullable(),
});

// 声の一覧を応答形へ。サンプルURLは用意済みの分だけ付く。
async function voicesOut(
  ctx: Ctx,
  db: Db,
  voices: VoiceAvailability["voices"],
) {
  const sampleUrls = await voiceSampleUrls(ctx, db);
  return voices.map((v) => ({
    id: v.id,
    display_name: v.displayName,
    file_name: v.fileName,
    caption: v.caption,
    seed: v.seed,
    comma_pause_ms: voicePauses(v).commaPauseMs,
    period_pause_ms: voicePauses(v).periodPauseMs,
    available: v.available,
    sample_url: sampleUrls.get(v.id) ?? null,
  }));
}

const voiceRoleOut = z.object({
  id: z.string(),
  purpose: z.enum(["mob", "narrator", "self"]),
  voice_id: z.string(),
  voice_name: z.string(),
  // 選んだ声の説明文（特徴の正本）。枠側に特徴の選択肢は無い。
  voice_caption: z.string(),
  available: z.boolean(),
  // 枠ごとの話し方・速さ・感情付け（キャラの音声設定と同じ指定で、編集は別画面）。
  // speed の既定は1.30、emotion の inherit は全体設定に従う。
  style: z.string(),
  speed: z.number(),
  emotion: z.enum(["inherit", "off", "weak", "standard"]),
});

// 役割の一覧を応答形へ。選んだ声の名前・説明・状態を添える。
function voiceRolesOut(availability: VoiceAvailability) {
  return availability.roles.map((r) => {
    const voice = availability.voices.find((v) => v.id === r.voiceId);
    return {
      id: r.id,
      purpose: r.purpose,
      voice_id: r.voiceId,
      voice_name: voice?.displayName ?? "",
      voice_caption: voice?.caption ?? "",
      available: voice?.available ?? false,
      style: r.style,
      speed: r.speedX100 / 100,
      emotion: r.emotion,
    };
  });
}

// SE（効果音）の登録簿の応答形。全体設定の
// 音声で読み上げとは別枠で追加し、キャラ音声設定のSE再生モードで選ぶ。
const soundEffectOut = z.object({
  id: z.string(),
  display_name: z.string(),
  mime: z.string(),
  byte_size: z.number(),
  // 音声の重複再生（SEごとの設定）。true ならSEの間隔ごとに重ねて
  // 鳴らし、false なら次のSEが始まる時に前のSEを停止する。
  overlap: z.boolean(),
  // 内蔵SE「デフォルト(電子音)」は true。どの環境でも常時在り、
  // 削除も名前の編集もできない（重複再生は変更できる）。
  builtin: z.boolean(),
  url: z.string().nullable(),
});

const readingEntry = z.object({
  from: z.string().trim().min(1).max(50),
  to: z.string().trim().min(1).max(50),
});

export const voiceActions = {
  getVoiceSettings: defineAction({
    description:
      "音声読み上げの全体設定を返します。enabled は全体ON/OFF（既定OFF。OFFの間は再生ボタン・音声設定項目を出さない）、self_voice_enabled は自分の声（自分で打ったテキストも読み上げる。なりきり発言は対象外で、なりきったキャラの音声設定で読み上げます）の全体ON/OFF（既定OFF。画面ではモブ・ナレーターの一つ上に置き、ONの時だけ各チャットの音声設定で全体に従うか個別の声へ変更するかを選べます）、モブ・ナレーションの全体ON/OFFは無く、モブ・ナレーターの声（voice_roles）が未設定なら読まず、設定されていれば読みます（グループで「読まない」を明示した場合を除く）、default_voice_mode は「デフォルトの音声設定」（off=オフ／manual=手動／auto=自動。チャット毎の音声設定が「全体に従う」の時にこの値になり、auto の時は返信が生成されたタイミングでその返信の音声を自動生成し、既にある返信は自動生成されません。旧「デフォルトで音声を自動生成する」のONは自動、OFFは手動として引き継がれます）、音声が設定されていないキャラは手動・自動とも読み上げを生成しません。emotion_level は感情付け（off/weak/standard、既定weak）、retention_days は保持期間（既定14日）、quota_mb は総量上限（既定500MB）です。tool_available は音声生成ツール（irodori-cpu＋同梱アダプタ、または CHARA_CHAT_TTS_CMD のアダプタ）がこの環境で使えるかで、false の時は項目をグレーアウトし「音声生成ツールが必要です」と表示します。voices は登録済み声の一覧で、声自体に種類や性別感の設定はありません。各声の comma_pause_ms / period_pause_ms はチャット読み上げで読点（、など）／句点（。！？…など）の後に空ける間（ミリ秒、0〜2000、既定どちらも500）で、声ごとに設定し、キャラ毎には設定できません（画面では声の編集欄の「読点の間」「句点の間」スライダー。生成時は使用する声の値を使い、次回生成分から効きます。生成済み音声は作り直されません。小説側の間には効きません。updateVoice で変更できます）。id が声の識別子（表示名や設定内容を updateVoice で変えても id は変わらないため、声を指す時は表示名ではなく id で識別してください）、available は実体ファイルが声ファイルの置き場所（voice_dir）に在るか、sample_url は固定サンプル「ボイスのサンプルです」の再生URL（用意前は null。prepareVoiceSamples で用意）です。voice_roles は別枠の役割設定で、purpose=mob（モブ）/ narrator（ナレーター、1つだけ）/ self（自分の声、1つだけ。self_voice_enabled がONの時に自分で打ったテキストをこの声で読みます。なりきり発言はこの枠ではなく、なりきったキャラの音声設定で読みます）ごとに使う声 voice_id と、話し方 style・速さ speed（既定1.30）・感情付け emotion（inherit=全体設定に従う）を指定できます（画面では「細かい設定」の枠内に置き、枠ごとの編集画面で指定します）。特徴の選択肢は無く、声の説明文（caption）が特徴の正本です。モブは複数用意でき、話者に合う声の説明を持つ枠が自動で使い分けられます。役割へ声を選ぶ時やキャラへ声を割り当てる時は、声の説明文を読んで判断してください（saveVoiceRole / deleteVoiceRole で編集）。voice_dir は声ファイル（.voice.gguf）の置き場所の正式なパスで、環境変数 CHARA_CHAT_VOICE_DIR、無ければ既存の声フォルダ（在る場合）、無ければ ~/.local/share/chara-chat/voices です。unregistered_files は voice_dir に在るのに未登録の声ファイル（.voice.gguf）の一覧で、その環境で既に読み上げに使っている声などは registerVoice で任意の表示名を付けて登録するとキャラ音声設定で選べるようになります（声は環境ごとの登録で、コードには埋め込まれていません。他の環境でも、音声生成ツール（irodori-cpu＋同梱アダプタ、または CHARA_CHAT_TTS_CMD のアダプタ）を用意し、.voice.gguf を voice_dir に置いて登録すれば同じように使えます）。auto_target_count は自動生成の対象になるチャット数（生成量の見込み表示用）。autoplay はデバイス別の新しい返信の自動再生で、ONの端末では音声を自動生成するチャットの新着を、対象の音声が全部生成し終わるまでチャット内でも一覧プレビューでも表示せず、一覧ではまだ返信が出来ていないものとして新着バッジを出さず新着順でも前に移動させず（自動再生を切ればバッジと並び順は通常通りに戻ります）、古い順に自動再生しながら表示します（SE再生モード・自分のテキスト・なりきり発言も対象。声が無い発言と生成失敗時は、同じバッチの生成が終わってから高速文字送りで表示し、生成完了時点で他の音声を再生中なら自動再生せず高速文字送りで表示し、生成を待つ間に他の音声を再生して止めた場合は生成完了時に通常通り自動再生します）。autoplay_skip_confirm はデバイス別の「再生確認画面を出さない」で、既定OFF（自動再生が始まる前に「音声を再生しますか？」とはい／いいえで確認し、いいえなら自動再生せずにそのまま表示します。確認画面の「今後は確認画面を出さずに再生する」をチェックして答えるとONになります。画面では自動再生の項目の下に置き、自動再生がOFFの間はグレーアウトして変更できません）。playback_rate は再生速度です。novel_playback_unit は小説読み上げの「小説の再生表示」の単位で、scene（シーン分け、既定）はフッターの番号表示と「次へ」移動がシーン単位、chunk（塊分け）は従来通り塊単位です（生成の塊自体はどちらでもシーンの境目で分かれます）。sound_effects はSE（効果音）の一覧で、全体設定の音声ページの「音声設定」の枠内にあるSEの一覧から追加します（addSoundEffect / updateSoundEffect / deleteSoundEffect）。各SEの overlap は音声の重複再生で、true（重複あり）ならSEの間隔ごとに複数のSEを重ねて鳴らし、false（重複なし、既定）なら次のSEが始まる時に前のSEを停止して次のSEを再生します。内蔵SE「デフォルト(電子音)」（builtin=true、id は builtin_default_electronic）はどの環境でも常時先頭に在り、削除も名前の編集もできません（重複再生は変更できます）。キャラの音声設定でSE再生モード（saveCharacterVoice の mode=se）を選ぶと、読み上げの代わりに指定したSEを再生します。SE再生は音声生成ツールが無い環境でも使えます。",
    request: z.object({ device_key: deviceKeyArg }),
    response: z.object({
      enabled: z.boolean(),
      // 自分の声: 自分で打ったテキストも読み上げるかの
      // 全体ON/OFF。声は voice_roles の purpose=self 枠で指定する。
      self_voice_enabled: z.boolean(),
      default_voice_mode: z.enum(["off", "manual", "auto"]),
      emotion_level: z.enum(["off", "weak", "standard"]),
      retention_days: z.number(),
      quota_mb: z.number(),
      tool_available: z.boolean(),
      // 声ファイル（.voice.gguf）の置き場所の正式なパス。
      voice_dir: z.string(),
      voices: z.array(voiceOut),
      voice_roles: z.array(voiceRoleOut),
      sound_effects: z.array(soundEffectOut),
      unregistered_files: z.array(z.string()),
      auto_target_count: z.number(),
      autoplay: z.boolean(),
      // 再生確認画面を出さない（デバイス別、既定OFF）。ONなら自動再生の
      // 前に「音声を再生しますか？」を確認しない。
      autoplay_skip_confirm: z.boolean(),
      playback_rate: z.number(),
      novel_playback_unit: z.enum(["scene", "chunk"]),
    }),
    privileged: [privileged.checkVoiceAvailability],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const settings = await readVoiceSettings(db);
      const availability = await checkVoiceAvailability(ctx, db);
      const chars = await db.select({ voiceMode: schema.characters.voiceMode }).from(schema.characters);
      const groups = await db
        .select({ voiceMode: schema.groups.voiceMode })
        .from(schema.groups)
        .where(eq(schema.groups.status, "active"));
      const autoTargetCount = [...chars, ...groups].filter(
        (r) => resolveVoiceMode(settings, r.voiceMode) === "auto",
      ).length;
      const rateRaw = Number(await getDeviceMeta(db, "voice_playback_rate", args.device_key));
      return {
        enabled: settings.enabled,
        self_voice_enabled: settings.selfEnabled,
        default_voice_mode: settings.defaultMode,
        emotion_level: settings.emotion,
        retention_days: settings.retentionDays,
        quota_mb: settings.quotaMb,
        tool_available: availability.toolAvailable,
        voice_dir: availability.voiceDir,
        voices: await voicesOut(ctx, db, availability.voices),
        voice_roles: voiceRolesOut(availability),
        sound_effects: await soundEffectsOut(ctx, db),
        unregistered_files: unregisteredVoiceFiles(availability),
        auto_target_count: autoTargetCount,
        autoplay: (await getDeviceMeta(db, "voice_autoplay", args.device_key)) === "1",
        autoplay_skip_confirm:
          (await getDeviceMeta(db, "voice_autoplay_skip_confirm", args.device_key)) === "1",
        playback_rate: Number.isFinite(rateRaw) && rateRaw >= 0.5 && rateRaw <= 2 ? rateRaw : 1,
        novel_playback_unit: settings.novelPlaybackUnit,
      };
    },
  }),

  saveVoiceSettings: defineAction({
    description:
      "音声読み上げの全体設定を保存します（省略した項目は現在の値を維持）。enabled を ON にすると吹き出しの再生ボタンが出ます。self_voice_enabled は自分の声（自分で打ったテキストも読み上げる）のON/OFFで、声自体は saveVoiceRole の purpose=self 枠で指定します（OFFの間は自分の発言にボタンが出ず、各チャットの個別指定も選べません。なりきり発言はこのON/OFFによらず、なりきったキャラの音声設定で生成・再生します）。default_voice_mode は「デフォルトの音声設定」（off=オフ／manual=手動／auto=自動）で、チャット毎の音声設定が「全体に従う」の時にこの値になります。音声生成ツールが無い環境では読み上げの生成はできません（赤字で導入方法を表示）が、SE再生モードの再生はできます。autoplay（新しい返信の自動再生。ONの端末では音声を自動生成するチャットの新着を、対象の音声が全部生成し終わるまでチャット内でも一覧プレビューでも表示せず、一覧ではまだ返信が出来ていないものとして新着バッジを出さず新着順でも前に移動させず（自動再生を切ればバッジと並び順は通常通りに戻ります）、古い順に自動再生しながら表示します）/ autoplay_skip_confirm（再生確認画面を出さない。既定OFFで、OFFの間は自動再生が始まる前に「音声を再生しますか？」を確認します）/ playback_rate は device_key のデバイス用として保存されます。novel_playback_unit は小説読み上げの「小説の再生表示」の単位（scene=シーン分け、既定／chunk=塊分け）で、フッターの番号表示と「次へ」移動の単位が変わります。読点・句点の間は全体設定ではなく声ごとの設定です（updateVoice の comma_pause_ms / period_pause_ms）。",
    request: z.object({
      enabled: z.boolean().optional(),
      self_voice_enabled: z.boolean().optional(),
      default_voice_mode: z.enum(["off", "manual", "auto"]).optional(),
      emotion_level: z.enum(["off", "weak", "standard"]).optional(),
      retention_days: z.number().int().min(1).max(90).optional(),
      quota_mb: z.number().int().min(50).max(5000).optional(),
      autoplay: z.boolean().optional(),
      autoplay_skip_confirm: z.boolean().optional(),
      playback_rate: z.number().min(0.5).max(2).optional(),
      novel_playback_unit: z.enum(["scene", "chunk"]).optional(),
      device_key: deviceKeyArg,
    }),
    response: okResponse,
    privileged: [privileged.checkVoiceAvailability, privileged.resolveMediatorPaths],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      // 音声生成ツールが無い環境でも有効化できる（SE再生モード用）。読み上げの生成はツールが無い間は行われない。
      const setBool = async (key: string, v: boolean | undefined) => {
        if (v !== undefined) await setMeta(db, key, v ? "1" : "0");
      };
      await setBool(VOICE_META_KEYS.enabled, args.enabled);
      await setBool(VOICE_META_KEYS.selfEnabled, args.self_voice_enabled);
      if (args.default_voice_mode !== undefined) await setMeta(db, VOICE_META_KEYS.defaultMode, args.default_voice_mode);
      if (args.emotion_level !== undefined) await setMeta(db, VOICE_META_KEYS.emotion, args.emotion_level);
      if (args.retention_days !== undefined) await setMeta(db, VOICE_META_KEYS.retentionDays, String(args.retention_days));
      if (args.quota_mb !== undefined) await setMeta(db, VOICE_META_KEYS.quotaMb, String(args.quota_mb));
      if (args.autoplay !== undefined) {
        await setMeta(db, deviceMetaKey("voice_autoplay", args.device_key), args.autoplay ? "1" : "0");
      }
      if (args.autoplay_skip_confirm !== undefined) {
        await setMeta(
          db,
          deviceMetaKey("voice_autoplay_skip_confirm", args.device_key),
          args.autoplay_skip_confirm ? "1" : "0",
        );
      }
      if (args.playback_rate !== undefined) {
        await setMeta(db, deviceMetaKey("voice_playback_rate", args.device_key), String(args.playback_rate));
      }
      if (args.novel_playback_unit !== undefined) {
        await setMeta(db, VOICE_META_KEYS.novelPlaybackUnit, args.novel_playback_unit);
      }
      await sweepVoiceJobs(db);
      invalidateScopedQueries(ctx, [["voice-settings"], ["character-voice"], ["voice-state"], ["queue"]]);
      if (args.enabled === true && (await hasPendingVoiceJobs(ctx, db))) {
        await kickMediator(ctx, db, 0, { force: true, dedupeKey: dedupeBucketKey("chara-mediator-voice") });
      }
      return { ok: true };
    },
  }),

  prepareVoiceSamples: defineAction({
    description:
      "声ごとの固定サンプル音源「ボイスのサンプルです」を用意します。実体ファイルのある声のうちサンプルが無い分だけを合成して固定保存し、以降はキャラ音声設定で即時再生できます。voice_id を指定するとその声だけが対象です。既に用意済みの声は作り直しません（声ファイルが変わった場合だけ作り直します）。音声生成ツールが無い環境では何もせず prepared=0 を返します。",
    request: z.object({
      voice_id: z.string().trim().min(1).max(64).optional(),
    }),
    response: z.object({ prepared: z.number(), failed: z.number() }),
    privileged: [privileged.checkVoiceAvailability, privileged.synthesizeVoiceSample],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const result = await prepareVoiceSamples(ctx, db, args.voice_id);
      if (result.prepared) invalidateScopedQueries(ctx, [["voice-settings"], ["character-voice"], ["voice-state"], ["queue"]]);
      return result;
    },
  }),

  prepareVoiceSpeedSamples: defineAction({
    description:
      "選んだ声の速度別サンプルを全て用意します。キャラ音声設定の速さで選べる全速度（0.70〜1.40、0.05刻みの15段階）について、「速度nの読み上げです」をその速度で合成して固定保存し、以降は速さを変えた時にその速度のサンプルを即時再生できます。既に用意済みの速度は作り直さず、不足分だけを生成します（声ファイルや seed が変わった分は作り直します）。キャラ毎の style・seed は効かせません。音声生成ツールが無い環境や声ファイルが無い場合は拒否します。",
    request: z.object({
      voice_id: z.string().trim().min(1).max(64),
    }),
    response: z.object({
      prepared: z.number(),
      failed: z.number(),
      total: z.number(),
      available: z.number(),
    }),
    privileged: [privileged.checkVoiceAvailability, privileged.synthesizeVoiceSpeedSamples],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const result = await prepareVoiceSpeedSamples(ctx, db, args.voice_id);
      if (result.prepared) invalidateScopedQueries(ctx, [["voice-settings"], ["character-voice"], ["voice-state"], ["queue"]]);
      return result;
    },
  }),

  registerVoice: defineAction({
    description:
      "声を声の登録簿へ登録します。デフォルトの声項目は無く、各環境で用意した声をここから任意に登録します。声自体に種類や性別感の設定は無く、モブ・ナレーターでどの声を使うかは役割（saveVoiceRole）で選びます。file_name は声ファイルの置き場所（getVoiceSettings の voice_dir）からの相対名で、実体ファイル（.voice.gguf）は環境側のその場所に置きます。置き場所に在る未登録ファイルは getVoiceSettings の unregistered_files で確認でき、その環境で既に読み上げに使っている声もここから任意の表示名で登録できます（登録後はキャラ音声設定で選べ、サンプルも自動で用意されます）。caption は声の説明で、声の特徴の正本です。comma_pause_ms / period_pause_ms はその声の読点・句点の間（ミリ秒、0〜2000、既定どちらも500）で、声ごとに設定し、キャラ毎には設定できません。",
    request: z.object({
      id: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
      display_name: z.string().trim().min(1).max(50),
      file_name: z.string().trim().min(1).max(256),
      caption: z.string().trim().max(500).optional(),
      seed: z.number().int().min(0).max(999999999).nullable().optional(),
      comma_pause_ms: z.number().int().min(VOICE_PAUSE_MIN_MS).max(VOICE_PAUSE_MAX_MS).optional(),
      period_pause_ms: z.number().int().min(VOICE_PAUSE_MIN_MS).max(VOICE_PAUSE_MAX_MS).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const fileName = args.file_name;
      if (fileName.includes("..") || fileName.startsWith("/")) {
        throw new Error("声ファイル名は声ファイルの置き場所からの相対名で指定してください");
      }
      const existing = await db.select().from(schema.voices).where(eq(schema.voices.id, args.id));
      if (existing[0]) throw new Error("同じIDの声が既に登録されています");
      await db.insert(schema.voices).values({
        id: args.id,
        displayName: args.display_name,
        fileName,
        caption: args.caption ?? "",
        seed: args.seed ?? null,
        ...(args.comma_pause_ms !== undefined ? { commaPauseMs: args.comma_pause_ms } : {}),
        ...(args.period_pause_ms !== undefined ? { periodPauseMs: args.period_pause_ms } : {}),
      });
      invalidateScopedQueries(ctx, [["voice-settings"], ["character-voice"], ["voice-state"], ["queue"]]);
      return { ok: true };
    },
  }),

  setupDeclaredVoices: defineAction({
    description:
      "この環境で用意済みの声として宣言されている分（env-defaults.ts の DEFAULT_DECLARED_VOICES。音声生成ツール導入時に Muse が実在確認の上で宣言する）を、未登録の分だけ声の登録簿へ登録し、音声読み上げを有効化します。登録済みの声は上書きしません。宣言が無い環境では何も登録せず、registered=0 を返します（有効化も行いません）。キャラへの声の割当やモブ・ナレーター・自分のテキストの役割設定は行いません。",
    request: z.object({}),
    response: z.object({ registered: z.number(), enabled: z.boolean() }),
    async handler(ctx) {
      const db = getDb(ctx);
      if (DEFAULT_DECLARED_VOICES.length === 0) {
        return { registered: 0, enabled: false };
      }
      const existing = new Set(
        (await db.select({ id: schema.voices.id }).from(schema.voices)).map((r) => r.id),
      );
      const insertedVoices: typeof DEFAULT_DECLARED_VOICES = [];
      for (const voice of DEFAULT_DECLARED_VOICES) {
        if (existing.has(voice.id)) continue;
        if (voice.fileName.includes("..") || voice.fileName.startsWith("/")) continue;
        const ins = await db
          .insert(schema.voices)
          .values({
            id: voice.id,
            displayName: voice.displayName,
            fileName: voice.fileName,
            caption: voice.caption,
            commaPauseMs: voice.commaPauseMs,
            periodPauseMs: voice.periodPauseMs,
          })
          .onConflictDoNothing({ target: schema.voices.id })
          .returning({ id: schema.voices.id });
        if (ins.length > 0) insertedVoices.push(voice);
      }
      const registered = insertedVoices.length;
      await setMeta(db, VOICE_META_KEYS.enabled, "1");
      if (registered > 0) {
        await addAppLog(
          db,
          "settings",
          `宣言された声を登録: ${registered}件`,
          insertedVoices.map((v) => `${v.displayName}（id: ${v.id}）`).join("\n"),
        );
      }
      invalidateScopedQueries(ctx, [["voice-settings"], ["character-voice"], ["voice-state"], ["queue"]]);
      return { registered, enabled: true };
    },
  }),

  updateVoice: defineAction({
    description:
      "登録済みの声の表示名と設定内容（声ファイル名 file_name・声の説明 caption・seed・読点の間 comma_pause_ms・句点の間 period_pause_ms）を変更します。comma_pause_ms / period_pause_ms はチャット読み上げで読点（、など）／句点（。！？…など）の後に空ける間（ミリ秒、0〜2000、既定どちらも500。画面では声の編集欄のスライダー）で、声ごとに設定し、キャラ毎には設定できません。生成時は使用する声の値を使い（キャラ・モブ・ナレーター・自分のテキスト等、声を使う全経路）、次回生成分から効きます。生成済み音声は作り直されません。小説側の間には効きません。声自体に種類や性別感の設定は無く、使い分けは役割（saveVoiceRole）側で決めます。id は声の識別子として変更できず、表示名を変えてもキャラへの割当・モブ割当・生成済み音声との対応は id で保たれます（声を指す時は表示名ではなく id で識別してください）。省略した項目は現在の値を維持し、seed は null で未設定に戻ります。file_name または seed を変えると、その声の固定サンプルと速度別サンプルは破棄され、固定サンプルは次に設定を開いた時に、速度別サンプルは「全サンプル生成」で作り直されます。変更内容は全体ログにも記録されます。",
    request: z.object({
      id: z.string().trim().min(1).max(64),
      display_name: z.string().trim().min(1).max(50).optional(),
      file_name: z.string().trim().min(1).max(256).optional(),
      caption: z.string().trim().max(500).optional(),
      seed: z.number().int().min(0).max(999999999).nullable().optional(),
      comma_pause_ms: z.number().int().min(VOICE_PAUSE_MIN_MS).max(VOICE_PAUSE_MAX_MS).optional(),
      period_pause_ms: z.number().int().min(VOICE_PAUSE_MIN_MS).max(VOICE_PAUSE_MAX_MS).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      if (args.file_name && (args.file_name.includes("..") || args.file_name.startsWith("/"))) {
        throw new Error("声ファイル名は声ファイルの置き場所からの相対名で指定してください");
      }
      const rows = await db.select().from(schema.voices).where(eq(schema.voices.id, args.id));
      const prev = rows[0];
      if (!prev) throw new Error("声が見つかりません");
      const next = {
        displayName: args.display_name ?? prev.displayName,
        fileName: args.file_name ?? prev.fileName,
        caption: args.caption ?? prev.caption,
        seed: args.seed === undefined ? prev.seed : args.seed,
        commaPauseMs: args.comma_pause_ms ?? prev.commaPauseMs,
        periodPauseMs: args.period_pause_ms ?? prev.periodPauseMs,
      };
      const changes: string[] = [];
      const diff = (label: string, from: string, to: string) => {
        if (from !== to) changes.push(`${label}: ${from || "（空）"} → ${to || "（空）"}`);
      };
      diff("表示名", prev.displayName, next.displayName);
      diff("声ファイル", prev.fileName, next.fileName);
      diff("声の説明", prev.caption, next.caption);
      diff("seed", prev.seed == null ? "" : String(prev.seed), next.seed == null ? "" : String(next.seed));
      diff("読点の間", `${(prev.commaPauseMs / 1000).toFixed(2)}秒`, `${(next.commaPauseMs / 1000).toFixed(2)}秒`);
      diff("句点の間", `${(prev.periodPauseMs / 1000).toFixed(2)}秒`, `${(next.periodPauseMs / 1000).toFixed(2)}秒`);
      if (changes.length === 0) return { ok: true };
      await db.update(schema.voices).set(next).where(eq(schema.voices.id, args.id));
      // 声ファイルか seed が変わったらサンプルは古い声のものになるため
      // 破棄する（固定サンプルは設定を開いた時に、速度別サンプルは
      // 「全サンプル生成」で作り直される）。
      if (next.fileName !== prev.fileName || next.seed !== prev.seed) {
        const samples = await db
          .select()
          .from(schema.voiceSamples)
          .where(eq(schema.voiceSamples.voiceId, args.id));
        if (samples[0]) {
          await ctx.blobs.delete(samples[0].blobKey).catch(() => undefined);
          await db.delete(schema.voiceSamples).where(eq(schema.voiceSamples.voiceId, args.id));
        }
        await deleteVoiceSpeedSamples(ctx, db, args.id);
      }
      await addAppLog(
        db,
        "settings",
        `声の設定を変更: ${next.displayName}（id: ${args.id}）`,
        changes.join("\n"),
      );
      invalidateScopedQueries(ctx, [["voice-settings"], ["character-voice"], ["voice-state"], ["queue"]]);
      return { ok: true };
    },
  }),

  deleteVoice: defineAction({
    description: "登録済みの声を登録簿から削除します（実体ファイルは消しません）。その声を選んでいた役割（モブ・ナレーター・自分の声）は声未設定に戻り、チャット毎の自分の声の個別指定も未設定に戻ります。その声を割り当てていたキャラは、別の声を選ぶまで読み上げを生成できません。",
    request: z.object({ id: z.string().trim().min(1).max(64) }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.voices).where(eq(schema.voices.id, args.id));
      if (!rows[0]) throw new Error("声が見つかりません");
      const samples = await db
        .select()
        .from(schema.voiceSamples)
        .where(eq(schema.voiceSamples.voiceId, args.id));
      if (samples[0]) {
        await ctx.blobs.delete(samples[0].blobKey).catch(() => undefined);
        await db.delete(schema.voiceSamples).where(eq(schema.voiceSamples.voiceId, args.id));
      }
      await deleteVoiceSpeedSamples(ctx, db, args.id);
      await db
        .update(schema.voiceRoles)
        .set({ voiceId: "" })
        .where(eq(schema.voiceRoles.voiceId, args.id));
      // チャット毎の自分の声の個別指定も未設定へ戻す（全体の声へ
      // 黙って置き換えない）。
      await db
        .update(schema.characters)
        .set({ selfVoiceId: "" })
        .where(eq(schema.characters.selfVoiceId, args.id));
      await db
        .update(schema.groups)
        .set({ selfVoiceId: "" })
        .where(eq(schema.groups.selfVoiceId, args.id));
      await db.delete(schema.voices).where(eq(schema.voices.id, args.id));
      invalidateScopedQueries(ctx, [["voice-settings"], ["character-voice"], ["voice-state"], ["queue"]]);
      return { ok: true };
    },
  }),

  saveVoiceRole: defineAction({
    description:
      "声の役割（モブ／ナレーター／自分の声）の枠を追加・変更します。枠では使う声 voice_id と、キャラの音声設定と同じ話し方 style・速さ speed（既定1.30）・感情付け emotion（inherit=全体設定に従う／off／weak／standard）を指定できます。style・speed・emotion を省略すると現在の値を維持します（新規枠は style 空・speed 1.30・emotion inherit）。画面では枠ごとの編集画面で指定します。声自体には種類や性別感の設定が無く、特徴の選択肢も別にありません。声の説明文（caption）が特徴の正本なので、枠へ声を選ぶ時は説明文を読んで判断してください。purpose=mob はモブ用（過去の未照合ゲスト発言も含む）、narrator はナレーション用（1つだけ。2つ目は拒否します）、self は自分の声用（1つだけ。全体設定で自分の声がONの時に自分で打ったテキストを読みます。なりきり発言はこの枠ではなく、なりきったキャラの音声設定で読みます。ON/OFFは saveVoiceSettings の self_voice_enabled、チャット毎の個別指定は setChatVoiceSettings）です。画面では自分の声はモブ・ナレーターの一つ上に置きます。モブは複数用意でき、話者に合う声の説明を持つ枠が自動で使い分けられます。音声が設定されていないキャラ用の役割は無く、そのキャラの読み上げは生成されません。同じ場面に同じ声を重ねて選ぶことはできません。voice_id を空にすると声未設定の枠として残ります。id を省略すると新規追加し、応答の id が枠の識別子です。",
    request: z.object({
      id: z.string().trim().min(1).max(64).optional(),
      purpose: z.enum(["mob", "narrator", "self"]),
      voice_id: z.string().trim().max(64),
      style: z.string().trim().max(200).optional(),
      speed: z.number().min(0.25).max(4).optional(),
      emotion: z.enum(["inherit", "off", "weak", "standard"]).optional(),
    }),
    response: z.object({ ok: z.literal(true), id: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; id: string }> {
      const db = getDb(ctx);
      if (args.voice_id) {
        const rows = await db.select().from(schema.voices).where(eq(schema.voices.id, args.voice_id));
        if (!rows[0]) throw new Error("選んだ声が登録されていません");
      }
      const roles = await db.select().from(schema.voiceRoles);
      if (
        (args.purpose === "narrator" || args.purpose === "self") &&
        roles.some((r) => r.purpose === args.purpose && r.id !== args.id)
      ) {
        throw new Error(
          args.purpose === "narrator"
            ? "ナレーターの役割は1つだけ設定できます"
            : "自分の声の役割は1つだけ設定できます",
        );
      }
      if (
        args.voice_id &&
        roles.some(
          (r) => r.purpose === args.purpose && r.voiceId === args.voice_id && r.id !== args.id,
        )
      ) {
        throw new Error("同じ場面に同じ声は選べません");
      }
      const existing = args.id ? roles.find((r) => r.id === args.id) : undefined;
      // 省略した話し方・速さ・感情付けは現在の値を維持する
      // （一覧の声の切り替えで編集画面の設定を消さないため）。
      const values = {
        purpose: args.purpose,
        voiceId: args.voice_id,
        style: args.style ?? existing?.style ?? "",
        speedX100: Math.round((args.speed ?? (existing ? existing.speedX100 / 100 : VOICE_SPEED_DEFAULT)) * 100),
        emotion: args.emotion ?? existing?.emotion ?? ("inherit" as const),
      };
      let id = args.id ?? "";
      if (id) {
        if (!existing) throw new Error("役割が見つかりません");
        await db.update(schema.voiceRoles).set(values).where(eq(schema.voiceRoles.id, id));
      } else {
        id = `role_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        const sortOrder = roles.reduce((max, r) => Math.max(max, r.sortOrder), 0) + 1;
        await db.insert(schema.voiceRoles).values({ id, ...values, sortOrder });
      }
      await addAppLog(
        db,
        "settings",
        `声の役割を保存（id: ${id}）`,
        `場面: ${args.purpose}／声: ${args.voice_id || "（未設定）"}／速さ: ${(values.speedX100 / 100).toFixed(2)}／感情付け: ${values.emotion}`,
      );
      invalidateScopedQueries(ctx, [["voice-settings"], ["character-voice"], ["voice-state"], ["queue"]]);
      return { ok: true, id };
    },
  }),

  deleteVoiceRole: defineAction({
    description:
      "声の役割を削除します。その役割で割り当てられていたモブは、次回生成時に残りのモブ役割から特徴に合う声を選び直します。",
    request: z.object({ id: z.string().trim().min(1).max(64) }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.voiceRoles).where(eq(schema.voiceRoles.id, args.id));
      if (!rows[0]) throw new Error("役割が見つかりません");
      await db.delete(schema.mobVoiceAssignments).where(eq(schema.mobVoiceAssignments.roleId, args.id));
      await db.delete(schema.voiceRoles).where(eq(schema.voiceRoles.id, args.id));
      invalidateScopedQueries(ctx, [["voice-settings"], ["character-voice"], ["voice-state"], ["queue"]]);
      return { ok: true };
    },
  }),

  addSoundEffect: defineAction({
    description:
      "SE（効果音）を追加します。SEの追加は全体設定の音声で、読み上げとは別枠で行います。audio_base64 にはSEの音声ファイル（MP3/WAV/M4A/AAC/OGG、約5MBまで）を渡してください。画面から取り込む時は、トリミング（取り込む範囲の指定）とピッチ変更（±12半音、0.5刻み）を調整してから追加でき、調整した場合は調整結果のWAVがここへ渡されます（調整しなければ元のファイルのまま）。overlap はこのSEの音声の重複再生で、true（重複あり）ならSE再生モードで間隔ごとに複数のSEを重ねて鳴らし、false（重複なし、既定。省略時も重複なし）なら次のSEが始まる時に前のSEを停止して次のSEを再生します。追加したSEはキャラの音声設定でSE再生モード（saveCharacterVoice の mode=se）を選んだ時に指定でき、読み上げの代わりに再生されます。応答の id がSEの識別子です。",
    request: z.object({
      display_name: z.string().trim().min(1).max(50),
      audio_base64: z.string().min(1).max(7_000_000),
      mime: z.string().trim().min(1).max(100),
      overlap: z.boolean().optional(),
    }),
    response: z.object({ ok: z.literal(true), id: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; id: string }> {
      const db = getDb(ctx);
      const bytes = new Uint8Array(Buffer.from(args.audio_base64, "base64"));
      if (bytes.length === 0) throw new Error("SEの音声ファイルを読み取れませんでした");
      if (bytes.length > 5 * 1024 * 1024) throw new Error("SEのファイルが大きすぎます（約5MBまで）");
      // ADTS 形式の AAC を MP3 と誤判定しないよう、共通の形式判定を使う。
      const kind = sniffAudioKind(bytes);
      if (!kind) {
        throw new Error("SEはMP3・WAV・M4A・AAC・OGGの音声ファイルで追加してください");
      }
      const mime =
        kind === "mp3"
          ? "audio/mpeg"
          : kind === "wav"
            ? "audio/wav"
            : kind === "ogg"
              ? "audio/ogg"
              : kind === "aac"
                ? "audio/aac"
                : "audio/mp4";
      const id = `se_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const blobKey = `sound-effect/${id}.${kind}`;
      await ctx.blobs.put(blobKey, bytes, { contentType: mime });
      await db.insert(schema.soundEffects).values({
        id,
        displayName: args.display_name,
        blobKey,
        mime,
        byteSize: bytes.length,
        overlapPlayback: args.overlap === true ? 1 : 0,
      });
      await addAppLog(db, "settings", `SEを追加: ${args.display_name}（id: ${id}）`, "");
      invalidateScopedQueries(ctx, [["voice-settings"], ["character-voice"], ["voice-state"], ["queue"]]);
      return { ok: true, id };
    },
  }),

  updateSoundEffect: defineAction({
    description:
      "登録済みのSEの表示名と音声の重複再生を変更します（省略した項目は現在の値を維持）。overlap はSEごとの設定で、true（重複あり）ならSE再生モードで間隔ごとに複数のSEを重ねて鳴らし、false（重複なし）なら次のSEが始まる時に前のSEを停止して次のSEを再生します。id はSEの識別子として変更できず、表示名を変えてもキャラへの指定は id で保たれます（SEを指す時は表示名ではなく id で識別してください）。内蔵SE「デフォルト(電子音)」（builtin=true）は名前を変更できませんが、重複再生は変更できます。",
    request: z.object({
      id: z.string().trim().min(1).max(64),
      display_name: z.string().trim().min(1).max(50).optional(),
      overlap: z.boolean().optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      // 内蔵SEは名前を編集できない（重複再生だけは変更できる）。
      if (args.id === BUILTIN_SE_ID && args.display_name !== undefined) {
        throw new Error(`「${BUILTIN_SE_NAME}」の名前は変更できません`);
      }
      const rows = await db
        .select()
        .from(schema.soundEffects)
        .where(eq(schema.soundEffects.id, args.id));
      if (!rows[0]) throw new Error("SEが見つかりません");
      const patch: { displayName?: string; overlapPlayback?: number } = {};
      if (args.display_name !== undefined) patch.displayName = args.display_name;
      if (args.overlap !== undefined) patch.overlapPlayback = args.overlap ? 1 : 0;
      if (Object.keys(patch).length) {
        await db
          .update(schema.soundEffects)
          .set(patch)
          .where(eq(schema.soundEffects.id, args.id));
      }
      invalidateScopedQueries(ctx, [["voice-settings"], ["character-voice"], ["voice-state"], ["queue"]]);
      return { ok: true };
    },
  }),

  deleteSoundEffect: defineAction({
    description:
      "登録済みのSEを削除します（実体ファイルも消えます）。そのSEを指定していたキャラはSE未選択に戻り、別のSEを選ぶまで再生されません。内蔵SE「デフォルト(電子音)」（builtin=true）は削除できません。",
    request: z.object({ id: z.string().trim().min(1).max(64) }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      // 内蔵SEは削除できない。
      if (args.id === BUILTIN_SE_ID) {
        throw new Error(`「${BUILTIN_SE_NAME}」は削除できません`);
      }
      const rows = await db
        .select()
        .from(schema.soundEffects)
        .where(eq(schema.soundEffects.id, args.id));
      if (!rows[0]) throw new Error("SEが見つかりません");
      await ctx.blobs.delete(rows[0].blobKey).catch(() => undefined);
      await db.delete(schema.soundEffects).where(eq(schema.soundEffects.id, args.id));
      // そのSEを指定していたキャラは未選択に戻す。
      const chars = await db
        .select({ id: schema.characters.id, voiceProfileJson: schema.characters.voiceProfileJson })
        .from(schema.characters);
      for (const c of chars) {
        const profile = parseVoiceProfile(c.voiceProfileJson);
        if (profile && profile.se.id === args.id) {
          profile.se = { ...profile.se, id: "" };
          await db
            .update(schema.characters)
            .set({ voiceProfileJson: JSON.stringify(profile) })
            .where(eq(schema.characters.id, c.id));
        }
      }
      invalidateScopedQueries(ctx, [["voice-settings"], ["character-voice"], ["voice-state"], ["queue"]]);
      return { ok: true };
    },
  }),

  getCharacterVoice: defineAction({
    description:
      "キャラクターの声設定（手動で選ぶ割当・style・speed・seed・読み辞書）と、選べる声の一覧を返します。設定からの提案は無く、声は手動で選びます。各声の sample_url は固定サンプル「ボイスのサンプルです」の再生URLで、選んだ声の確認に即時再生できます（用意前は null）。speed_samples は割り当て中の声の速度別サンプル（「速度nの読み上げです」）のうち用意済みの速度と再生URLで、prepareVoiceSpeedSamples で全速度分を用意できます。mode は再生方法で unset（未設定。一番上でデフォルト。読み上げは発生せず、設定画面では下の詳細も出ません）/ tts（読み上げ）/ se（SE再生。読み上げの代わりに指定したSEを再生する）です。se_id は指定中のSE、se_play は chars（台詞の文字数分再生、既定）/ once（一回だけ再生）、se_interval_ms は chars の時のSE同士の再生間隔、se_thin は chars の時に間引く文字数（0=全文、1=1・3・5…文字目だけ、2=1・4・7…文字目だけ鳴らし、空白があると数え直します）です。sound_effects は選べるSEの一覧（追加は全体設定の音声で読み上げとは別枠。内蔵SE「デフォルト(電子音)」はどの環境でも常時選べます）で、各SEの overlap が音声の重複再生（true=重複ありで間隔ごとに重ねて鳴らす、false=重複なしで次のSEが始まる時に前のSEを停止する）です。設定画面では実際に再生した時の結果を確認できます。state は assigned（設定あり）/ unset（未設定）です。未設定のキャラは手動・自動とも読み上げを生成せず、生成ボタンも出ません（個人チャットの音声設定メニューで手動・自動の時にだけ「音声設定がありません」と表示されます）。",
    request: z.object({ character_id: z.number().int().positive() }),
    response: z.object({
      enabled: z.boolean(),
      tool_available: z.boolean(),
      state: z.enum(["assigned", "unset"]),
      mode: z.enum(["unset", "tts", "se"]),
      se_id: z.string(),
      se_play: z.enum(["chars", "once"]),
      se_interval_ms: z.number(),
      se_thin: z.number(),
      sound_effects: z.array(soundEffectOut),
      voice_id: z.string(),
      style: z.string(),
      speed: z.number(),
      seed: z.number().nullable(),
      reading: z.array(readingEntry),
      auto_assigned: z.boolean(),
      speed_samples: z.array(z.object({ speed: z.number(), url: z.string() })),
      voices: z.array(voiceOut),
    }),
    privileged: [privileged.checkVoiceAvailability],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const character = await getCharacterOrThrow(db, args.character_id);
      const settings = await readVoiceSettings(db);
      const availability = await checkVoiceAvailability(ctx, db);
      const profile = parseVoiceProfile(character.voiceProfileJson);
      const { state, voiceId } = voiceProfileState(profile);
      const currentVoice = availability.voices.find((v) => v.id === voiceId);
      return {
        enabled: settings.enabled,
        tool_available: availability.toolAvailable,
        state,
        mode: profile?.mode ?? "unset",
        se_id: profile?.se.id ?? "",
        // SE未選択のキャラはまだ鳴らし方を選んでいないため、保存値に
        // 旧既定の一回だけが焼き付いていても既定の文字数分を初期選択に
        // する。SE選択済みで一回だけを選んだ
        // キャラはそのまま。
        se_play: profile?.se.id ? profile.se.play : SE_PLAY_DEFAULT,
        se_interval_ms: profile?.se.interval_ms ?? SE_INTERVAL_DEFAULT_MS,
        se_thin: profile?.se.thin ?? SE_THIN_DEFAULT,
        sound_effects: await soundEffectsOut(ctx, db),
        voice_id: voiceId,
        style: profile?.style ?? "",
        speed: profile?.speed ?? VOICE_SPEED_DEFAULT,
        seed: profile?.seed ?? null,
        reading: Object.entries(profile?.reading ?? {}).map(([from, to]) => ({ from, to })),
        auto_assigned: profile?.auto_assigned ?? false,
        speed_samples: currentVoice ? await voiceSpeedSampleUrls(ctx, db, currentVoice) : [],
        voices: await voicesOut(ctx, db, availability.voices),
      };
    },
  }),

  saveCharacterVoice: defineAction({
    description:
      "キャラクターの声設定を保存します。mode=unset（未設定。一番上でデフォルト）にすると読み上げは発生せず、設定画面では下の詳細も出ません。そのキャラの読み上げは手動・自動とも生成されず、生成ボタンも出ません（個人チャットの音声設定メニューで手動・自動の時にだけ「音声設定がありません」と表示されます。生成待ちの音声仕事は取り消されます）。voice_id を空にした場合も同様に未設定として扱います。声を選ぶ時は声の説明文（caption）を読んで判断してください。style は話し方の言葉指定（instructions の既定）、speed は声の速さ（未設定キャラの既定は1.30）、seed は声の安定のための固定値、reading は読み辞書（表記→よみ）です。保存すると手動割当になります。mode=se にするとSE再生モードになり、読み上げの代わりに se_id で指定したSEを再生します（SEの追加は全体設定の音声で読み上げとは別枠。se_play=chars（既定）は台詞の文字数分再生し、se_interval_ms でSE同士の再生間隔、se_thin で間引く文字数（0=全文、1=1・3・5…文字目だけ、2=1・4・7…文字目だけ鳴らし、空白があると数え直します。間引いた文字も間引かなかった時と同じ様に1文字ずつ表示され、鳴らさないだけです）を調整できます。once は一回だけ再生します。chars では吹き出し内の区切り記号（！・？・、・。・改行など）の後に設定したSE間隔（se_interval_ms）の3倍の間を空け（連続しても1回分だけ）、文字は1文字ずつ表示されます（間引いた文字も同じで、鳴らさないだけです）。設定画面で実際に再生した時の結果を確認できます）。SE再生モードでは読み上げを生成せず、生成待ちの音声仕事は取り消されます。mode / se_id / se_play / se_interval_ms / se_thin を省略すると現在の値を維持します。",
    request: z.object({
      character_id: z.number().int().positive(),
      voice_id: z.string().trim().max(64),
      style: z.string().trim().max(200),
      speed: z.number().min(0.25).max(4),
      seed: z.number().int().min(0).max(999999999).nullable(),
      reading: z.array(readingEntry).max(100),
      mode: z.enum(["unset", "tts", "se"]).optional(),
      se_id: z.string().trim().max(64).optional(),
      se_play: z.enum(["chars", "once"]).optional(),
      se_interval_ms: z.number().int().min(SE_INTERVAL_MIN_MS).max(SE_INTERVAL_MAX_MS).optional(),
      se_thin: z.number().int().min(SE_THIN_MIN).max(SE_THIN_MAX).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const character = await getCharacterOrThrow(db, args.character_id);
      if (args.voice_id) {
        const rows = await db.select().from(schema.voices).where(eq(schema.voices.id, args.voice_id));
        if (!rows[0]) throw new Error("選んだ声が登録されていません");
      }
      if (args.se_id) {
        // 内蔵SEは未用意の環境でも選べるよう、先に用意する。
        await ensureBuiltinSoundEffect(ctx, db);
        const rows = await db
          .select()
          .from(schema.soundEffects)
          .where(eq(schema.soundEffects.id, args.se_id));
        if (!rows[0]) throw new Error("選んだSEが登録されていません");
      }
      const prev = parseVoiceProfile(character.voiceProfileJson) ?? emptyVoiceProfile();
      const reading: Record<string, string> = {};
      for (const e of args.reading) reading[e.from] = e.to;
      const next: VoiceProfile = {
        ...prev,
        mode: args.mode ?? prev.mode,
        se: {
          id: args.se_id ?? prev.se.id,
          play: args.se_play ?? prev.se.play,
          interval_ms: args.se_interval_ms ?? prev.se.interval_ms,
          thin: args.se_thin ?? prev.se.thin,
        },
        voice: { kind: "assigned", id: args.voice_id },
        style: args.style,
        speed: args.speed,
        seed: args.seed,
        reading,
        auto_assigned: false,
      };
      await db
        .update(schema.characters)
        .set({ voiceProfileJson: JSON.stringify(next) })
        .where(eq(schema.characters.id, character.id));
      // 未設定に戻した時とSE再生モードにした時は生成待ちを取り消す
      // （読み上げを発生させない）。
      if (next.mode !== "tts" || !args.voice_id) {
        await cancelPendingVoiceJobsForCharacter(db, character.id);
      }
      invalidateScopedQueries(ctx, [["voice-settings"], ["character-voice"], ["voice-state"], ["queue"]]);
      return { ok: true };
    },
  }),

  getVoiceState: defineAction({
    description:
      "チャット／グループの音声状態を返します。mode は保存値（inherit/off/manual/auto）、resolved_mode は全体設定を解決した実効値です。items は吹き出しごとの状態（none=未生成、queued/running=生成中、ready=再生可能、failed=失敗、stale=本文が変わった、または区切り記号の間が0.5秒でない旧前処理の音声で再生成可能、expired=保持期限切れ、skip=読まない対象）で、ready のものは audio_url を持ちます。各 item の gap_after_ms は連続再生でその吹き出しの後に空ける間（吹き出しが読点系で終わればその吹き出しで使う声の読点の間、句点系で終われば句点の間、記号が連続しても1回分で混ざる場合は句点の間、区切り記号で終わらなければ400。SE再生モードの吹き出しは既定500ミリ秒）です。吹き出し内の区切り記号の後の間（使用する声ごとの読点・句点の設定、既定どちらも500ミリ秒）は生成音声自体に入ります。SE再生モードのキャラの吹き出しは kind=se で、生成は行わず status=ready と se_url・se_play（chars=台詞の文字数分、既定／once=一回だけ）・se_count（鳴らす回数。文字数分なら間引く文字数 se_thin を反映した回数で、0なら空白・改行を除いた全文字、1なら1・3・5…文字目だけ、2なら1・4・7…文字目だけを数え、空白があると数え直します。一回だけなら1）・se_interval_ms（SE同士の再生間隔）・se_thin（間引く文字数）・se_overlap（そのSEの音声の重複再生。true なら間隔ごとに重ねて鳴らし、false なら次のSEが始まる時に前のSEを停止する）を持ちます。SE再生でも吹き出し内の！・？・、・。などの区切り記号（改行含む）の後は設定したSE間隔（se_interval_ms）の3倍の間を空け（記号が連続しても1回分だけ）、文字は1文字ずつ表示します（間引いた文字も同じで、鳴らさないだけです）。SE再生は音声生成ツールが無い環境（tool_available=false）でも items に出ます。音声設定が未設定のキャラ、モブ・ナレーションの読まない指定／未設定など、音声が無い生成発言も status=skip で items と batches に出て、連続再生では無音の高速文字送り（60fpsで1フレームに1文字）として順番に表示されます（吹き出し下のボタンは出ず、声・SEの実体が無い時だけその旨を表示します）。音声生成ツールが無い環境でも skip は出ます。ナレーションは全体ON/OFFが無く、ナレーターの声が設定されていれば items に出て手動生成・再生でき、batches（連続再生・まとめて生成）と自動生成にも入ります。声が未設定、またはグループで narration_voice=skip（読まない）を明示した時は status=skip で出て、連続再生では高速文字送りします。モブも同様です。自分の声が全体ONの時は、自分で打った発言（個人チャットの利用者発言、グループの利用者発言。議題投稿とAIが書いた続き発言を除く）も items に出ます。なりきり発言は自分の声のON/OFFによらず、そのキャラの発言として、なりきったキャラの音声設定（声・話し方・速さ・SE再生モード）で items に出ます（キャラの音声が未設定なら status=skip で出て連続再生では高速文字送りし、自分の声へは落としません）。バッチのきっかけになった直前の自分で打った発言（なりきり発言を含む）はそのバッチの先頭に入ります（連続再生・まとめて生成・自動生成の対象）。self_voice_enabled は全体の自分の声ON/OFF、self_voice_mode はこのチャットの指定（inherit=全体の声に従う／custom=個別の声。self_voice_id がその声で、空は個別だが未設定のため読まない）です。batches は生成バッチ（request_id）ごとの連続再生用まとめです。character_voice_unset は個人チャットでそのキャラの音声設定が未設定かどうかで、未設定の吹き出しには生成ボタンを出さず、個人チャットの音声設定メニューで mode が manual/auto の時にだけ「音声設定がありません」と表示します（チャット画面とグループでは表示しません）。各 item の speaker_label は話者名、speaker_image_url / speaker_theme_color はその話者キャラのアイコン画像とイメージカラー（モブ・ナレーション・自分の発言は画像なし・色なし）で、縮小した再生中セルのアイコンを再生中の話者に合わせるために使います。全体OFFの時は enabled=false で items は空です。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      from_seq: z.number().int().nonnegative().optional(),
    }),
    response: z.object({
      enabled: z.boolean(),
      tool_available: z.boolean(),
      mode: z.enum(["inherit", "off", "manual", "auto"]),
      resolved_mode: z.enum(["off", "manual", "auto"]),
      global_default_mode: z.enum(["off", "manual", "auto"]),
      character_voice_unset: z.boolean(),
      mob_voice: z.enum(["inherit", "read", "skip"]),
      narration_voice: z.enum(["inherit", "read", "skip"]),
      voice_action_desc: z.enum(["inherit", "read", "skip"]),
      // 自分の声: 全体ON/OFFと、このチャットの指定。
      self_voice_enabled: z.boolean(),
      self_voice_mode: z.enum(["inherit", "custom"]),
      self_voice_id: z.string(),
      reading: z.array(readingEntry),
      items: z.array(
        z.object({
          message_id: z.number(),
          status: z.enum(["none", "queued", "running", "ready", "failed", "stale", "expired", "skip"]),
          reason: z.string(),
          audio_url: z.string().nullable(),
          duration_ms: z.number(),
          voice_id: z.string(),
          speaker_label: z.string(),
          speaker_image_url: z.string().nullable(),
          speaker_theme_color: z.string(),
          error_kind: z.string(),
          kind: z.enum(["tts", "se"]),
          se_url: z.string().nullable(),
          se_play: z.enum(["chars", "once", ""]),
          se_count: z.number(),
          se_interval_ms: z.number(),
          se_thin: z.number(),
          se_overlap: z.boolean(),
          gap_after_ms: z.number(),
        }),
      ),
      batches: z.array(
        z.object({
          request_id: z.number(),
          message_ids: z.array(z.number()),
          ready_count: z.number(),
          total_count: z.number(),
        }),
      ),
    }),
    privileged: [privileged.checkVoiceAvailability],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const settings = await readVoiceSettings(db);
      const target = args.target_kind === "chat"
        ? await getCharacterOrThrow(db, args.target_id)
        : await getGroupOrThrow(db, args.target_id);
      const group = args.target_kind === "group" ? (target as GroupRow) : null;
      const base = {
        enabled: settings.enabled,
        mode: target.voiceMode,
        resolved_mode: resolveVoiceMode(settings, target.voiceMode),
        global_default_mode: settings.defaultMode,
        character_voice_unset:
          args.target_kind === "chat" &&
          voiceProfileState(parseVoiceProfile((target as CharacterRow).voiceProfileJson)).state ===
            "unset",
        mob_voice: (group?.mobVoice ?? "inherit") as "inherit" | "read" | "skip",
        narration_voice: (group?.narrationVoice ?? "inherit") as "inherit" | "read" | "skip",
        voice_action_desc: (target.voiceActionDesc ?? "inherit") as "inherit" | "read" | "skip",
        self_voice_enabled: settings.selfEnabled,
        self_voice_mode: (target.selfVoiceId == null ? "inherit" : "custom") as
          | "inherit"
          | "custom",
        self_voice_id: target.selfVoiceId ?? "",
        reading: group
          ? Object.entries(parseJsonRecord(group.voiceReadingJson) ?? {})
              .filter(([, v]) => typeof v === "string")
              .map(([from, to]) => ({ from, to: to as string }))
          : [],
      };
      if (!settings.enabled) {
        return { ...base, tool_available: false, items: [], batches: [] };
      }
      // 音声が無効なら履歴を読まない。表示範囲内の直近1000件に限る。
      const from = args.from_seq ?? 0;
      const messages = args.target_kind === "chat"
        ? await db.select().from(schema.messages)
          .where(and(eq(schema.messages.characterId, args.target_id), gte(schema.messages.seq, from)))
          .orderBy(desc(schema.messages.seq)).limit(1000)
        : await db.select().from(schema.groupMessages)
          .where(and(eq(schema.groupMessages.groupId, args.target_id), gte(schema.groupMessages.seq, from)))
          .orderBy(desc(schema.groupMessages.seq)).limit(1000);
      messages.reverse();
      const availability = await checkVoiceAvailability(ctx, db);
      // 音声生成ツールが無い環境でもSE再生モードの吹き出しは出す。
      // 読み上げの吹き出しは従来通り出さない。
      const targetType = args.target_kind === "chat" ? "dm" : "group";
      const assets = await db
        .select()
        .from(schema.voiceAssets)
        .where(and(eq(schema.voiceAssets.targetType, targetType), eq(schema.voiceAssets.targetId, args.target_id)));
      const assetByMessage = new Map(assets.map((a) => [a.messageId, a]));
      const jobs = await latestVoiceJobsForTarget(db, targetType, args.target_id);
      const jobByMessage = new Map<number, (typeof jobs)[number]>();
      for (const job of jobs) {
        if (!jobByMessage.has(job.messageId)) jobByMessage.set(job.messageId, job);
      }
      const speakers = new Set<number>();
      for (const message of messages) {
        if ("guestCharacterId" in message) {
          const id = message.characterId ?? message.guestCharacterId;
          if (id != null) speakers.add(id);
        }
      }
      const characterRows = args.target_kind === "chat" ? [target as CharacterRow]
        : speakers.size ? await db.select().from(schema.characters).where(inArray(schema.characters.id, [...speakers])) : [];
      const characterById = new Map(characterRows.map((c) => [c.id, c]));
      await ensureBuiltinSoundEffect(ctx, db);
      const seRows = await db.select().from(schema.soundEffects);
      const seById = new Map(seRows.map((r) => [r.id, r]));
      const seUrlById = new Map<string, string | null>();
      for (const r of seRows) {
        seUrlById.set(r.id, await ctx.blobs.getUrl(r.blobKey).catch(() => null));
      }
      const now = Date.now();
      const items: {
        message_id: number;
        status: "none" | "queued" | "running" | "ready" | "failed" | "stale" | "expired" | "skip";
        reason: string;
        audio_url: string | null;
        duration_ms: number;
        voice_id: string;
        speaker_label: string;
        speaker_image_url: string | null;
        speaker_theme_color: string;
        error_kind: string;
        kind: "tts" | "se";
        se_url: string | null;
        se_play: "chars" | "once" | "";
        se_count: number;
        se_interval_ms: number;
        se_thin: number;
        se_overlap: boolean;
        gap_after_ms: number;
      }[] = [];
      // 話者アイコンの画像URLはキャラごとに控える（吹き出しごとに
      // 引き直さない）。
      const speakerImageUrlByCharacterId = new Map<number, string | null>();
      // 直近1000件までを対象にする（それより古い吹き出しにはボタンを出さない）。
      for (const message of messages) {
        const resolution = await resolveSpeaker(
          { db, settings, availability, allowAssign: false, purpose: "state" },
          args.target_kind,
          target,
          message,
          characterById,
        );
        // 連続再生の吹き出し間の間は、その吹き出しで使う声ごとの
        // 読点・句点の設定に合わせる（SE再生モード等、声が無い吹き出しは既定500ms）。
        // 縮小した再生中セルのアイコンを話者に合わせるための、
        // その吹き出しの話者キャラの画像とイメージカラー。
        // グループは参加者・元参加者・過去のゲスト発言のキャラ、
        // 個人は相手キャラ。モブ・ナレーション・自分の発言は
        // キャラが無いため画像なし・色なし（表示側で頭文字になる）。
        const speakerCharacterId =
          args.target_kind === "chat"
            ? (message as typeof schema.messages.$inferSelect).speaker === "character"
              ? target.id
              : null
            : ((message as typeof schema.groupMessages.$inferSelect).characterId ??
              (message as typeof schema.groupMessages.$inferSelect).guestCharacterId);
        const speakerCharacter =
          speakerCharacterId != null ? characterById.get(speakerCharacterId) : undefined;
        let speakerImageUrl: string | null = null;
        if (speakerCharacter) {
          if (!speakerImageUrlByCharacterId.has(speakerCharacter.id)) {
            speakerImageUrlByCharacterId.set(
              speakerCharacter.id,
              await charImageUrl(ctx, speakerCharacter),
            );
          }
          speakerImageUrl = speakerImageUrlByCharacterId.get(speakerCharacter.id) ?? null;
        }
        const speakerThemeColor = speakerCharacter?.themeColor ?? "";
        const resolutionVoice = availability.voices.find((v) => v.id === resolution.voiceId);
        let gapAfterMs = continuousGapAfterMs(
          message.body,
          resolutionVoice ? voicePauses(resolutionVoice) : undefined,
        );
        // 音声設定が無い発言なども、連続再生の並びへ無音の高速
        // 文字送りとして入れるため status=skip で返す。吹き出し下の
        // ボタンは出さず（声・SEの実体が無い時だけ表示）、
        // batches にも入れて順番を保つ。
        const pushSkipItem = (reason: string, seOverlap = false) => {
          items.push({
            message_id: message.id,
            status: "skip",
            reason,
            audio_url: null,
            duration_ms: 0,
            voice_id: resolution.voiceId,
            speaker_label: resolution.speakerLabel,
            speaker_image_url: speakerImageUrl,
            speaker_theme_color: speakerThemeColor,
            error_kind: "",
            kind: resolution.kind === "se" ? "se" : "tts",
            se_url: null,
            se_play: resolution.kind === "se" ? resolution.sePlay : "",
            se_count: 0,
            se_interval_ms: resolution.kind === "se" ? resolution.seIntervalMs : 0,
            se_thin: resolution.kind === "se" ? resolution.seThin : 0,
            se_overlap: seOverlap,
            gap_after_ms: gapAfterMs,
          });
        };
        if (resolution.kind === "se") {
          // SE再生モード: 生成は行わず、指定SEを
          // 台詞の文字数分（既定）、または一回だけ再生できる状態で返す。
          // SE未選択（音声設定が未設定）の分も skip で返す。
          if (!resolution.eligible) {
            pushSkipItem(resolution.reason);
            continue;
          }
          const se = seById.get(resolution.seId);
          if (!se || !seUrlById.get(se.id)) {
            pushSkipItem("se_missing", se?.overlapPlayback === 1);
            continue;
          }
          items.push({
            message_id: message.id,
            status: "ready",
            reason: "",
            audio_url: null,
            duration_ms: 0,
            voice_id: "",
            speaker_label: resolution.speakerLabel,
            speaker_image_url: speakerImageUrl,
            speaker_theme_color: speakerThemeColor,
            error_kind: "",
            kind: "se",
            se_url: seUrlById.get(se.id) ?? null,
            se_play: resolution.sePlay,
            se_count: resolution.sePlay === "chars" ? sePlayCount(message.body, resolution.seThin) : 1,
            se_interval_ms: resolution.seIntervalMs,
            se_thin: resolution.seThin,
            se_overlap: se.overlapPlayback === 1,
            gap_after_ms: gapAfterMs,
          });
          continue;
        }
        if (!resolution.eligible) {
          // 音声設定が未設定のキャラ、声の実体が無い分、モブ・
          // ナレーションの読まない指定／未設定、生成された続き発言などは
          // skip で返し、連続再生では無音の高速文字送りにする。
          // 自分で打った発言で自分の声が未設定の分と議題カードは
          // 並びに入れない。音声生成ツールが無い環境でも skip は返す
          // （SEの連続再生に混ぜられるようにするため）。
          const includeSkip =
            resolution.reason === "voice_unset" ||
            resolution.reason === "no_voice" ||
            resolution.reason === "voice_missing" ||
            (resolution.reason === "read_skip" &&
              !isUserTypedMessage(args.target_kind, message)) ||
            (resolution.reason === "fixed_skip" && message.requestId != null);
          if (includeSkip) pushSkipItem(resolution.reason);
          continue;
        }
        if (!availability.toolAvailable) continue;
        const asset = assetByMessage.get(message.id);
        const job = jobByMessage.get(message.id);
        let status: (typeof items)[number]["status"] = "none";
        let audioUrl: string | null = null;
        let durationMs = 0;
        let errorKind = "";
        if (job && (job.status === "pending" || job.status === "running")) {
          status = job.status === "pending" ? "queued" : "running";
        } else if (asset) {
          durationMs = asset.durationMs;
          if (asset.expiresAt.getTime() <= now) {
            status = "expired";
          } else if (
            asset.bodyHash !== (await bodyHashOf(message.body)) ||
            asset.preprocessVersion < VOICE_PREPROCESS_VERSION
          ) {
            // 本文変更、または区切り記号の間が0.5秒でない
            // 旧前処理の音声。再生はできるが再生成ボタン・まとめて
            // 生成の対象にする（自動生成では作り直さない）。
            status = "stale";
            audioUrl = await ctx.blobs.getUrl(asset.blobKey).catch(() => null);
          } else {
            status = "ready";
            audioUrl = await ctx.blobs.getUrl(asset.blobKey).catch(() => null);
          }
        } else if (job && job.status === "failed") {
          status = "failed";
          errorKind = job.errorKind;
        }
        // 生成済み音声がある吹き出しは、実際に生成した声の設定で
        // 間を決める（割当を変えた後も再生される音声に合わせる）。
        const assetVoice = asset
          ? availability.voices.find((v) => v.id === asset.voiceId)
          : undefined;
        if (assetVoice) {
          gapAfterMs = continuousGapAfterMs(message.body, voicePauses(assetVoice));
        }
        items.push({
          message_id: message.id,
          status,
          reason: "",
          audio_url: audioUrl,
          duration_ms: durationMs,
          voice_id: asset?.voiceId ?? resolution.voiceId,
          speaker_label: resolution.speakerLabel,
          speaker_image_url: speakerImageUrl,
          speaker_theme_color: speakerThemeColor,
          error_kind: errorKind,
          kind: "tts",
          se_url: null,
          se_play: "",
          se_count: 0,
          se_interval_ms: 0,
          se_thin: 0,
          se_overlap: false,
          gap_after_ms: gapAfterMs,
        });
      }
      // バッチ（連続再生・まとめて生成のまとめ）を組み立てる。
      // ナレーションも入れる。バッチの
      // きっかけになった直前の自分で打った発言（request_id を持たず
      // 連続する分。なりきり発言を含む）は、そのバッチの先頭に入れる
      // （items に出ている分だけ）。
      const itemByMessage = new Map(items.map((i) => [i.message_id, i]));
      const batchMap = new Map<number, { message_ids: number[]; ready_count: number }>();
      let pendingSelf: number[] = [];
      for (const message of messages.slice(-1000)) {
        const item = itemByMessage.get(message.id);
        if (message.requestId != null) {
          const batch = batchMap.get(message.requestId) ?? { message_ids: [], ready_count: 0 };
          for (const selfId of pendingSelf) {
            batch.message_ids.push(selfId);
            const selfItem = itemByMessage.get(selfId);
            if (selfItem && (selfItem.status === "ready" || selfItem.status === "stale")) {
              batch.ready_count++;
            }
          }
          pendingSelf = [];
          if (item) {
            batch.message_ids.push(message.id);
            if (item.status === "ready" || item.status === "stale") batch.ready_count++;
          }
          if (batch.message_ids.length) batchMap.set(message.requestId, batch);
        } else if (item && isUserTypedMessage(args.target_kind, message)) {
          pendingSelf.push(message.id);
        } else {
          pendingSelf = [];
        }
      }
      return {
        ...base,
        tool_available: availability.toolAvailable,
        items,
        batches: [...batchMap.entries()].map(([request_id, b]) => ({
          request_id,
          message_ids: b.message_ids,
          ready_count: b.ready_count,
          total_count: b.message_ids.length,
        })),
      };
    },
  }),

  setChatVoiceSettings: defineAction({
    description:
      "チャット／グループ毎の音声設定を保存します。voice_mode は inherit（全体に従う）/off/manual/auto で、off の時は吹き出しの音声生成・再生ボタン（連続再生・まとめて生成を含む）は出ません。mob_voice・narration_voice は inherit（声の設定に従う。モブ・ナレーターの声が未設定なら読まない）/read/skip、voice_action_desc は inherit（全体に従う）/read/skip で、「読まない」では手動生成ボタンも出ません。self_voice_mode・self_voice_id は自分の声（自分で打ったテキストの読み上げ。全体設定でONの時だけ画面に出ます）のこのチャットの指定で、inherit は全体設定の自分の声に従い、custom は self_voice_id の声へ個別に変更します（空は個別だが未設定のため読まない。話し方・速さ・感情付けは全体の自分の声枠に従います。なりきり発言には効かず、なりきったキャラの音声設定で読みます）。reading はグループ単位の読み辞書です。省略した項目は現在の値を維持します。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      voice_mode: z.enum(["inherit", "off", "manual", "auto"]).optional(),
      mob_voice: z.enum(["inherit", "read", "skip"]).optional(),
      narration_voice: z.enum(["inherit", "read", "skip"]).optional(),
      voice_action_desc: z.enum(["inherit", "read", "skip"]).optional(),
      self_voice_mode: z.enum(["inherit", "custom"]).optional(),
      self_voice_id: z.string().trim().max(64).optional(),
      reading: z.array(readingEntry).max(100).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const override = (v: "inherit" | "read" | "skip" | undefined) =>
        v === undefined ? undefined : v === "inherit" ? null : v;
      // 自分の声の個別指定: inherit は null（全体に
      // 従う）、custom は self_voice_id（空は個別だが未設定）。
      // self_voice_id だけ渡された場合は custom として保存する。
      let selfVoiceId: string | null | undefined;
      if (args.self_voice_mode === "inherit") {
        selfVoiceId = null;
      } else if (args.self_voice_mode === "custom" || args.self_voice_id !== undefined) {
        selfVoiceId = args.self_voice_id ?? "";
        if (selfVoiceId) {
          const rows = await db
            .select()
            .from(schema.voices)
            .where(eq(schema.voices.id, selfVoiceId));
          if (!rows[0]) throw new Error("選んだ声が登録されていません");
        }
      }
      if (args.target_kind === "chat") {
        await getCharacterOrThrow(db, args.target_id);
        await db
          .update(schema.characters)
          .set({
            ...(args.voice_mode !== undefined ? { voiceMode: args.voice_mode } : {}),
            ...(args.voice_action_desc !== undefined
              ? { voiceActionDesc: override(args.voice_action_desc) }
              : {}),
            ...(selfVoiceId !== undefined ? { selfVoiceId } : {}),
          })
          .where(eq(schema.characters.id, args.target_id));
      } else {
        await getGroupOrThrow(db, args.target_id);
        const reading: Record<string, string> = {};
        if (args.reading) for (const e of args.reading) reading[e.from] = e.to;
        await db
          .update(schema.groups)
          .set({
            ...(args.voice_mode !== undefined ? { voiceMode: args.voice_mode } : {}),
            ...(args.mob_voice !== undefined ? { mobVoice: override(args.mob_voice) } : {}),
            ...(args.narration_voice !== undefined
              ? { narrationVoice: override(args.narration_voice) }
              : {}),
            ...(args.voice_action_desc !== undefined
              ? { voiceActionDesc: override(args.voice_action_desc) }
              : {}),
            ...(selfVoiceId !== undefined ? { selfVoiceId } : {}),
            ...(args.reading !== undefined ? { voiceReadingJson: JSON.stringify(reading) } : {}),
          })
          .where(eq(schema.groups.id, args.target_id));
      }
      invalidateScopedQueries(ctx, [["voice-settings"], ["character-voice"], ["voice-state"], ["queue"]]);
      return { ok: true };
    },
  }),

  requestVoice: defineAction({
    description:
      "吹き出し（message_id 指定）、生成バッチ（request_id 指定）、またはチャットの全部（all=true。最初から最後まで）の音声生成を手動で依頼します。手動分は返信の直後に処理されます。全体OFF・ツール無し・チャットの音声オフでは拒否します。ナレーションはナレーターの声が設定されていれば message_id 指定の単体手動生成でも request_id 指定のまとめて生成でも生成します（声が未設定、またはグループで読まないを明示した場合は生成しません）。自分の声が全体ONの時は自分で打った発言も生成でき、なりきり発言は自分の声のON/OFFによらずなりきったキャラの音声設定で生成します。request_id 指定のまとめて生成にはバッチのきっかけになった直前の自分で打った発言（なりきり発言を含む）も含みます。音声設定が未設定のキャラの吹き出しは生成されず skipped に reason=voice_unset で、SE再生モードのキャラの吹き出しは生成されず reason=se_mode で返ります。既に生成済み（本文が同じで保持期限内）の吹き出しは、声・速さ等の設定が生成時と変わっていても作り直さず skipped に reason=already で返ります（生成中・生成待ちも同様に飛ばします）。ただし区切り記号の間が0.5秒でない旧前処理の音声（stale）は手動依頼で作り直します。force=true の時だけ生成済みでも作り直します（別テイク・設定変更後の再生成用）。生成には数十秒かかることがあります。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      message_id: z.number().int().positive().optional(),
      request_id: z.number().int().positive().optional(),
      force: z.boolean().optional(),
      // チャットの全部（最初から最後まで）を対象にする。
      all: z.boolean().optional(),
    }),
    response: z.object({
      created: z.number(),
      skipped: z.array(z.object({ message_id: z.number(), reason: z.string() })),
    }),
    privileged: [privileged.checkVoiceAvailability, privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const result = await createVoiceJobs(ctx, db, {
        targetKind: args.target_kind,
        targetId: args.target_id,
        messageIds: args.message_id != null ? [args.message_id] : undefined,
        requestId: args.request_id,
        priority: "manual",
        force: args.force === true,
        all: args.all === true,
      });
      if (result.created > 0) {
        await kickMediator(ctx, db, 0, { force: true, dedupeKey: dedupeBucketKey("chara-mediator-voice") });
        invalidateScopedQueries(ctx, [["voice-state", args.target_kind, args.target_id], ["queue"]]);
      }
      return result;
    },
  }),

  getVoiceWorkItems: defineAction({
    description:
      "仲介用: 音声仕事を優先度ごとにまとめて取得（claim）します。priority=manual は利用者が押して待っている分で、返信の直後に処理してください。priority=auto は自動生成分で、再生成の後・小説の前に処理してください（返信・レビュー・再生成の待ちがある間は空を返します）。応答の adapter_input をそのままJSONファイルへ書き出し、tts_cmd のアダプタへ標準入力で渡して実行してください。sentences は合成単位の区間で、チャットは！・？・、・。などの区切り記号ごと（間は pauses_ms の区間ごとの値で、読点系は使用する声の読点の間・句点系は句点の間、既定どちらも500ミリ秒、記号が連続しても1回分。pause_ms は pauses_ms を読めないアダプタ向けに句点の間を入れたフォールバック）、小説は文ごと（読点では切らず、間は pauses_ms の区間ごとの値で、節180・文380・段落650・空行800・シーン950ミリ秒）です。instructions_list がある場合は区間ごとの話し方指示で、無い場合は instructions を全区間に使います。アダプタ出力の results ごとに、成功は completeVoiceJob（audio_base64 へ成果物ファイルを $file で渡す）、失敗は failVoiceJob を呼んでください。claim_token は各仕事の完了・失敗の書き戻しに必要です。",
    request: z.object({ priority: z.enum(["manual", "auto"]) }),
    response: z.object({
      tts_cmd: z.string(),
      adapter_input: z.object({
        schema_version: z.number(),
        output_dir: z.string(),
        voice_dir: z.string(),
        bitrate_kbps: z.number(),
        items: z.array(
          z.object({
            job_id: z.number(),
            claim_token: z.string(),
            sentences: z.array(z.string()),
            pause_ms: z.number(),
            pauses_ms: z.array(z.number()).optional(),
            voice_id: z.string(),
            voice_file: z.string(),
            instructions: z.string(),
            instructions_list: z.array(z.string()).optional(),
            speed: z.number(),
            seed: z.number(),
          }),
        ),
      }),
    }),
    privileged: [privileged.checkVoiceAvailability, privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const settings = await readVoiceSettings(db);
      const availability = await checkVoiceAvailability(ctx, db);
      let runtimeDir = `~/.local/share/chara-chat/${ctx.slug}/runtime`;
      try {
        const paths = await ctx.executePrivileged(privileged.resolveMediatorPaths, { slug: ctx.slug });
        runtimeDir = paths.runtime_dir;
      } catch {
        /* 自Space用の既定作業フォルダを使う */
      }
      const voiceBatchDir = `${runtimeDir}/voice-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      if (!settings.enabled || !availability.toolAvailable) {
        return {
          tts_cmd: availability.ttsCmd,
          adapter_input: {
            schema_version: 1,
            output_dir: `${voiceBatchDir}/voice-out`,
            voice_dir: availability.voiceDir,
            bitrate_kbps: settings.bitrateKbps,
            items: [],
          },
        };
      }
      const jobs = await claimVoiceJobs(db, args.priority, args.priority === "manual" ? 20 : 10);
      return {
        tts_cmd: availability.ttsCmd,
        adapter_input: {
          schema_version: 1,
          output_dir: `${voiceBatchDir}/voice-out`,
          voice_dir: availability.voiceDir,
          bitrate_kbps: settings.bitrateKbps,
          items: jobs.map((job) => {
            const payload = JSON.parse(job.payloadJson) as VoiceJobPayload & { cache_hash: string };
            return {
              job_id: job.id,
              claim_token: job.claimToken,
              sentences: payload.sentences,
              // 旧形式の仕事（pause_ms 無し）は従来の0.3秒で結合する。
              pause_ms: payload.pause_ms ?? 300,
              ...(payload.pauses_ms ? { pauses_ms: payload.pauses_ms } : {}),
              voice_id: payload.voice_id,
              voice_file: payload.voice_file,
              instructions: payload.instructions,
              ...(payload.instructions_list
                ? { instructions_list: payload.instructions_list }
                : {}),
              speed: payload.speed,
              seed: payload.seed,
            };
          }),
        },
      };
    },
  }),

  completeVoiceJob: defineAction({
    description:
      "仲介用: 音声仕事の結果を書き戻します。audio_base64 には成果物ファイルを指定してください（$file で実バイト列が届き、仲介の文脈を通りません）。running で claim_token が一致する時だけ受理し、対象メッセージが消えている・本文が変わっている場合は古い結果として破棄します。形式（MP3/WAV）とサイズを検証して保存し、保持期限（生成日時＋全体設定の保持日数）を付けます。",
    request: z.object({
      job_id: z.number().int().positive(),
      claim_token: z.string().min(1).max(100),
      audio_base64: z.string().min(1).max(14_000_000),
      mime: z.string().trim().min(1).max(100),
      duration_ms: z.number().int().min(0).max(3_600_000),
      engine: z.string().trim().max(100).optional(),
      engine_version: z.string().trim().max(100).optional(),
      sha256: z.string().trim().max(64).optional(),
    }),
    response: z.object({ ok: z.boolean(), discarded: z.boolean() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.voiceJobs).where(eq(schema.voiceJobs.id, args.job_id));
      const job = rows[0];
      if (!job || job.status !== "running" || job.claimToken !== args.claim_token) {
        return { ok: false, discarded: true };
      }
      // 生成中にキャラが未設定へ戻された場合とSE再生モードへ
      // 切り替えられた場合は結果を破棄する（読み上げを発生させない）。
      // 自分の声の仕事（自分で打った発言）はキャラの
      // 音声設定と無関係なので、この判定の対象にしない。ただし
      // なりきり発言はキャラの声で生成する仕事なので、AIが書いた
      // 台詞と同じく判定の対象にする。
      let speakerCharacterId: number | null = null;
      if (job.targetType === "dm") {
        const dm = await db
          .select({ speaker: schema.messages.speaker, isTopic: schema.messages.isTopic })
          .from(schema.messages)
          .where(eq(schema.messages.id, job.messageId));
        speakerCharacterId =
          dm[0] && !isUserTypedMessage("chat", dm[0]) ? job.targetId : null;
      } else if (job.targetType === "group") {
        const gm = await db
          .select({
            characterId: schema.groupMessages.characterId,
            guestCharacterId: schema.groupMessages.guestCharacterId,
            kind: schema.groupMessages.kind,
            userAuthored: schema.groupMessages.userAuthored,
            isTopic: schema.groupMessages.isTopic,
            aiAuthored: schema.groupMessages.aiAuthored,
          })
          .from(schema.groupMessages)
          .where(eq(schema.groupMessages.id, job.messageId));
        speakerCharacterId =
          gm[0] && gm[0].kind === "character"
            ? (gm[0].characterId ?? gm[0].guestCharacterId ?? null)
            : null;
      }
      if (speakerCharacterId != null) {
        const speakerRows = await db
          .select({ voiceProfileJson: schema.characters.voiceProfileJson })
          .from(schema.characters)
          .where(eq(schema.characters.id, speakerCharacterId));
        const speakerState = speakerRows[0]
          ? voiceProfileState(parseVoiceProfile(speakerRows[0].voiceProfileJson))
          : null;
        if (speakerState && (speakerState.state === "unset" || speakerState.mode === "se")) {
          await db
            .update(schema.voiceJobs)
            .set({ ...VOICE_JOB_TERMINAL_SCRUB, status: "cancelled", errorKind: "voice_unset", errorDetail: "音声設定が未設定のため破棄しました", finishedAt: new Date() })
            .where(and(eq(schema.voiceJobs.id, job.id), eq(schema.voiceJobs.status, "running"), eq(schema.voiceJobs.claimToken, args.claim_token)));
          return { ok: false, discarded: true };
        }
      }
      if (!(await voiceJobSourceIsCurrent(db, job))) {
        await db
          .update(schema.voiceJobs)
          .set({ ...VOICE_JOB_TERMINAL_SCRUB, status: "cancelled", errorKind: "stale", errorDetail: "対象が削除または変更されたため破棄しました", finishedAt: new Date() })
          .where(and(eq(schema.voiceJobs.id, job.id), eq(schema.voiceJobs.status, "running"), eq(schema.voiceJobs.claimToken, args.claim_token)));
        return { ok: false, discarded: true };
      }
      const bytes = new Uint8Array(Buffer.from(args.audio_base64, "base64"));
      const audioKind = sniffAudioKind(bytes);
      const isMp3 = audioKind === "mp3";
      const isWav = audioKind === "wav";
      if (!isMp3 && !isWav) throw new Error("音声ファイルの形式が確認できません");
      if (args.sha256 && (await sha256Hex(bytes)) !== args.sha256.toLowerCase()) {
        throw new Error("音声ファイルのチェックサムが一致しません");
      }
      const payload = JSON.parse(job.payloadJson) as VoiceJobPayload & { cache_hash: string };
      const settings = await readVoiceSettings(db);
      const ext = isMp3 ? "mp3" : "wav";
      const blobKey = `voice/${job.targetType}/${job.messageId}/${payload.cache_hash}.${ext}`;
      const existing = await db
        .select({ id: schema.voiceAssets.id, blobKey: schema.voiceAssets.blobKey })
        .from(schema.voiceAssets)
        .where(and(eq(schema.voiceAssets.targetType, job.targetType), eq(schema.voiceAssets.messageId, job.messageId)));
      await ctx.blobs.put(blobKey, bytes, { contentType: isMp3 ? "audio/mpeg" : "audio/wav" });
      const now = new Date();
      // 取消・再確保との競合を防ぐため、まず claim_token 一致を条件に succeeded へ遷移させる。
      const finished = await db
        .update(schema.voiceJobs)
        .set({ ...VOICE_JOB_TERMINAL_SCRUB, status: "succeeded", errorKind: "", errorDetail: "", finishedAt: now })
        .where(and(eq(schema.voiceJobs.id, job.id), eq(schema.voiceJobs.status, "running"), eq(schema.voiceJobs.claimToken, args.claim_token)))
        .returning({ id: schema.voiceJobs.id });
      if (!finished.length) {
        if (existing[0]?.blobKey !== blobKey) {
          await ctx.blobs.delete(blobKey).catch(() => {});
        }
        return { ok: false, discarded: true };
      }
      const values = {
        targetType: job.targetType,
        targetId: job.targetId,
        messageId: job.messageId,
        blobKey,
        cacheHash: payload.cache_hash,
        bodyHash: job.bodyHash,
        preprocessVersion: payload.preprocess_version ?? 1,
        voiceId: job.voiceId,
        durationMs: args.duration_ms,
        byteSize: bytes.length,
        mime: isMp3 ? "audio/mpeg" : "audio/wav",
        engine: args.engine ?? "",
        engineVersion: args.engine_version ?? "",
        emotionLevel: payload.emotion_level,
        styleLabel: payload.style_label,
        createdAt: now,
        // 小説の音声は保持期限で消さない（全章分は生成に
        // 時間が掛かるため）。掃除側でも対象外にしている。
        expiresAt:
          job.targetType === "novel"
            ? new Date(now.getTime() + 100 * 365 * 24 * 60 * 60 * 1000)
            : new Date(now.getTime() + settings.retentionDays * 24 * 60 * 60 * 1000),
      };
      if (existing[0] && existing[0].blobKey !== blobKey) {
        await ctx.blobs.delete(existing[0].blobKey).catch(() => {});
      }
      await db
        .insert(schema.voiceAssets)
        .values(values)
        .onConflictDoUpdate({
          target: [schema.voiceAssets.targetType, schema.voiceAssets.messageId],
          set: values,
        });
      invalidateScopedQueries(ctx, [
        job.targetType === "novel"
          ? ["novel-voice", job.targetId]
          : ["voice-state", job.targetType === "dm" ? "chat" : "group", job.targetId],
        ["queue"],
        ["home"],
      ]);
      return { ok: true, discarded: false };
    },
  }),

  failVoiceJob: defineAction({
    description:
      "仲介用: 音声仕事の失敗を書き戻します。error_kind は tool_missing / voice_missing / synth_error / transfer_error 等。retryable=true の失敗は自動で1回だけ再試行します（pending へ戻ります）。それ以外は failed として確定し、画面に再試行ボタンが出ます。",
    request: z.object({
      job_id: z.number().int().positive(),
      claim_token: z.string().min(1).max(100),
      error_kind: z.string().trim().min(1).max(50),
      detail: z.string().max(2000).optional(),
      retryable: z.boolean().optional(),
    }),
    response: z.object({ ok: z.boolean(), retried: z.boolean() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.voiceJobs).where(eq(schema.voiceJobs.id, args.job_id));
      const job = rows[0];
      if (!job || job.status !== "running" || job.claimToken !== args.claim_token) {
        return { ok: false, retried: false };
      }
      const safeDetail = redactFailureDetail((args.detail ?? "").trim());
      if (args.retryable && job.attempts < 2) {
        const retriedRows = await db
          .update(schema.voiceJobs)
          .set({ status: "pending", claimToken: "", claimedAt: null, errorKind: args.error_kind, errorDetail: safeDetail })
          .where(and(eq(schema.voiceJobs.id, job.id), eq(schema.voiceJobs.status, "running"), eq(schema.voiceJobs.claimToken, args.claim_token)))
          .returning({ id: schema.voiceJobs.id });
        if (!retriedRows.length) return { ok: false, retried: false };
        invalidateScopedQueries(ctx, [
          job.targetType === "novel"
            ? ["novel-voice", job.targetId]
            : ["voice-state", job.targetType === "dm" ? "chat" : "group", job.targetId],
          ["queue"],
          ["home"],
        ]);
        return { ok: true, retried: true };
      }
      const failedRows = await db
        .update(schema.voiceJobs)
        .set({
          ...VOICE_JOB_TERMINAL_SCRUB,
          status: "failed",
          errorKind: args.error_kind,
          errorDetail: safeDetail,
          finishedAt: new Date(),
        })
        .where(and(eq(schema.voiceJobs.id, job.id), eq(schema.voiceJobs.status, "running"), eq(schema.voiceJobs.claimToken, args.claim_token)))
        .returning({ id: schema.voiceJobs.id });
      if (!failedRows.length) return { ok: false, retried: false };
      await addAppLog(
        db,
        "generation",
        "音声生成に失敗",
        formatFailureLog({
          reason: args.error_kind,
          engineNote: "音声生成（irodori-tts）",
          detail: safeDetail,
          context: [
            `対象: voice_job_id=${job.id}（${job.targetType} / target_id=${job.targetId}、試行回数: ${job.attempts}）`,
            elapsedContext("投入時刻", job.createdAt),
            elapsedContext("開始時刻", job.claimedAt),
          ],
        }),
        "voice_job",
        job.id,
      );
      // 自動再試行を使い切った（または再試行不可の）失敗確定なので通知する。
      await notifyVoiceJobFailed(db, job, args.error_kind, safeDetail);
      invalidateScopedQueries(ctx, [
        job.targetType === "novel"
          ? ["novel-voice", job.targetId]
          : ["voice-state", job.targetType === "dm" ? "chat" : "group", job.targetId],
        ["queue"],
        ["home"],
      ]);
      return { ok: true, retried: false };
    },
  }),

  cancelVoiceJobs: defineAction({
    description: "生成待ち・生成中の音声仕事を取りやめます（対象チャット指定が無ければ全件）。生成中だった仕事の結果は破棄されます。",
    request: z.object({
      target_kind: z.enum(["chat", "group", "novel"]).optional(),
      target_id: z.number().int().positive().optional(),
    }),
    response: z.object({ cancelled: z.number() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const conds = [inArray(schema.voiceJobs.status, ["pending", "running"])];
      if (args.target_kind && args.target_id != null) {
        conds.push(
          eq(
            schema.voiceJobs.targetType,
            args.target_kind === "chat" ? "dm" : args.target_kind === "novel" ? "novel" : "group",
          ),
        );
        conds.push(eq(schema.voiceJobs.targetId, args.target_id));
      }
      const res = await db
        .update(schema.voiceJobs)
        .set({ ...VOICE_JOB_TERMINAL_SCRUB, status: "cancelled", finishedAt: new Date() })
        .where(and(...conds))
        .returning({ id: schema.voiceJobs.id, requestId: schema.voiceJobs.requestId });
      // 取りやめたバッチの「仕事作成中」の印も下ろす。印が残ると
      // 自動再生ONの端末で本文・一覧プレビューが伏せられたままになる。
      const requestIds = [...new Set(res.map((r) => r.requestId).filter((id) => id != null))];
      if (requestIds.length) {
        await db
          .update(schema.replyRequests)
          .set({ voiceAutoPending: 0 })
          .where(inArray(schema.replyRequests.id, requestIds));
      }
      if (res.length) invalidateScopedQueries(ctx, [["voice-state"], ["novel-voice"], ["queue"], ["home"]]);
      return { cancelled: res.length };
    },
  }),

  getNovelVoice: defineAction({
    description:
      "小説の読み上げ設定と、章ごとの音声生成状態を返します。本文ページの設定欄の「音声設定」から開く設定ウィンドウと、ヘッダーの章の音声生成・再生ボタン、目次の各章セル・全章の音声生成ボタンが使います。設定は未設定か生成するボイスの選択で、SEは指定できません。話し方 style・速さ speed（既定1.30）・seed・読み辞書 reading・感情付け emotion（inherit=全体設定に従う）は通常のキャラと同じように指定できます。voice_id が空なら未設定で、生成・再生ボタンは出ません。章本文は約500字を目安に、段落・文の境目で小分けして1塊ずつ生成し（chapters[].chunks。500字ちょうどでは切らず文の終わりまで読み切るため、塊は目安を超えることがあります。シーンの境目では必ず塊を分け、短いシーンはそのシーンだけの塊になります）、出来た塊から順に連続再生できます。chunks[].status は none/queued/running/ready/stale（本文が変わった、または旧形式の塊。再生成できる）/failed、job_status は生成仕事の状態（none/queued/running。既存音声がある塊の再生成中も status は既存音声側を保つため、生成待ち・生成中はこちらで分かります）、heading は塊本文の先頭行（章タイトルを除く）、lines は塊本文の行数（章タイトルと空行を除く）で、生成ボタンで開く生成ウィンドウに生成予定・済みの塊の見出しと行数をセルで並べるために使います。gap_after_ms は次の塊へ移る時に空ける間（境目の強さで180〜950ミリ秒）です。scene_index は章の中で何番目のシーンか（0始まり）、scene_start はシーンの分かれ目の塊（そのシーンの最初の塊）かどうか、chapters[].total_scenes は本文のある生成済みシーンの数で、フッターの番号表示と「次へ」移動をシーン単位にする（全体設定の「小説の再生表示」がシーン分けの時）ために使います。章が無い作品は全体で1章分（chapter_no=null）になります。生成済み音声は保持期限で消えません。",
    request: z.object({ novel_id: z.number().int().positive() }),
    response: z.object({
      enabled: z.boolean(),
      tool_available: z.boolean(),
      voice_id: z.string(),
      style: z.string(),
      speed: z.number(),
      seed: z.number().nullable(),
      reading: z.array(readingEntry),
      emotion: z.enum(["inherit", "off", "weak", "standard"]),
      global_emotion: z.enum(["off", "weak", "standard"]),
      speed_samples: z.array(z.object({ speed: z.number(), url: z.string() })),
      voices: z.array(voiceOut),
      chapters: z.array(
        z.object({
          chapter_no: z.number().nullable(),
          label: z.string(),
          total_chunks: z.number(),
          ready_count: z.number(),
          queued_count: z.number(),
          failed_count: z.number(),
          total_chars: z.number(),
          total_scenes: z.number(),
          chunks: z.array(
            z.object({
              index: z.number(),
              status: z.enum(["none", "queued", "running", "ready", "stale", "failed"]),
              job_status: z.enum(["none", "queued", "running"]),
              audio_url: z.string().nullable(),
              duration_ms: z.number(),
              chars: z.number(),
              heading: z.string(),
              lines: z.number(),
              start_snippet: z.string(),
              gap_after_ms: z.number(),
              scene_index: z.number(),
              scene_start: z.boolean(),
              error_kind: z.string(),
            }),
          ),
        }),
      ),
    }),
    privileged: [privileged.checkVoiceAvailability],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const settings = await readVoiceSettings(db);
      const availability = await checkVoiceAvailability(ctx, db);
      const state = await novelVoiceState(ctx, db, args.novel_id);
      if (!state) throw new Error("小説が見つかりません");
      const profile = state.profile ?? emptyNovelVoiceProfile();
      const currentVoice = availability.voices.find((v) => v.id === profile.voice.id);
      return {
        enabled: settings.enabled,
        tool_available: availability.toolAvailable,
        voice_id: profile.voice.id,
        style: profile.style,
        speed: profile.speed,
        seed: profile.seed,
        reading: Object.entries(profile.reading).map(([from, to]) => ({ from, to })),
        emotion: profile.emotion,
        global_emotion: settings.emotion,
        speed_samples: currentVoice ? await voiceSpeedSampleUrls(ctx, db, currentVoice) : [],
        voices: await voicesOut(ctx, db, availability.voices),
        chapters: state.chapters,
      };
    },
  }),

  saveNovelVoice: defineAction({
    description:
      "小説の読み上げ設定を保存します。voice_id を空にすると未設定に戻り、ヘッダー・目次の生成・再生ボタンは出なくなり、生成待ちの仕事は取り消されます（生成済み音声は残ります）。SEは指定できません。話し方 style・速さ speed・seed・読み辞書 reading・感情付け emotion（inherit=全体設定に従う）は通常のキャラと同じ指定です。設定を変えても生成済みの塊は作り直されず、新規生成分と再生成（force）から効きます。",
    request: z.object({
      novel_id: z.number().int().positive(),
      voice_id: z.string().trim().max(64),
      style: z.string().trim().max(200),
      speed: z.number().min(0.25).max(4),
      seed: z.number().int().min(0).max(999999999).nullable(),
      reading: z.array(readingEntry).max(100),
      emotion: z.enum(["inherit", "off", "weak", "standard"]),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.novels).where(eq(schema.novels.id, args.novel_id));
      if (!rows[0]) throw new Error("小説が見つかりません");
      if (args.voice_id) {
        const voiceRows = await db.select().from(schema.voices).where(eq(schema.voices.id, args.voice_id));
        if (!voiceRows[0]) throw new Error("選んだ声が登録されていません");
      }
      const reading: Record<string, string> = {};
      for (const e of args.reading) reading[e.from] = e.to;
      const profile = {
        v: 1 as const,
        voice: { kind: "assigned" as const, id: args.voice_id },
        style: args.style,
        speed: args.speed,
        seed: args.seed,
        reading,
        emotion: args.emotion,
      };
      await db
        .update(schema.novels)
        .set({ voiceProfileJson: JSON.stringify(profile) })
        .where(eq(schema.novels.id, args.novel_id));
      if (!args.voice_id) await cancelPendingNovelVoiceJobs(db, args.novel_id);
      invalidateScopedQueries(ctx, [["novel-voice", args.novel_id], ["queue"]]);
      return { ok: true };
    },
  }),

  requestNovelVoice: defineAction({
    description:
      "小説の読み上げ生成を依頼します。chapter_no を指定するとその章だけ（章が無い作品は null で全体）、省略すると全章が対象です。章本文は約500字を目安に段落・文の境目で小分けして1塊ずつ生成し（文の途中では切らず、シーンの境目では必ず塊を分け、合成も文単位で間は区切りの強さで変えます）、出来た塊から順に再生できます。生成済み（本文が同じ）・生成待ちの塊は飛ばし、本文が変わった塊（stale）と失敗した塊は作り直します。force=true の時だけ生成済みも作り直します（声・速さ等の設定変更後の再生成用。ただし生成ウィンドウの「まとめて生成する」ボタンは force を付けず、まだ生成していない分だけを生成します）。chunk_index を chapter_no と一緒に指定するとその塊だけを対象にし、生成済みでも作り直します（生成ウィンドウの各セルの再生成。生成ボタン自体は生成ウィンドウを開くだけで、生成はウィンドウの「まとめて生成する」か各セルの再生成で始まります）。全体OFF・ツール無し・音声設定が未設定の場合は拒否します。1章で数千〜1万字を超えるため、全章分は生成に長く掛かります（塊ごとに進み、途中で止めても出来た分は残ります）。",
    request: z.object({
      novel_id: z.number().int().positive(),
      chapter_no: z.number().int().positive().nullable().optional(),
      chunk_index: z.number().int().nonnegative().optional(),
      force: z.boolean().optional(),
    }),
    response: z.object({ created: z.number(), skipped: z.number() }),
    privileged: [privileged.checkVoiceAvailability, privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      if (args.chunk_index !== undefined && args.chapter_no === undefined) {
        throw new Error("塊を指定する場合は章も指定してください");
      }
      const result = await createNovelVoiceJobs(ctx, db, {
        novelId: args.novel_id,
        chapterNo: args.chapter_no,
        chunkIndex: args.chunk_index,
        force: args.force === true,
      });
      if (result.created > 0) {
        await kickMediator(ctx, db, 0, { force: true, dedupeKey: dedupeBucketKey("chara-mediator-voice") });
        invalidateScopedQueries(ctx, [["novel-voice", args.novel_id], ["queue"]]);
      }
      return result;
    },
  }),

};
