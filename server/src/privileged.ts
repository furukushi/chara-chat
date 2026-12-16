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
// resolveMediatorPaths（公開リポジトリ向け対策1、2026-12-08）: 仲介手順文
// （mediator.ts の MEDIATOR_MESSAGE）に埋め込まれていた環境固有の絶対パスを、
// 環境変数で上書き可能にするための解決口。環境変数の読み取りとパスの存在
// 確認はホスト側でしかできないため、解決そのものをここへ置き、アクション
// 側は結果の文字列だけを受け取って手順文へ差し込む。解決の優先順位は
// 「環境変数（CHARA_CHAT_ 接頭辞）→ この環境の既存パス（存在すれば）→
// 汎用的なデフォルト」。この環境では既存パスがそのまま返るため、従来の
// 動作は変わらない。
//
// checkEngineAvailability（2026-12-12、利用者要望）: 生成AI（Claude Code /
// GitHub Copilot / Codex CLI）がこの環境で実行できるかの判定口。解決済み
// バイナリが見つかるか（パスなら実在確認、コマンド名だけなら PATH 上を
// 探す）と、認証情報ファイル（~/.claude/.credentials.json /
// ~/.copilot/config.json / ~/.codex/auth.json。環境変数で上書きされた
// 場合はそのパス）が在るかを真偽値で返す。認証情報の中身は読まない。
// 設定画面を開いた時点で getGlobalSettings が一緒に返し、未導入・
// 未ログインのエンジンに赤色警告を出すために使う（選択自体は禁止しない）。
// Muse は常時実行可能として扱うため対象外。
//
// checkAvatarManagerAvailability（2026-12-17、利用者要望）: 連携先の
// アバター管理ツール（アバター総合管理アプリ）がこの実行環境にあるかの
// 判定口。連携先スペース（slug は環境変数 CHARA_CHAT_AVATAR_MANAGER_SLUG
// で上書き可能、未設定時は既定値）のフォルダが
// ~/workspace/ts-spaces/<slug>（旧形式の ~/workspace/spaces/<slug> も
// 含む）にあるかで判定する。無い環境では「アバター管理との連携」と
// 「アバター管理から一括取り込み」を選択できない形（グレーアウト）で
// 出し、説明は「アバター管理ツールが必要です」だけにする。
//
// Claude の長期トークン（2026-12-14、利用者要望）: 生成用設定フォルダへ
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
import { existsSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { DEFAULT_AVATAR_MANAGER_SLUG } from "./env-defaults";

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

  resolveMediatorPaths: {
    request: z.object({}),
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
      // 連携先（アバター総合管理）のスペース slug
      // （CHARA_CHAT_AVATAR_MANAGER_SLUG。未設定時は従来の値）。
      avatar_manager_slug: z.string().min(1).max(128),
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
    request: z.object({}),
    response: z.object({
      // binary: 解決済みバイナリが見つかるか。credentials: 認証情報
      // ファイルが在るか（中身は読まない。ログイン切れまでは分からない）。
      claude: z.object({ binary: z.boolean(), credentials: z.boolean() }),
      copilot: z.object({ binary: z.boolean(), credentials: z.boolean() }),
      codex: z.object({ binary: z.boolean(), credentials: z.boolean() }),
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

  async resolveMediatorPaths() {
    return resolvePaths();
  },

  async checkAvatarManagerAvailability() {
    const home = process.env.HOME?.trim() || homedir();
    const slug = resolvePaths().avatar_manager_slug;
    // slug は環境変数で差し替えられるため、フォルダ名として安全な形の
    // 時だけパスを組み立てる（区切り文字等を含む値は「無い」扱い）。
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) return { available: false };
    const available =
      existsSync(join(home, "workspace", "ts-spaces", slug, "space.json")) ||
      existsSync(join(home, "workspace", "spaces", slug, "space.json"));
    return { available };
  },

  async checkEngineAvailability() {
    const paths = resolvePaths();
    const check = (bin: string, credentialsPath: string) => ({
      binary: binaryExists(bin),
      credentials: existsSync(credentialsPath),
    });
    return {
      // Claude の認証有無は、credentials.json か長期トークン
      // ファイルのどちらかがあれば有りとする（2026-12-14）。
      // 長期トークンだけの環境（本体へログインしていない等）でも
      // 生成できるため。どちらも中身は読まない。
      claude: {
        binary: binaryExists(paths.claude_bin),
        credentials:
          existsSync(paths.credentials_path) || existsSync(paths.claude_oauth_token_path),
      },
      copilot: check(paths.copilot_bin, paths.copilot_credentials_path),
      codex: check(paths.codex_bin, paths.codex_credentials_path),
    };
  },
});

// 仲介パスの解決本体（resolveMediatorPaths と checkEngineAvailability で共用）。
function resolvePaths() {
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
  return {
    claude_bin: pick("CHARA_CHAT_CLAUDE_BIN", join(home, ".local", "bin", "claude"), "claude"),
    config_dir: pick("CHARA_CHAT_CLAUDE_CONFIG_DIR", join(legacyBase, "claude-config"), join(home, ".config", "chara-chat", "claude-config")),
    credentials_path: pick("CHARA_CHAT_CREDENTIALS_PATH", join(home, ".claude", ".credentials.json"), join(home, ".claude", ".credentials.json")),
    // 長期トークン（2026-12-14）: 既定の保存先は
    // ~/.config/chara-chat/claude-oauth-token。ファイルが無い環境でも
    // パス自体はこの既定値を返し、仲介手順側が有無で分岐する
    // （無ければ従来通り credentials.json のコピーで認証する）。
    claude_oauth_token_path: pick(
      "CHARA_CHAT_CLAUDE_OAUTH_TOKEN_PATH",
      join(home, ".config", "chara-chat", "claude-oauth-token"),
      join(home, ".config", "chara-chat", "claude-oauth-token"),
    ),
    runtime_dir: pick("CHARA_CHAT_RUNTIME_DIR", join(legacyBase, "runtime"), join(genericBase, "runtime")),
    work_dir: pick("CHARA_CHAT_WORK_DIR", join(legacyBase, "workdir"), join(genericBase, "workdir")),
    // GitHub Copilot（2026-12-12 追加）: 生成専用 COPILOT_HOME は、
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
    // Codex CLI（2026-12-12 追加）: 生成専用 CODEX_HOME は Copilot と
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
    avatar_manager_slug:
      process.env.CHARA_CHAT_AVATAR_MANAGER_SLUG?.trim() || DEFAULT_AVATAR_MANAGER_SLUG,
  };
}

// 解決済みバイナリが見つかるか。パス（/ を含む）なら実在確認、
// コマンド名だけなら PATH 上の各フォルダを探す。privileged プロセスの
// PATH は仲介（生成コマンドを実行するシェル）より狭いことがあるため、
// よくある導入先（~/.local/bin 等）もあわせて探し、実際は実行できる
// のに未設定と誤判定しないようにする（2026-12-12: Codex が
// /opt/hatch-image/bin にあり、PATH だけでは見つからなかった）。
function binaryExists(bin: string): boolean {
  if (bin.includes("/")) return existsSync(bin);
  const home = process.env.HOME?.trim() || homedir();
  const dirs = [
    ...(process.env.PATH ?? "").split(delimiter),
    join(home, ".local", "bin"),
    join(home, ".bun", "bin"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/opt/hatch-image/bin",
  ];
  return dirs.filter((dir) => dir !== "").some((dir) => existsSync(join(dir, bin)));
}
