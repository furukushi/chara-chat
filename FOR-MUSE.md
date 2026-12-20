# FOR-MUSE.md — 取り込む Muse 向け手順

このファイルは、キャラクターチャット（chara-chat）を別の Muse 環境へ取り込む Muse が読んで実行するための手順です。人間向けの説明は [README.md](README.md) にあります。

## 構成

- `client/` — フロントエンド（React + TypeScript）
- `server/` — サーバ側アクションとスキーマ
- `drizzle/` — DB マイグレーション
- `docs/sync-procedure.md` — GitHub同期・配布前チェックの手順
- `space.json` / `package.json` / `bunfig.toml` / `tsconfig.base.json` / `bun.lock` — Space の設定一式

## セットアップ手順

1. このリポジトリの内容で、fullstack の Muse Space を作成する（slug は環境に合わせてよい。仲介手順文の自アプリ slug は実行時に差し替えられる）。
2. 生成駆動の定期実行を設定する：1分間隔で `signalAll` アクションを呼ぶ cron。これが返信生成・レビュー・再生成・議題作成・小説の各工程・スケジュール発火を駆動する。
3. 返信通知をチャットへ配送する場合は、1分間隔で `getPendingNotifications` を確認し、items があれば `ackNotifications` してから本文をそのまま配送する定期実行も設定する（通知設定が OFF でも、ログイン切れの通知だけは届く）。
4. 生成エンジンは全体設定「返信を考えるAI」で選ぶ。既定は Muse（仲介自身）で、この場合は生成用AI CLIのインストールもログインも不要である。他のエンジンは選んだ場合だけ、その依存を用意する（下の依存表を参照）。選択中のエンジンが未導入・未ログインの時だけ設定画面で赤色警告が出る。ログインが切れると生成は「ログイン待ち」、使用量上限・クレジット枯渇は「制限待ち」としてキューに保持され、解消後の `signalAll` で自動再開する。「自動」議題・小説リサーチ・表紙生成はエンジンによらず仲介固定。チャット／グループごとのWeb検索ON/OFF（既定OFF）があり、Claude Code と Codex CLI では生成側が検索できる（Copilot CLI にはWeb検索ツールが無く検索なし生成）。

   | 機能 | 必要なもの |
   | --- | --- |
   | 基本チャット（Museエンジン） | Muse・定期実行・仲介設定 |
   | Claude Code | CLIと認証（`claude setup-token` の長期トークン（1年有効）を `~/.config/chara-chat/claude-oauth-token`（権限600）に置く運用に対応。トークンファイルがある場合は認証情報のコピーを上書きしない） |
   | Codex CLI | CLIと認証（システムプロンプトを分離して渡せる） |
   | GitHub Copilot | CLIと認証（システムプロンプトを分離する手段が無いため、設定と入力を区切り付きで連結して渡す） |
   | Gemini | PythonとAPIキー（同梱アダプタ tools/gemini-generate.py がシステムプロンプトを分離して渡す。アダプタの場所は自アプリ同梱か環境変数 CHARA_CHAT_GEMINI_ADAPTER_PATH の明示指定のみで、他アプリのスクリプトは使わない）、または対応ヘルパー（環境変数 CHARA_CHAT_GEMINI_HELPER_PATH で指定。未指定時は GEMINI_API_KEY 等による直接API経路。Web検索は直接API経路でのみ有効） |
   | 音声生成 | 対応する音声生成ツール（下記「音声読み上げ・SE」） |
   | アバター管理連携 | 連携先Spaceとslug設定（環境変数 CHARA_CHAT_AVATAR_MANAGER_SLUG） |
5. キャラクター情報を取り込む：アプリ内の「キャラクターを追加」から、書き出しJSON（avatar-profile/1.0 形式）の貼り付け・ファイル選択で取り込むか、一から作成する。Muse が設定を作成して追加してもよい。

## 前提条件と制限

- 生成（返信・レビュー・再生成・議題・小説の各工程）と推敲の実行には、仲介を動かす Muse 環境が前提である。既定の Muse エンジンでは生成用AI CLIは不要で、Claude Code／Codex CLI／GitHub Copilot／Gemini を選んだ場合だけ、そのエンジンの依存（上の依存表）が要る。仲介は Muse のエージェントとして起動され、仕事の取得・分離した生成プロセスでの生成・結果の書き戻しを行う。レビューによるキャラ設定の変更は承認待ちになり、利用者が差分を確認して承認するまで反映されない。キャラ設定の作成・見直しの指示書は `server/src/settings-guide.ts` が正本で、レビュー・生成用プロンプト・「指示書に沿って整理」が同じ文面を参照する。アバター管理ツールが無い環境では連携項目がグレーアウトされ、サーバ側でも連携の開始を拒否する。
- 現時点では Muse 環境なしでの単独動作は未対応である。Muse 環境が無い場所では、アプリの表示や記録は動いても生成・推敲は実行されない（仕事はキューに残り続ける）。
- チェック系（推敲の機械計測、字下げの機械的除去など）は外部依存なくコード内で完結している。本文とコード内の定義だけで処理し、外部ファイル・外部サービス・形態素解析などは使わない。

## 音声読み上げ・SE

- 声は環境ごとの登録で、コードには埋め込まれていない。音声生成ツール（irodori-cpu＋同梱アダプタ tools/tts-adapter-irodori.py、または CHARA_CHAT_TTS_CMD のアダプタ）が無い環境では読み上げ項目がグレーアウトされ、サーバ側でも生成を拒否する。内蔵SE「デフォルト(電子音)」はツール無しでも使える。
- 声ファイル（.voice.gguf）は声フォルダに置いて登録する。欠落している声は「声ファイルがありません」と表示され、別声へ置換されない。

## 環境変数（仲介のパス設定）

仲介が使うパスは環境変数で上書きできる。解決の優先順位は「環境変数 → 既存パス（下記の従来配置が存在すればそれを使う）→ 汎用的なデフォルト」。

| 環境変数 | 意味 | 汎用的なデフォルト |
| --- | --- | --- |
| `CHARA_CHAT_CLAUDE_BIN` | Claude Code バイナリのパス | `claude`（PATH から探す） |
| `CHARA_CHAT_CLAUDE_CONFIG_DIR` | 生成専用の設定フォルダ（認証情報のコピーを置く） | `~/.config/chara-chat/claude-config` |
| `CHARA_CHAT_CREDENTIALS_PATH` | 認証情報のコピー元（Claude Code のログイン情報ファイル） | `~/.claude/.credentials.json` |
| `CHARA_CHAT_CLAUDE_OAUTH_TOKEN_PATH` | Claude Code 長期トークンのファイル | `~/.config/chara-chat/claude-oauth-token` |
| `CHARA_CHAT_COPILOT_BIN` | GitHub Copilot CLI バイナリのパス | `copilot`（PATH から探す） |
| `CHARA_CHAT_COPILOT_HOME` | 生成専用の COPILOT_HOME（認証情報のコピーを置く） | `~/.config/chara-chat/copilot-home` |
| `CHARA_CHAT_COPILOT_CREDENTIALS_PATH` | 認証情報のコピー元（Copilot CLI のログイン情報ファイル） | `~/.copilot/config.json` |
| `CHARA_CHAT_CODEX_BIN` | Codex CLI バイナリのパス | `codex`（PATH から探す） |
| `CHARA_CHAT_CODEX_HOME` | 生成専用の CODEX_HOME（認証情報のコピーを置く） | `~/.config/chara-chat/codex-home` |
| `CHARA_CHAT_CODEX_CREDENTIALS_PATH` | 認証情報のコピー元（Codex CLI のログイン情報ファイル） | `~/.codex/auth.json` |
| `CHARA_CHAT_GEMINI_HELPER_PATH` | Gemini接続ヘルパーのパス | 空（未指定時は直接API経路） |
| `CHARA_CHAT_GEMINI_ADAPTER_PATH` | Gemini生成アダプタのパス（明示指定時のみ） | 自アプリ同梱アダプタ |
| `CHARA_CHAT_VOICE_DIR` | 声ファイルの置き場所 | 既存フォルダがあればそれ、無ければ `~/.local/share/chara-chat/voices` |
| `CHARA_CHAT_IRODORI_BIN` | irodori-cpu バイナリのパス | `~/.local/bin/irodori-cpu`、無ければ PATH |
| `CHARA_CHAT_TTS_CMD` | 音声生成アダプタのコマンド | 同梱アダプタ |
| `CHARA_CHAT_AVATAR_MANAGER_SLUG` | アバター管理ツールの slug | 空（未指定の間は連携不可） |
| `CHARA_CHAT_RUNTIME_DIR` | 仕事ごとの作業フォルダ（system.txt / user.txt の置き場）の親フォルダ | `~/.local/share/chara-chat/<space-slug>/runtime` |
| `CHARA_CHAT_WORK_DIR` | Claude Code を実行する時のカレントフォルダ | `~/.local/share/chara-chat/<space-slug>/workdir` |

作業フォルダはSpaceごとに分離される。環境変数で親フォルダを指定した場合も、その配下へ `<space-slug>/runtime`（作業用カレントは `<space-slug>/workdir`）を足した場所を使う。指定したフォルダ名自体が slug、または `slug-runtime` / `slug-workdir` で終わる場合は二重に足さず、そのフォルダをそのまま使う。

## このリポジトリに入れていないもの

- キャラクタ情報（設定文・画像）— アプリの DB 側にのみ存在し、コードとは分離している
- 会話ログ、レビュー履歴などの利用データ
- `app.db`（アプリのデータベース実体）、画像 blob 群
- 生成の作業ファイル（`runtime/`）と認証情報のコピー（`claude-config/`、`copilot-home/`、`codex-home/`）と長期トークン
- ビルド成果物（`dist/`）、監査・プローブの記録、アプリアイコン（`icon.webp`、バイナリのためこの経路では未収録）

## 更新の運用

- 更新はバージョン表記付きで行う。バージョンは vX.Y 形式で、1つの PR で 0.1 だけ上げ、README.md の更新履歴へ日付と変更内容を新しい順に記録する。更新履歴は各版1〜3行の要約とし、詳細はPR本文にジャンル別に全列挙する。PR がマージされたら、そのブランチは削除する。
- PR 本文では変更点を全部列挙し、ジャンル別に分けて羅列する。
- 特定作品のキャラクター名は、公知のものであってもリポジトリに入れない。一般的な語へ置換する。
- `drizzle/meta/_journal.json` の並びはリポジトリ側を正とし、新規マイグレーションは末尾へ追記する（`when` は単調増加）。
