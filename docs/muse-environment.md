# Museの環境変数

## 設定の判断

1. 既存の設定を保持し、アプリで利用可否を確認する。通常は環境変数、既存の配置、既定値の順に探索する。
2. 既定で見つからない場合に限り、確認済みの値をSpaceまたはプロセスの環境変数に設定する。設定後にアプリで再確認する。
3. Antigravity・Gemini・音声のアダプタは、指定がなければ自Spaceの同梱版を確認する。誤った指定は未導入扱いになる。

### 環境変数を使えない場合

設定手段がない場合や privileged 側からホームが見えない場合は、実在と動作を確認した次の値だけを `server/src/env-defaults.ts` に設定できる。環境内で保持し、公開差分から除外できる場合に限る。

- 連携先と生成AI — `DEFAULT_AVATAR_MANAGER_SLUG`、`DEFAULT_ANTIGRAVITY_BIN`、`DEFAULT_GEMINI_HELPER_PATH`
- [音声](muse-voice.md) — `DEFAULT_VOICE_DIR`、`DEFAULT_IRODORI_BIN`、`DEFAULT_IRODORI_MODEL`、`DEFAULT_DECLARED_VOICES`。声を自Space外の固定フォルダに置く場合だけ `DEFAULT_VOICE_DIR_FIXED` を true にする。

## 確認項目

| 項目グループ | 確認すること | 設定する場合 | 確認・提案に回す場合 |
| --- | --- | --- | --- |
| 生成AI CLI のバイナリ | コマンドの有無と実体のパス、アプリのエンジン判定 | 導入済みの実体を既定で検出できない | 未導入、候補を特定できない |
| CLI の認証情報パス・生成専用ホーム | ファイル／フォルダの実在と用途、アプリのログイン判定（中身は確認しない） | 既存の認証情報や生成専用ホームを既定で検出できず、用途も確認できる | 未ログイン、用途が不明。通常のホームを推測で流用しない |
| Gemini のヘルパー・アダプタ・APIキーファイル | 対象ファイルの実在と役割、アプリの利用可否判定 | 導入・登録済みの対象を既定で検出できない（明示指定は実在確認できた場合だけ。誤指定では同梱へ切り替わらない） | ヘルパー等の導入やキー登録が必要、候補が不明 |
| 声ファイルの置き場所 | 既存フォルダと声ファイル（.voice.gguf）の有無 | 使う声ファイルが既定外の場所にある | 声ファイルが無い、複数候補から選ぶ必要がある |
| irodori-cpu のバイナリ・モデル名 | コマンドの実体、導入済みモデル、アプリの判定 | 実体や使うモデルを確認でき、既定では不足する | 未導入、モデルが無い、モデル名や選択が不明 |
| 音声生成アダプタのコマンド | 既存アダプタの実体と、既存の設定・説明にある呼び出し方法 | 実在するアダプタの呼び出し方を確認でき、既定では不足する（明示指定は実行確認できた場合だけ） | 導入が必要、呼び出し方が不明。コマンドを推測しない |
| アバター管理Spaceの slug | Space一覧と各Spaceの用途、正確な slug | 対象Spaceを一意に特定できる（設定の仕組みが無ければ上記の条件付きでコード側既定値を使う） | 対象が無い、候補が複数、環境固有の差分を公開から除外できない |
| 作業フォルダの親 | フォルダの実在と利用可否、利用者の配置希望 | 実在する親フォルダが必要で既定では不足する、または利用者が非既定を望む | 希望先が存在しない・利用できない、配置の判断がつかない |

## Claude Code

| 環境変数 | 用途 | 既定値と探索順 |
| --- | --- | --- |
| `CHARA_CHAT_CLAUDE_BIN` | Claude Code バイナリのパス | `~/.local/bin/claude`、無ければ PATH から探す（PATH 上の古い同名バイナリよりユーザー導入分を優先） |
| `CHARA_CHAT_CLAUDE_CONFIG_DIR` | 生成専用の設定フォルダ（認証情報のコピーを置く） | `~/.config/chara-chat/claude-config` |
| `CHARA_CHAT_CREDENTIALS_PATH` | 認証情報のコピー元（Claude Code のログイン情報ファイル） | `~/.claude/.credentials.json` |
| `CHARA_CHAT_CLAUDE_OAUTH_TOKEN_PATH` | Claude Code 長期トークンのファイル | `~/.config/chara-chat/claude-oauth-token` |

## GitHub Copilot

| 環境変数 | 用途 | 既定値と探索順 |
| --- | --- | --- |
| `CHARA_CHAT_COPILOT_BIN` | GitHub Copilot CLI バイナリのパス | `~/.local/bin/copilot`、無ければ PATH から探す（PATH 上の古い同名バイナリよりユーザー導入分を優先） |
| `CHARA_CHAT_COPILOT_HOME` | 生成専用の COPILOT_HOME（認証情報のコピーを置く） | `~/.config/chara-chat/copilot-home` |
| `CHARA_CHAT_COPILOT_CREDENTIALS_PATH` | 認証情報のコピー元（Copilot CLI のログイン情報ファイル） | `~/.copilot/config.json` |

## Codex CLI

| 環境変数 | 用途 | 既定値と探索順 |
| --- | --- | --- |
| `CHARA_CHAT_CODEX_BIN` | Codex CLI バイナリのパス | `~/.local/bin/codex`、無ければ PATH から探す（PATH 上の古い同名バイナリよりユーザー導入分を優先） |
| `CHARA_CHAT_CODEX_HOME` | 生成専用の CODEX_HOME（認証情報のコピーを置く） | `~/.config/chara-chat/codex-home` |
| `CHARA_CHAT_CODEX_CREDENTIALS_PATH` | 認証情報のコピー元（Codex CLI のログイン情報ファイル） | `~/.codex/auth.json` |

## Gemini

| 環境変数 | 用途 | 既定値と探索順 |
| --- | --- | --- |
| `CHARA_CHAT_GEMINI_HELPER_PATH` | Gemini接続ヘルパーのパス | 空（未指定時は `server/src/env-defaults.ts` の宣言既定値、それも無ければ直接API経路） |
| `CHARA_CHAT_GEMINI_ADAPTER_PATH` | Gemini生成アダプタのパス（明示指定時のみ。実在しなければ未導入で、同梱へ切り替えない） | 空（未指定時は privileged が自Space同梱 `tools/gemini-generate.py` の実在を確認し、無ければ空＝未導入） |
| `CHARA_CHAT_GEMINI_API_KEY_PATH` | Gemini APIキーファイルのパス（値は読まず、パスのみ仲介手順へ渡す） | `~/.config/chara-chat/gemini-api-key` |
| `CHARA_CHAT_GEMINI_DEFAULT_MODEL` | Gemini アダプタでモデルが `"auto"` の時に使う既定モデル名 | `gemini-3.8-flash` |

## Antigravity CLI

| 環境変数 | 用途 | 既定値と探索順 |
| --- | --- | --- |
| `CHARA_CHAT_ANTIGRAVITY_BIN` | Antigravity CLI（agy）バイナリのパス | `server/src/env-defaults.ts` の `DEFAULT_ANTIGRAVITY_BIN`、未設定時は `~/.local/bin/agy`、無ければ PATH から探す |
| `CHARA_CHAT_ANTIGRAVITY_ADAPTER_PATH` | Antigravity生成アダプタのパス（明示指定時のみ。実在しなければ未導入で、同梱へ切り替えない） | 空（未指定時は privileged が自Space同梱 `tools/antigravity-generate.py` の実在を確認し、無ければ空＝未導入） |
| `CHARA_CHAT_ANTIGRAVITY_LOGIN_STATE_DIR` | `tools/antigravity-login.py` がログイン補助の状態ファイルを置くフォルダ | `~/.local/state/chara-chat/antigravity-login` |

## 音声

| 環境変数 | 用途 | 既定値と探索順 |
| --- | --- | --- |
| `CHARA_CHAT_VOICE_DIR` | 声ファイルの置き場所 | 既存フォルダがあればそれ、無ければ `~/.local/share/chara-chat/voices` |
| `CHARA_CHAT_IRODORI_BIN` | irodori-cpu バイナリのパス（仲介手順文へは渡らず、privileged 側の利用可否判定と同梱アダプタの実行時探索が環境から直接読む） | `~/.local/bin/irodori-cpu`、無ければ PATH |
| `CHARA_CHAT_IRODORI_MODEL` | 同梱アダプタおよび privileged 側サンプル合成が使う irodori-cpu のモデル名または `.gguf` パス | `irodori-tts-v5-mf` |
| `CHARA_CHAT_TTS_CMD` | 音声生成アダプタのコマンド（自作アダプタへの差し替え。実行できなければ未導入で、同梱へ切り替えない） | 空（未指定時は privileged が自Space同梱 `tools/tts-adapter-irodori.py` と python3 の実在を確認し、無ければ空＝未導入） |

## アバター連携と作業フォルダ

| 環境変数 | 用途 | 既定値と探索順 |
| --- | --- | --- |
| `CHARA_CHAT_AVATAR_MANAGER_SLUG` | アバター管理ツールの slug | 空（未指定の間は連携不可） |
| `CHARA_CHAT_RUNTIME_DIR` | 仕事ごとの作業フォルダ（system.txt / user.txt の置き場）の親フォルダ | `~/.local/share/chara-chat/<space-slug>/runtime` |
| `CHARA_CHAT_WORK_DIR` | 外部生成エンジン（Antigravity CLI / Claude Code / Codex CLI / GitHub Copilot / Gemini）を実行する時のカレントフォルダ | `~/.local/share/chara-chat/<space-slug>/workdir` |

作業フォルダはSpaceごとに分離される。環境変数で親フォルダを指定した場合も、その配下へ `<space-slug>/runtime`（作業用カレントは `<space-slug>/workdir`）を足した場所を使う。指定したフォルダ名自体が slug、または `slug-runtime` / `slug-workdir` で終わる場合は二重に足さず、そのフォルダをそのまま使う。
