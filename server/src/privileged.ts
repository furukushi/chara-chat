// Privileged (host-side) handlers for キャラクターチャット.
//
// resolveHostAddresses: 取り込み時の画像取得（server/src/images-fetch.ts の
// fetchImageBytesDetailed）が、取得先ホスト名の名前解決を内部アドレス遮断の判定に
// 使うための口。アクションのワーカーからは Node/Bun のホストモジュール
// （node:dns）を import できないため、名前解決だけをここへ置く。判定そのもの
// （解決先アドレスがプライベート／ループバック／リンクローカル／予約済みか）
// は actions.ts 側で行う。解決に失敗・超過した場合は ok=false を返し、
// 呼び出し側は取得しない側へ倒す（fail closed）。
//
// resolveMediatorPaths（公開リポジトリ向け対策1）: 仲介手順文
// （mediator.ts の MEDIATOR_MESSAGE）に埋め込まれていた環境固有の絶対パスを、
// 環境変数で上書き可能にするための解決口。環境変数の読み取りとパスの存在
// 確認はホスト側でしかできないため、解決そのものをここへ置き、アクション
// 側は結果の文字列だけを受け取って手順文へ差し込む。解決の優先順位は
// 「環境変数（CHARA_CHAT_ 接頭辞）→ この環境の既存パス（存在すれば）→
// 汎用的なデフォルト」。この環境では既存パスがそのまま返るため、従来の
// 動作は変わらない。
//
// checkEngineAvailability: 生成AI（Antigravity CLI / Claude Code /
// GitHub Copilot / Codex CLI / Gemini API）がこの環境で実行できるかの判定口。解決済み
// バイナリが見つかるか（パスなら実在確認、コマンド名だけなら PATH 上を
// 探す）と、認証情報ファイル（~/.claude/.credentials.json /
// ~/.copilot/config.json / ~/.codex/auth.json。環境変数で上書きされた
// 場合はそのパス）が在るかを真偽値で返す。認証情報の中身は読まない。
// 設定画面を開いた時点で getGlobalSettings が一緒に返し、未導入・
// 未ログインのエンジンが選択されている時に赤色警告を出すために使う
// （選択していないAIの警告は出さない。選択自体は禁止しない）。
// Muse は常時実行可能として扱うため対象外。
//
// synthesizeVoiceSample / synthesizeVoiceSpeedSamples: キャラ音声設定で選んだ声のサンプル（固定文
// 「ボイスのサンプルです」と、速度別の「速度nの読み上げです」）を
// アダプタ契約で直接合成する口。速度別は選べる全速度分を1回の
// アダプタ起動でまとめて合成する。成果物はアクション側が blobs へ
// 固定保存し、以降は即時再生する。吹き出し音声の仲介経路とは別で、
// LLM の文脈に音声データを通すことはない。
//
// キャラクター自動作成の下書き画像は、ここでは扱わない。特権側の
// 実行環境は仲介（Muse）側とファイルシステムが分離しており、
// ホーム配下・/tmpへ書いても仲介側にはファイルが存在せず、自Space
// 配下は特権側から読み取り専用（EROFS）のため、ファイルパスでは
// 画像を渡せない（2026-12-24実測。「画像ファイルは開けなかった」の
// 原因）。blob URLも相対パス（./blobs/...）で仲介のシェルからは
// 取得できなかったため、生成材料の画像は actions-character-create.ts
// がサーバ側推論（ctx.inference の画像入力）で外見要点を抽出し、
// テキストとして生成プロンプトへ渡す。
//
// cropImage: JSON取り込みで画像URLから取得した画像へ、保持JSONに
// 保存されたトリミング範囲（元画像に対する割合）を適用して
// 512×512 の JPEG に切り抜く口。画像の復号・切り抜き・再符号化は
// アクションのワーカーではできないため、ffmpeg をここで実行する。
// ffmpeg が無い環境では ok=false を返し、呼び出し側は取得した画像を
// そのまま使う（取り込み自体は止めない）。入力は標準入力のバイト列
// だけで、範囲の数値は検証済みの割合を固定のフィルタ文字列へ埋め込む
// （シェルは経由しない）。
//
// checkAvatarManagerAvailability: 連携先の
// アバター管理ツール（アバター総合管理アプリ）がこの実行環境にあるかの
// 判定口。連携先スペースの slug（環境変数
// CHARA_CHAT_AVATAR_MANAGER_SLUG、または env-defaults.ts の既定値）が
// 設定されていれば利用可とする。slug は取り込む Muse が実在する
// アバター管理Spaceを特定した上で設定するもので、その設定自体が
// 連携先の宣言になる。特権側の実行環境からは他Spaceのフォルダ
// （~/workspace/ts-spaces/<slug>）が見えないため、フォルダの実在では
// 判定しない（見えないことを「無い」と誤判定し、設定済みでも
// グレーアウトのままになるため）。未指定（空）の環境では
// 「アバター管理から一括取り込み」等を選択できない形
// （グレーアウト）で出し、説明は「アバター管理ツールが必要です」
// だけにする（全体設定には連携先設定の依頼文を表示する）。
//
// checkVoiceAvailability: 音声生成ツール
// （第一版は irodori-cpu＋同梱アダプタ tools/tts-adapter-irodori.py）
// がこの環境で使えるかと、登録済み声ファイルが声フォルダに在るかの
// 判定口。声フォルダに在る .voice.gguf の一覧も返し、未登録の声
// （その環境で既に読み上げに使っている声など）を各環境で任意に
// 登録できるようにする（声そのものは
// コードに埋め込まない）。環境差はホスト側アダプタの入出力契約で吸収し、別ツール
// 環境は環境変数 CHARA_CHAT_TTS_CMD で同じ契約のアダプタへ差し替える
// （その場合はアダプタ自体の実在で利用可能と判定する）。声フォルダは
// CHARA_CHAT_VOICE_DIR → 既存パス（~/workspace/irodori-voice）→
// 汎用デフォルト。ツール無し環境では画面でグレーアウト＋「音声生成
// ツールが必要です」とし、サーバ側でも生成を拒否する。
//
// Claude の長期トークン: 生成用設定フォルダへ
// ~/.claude/.credentials.json を毎回上書きコピーする運用は、更新用
// トークンのローテーションと競合して更新が失敗し、アクセストークンの
// 寿命（約8時間）でログイン切れになっていた。対策として、claude
// setup-token で発行した1年有効の長期トークンを
// ~/.config/chara-chat/claude-oauth-token（環境変数
// CHARA_CHAT_CLAUDE_OAUTH_TOKEN_PATH で上書き可能）に置き、仲介手順が
// 生成コマンドへ CLAUDE_CODE_OAUTH_TOKEN として渡す形に切り替えた。
// トークンファイルがある環境では credentials.json の上書きコピーを
// やめ、無い環境では従来通りコピーする（mediator.ts 参照）。ここでは
// トークンファイルのパス解決（resolveMediatorPaths）と、Claude の認証
// 有無判定（credentials.json かトークンファイルのどちらかがあれば有り）
// を担う。トークンの値そのものは読まない・返さない。

import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, join, resolve, sep } from "node:path";
import {
  DEFAULT_ANTIGRAVITY_BIN,
  DEFAULT_AVATAR_MANAGER_SLUG,
  DEFAULT_DECLARED_VOICES,
  DEFAULT_GEMINI_HELPER_PATH,
  DEFAULT_IRODORI_BIN,
  DEFAULT_IRODORI_MODEL,
  DEFAULT_VOICE_DIR,
  DEFAULT_VOICE_DIR_FIXED,
  declaredSpacePathForSlug,
  resolveDeclaredVoiceDir,
} from "./env-defaults";

export const privileged = definePrivilegedContracts({
  resolveHostAddresses: {
    request: z.object({
      // 解決するホスト名（IP リテラルは呼び出し側で判定済みのため渡ってこない）。
      hostname: z.string().min(1).max(253),
    }),
    response: z.object({
      // 解決できたかどうか。false は失敗・タイムアウト（アドレスは空）。
      ok: z.boolean(),
      // 解決先アドレス（IPv4 / IPv6 の文字列）の一覧。
      addresses: z.array(z.string().max(64)).max(64),
    }),
  },

  cropImage: {
    request: z.object({
      // 取得した画像のバイト列（base64。取得上限6MB分まで）。
      image_base64: z.string().min(1).max(8_100_000),
      // トリミング範囲（元画像の幅・高さに対する割合）。
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
      width: z.number().gt(0).max(1),
      height: z.number().gt(0).max(1),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().max(500),
      // 切り抜き結果（512×512 JPEG の base64）。失敗時は空。
      image_base64: z.string().max(2_000_000),
    }),
  },

  resolveMediatorPaths: {
    request: z.object({
      // 自アプリの slug（同梱アダプタの場所解決用。省略可）。
      slug: z.string().max(128).optional(),
    }),
    response: z.object({
      // Claude Code バイナリ（環境変数 CHARA_CHAT_CLAUDE_BIN）。
      claude_bin: z.string().min(1).max(1024),
      // 生成専用の設定フォルダ（CHARA_CHAT_CLAUDE_CONFIG_DIR）。
      config_dir: z.string().min(1).max(1024),
      // 認証情報のコピー元（CHARA_CHAT_CREDENTIALS_PATH）。
      credentials_path: z.string().min(1).max(1024),
      // 長期トークン（setup-token）の保存先
      // （CHARA_CHAT_CLAUDE_OAUTH_TOKEN_PATH。既定は
      // ~/.config/chara-chat/claude-oauth-token）。値そのものは
      // 返さず、パスのみを仲介手順へ渡す。
      claude_oauth_token_path: z.string().min(1).max(1024),
      // 仕事ごとの作業フォルダの親（CHARA_CHAT_RUNTIME_DIR）。
      runtime_dir: z.string().min(1).max(1024),
      // Claude Code の実行時カレントフォルダ（CHARA_CHAT_WORK_DIR）。
      work_dir: z.string().min(1).max(1024),
      // GitHub Copilot CLI バイナリ（環境変数 CHARA_CHAT_COPILOT_BIN）。
      copilot_bin: z.string().min(1).max(1024),
      // 生成専用の COPILOT_HOME（CHARA_CHAT_COPILOT_HOME）。
      copilot_home: z.string().min(1).max(1024),
      // Copilot 認証情報のコピー元（CHARA_CHAT_COPILOT_CREDENTIALS_PATH）。
      copilot_credentials_path: z.string().min(1).max(1024),
      // Codex CLI バイナリ（環境変数 CHARA_CHAT_CODEX_BIN）。
      codex_bin: z.string().min(1).max(1024),
      // 生成専用の CODEX_HOME（CHARA_CHAT_CODEX_HOME）。
      codex_home: z.string().min(1).max(1024),
      // Codex 認証情報のコピー元（CHARA_CHAT_CODEX_CREDENTIALS_PATH）。
      codex_credentials_path: z.string().min(1).max(1024),
      // Gemini 生成アダプタの起動コマンド（環境変数
      // CHARA_CHAT_GEMINI_ADAPTER_PATH で明示指定されたパス、または
      // 自アプリ同梱 tools/gemini-generate.py を python3 で起動する形。
      // どちらも見つからなければ空文字）。
      gemini_cmd: z.string().max(1024),
      // Gemini APIキーファイル（CHARA_CHAT_GEMINI_API_KEY_PATH。既定は
      // ~/.config/chara-chat/gemini-api-key）。値そのものは返さず、
      // パスのみを仲介手順へ渡す。
      gemini_api_key_path: z.string().min(1).max(1024),
      // Gemini 接続ヘルパー（CHARA_CHAT_GEMINI_HELPER_PATH、次点で
      // env-defaults.ts の宣言既定値。どちらも無ければ空文字＝
      // 直接API経路）。指定が在る環境ではアダプタがそれを優先し、
      // 無い環境では環境変数キー等で直接APIを呼ぶ。パスのみを
      // 仲介手順へ渡す。
      gemini_helper_path: z.string().max(1024),
      // Antigravity 生成アダプタの起動コマンド（環境変数
      // CHARA_CHAT_ANTIGRAVITY_ADAPTER_PATH で明示指定されたパス、
      // または自アプリ同梱 tools/antigravity-generate.py を python3
      // で起動する形。どちらも見つからなければ空文字）。
      antigravity_cmd: z.string().max(1024),
      // Antigravity CLI（agy）バイナリ（環境変数
      // CHARA_CHAT_ANTIGRAVITY_BIN → 宣言既定値 → ~/.local/bin/agy
      // → コマンド名 "agy"）。アダプタへ --bin で渡す。
      antigravity_bin: z.string().min(1).max(1024),
      // 連携先（アバター総合管理）のスペース slug
      // （CHARA_CHAT_AVATAR_MANAGER_SLUG で指定。未指定時は空文字＝
      // 連携先なし）。
      avatar_manager_slug: z.string().max(128),
      // 音声アダプタの起動コマンド（CHARA_CHAT_TTS_CMD。未設定時は
      // 同梱アダプタを python3 で起動する形。アダプタが見つからな
      // ければ空文字）。
      tts_cmd: z.string().max(1024),
      // 声ファイルのフォルダ（CHARA_CHAT_VOICE_DIR）。
      voice_dir: z.string().min(1).max(1024),
    }),
  },

  checkVoiceAvailability: {
    request: z.object({
      slug: z.string().max(128).optional(),
      // 声フォルダからの相対名の一覧（登録済み声の実在確認用）。
      voice_files: z.array(z.string().max(256)).max(64),
    }),
    response: z.object({
      // アダプタが使える形で揃っているか（同梱アダプタの場合は
      // irodori-cpu バイナリの実在も含む）。
      tool_available: z.boolean(),
      adapter_available: z.boolean(),
      irodori_available: z.boolean(),
      ffmpeg_available: z.boolean(),
      tts_cmd: z.string().max(1024),
      voice_dir: z.string().min(1).max(1024),
      files: z.array(z.object({ file_name: z.string().max(256), exists: z.boolean() })).max(64),
      // 声フォルダ直下に在る .voice.gguf の一覧（未登録の声の発見用。
      // 登録済みかどうかはアクション側で照合する）。
      present_files: z.array(z.string().max(256)).max(64),
    }),
  },

  // synthesizeVoiceSample: 声ごとの固定
  // サンプル文をアダプタ契約で1件だけ合成し、成果物を base64 で
  // 返す口。吹き出し音声と違い仲介（LLM）を経由しないため、短い
  // 固定文の成果物（数KB〜数百KB）を直接受け渡す。合成は声ごとに
  // 1回だけ行い、結果はアクション側が blobs へ固定保存する。
  synthesizeVoiceSample: {
    request: z.object({
      slug: z.string().max(128).optional(),
      voice_id: z.string().min(1).max(64),
      // 声フォルダからの相対名（../ や絶対パスは拒否する）。
      voice_file: z.string().min(1).max(256),
      text: z.string().min(1).max(100),
      seed: z.number().int().min(0).max(2147483647),
      bitrate_kbps: z.number().int().min(8).max(320),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().max(500),
      mime: z.string().max(64),
      duration_ms: z.number().int().min(0),
      audio_base64: z.string().max(4000000),
    }),
  },

  // synthesizeVoiceSpeedSamples: 速度別
  // サンプル（「速度nの読み上げです」）を選べる速度の不足分だけ
  // まとめて合成し、速度ごとに成果物を base64 で返す口。アダプタを
  // 速度ごとに起動し直さず、1回の起動で全件を処理する。
  synthesizeVoiceSpeedSamples: {
    request: z.object({
      slug: z.string().max(128).optional(),
      voice_id: z.string().min(1).max(64),
      voice_file: z.string().min(1).max(256),
      seed: z.number().int().min(0).max(2147483647),
      bitrate_kbps: z.number().int().min(8).max(320),
      items: z
        .array(
          z.object({
            // 速度を100倍した整数（70〜140、5刻み）。
            speed_x100: z
              .number()
              .int()
              .min(70)
              .max(140)
              .refine((v) => v % 5 === 0),
            text: z.string().min(1).max(100),
          }),
        )
        .min(1)
        .max(15),
    }),
    response: z.object({
      results: z
        .array(
          z.object({
            speed_x100: z.number().int().min(70).max(140),
            ok: z.boolean(),
            error: z.string().max(500),
            mime: z.string().max(64),
            duration_ms: z.number().int().min(0),
            audio_base64: z.string().max(4000000),
          }),
        )
        .max(15),
    }),
  },

  checkAvatarManagerAvailability: {
    request: z.object({}),
    response: z.object({
      // 連携先（アバター総合管理）のスペースがこの環境にあるか。
      available: z.boolean(),
    }),
  },

  checkEngineAvailability: {
    request: z.object({
      // 自アプリの slug（同梱 Gemini アダプタの場所解決用。省略可）。
      slug: z.string().max(128).optional(),
    }),
    response: z.object({
      // binary: 解決済みバイナリが見つかるか。credentials: 認証情報
      // ファイルが在るか（中身は読まない。ログイン切れまでは分からない）。
      claude: z.object({ binary: z.boolean(), credentials: z.boolean() }),
      copilot: z.object({ binary: z.boolean(), credentials: z.boolean() }),
      codex: z.object({ binary: z.boolean(), credentials: z.boolean() }),
      // Gemini: binary は同梱アダプタの有無、credentials はAPIキー
      // （環境変数 GEMINI_API_KEY / GOOGLE_API_KEY かキーファイル）
      // か接続ヘルパー（実在、または宣言既定値）の有無。
      // 中身は読まない。
      gemini: z.object({ binary: z.boolean(), credentials: z.boolean() }),
      // Antigravity CLI: binary は同梱アダプタと agy バイナリ
      // （宣言既定値を含む）の有無、credentials は認証情報ファイル
      // （~/.gemini/antigravity-cli/antigravity-oauth-token 系）の
      // 有無。中身は読まない。
      antigravity: z.object({ binary: z.boolean(), credentials: z.boolean() }),
    }),
  },
});

const DNS_LOOKUP_TIMEOUT_MS = 10_000;

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async resolveHostAddresses(args) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const addresses = await Promise.race([
        lookup(args.hostname, { all: true, verbatim: true }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("dns lookup timeout")), DNS_LOOKUP_TIMEOUT_MS);
        }),
      ]);
      return { ok: true, addresses: addresses.map((a) => a.address) };
    } catch {
      return { ok: false, addresses: [] };
    } finally {
      if (timer) clearTimeout(timer);
    }
  },

  async cropImage(args) {
    const fail = (error: string) => ({ ok: false, error: error.slice(0, 500), image_base64: "" });
    if (args.x + args.width > 1.000001 || args.y + args.height > 1.000001) {
      return fail("トリミング範囲が画像の外です");
    }
    const input = Buffer.from(args.image_base64, "base64");
    if (input.length === 0 || input.length > 6_000_000) return fail("画像データが不正です");
    const isSupportedImage =
      (input.length >= 3 && input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff) ||
      (input.length >= 8 && input[0] === 0x89 && input[1] === 0x50 && input[2] === 0x4e && input[3] === 0x47) ||
      (input.length >= 6 && input[0] === 0x47 && input[1] === 0x49 && input[2] === 0x46 && input[3] === 0x38) ||
      (input.length >= 12 &&
        input[0] === 0x52 && input[1] === 0x49 && input[2] === 0x46 && input[3] === 0x46 &&
        input[8] === 0x57 && input[9] === 0x45 && input[10] === 0x42 && input[11] === 0x50);
    if (!isSupportedImage) return fail("対応していない画像形式です");
    // 範囲の割合は検証済みの数値だけを固定小数で埋め込む。
    const f = (n: number) => n.toFixed(6);
    // 透過部分はアプリ内のトリミング保存（canvas の白地）と同じく白で
    // 埋める。EXIF の回転情報は ffmpeg が切り抜き前に適用するため、
    // iw / ih は表示向きの寸法になり、割合はそのまま使える。
    const filter =
      `[0:v]crop=w='max(2,floor(iw*${f(args.width)}))':h='max(2,floor(ih*${f(args.height)}))'` +
      `:x='floor(iw*${f(args.x)})':y='floor(ih*${f(args.y)})',` +
      `scale=512:512:flags=lanczos,format=rgba[fg];` +
      `color=c=white:s=512x512:r=1[bg];[bg][fg]overlay=shortest=1,format=yuvj420p[out]`;
    try {
      const stdout = await new Promise<Buffer>((resolvePromise, reject) => {
        const child = spawn(resolveExecutable("ffmpeg") ?? "ffmpeg", [
          "-v", "error",
          "-protocol_whitelist", "pipe",
          "-i", "pipe:0",
          "-frames:v", "1",
          "-filter_complex", filter,
          "-map", "[out]",
          "-f", "image2pipe",
          "-vcodec", "mjpeg",
          "-q:v", "3",
          "pipe:1",
        ]);
        const chunks: Buffer[] = [];
        let total = 0;
        let err = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("画像の切り抜きがタイムアウトしました"));
        }, 30_000);
        child.stdout.on("data", (d: Buffer) => {
          total += d.length;
          if (total > 1_500_000) {
            clearTimeout(timer);
            child.kill("SIGKILL");
            reject(new Error("切り抜き結果が大きすぎます"));
            return;
          }
          chunks.push(d);
        });
        child.stderr.on("data", (d: Buffer) => {
          err = (err + d.toString()).slice(-2000);
        });
        child.on("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (code === 0) resolvePromise(Buffer.concat(chunks));
          else reject(new Error(err.trim() || `ffmpeg が終了コード ${code} で失敗しました`));
        });
        child.stdin.on("error", () => {
          /* ffmpeg が先に終了した場合の EPIPE は close 側で扱う */
        });
        child.stdin.end(input);
      });
      if (stdout.length === 0) return fail("切り抜き結果が空でした");
      return { ok: true, error: "", image_base64: stdout.toString("base64") };
    } catch (e) {
      return fail(e instanceof Error ? e.message : "画像の切り抜きに失敗しました");
    }
  },

  async resolveMediatorPaths(args) {
    return { ...resolvePaths(args.slug), ...resolveVoicePaths(args.slug), ...resolveGeminiPaths(args.slug), ...resolveAntigravityPaths(args.slug) };
  },


  async checkVoiceAvailability(args) {
    const v = resolveVoicePaths(args.slug);
    return {
      tool_available: v.tool_available,
      adapter_available: v.adapter_available,
      irodori_available: v.irodori_available,
      ffmpeg_available: binaryExists("ffmpeg"),
      tts_cmd: v.tts_cmd,
      voice_dir: v.voice_dir,
      files: args.voice_files.map((file_name) => ({
        file_name,
        // 声フォルダの外を指す相対名（../ 等）は実在しない扱いにする。
        // 宣言既定値の声フォルダで、宣言された声ファイルは、
        // privileged 側からフォルダが見えなくても在るものとする。
        exists:
          file_name !== "" &&
          !file_name.includes("..") &&
          !file_name.startsWith("/") &&
          (existsSync(join(v.voice_dir, file_name)) ||
            // 声フォルダが privileged 側から見えない環境では、
            // 自Space内 voices/ のコピーが在れば在るものとする。
            (() => {
              const mirror = resolveBundledVoicesDir(
                args.slug,
                process.env.HOME?.trim() || homedir(),
              );
              return mirror !== "" && existsSync(join(mirror, file_name));
            })() ||
            (v.voice_dir_declared &&
              DEFAULT_DECLARED_VOICES.some((d) => d.fileName === file_name))),
      })),
      present_files: (() => {
        const listed = listVoiceFiles(v.voice_dir);
        if (listed) return listed;
        // 声フォルダが見えない環境では、自Space内 voices/ のコピー
        // 一覧と宣言された声ファイルを在るものとして返す
        // （未登録一覧・登録の入口になる）。
        const mirror = resolveBundledVoicesDir(
          args.slug,
          process.env.HOME?.trim() || homedir(),
        );
        const fromMirror = mirror ? (listVoiceFiles(mirror) ?? []) : [];
        const declared = v.voice_dir_declared
          ? DEFAULT_DECLARED_VOICES.map((d) => d.fileName)
          : [];
        return [...new Set([...fromMirror, ...declared])].sort().slice(0, 64);
      })(),
    };
  },

  async synthesizeVoiceSample(args) {
    const [result] = await synthesizeVoiceSampleItems({
      slug: args.slug,
      voiceId: args.voice_id,
      voiceFile: args.voice_file,
      seed: args.seed,
      bitrateKbps: args.bitrate_kbps,
      items: [{ jobId: 1, text: args.text, speed: 1 }],
    });
    return result ?? {
      ok: false,
      error: "サンプル合成に失敗しました",
      mime: "",
      duration_ms: 0,
      audio_base64: "",
    };
  },

  async synthesizeVoiceSpeedSamples(args) {
    const results = await synthesizeVoiceSampleItems({
      slug: args.slug,
      voiceId: args.voice_id,
      voiceFile: args.voice_file,
      seed: args.seed,
      bitrateKbps: args.bitrate_kbps,
      items: args.items.map((item) => ({
        jobId: item.speed_x100,
        text: item.text,
        speed: item.speed_x100 / 100,
      })),
    });
    return {
      results: args.items.map((item, index) => ({
        speed_x100: item.speed_x100,
        ...(results[index] ?? {
          ok: false,
          error: "サンプル合成に失敗しました",
          mime: "",
          duration_ms: 0,
          audio_base64: "",
        }),
      })),
    };
  },

  async checkAvatarManagerAvailability() {
    const slug = resolvePaths().avatar_manager_slug;
    // 設定済みの slug 自体が連携先の宣言（冒頭コメント参照）。
    // 未指定の空文字や、slug として不正な値は「無い」扱い＝連携先なし。
    return { available: /^[a-z0-9][a-z0-9-]*$/.test(slug) };
  },

  async checkEngineAvailability(args) {
    const paths = resolvePaths(args.slug);
    // 認証有無は、本体のログイン情報か、生成専用フォルダへコピー済みの
    // 認証情報のどちらかがあれば有りとする。生成は専用フォルダ側の
    // コピーで実行され、仲介が毎回本体から上書きコピーするため、
    // コピーが在る環境はログイン設定済みとして扱える（本体側の
    // ファイルが見えない実行環境でも、設定済みなのに未ログインと
    // 誤警告しないため）。中身は読まない。
    const check = (bin: string, credentialsPaths: string[]) => ({
      binary: binaryExists(bin),
      credentials: credentialsPaths.some((p) => existsSync(p)),
    });
    return {
      // Claude は長期トークンファイルだけの環境（本体へログインして
      // いない等）でも生成できるため、それも有りとする。
      claude: check(paths.claude_bin, [
        paths.credentials_path,
        paths.claude_oauth_token_path,
        join(paths.config_dir, ".credentials.json"),
      ]),
      copilot: check(paths.copilot_bin, [
        paths.copilot_credentials_path,
        join(paths.copilot_home, "config.json"),
      ]),
      codex: check(paths.codex_bin, [
        paths.codex_credentials_path,
        join(paths.codex_home, "auth.json"),
      ]),
      antigravity: (() => {
        const a = resolveAntigravityPaths(args.slug);
        const home = process.env.HOME?.trim() || homedir();
        return {
          binary: a.antigravity_cmd !== "" && (binaryExists(a.antigravity_bin) || a.antigravity_declared),
          credentials: [
            join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"),
            join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
          ].some((p) => existsSync(p)),
        };
      })(),
      gemini: {
        binary: resolveGeminiPaths(args.slug).gemini_cmd !== "",
        credentials:
          Boolean(process.env.GEMINI_API_KEY?.trim()) ||
          Boolean(process.env.GOOGLE_API_KEY?.trim()) ||
          existsSync(paths.gemini_api_key_path) ||
          (paths.gemini_helper_path !== "" && existsSync(paths.gemini_helper_path)) ||
          // 宣言既定値のヘルパーは、privileged 側からファイルが
          // 見えなくても認証情報ありとする（宣言は実在と生成を
          // 確認した環境でだけ書かれる前提。Antigravity の宣言と
          // 同じ扱い）。
          paths.gemini_helper_declared,
      },
    };
  },
});

interface VoiceSampleSynthesisItem {
  jobId: number;
  text: string;
  speed: number;
}

interface VoiceSampleSynthesisResult {
  ok: boolean;
  error: string;
  mime: string;
  duration_ms: number;
  audio_base64: string;
}

/**
 * サンプル文（固定サンプル1件、または速度別サンプル複数件）を
 * アダプタ契約でまとめて合成する。結果は入力と同じ順で返し、
 * 一部だけ失敗した場合はその件だけ ok=false になる。
 */
async function synthesizeVoiceSampleItems(args: {
  slug?: string;
  voiceId: string;
  voiceFile: string;
  seed: number;
  bitrateKbps: number;
  items: VoiceSampleSynthesisItem[];
}): Promise<VoiceSampleSynthesisResult[]> {
  const fail = (error: string): VoiceSampleSynthesisResult => ({
    ok: false,
    error: error.slice(0, 500),
    mime: "",
    duration_ms: 0,
    audio_base64: "",
  });
  const failAll = (error: string) => args.items.map(() => fail(error));
  const v = resolveVoicePaths(args.slug);
  if (!v.tool_available || !v.tts_cmd) return failAll("音声生成ツールが必要です");
  // 声フォルダが privileged 側から見えない環境（自Space外の固定
  // フォルダ等）では、自Space内 voices/ のコピーで合成する。
  // 表示・仲介生成の正本は voice_dir のままで、ここはサンプル
  // 合成だけの受け口。
  const mirrorDir = resolveBundledVoicesDir(
    args.slug,
    process.env.HOME?.trim() || homedir(),
  );
  const sampleVoiceDir = existsSync(join(v.voice_dir, args.voiceFile))
    ? v.voice_dir
    : mirrorDir && existsSync(join(mirrorDir, args.voiceFile))
      ? mirrorDir
      : v.voice_dir_declared &&
          DEFAULT_DECLARED_VOICES.some((d) => d.fileName === args.voiceFile)
        ? v.voice_dir
        : "";
  if (
    args.voiceFile.includes("..") ||
    args.voiceFile.startsWith("/") ||
    sampleVoiceDir === ""
  ) {
    return failAll("声ファイルがありません");
  }
  const outputDir = await mkdtemp(join(tmpdir(), "chara-voice-sample-"));
  try {
    const input = JSON.stringify({
      schema_version: 1,
      output_dir: outputDir,
      voice_dir: sampleVoiceDir,
      bitrate_kbps: args.bitrateKbps,
      items: args.items.map((item) => ({
        job_id: item.jobId,
        sentences: [item.text],
        pause_ms: 500,
        voice_id: args.voiceId,
        voice_file: args.voiceFile,
        instructions: "",
        speed: item.speed,
        seed: args.seed,
      })),
    });
    // tts_cmd は同梱アダプタ（python3 <path>）か、環境変数で差し替え
    // られた利用者自身のアダプタコマンド。仲介がシェルで実行するのと
    // 同じ形で起動し、入力は標準入力のJSONだけを渡す（本文を
    // シェル引数にしない）。
    const stdout = await new Promise<string>((resolvePromise, reject) => {
      const child = spawn(v.tts_cmd, {
        shell: true,
        // 解決済みの irodori-cpu パスをアダプタへ明示する
        // （アダプタ側の探索が privileged 側の狭い PATH・
        // 見えないホーム配下で失敗しないように）。
        env: {
          ...process.env,
          CHARA_CHAT_IRODORI_BIN: v.irodori_bin,
          ...(v.irodori_model
            ? { CHARA_CHAT_IRODORI_MODEL: v.irodori_model }
            : {}),
        },
      });
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("サンプル合成がタイムアウトしました"));
      }, 300_000);
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString();
        if (out.length > 1_000_000) child.kill("SIGKILL");
      });
      child.stderr.on("data", (d: Buffer) => {
        err = (err + d.toString()).slice(-2000);
      });
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolvePromise(out);
        else reject(new Error(err.trim() || `アダプタが終了コード ${code} で失敗しました`));
      });
      child.stdin.end(input);
    });
    const parsed = JSON.parse(stdout) as {
      results?: {
        job_id?: number;
        ok?: boolean;
        file?: string;
        mime?: string;
        duration_ms?: number;
        error?: string;
      }[];
    };
    const byJobId = new Map((parsed.results ?? []).map((r) => [r.job_id, r]));
    const results: VoiceSampleSynthesisResult[] = [];
    for (const [index, item] of args.items.entries()) {
      const result = byJobId.get(item.jobId) ?? parsed.results?.[index];
      if (!result?.ok || !result.file) {
        results.push(fail(result?.error || "サンプル合成に失敗しました"));
        continue;
      }
      // 成果物は出力フォルダの中のものだけを受け取る。
      const filePath = resolve(result.file);
      if (!filePath.startsWith(resolve(outputDir) + sep)) {
        results.push(fail("サンプル合成に失敗しました"));
        continue;
      }
      const bytes = await readFile(filePath);
      if (bytes.length === 0 || bytes.length > 3_000_000) {
        results.push(fail("サンプル合成に失敗しました"));
        continue;
      }
      results.push({
        ok: true,
        error: "",
        mime: result.mime === "audio/wav" ? "audio/wav" : "audio/mpeg",
        duration_ms: Math.max(0, Math.floor(result.duration_ms ?? 0)),
        audio_base64: bytes.toString("base64"),
      });
    }
    return results;
  } catch (e) {
    return failAll(e instanceof Error ? e.message : "サンプル合成に失敗しました");
  } finally {
    await rm(outputDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// 仲介パスの解決本体（resolveMediatorPaths と checkEngineAvailability で共用）。
function resolvePaths(slug?: string) {
  const home = process.env.HOME?.trim() || homedir();
  // 環境変数の値が ~/ や $HOME/ で始まる場合は絶対パスへ展開する
  // （手順文へ差し込んだ先でシェルを経由しない箇所でも使えるように）。
  const expandHome = (v: string): string => {
    if (v.startsWith("~/")) return join(home, v.slice(2));
    if (v.startsWith("$HOME/")) return join(home, v.slice(6));
    return v;
  };
  // 優先順位: 環境変数 → 既存パス（存在すれば）→ 汎用デフォルト。
  const pick = (envName: string, existing: string, fallback: string): string => {
    const v = process.env[envName]?.trim();
    if (v) return expandHome(v);
    return existsSync(existing) ? existing : fallback;
  };
  const legacyBase = join(home, "workspace", "your_files", "chara-chat");
  const genericBase = join(home, ".local", "share", "chara-chat");
  const safeSlug = slug && /^[a-z0-9][a-z0-9-]*$/.test(slug) ? slug : "unknown-space";
  // runtime は Space ごとに分ける。環境変数で親フォルダを指定した
  // 場合も、その配下へ slug を足す（既に slug / slug-runtime で
  // 終わる指定は二重に足さない）。旧共有フォルダは自動では使わない。
  const runtimeDir = (() => {
    const env = process.env.CHARA_CHAT_RUNTIME_DIR?.trim();
    if (!env) return join(genericBase, safeSlug, "runtime");
    const base = expandHome(env).replace(/\/+$/, "");
    const name = basename(base);
    return name === safeSlug || name === `${safeSlug}-runtime`
      ? base
      : join(base, safeSlug, "runtime");
  })();
  const workDir = (() => {
    const env = process.env.CHARA_CHAT_WORK_DIR?.trim();
    if (!env) return join(genericBase, safeSlug, "workdir");
    const base = expandHome(env).replace(/\/+$/, "");
    const name = basename(base);
    return name === safeSlug || name === `${safeSlug}-workdir`
      ? base
      : join(base, safeSlug, "workdir");
  })();
  return {
    claude_bin: pick("CHARA_CHAT_CLAUDE_BIN", join(home, ".local", "bin", "claude"), "claude"),
    config_dir: pick("CHARA_CHAT_CLAUDE_CONFIG_DIR", join(legacyBase, "claude-config"), join(home, ".config", "chara-chat", "claude-config")),
    credentials_path: pick("CHARA_CHAT_CREDENTIALS_PATH", join(home, ".claude", ".credentials.json"), join(home, ".claude", ".credentials.json")),
    // 長期トークン: 既定の保存先は
    // ~/.config/chara-chat/claude-oauth-token。ファイルが無い環境でも
    // パス自体はこの既定値を返し、仲介手順側が有無で分岐する
    // （無ければ従来通り credentials.json のコピーで認証する）。
    claude_oauth_token_path: pick(
      "CHARA_CHAT_CLAUDE_OAUTH_TOKEN_PATH",
      join(home, ".config", "chara-chat", "claude-oauth-token"),
      join(home, ".config", "chara-chat", "claude-oauth-token"),
    ),
    runtime_dir: runtimeDir,
    work_dir: workDir,
    // GitHub Copilot: 生成専用 COPILOT_HOME は、
    // 既存の作業フォルダ群（legacyBase）がある環境ではその配下に置き、
    // 無い環境では汎用フォルダ配下に置く（フォルダ自体は仲介が作る）。
    // 認証情報は ~/.copilot/config.json（ログイン時に保存される）に
    // 入るため、仲介が生成のたびに専用 COPILOT_HOME へコピーする。
    copilot_bin: pick("CHARA_CHAT_COPILOT_BIN", join(home, ".local", "bin", "copilot"), "copilot"),
    copilot_home: (() => {
      const v = process.env.CHARA_CHAT_COPILOT_HOME?.trim();
      if (v) return expandHome(v);
      return existsSync(legacyBase)
        ? join(legacyBase, "copilot-home")
        : join(home, ".config", "chara-chat", "copilot-home");
    })(),
    copilot_credentials_path: pick(
      "CHARA_CHAT_COPILOT_CREDENTIALS_PATH",
      join(home, ".copilot", "config.json"),
      join(home, ".copilot", "config.json"),
    ),
    // Codex CLI: 生成専用 CODEX_HOME は Copilot と
    // 同じく、既存の作業フォルダ群（legacyBase）がある環境ではその
    // 配下に置き、無い環境では汎用フォルダ配下に置く（フォルダ自体は
    // 仲介が作る）。認証情報は ~/.codex/auth.json（ログイン時に
    // 保存される）に入るため、仲介が生成のたびに専用 CODEX_HOME へ
    // コピーする。
    codex_bin: pick("CHARA_CHAT_CODEX_BIN", join(home, ".local", "bin", "codex"), "codex"),
    codex_home: (() => {
      const v = process.env.CHARA_CHAT_CODEX_HOME?.trim();
      if (v) return expandHome(v);
      return existsSync(legacyBase)
        ? join(legacyBase, "codex-home")
        : join(home, ".config", "chara-chat", "codex-home");
    })(),
    codex_credentials_path: pick(
      "CHARA_CHAT_CODEX_CREDENTIALS_PATH",
      join(home, ".codex", "auth.json"),
      join(home, ".codex", "auth.json"),
    ),
    // Gemini: APIキーファイルの既定は
    // ~/.config/chara-chat/gemini-api-key（Claude の長期トークンと
    // 同じ置き場所）。ファイルが無い環境でもパス自体はこの既定値を
    // 返す。キーの値は読まない・返さない。
    gemini_api_key_path: pick(
      "CHARA_CHAT_GEMINI_API_KEY_PATH",
      join(home, ".config", "chara-chat", "gemini-api-key"),
      join(home, ".config", "chara-chat", "gemini-api-key"),
    ),
    // Gemini 接続ヘルパー: キーを代理交換する接続
    // ヘルパーが在る環境ではアダプタがそれを優先し、無い環境では
    // 環境変数キー等で直接APIを呼ぶ。解決順は環境変数
    // CHARA_CHAT_GEMINI_HELPER_PATH → 宣言既定値（env-defaults.ts。
    // 環境変数を設定する仕組みが無い環境で、取り込む Muse が
    // 実在と生成を確認して書く）→ 空文字（直接API経路）。
    // gemini_helper_declared は宣言既定値を使った印で、利用可否
    // 判定が実在確認の代わりに使う（環境変数で明示指定された
    // 場合は実在確認が正で、宣言では補わない）。
    ...(() => {
      const v = process.env.CHARA_CHAT_GEMINI_HELPER_PATH?.trim();
      if (v) return { gemini_helper_path: expandHome(v), gemini_helper_declared: false };
      const declared = declaredSpacePathForSlug(DEFAULT_GEMINI_HELPER_PATH, slug, home);
      return {
        gemini_helper_path: declared ? expandHome(declared) : "",
        gemini_helper_declared: declared !== "",
      };
    })(),
    avatar_manager_slug:
      process.env.CHARA_CHAT_AVATAR_MANAGER_SLUG?.trim() || DEFAULT_AVATAR_MANAGER_SLUG,
  };
}

// 音声まわりのパス解決。
// 声フォルダは既存配置を参照してよいが、実行プログラムは
// 明示指定（CHARA_CHAT_TTS_CMD）と自Space同梱アダプタだけを使う。
// 旧配置・汎用フォルダの同名スクリプトは自動探索しない。
// 明示指定は実在・実行可否を確認し、使えなければ未導入として
// tts_cmd も空にする（同梱へ黙って切り替えない）。
function resolveVoicePaths(slug?: string) {
  const home = process.env.HOME?.trim() || homedir();
  const expandHome = (v: string): string => {
    if (v.startsWith("~/")) return join(home, v.slice(2));
    if (v.startsWith("$HOME/")) return join(home, v.slice(6));
    return v;
  };
  const genericBase = join(home, ".local", "share", "chara-chat");
  // 声フォルダ: 環境変数 → 宣言既定値（env-defaults.ts）→ 既存の
  // irodori 用フォルダ → 汎用。宣言は、privileged 側から声フォルダが
  // 見えない環境で、取り込む Muse が実在を確認して書いたもの。
  // その場合はフォルダ・声ファイルの実在確認が見えなさで失敗しても、
  // 宣言を根拠に在るものとして扱う（voice_dir_declared）。
  const voiceDirEnv = process.env.CHARA_CHAT_VOICE_DIR?.trim();
  // 自Space内を指す宣言は現在の slug・ホームで組み立て直す
  // （slug 変更・別環境への複製でも表示パスと実体がずれない）。
  // ただし固定パス宣言（DEFAULT_VOICE_DIR_FIXED）の環境では、
  // slug とは別の固定フォルダを指すため宣言通りに使う。
  const declaredVoiceDir = resolveDeclaredVoiceDir(
    DEFAULT_VOICE_DIR,
    DEFAULT_VOICE_DIR_FIXED,
    slug,
    home,
  );
  const legacyVoiceDir = join(home, "workspace", "irodori-voice");
  const voice_dir = voiceDirEnv
    ? expandHome(voiceDirEnv)
    : declaredVoiceDir
      ? expandHome(declaredVoiceDir)
      : existsSync(legacyVoiceDir)
        ? legacyVoiceDir
        : join(genericBase, "voices");
  const voice_dir_declared = !voiceDirEnv && declaredVoiceDir !== "";
  // irodori-cpu バイナリ: 環境変数 → 宣言既定値 → ~/.local/bin → PATH。
  // 宣言がある場合は、privileged 側からバイナリが見えなくても
  // 利用可とする（宣言は合成確認済みの環境でだけ書かれる前提。
  // 実際の合成は仲介のシェルが同じパスで実行する）。
  const irodoriEnv = process.env.CHARA_CHAT_IRODORI_BIN?.trim();
  const declaredIrodoriBin = declaredSpacePathForSlug(DEFAULT_IRODORI_BIN, slug, home);
  const irodoriBin = irodoriEnv
    ? expandHome(irodoriEnv)
    : declaredIrodoriBin
      ? expandHome(declaredIrodoriBin)
      : existsSync(join(home, ".local", "bin", "irodori-cpu"))
        ? join(home, ".local", "bin", "irodori-cpu")
        : "irodori-cpu";
  const irodori_declared = !irodoriEnv && declaredIrodoriBin !== "";
  const irodori_available = binaryExists(irodoriBin) || irodori_declared;
  // モデル指定: 環境変数 → 宣言既定値（実体パス）→ 空（アダプタ既定の
  // モデル名）。privileged 側のサンプル合成でアダプタへ渡す。
  const declaredIrodoriModel = declaredSpacePathForSlug(DEFAULT_IRODORI_MODEL, slug, home);
  const irodori_model =
    process.env.CHARA_CHAT_IRODORI_MODEL?.trim() ||
    (declaredIrodoriModel ? expandHome(declaredIrodoriModel) : "");

  const ttsEnv = process.env.CHARA_CHAT_TTS_CMD?.trim();
  if (ttsEnv) {
    const command = expandHome(ttsEnv);
    const available = commandIsExecutable(command);
    return {
      tts_cmd: available ? command : "",
      voice_dir,
      voice_dir_declared,
      irodori_bin: irodoriBin,
      irodori_model,
      adapter_available: available,
      irodori_available,
      tool_available: available,
    };
  }

  const adapter = resolveBundledToolPath("tts-adapter-irodori.py", slug, home);
  const adapter_available = adapter !== "" && existsSync(adapter) && binaryExists("python3");
  return {
    tts_cmd: adapter_available ? `python3 ${adapter}` : "",
    voice_dir,
    voice_dir_declared,
    irodori_bin: irodoriBin,
    irodori_model,
    adapter_available,
    irodori_available,
    tool_available: adapter_available && irodori_available,
  };
}

// 自アプリ同梱のツール（tools/<name>）の場所を解決する。
// まず自 Space のルート相対（import.meta.dirname の2階層上・process.cwd()）を探し、
// バンドル等で相対位置が変わる環境では従来の ~/workspace/ts-spaces/<slug>/tools へ倒す。
function resolveBundledToolPath(toolName: string, slug: string | undefined, home: string): string {
  const candidates: string[] = [];
  if (typeof import.meta.dirname === "string" && import.meta.dirname) {
    candidates.push(resolve(import.meta.dirname, "..", "..", "tools", toolName));
  }
  try {
    const cwd = process.cwd();
    if (cwd) candidates.push(resolve(cwd, "tools", toolName));
  } catch {
    /* ignore */
  }
  if (slug && /^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    candidates.push(join(home, "workspace", "ts-spaces", slug, "tools", toolName));
  }
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return "";
}

// 自Space内の声コピー置き場（voices/）の場所を解決する。声フォルダ
// （voice_dir）が自Space外の固定フォルダ等で privileged 側から
// 見えない環境では、サンプル合成と未登録ファイルの発見をこの
// コピーで受ける（表示・仲介生成の正本は voice_dir のまま）。
// 解決順は resolveBundledToolPath と同じ。
function resolveBundledVoicesDir(slug: string | undefined, home: string): string {
  const candidates: string[] = [];
  if (typeof import.meta.dirname === "string" && import.meta.dirname) {
    candidates.push(resolve(import.meta.dirname, "..", "..", "voices"));
  }
  try {
    const cwd = process.cwd();
    if (cwd) candidates.push(resolve(cwd, "voices"));
  } catch {
    /* ignore */
  }
  if (slug && /^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    candidates.push(join(home, "workspace", "ts-spaces", slug, "voices"));
  }
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return "";
}

/** フォルダ直下の .voice.gguf 一覧。読めなければ null。 */
function listVoiceFiles(dir: string): string[] | null {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".voice.gguf") && e.name.length <= 256)
      .map((e) => e.name)
      .sort()
      .slice(0, 64);
  } catch {
    return null;
  }
}

// Gemini 生成アダプタの解決。使うのは、環境変数
// CHARA_CHAT_GEMINI_ADAPTER_PATH で明示指定されたパスと、自アプリ
// 同梱アダプタ（自 Space の tools/gemini-generate.py）だけ。他の
// Space のフォルダを走査したり、旧配置（workspace/your_files/
// chara-chat/tools）や汎用フォルダ（.local/share/chara-chat/tools）
// の同名スクリプトを採用したりはしない（別アプリや旧版のアダプタへ
// 会話内容を渡したり、未導入なのに利用可能と判定したりしないため）。
// 明示指定がある場合はそれが正で、実在しなければ未導入（空）として
// 扱う（同梱アダプタへ黙って切り替えない）。利用可能判定
// （checkEngineAvailability）もこの解決結果をそのまま使う。
function resolveGeminiPaths(slug?: string) {
  const home = process.env.HOME?.trim() || homedir();
  const expandHome = (v: string): string => {
    if (v.startsWith("~/")) return join(home, v.slice(2));
    if (v.startsWith("$HOME/")) return join(home, v.slice(6));
    return v;
  };
  const explicit = process.env.CHARA_CHAT_GEMINI_ADAPTER_PATH?.trim();
  if (explicit) {
    const adapter = expandHome(explicit);
    return { gemini_cmd: existsSync(adapter) ? `python3 ${adapter}` : "" };
  }
  const adapter = resolveBundledToolPath("gemini-generate.py", slug, home);
  return { gemini_cmd: adapter ? `python3 ${adapter}` : "" };
}

// Antigravity CLI 生成アダプタと agy バイナリの解決。アダプタは
// Gemini と同じく、環境変数 CHARA_CHAT_ANTIGRAVITY_ADAPTER_PATH で
// 明示指定されたパスと、自アプリ同梱アダプタ（自 Space の
// tools/antigravity-generate.py）だけを使う。agy バイナリは環境変数
// CHARA_CHAT_ANTIGRAVITY_BIN → 宣言既定値（env-defaults.ts。
// 取り込む Muse が導入確認済みの環境でだけ書かれる）→
// ~/.local/bin/agy → コマンド名 "agy" の順。宣言がある場合は、
// privileged 側からバイナリが見えなくても導入済みとして扱う
// （antigravity_declared。実際の生成は仲介のシェルが同じパスで
// 実行する）。
function resolveAntigravityPaths(slug?: string) {
  const home = process.env.HOME?.trim() || homedir();
  const expandHome = (v: string): string => {
    if (v.startsWith("~/")) return join(home, v.slice(2));
    if (v.startsWith("$HOME/")) return join(home, v.slice(6));
    return v;
  };
  const explicitAdapter = process.env.CHARA_CHAT_ANTIGRAVITY_ADAPTER_PATH?.trim();
  const antigravity_cmd = (() => {
    if (explicitAdapter) {
      const adapter = expandHome(explicitAdapter);
      return existsSync(adapter) ? `python3 ${adapter}` : "";
    }
    const adapter = resolveBundledToolPath("antigravity-generate.py", slug, home);
    return adapter ? `python3 ${adapter}` : "";
  })();
  const binEnv = process.env.CHARA_CHAT_ANTIGRAVITY_BIN?.trim();
  const declaredBin = declaredSpacePathForSlug(DEFAULT_ANTIGRAVITY_BIN, slug, home);
  const antigravity_bin = binEnv
    ? expandHome(binEnv)
    : declaredBin
      ? expandHome(declaredBin)
      : existsSync(join(home, ".local", "bin", "agy"))
        ? join(home, ".local", "bin", "agy")
        : "agy";
  return {
    antigravity_cmd,
    antigravity_bin,
    antigravity_declared: !binEnv && declaredBin !== "",
  };
}

function executableFileExists(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExecutable(token: string): string | null {
  if (token.includes("/")) return executableFileExists(token) ? token : null;
  const home = process.env.HOME?.trim() || homedir();
  const dirs = [
    ...(process.env.PATH ?? "").split(delimiter),
    join(home, ".local", "bin"),
    join(home, ".bun", "bin"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/opt/hatch-image/bin",
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = join(dir, token);
    if (executableFileExists(candidate)) return candidate;
  }
  return null;
}

function commandTokenIsExecutable(token: string): boolean {
  return resolveExecutable(token) !== null;
}

/**
 * 明示指定されたコマンド文字列が実行できるか。
 * 先頭の環境変数代入を飛ばし、引用符付きパスも扱う。
 * python3 / node 等のインタプリタ指定では、次に来るスクリプト
 * ファイルの実在も確認する。
 */
function commandIsExecutable(command: string): boolean {
  const tokens: string[] = [];
  const tokenPattern = /"([^"]+)"|'([^']+)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(command)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  let index = 0;
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index] ?? "")) {
    index++;
  }
  const executable = tokens[index];
  if (!executable || !commandTokenIsExecutable(executable)) return false;
  const interpreter = basename(executable).toLowerCase();
  if (["python", "python3", "node", "bash", "sh", "ruby", "perl"].includes(interpreter)) {
    const script = tokens.slice(index + 1).find((token) => !token.startsWith("-"));
    if (script) return existsSync(script);
  }
  return true;
}

// 解決済みバイナリが実行できる形で見つかるか。パス（/ を含む）なら
// 実在と実行権限、コマンド名だけなら PATH 上の各フォルダを探す。
// privileged プロセスの PATH は仲介（生成コマンドを実行するシェル）
// より狭いことがあるため、よくある導入先（~/.local/bin 等）も
// あわせて探し、実際は実行できるのに未設定と誤判定しないようにする。
function binaryExists(bin: string): boolean {
  return commandTokenIsExecutable(bin);
}
