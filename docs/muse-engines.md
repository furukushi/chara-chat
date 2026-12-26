# 外部AIの設定

導入前に[環境変数の一覧](muse-environment.md)と現在の設定を確認する。認証情報はチャットやログに残さない。

## Claude Code

CLIで認証する。`claude setup-token` の長期トークンを使う場合は `~/.config/chara-chat/claude-oauth-token`（権限600）に保存する。トークンファイルがある場合は認証情報のコピーを上書きしない。

## Codex CLI・GitHub Copilot

対象のCLIを導入し、仲介の実行環境で認証を確認する。

## Antigravity CLI

1. 未導入なら公式インストーラ（https://antigravity.google/cli/install.sh）で `~/.local/bin/agy` に導入する。ログインと生成の両方で `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` を使う。
2. `python3 tools/antigravity-login.py start` を実行し、表示された認証URLを利用者に開いてもらう。
3. 認可コードを `python3 tools/antigravity-login.py submit-code` の標準入力に渡す。引数・ログ・報告にコードを残さない。
4. `python3 tools/antigravity-login.py status` で `status=done` を確認する。失敗時や30分の期限超過時は最初から新しいURLで認証する。
5. `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login --status` と短い生成で確認し、`markEngineLoginVerified` に `antigravity` を指定する。生成には同梱の `tools/antigravity-generate.py` を使う。

待機を中止するには `python3 tools/antigravity-login.py stop` を実行する。生成にはログイン中の契約枠を使い、追加クレジットの消費は無効にする。

## Gemini

- 対応ヘルパーは `CHARA_CHAT_GEMINI_HELPER_PATH`、次に `DEFAULT_GEMINI_HELPER_PATH` の順で参照する。
- 通常は利用可能なヘルパーを優先する。Web検索を指定し、直接接続用のキーもあれば直接APIを使う。ヘルパーしか使えない場合は検索を省く。
- 直接接続では `GEMINI_API_KEY`、`GOOGLE_API_KEY` の順で確認する。両方とも未設定ならキーファイルを使う。ファイルの指定は `--api-key-path`、`CHARA_CHAT_GEMINI_API_KEY_PATH`、`~/.config/chara-chat/gemini-api-key` の順に優先する。
- アダプタは自Spaceの `tools/gemini-generate.py` または `CHARA_CHAT_GEMINI_ADAPTER_PATH` で指定したものを使う。他のSpaceから流用しない。
- 設定後はモデル一覧と短い生成を確認し、`markEngineLoginVerified` に `gemini` を指定する。
