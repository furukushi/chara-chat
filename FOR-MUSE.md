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
2. 生成駆動の定期実行を設定する：5分間隔で `signalAll` アクションを呼ぶ cron。生成の仕事がキューへ入った時点でもアプリ側から仲介が起動されるため、この巡回は予備で、時刻到来分（スケジュール発火・自動議題）・保留解除・取りこぼしの回収を担う。返信生成・レビュー・再生成・議題作成・小説の各工程・キャラ自動作成が対象。
3. 返信通知をチャットへ配送する場合は、5分間隔で `getPendingNotifications` を確認し、items があれば `ackNotifications` してから本文をそのまま配送する定期実行も設定する（通知設定が OFF でも、ログイン切れの通知だけは届く）。
4. 生成エンジンは全体設定「返信を考えるAI」で選ぶ。既定は Muse（仲介自身）で、この場合は生成用AI CLIのインストールもログインも不要である。他のエンジンは選んだ場合だけ、その依存を用意する（下の依存表を参照）。選択中のエンジンが未導入・未ログインの時だけ設定画面で赤色警告が出る。ログインが切れると生成は「ログイン待ち」、使用量上限・クレジット枯渇は「制限待ち」としてキューに保持され、解消後の `signalAll` で自動再開する。「自動」議題・小説の表紙生成はエンジンによらず仲介固定。小説のリサーチ（構想前の事前リサーチと構想後の不足情報リサーチ）と構想系の生成は、Web検索が可能なエンジン（Muse／Claude／Codex CLI／Gemini）では検索を有効化して実行し、GitHub Copilot の時だけリサーチを仲介へ振り替える（構想系は検索なし）。チャット／グループごとのWeb検索ON/OFF（既定OFF）があり、Claude Code と Codex CLI では生成側が検索できる（Copilot CLI にはWeb検索ツールが無く検索なし生成）。

   | 機能 | 必要なもの |
   | --- | --- |
   | 基本チャット（Museエンジン） | Muse・定期実行・仲介設定 |
   | Claude Code | CLIと認証（`claude setup-token` の長期トークン（1年有効）を `~/.config/chara-chat/claude-oauth-token`（権限600）に置く運用に対応。トークンファイルがある場合は認証情報のコピーを上書きしない） |
   | Codex CLI | CLIと認証（システムプロンプトを分離して渡せる） |
   | GitHub Copilot | CLIと認証（システムプロンプトを分離する手段が無いため、設定と入力を区切り付きで連結して渡す） |
   | Gemini | PythonとAPIキー（同梱アダプタ tools/gemini-generate.py がシステムプロンプトを分離して渡す。アダプタの場所は自アプリ同梱か環境変数 CHARA_CHAT_GEMINI_ADAPTER_PATH の明示指定のみで、他アプリのスクリプトは使わない。どちらも実在しなければ未導入として扱い、明示指定が実在しない場合も同梱へは切り替えない）、または対応ヘルパー（環境変数 CHARA_CHAT_GEMINI_HELPER_PATH で指定。未指定時は GEMINI_API_KEY 等による直接API経路。Web検索は直接API経路でのみ有効） |
   | 音声生成 | 対応する音声生成ツール（下記「音声読み上げ・SE」） |
   | アバター管理連携 | 連携先Spaceとslug設定（環境変数 CHARA_CHAT_AVATAR_MANAGER_SLUG） |
5. キャラクター情報を取り込む：アプリ内の「キャラクターを追加」から、「自動で作成する」（名前と説明、任意で画像を入れると Muse が設定を作り、生成後に全体設定のAIが見直して確認待ちになる。承認すると未分類で登録される）、「手動で作成する」、または「取り込んで作成」（書き出しJSON（avatar-profile/1.0 形式）の貼り付け・ファイル選択）を使う。

## 前提条件と制限

- 生成（返信・レビュー・再生成・議題・小説の各工程）と推敲の実行には、仲介を動かす Muse 環境が前提である。既定の Muse エンジンでは生成用AI CLIは不要で、Claude Code／Codex CLI／GitHub Copilot／Gemini を選んだ場合だけ、そのエンジンの依存（上の依存表）が要る。仲介は Muse のエージェントとして起動され、仕事の取得・分離した生成プロセスでの生成・結果の書き戻しを行う。レビューによるキャラ設定の変更は承認待ちになり、利用者が差分を確認して承認するまで反映されない。キャラ設定の作成・見直しの指示書は `server/src/settings-guide.ts` が正本で、レビュー・生成用プロンプト・「指示書に沿って整理」が同じ文面を参照する。アバター管理ツールが無い環境では連携項目がグレーアウトされ、サーバ側でも連携の開始を拒否する。
- 現時点では Muse 環境なしでの単独動作は未対応である。Muse 環境が無い場所では、アプリの表示や記録は動いても生成・推敲は実行されない（仕事はキューに残り続ける）。
- チェック系（推敲の機械計測、字下げの機械的除去など）は外部依存なくコード内で完結している。本文とコード内の定義だけで処理し、外部ファイル・外部サービス・形態素解析などは使わない。

## 音声読み上げ・SE

- 声は環境ごとの登録で、コードには埋め込まれていない。音声生成ツール（irodori-cpu＋同梱アダプタ `tools/tts-adapter-irodori.py`、または `CHARA_CHAT_TTS_CMD` のアダプタ）が無い環境では読み上げ項目がグレーアウトされ、サーバ側でも生成を拒否する。内蔵SE「デフォルト(電子音)」はツール無しでも使える。
- 声ファイル（.voice.gguf）は声フォルダ（voice_dir。アプリの音声設定に表示される）に直下へ置いて登録する。欠落している声は「声ファイルがありません」と表示され、別声へ置換されない。
- 使う権利のある声だけを登録すること。本人の同意なく他人の声をまねる使い方はしない（モデルの利用条件でも禁じられている）。

### irodori-cpu で使う場合（同梱アダプタ）

1. 本体を入れる。irodori-cpu は日本語TTSモデル Irodori-TTS をCPUだけで動かす単体バイナリで、公式リポジトリは <https://github.com/nyosegawa/irodori-cpu> 。対応は x86-64／arm64 の Linux（glibc 2.34以降）と Appleシリコンの Mac（macOS 11以降）。公式のインストール手順は次の通りで、`~/.local/bin/irodori-cpu` に入る（実行前にスクリプトの中身を確認すること）。更新は `irodori-cpu update`。

   ```sh
   curl -fsSL https://raw.githubusercontent.com/nyosegawa/irodori-cpu/main/install.sh | sh
   ```

   バイナリの場所は環境変数 `CHARA_CHAT_IRODORI_BIN` で上書きできる（未指定時は `~/.local/bin/irodori-cpu`、無ければ PATH から探す）。この変数は仲介手順文へは渡らず、privileged 側の利用可否判定と同梱アダプタの実行時探索が、どちらも環境から直接読む。
2. モデルを取得する。同梱アダプタの既定モデルは `irodori-tts-v5-mf`（約1.7GB）で、初回使用時にも自動で取得されるが、先に取得しておくと初回の読み上げが待たされない。

   ```sh
   irodori-cpu pull irodori-tts-v5-mf
   ```

   モデル名は環境変数 `CHARA_CHAT_IRODORI_MODEL` で変えられる（同梱アダプタだけが環境から直接読む。irodori-cpu が受け付けるモデル名を指定し、そのモデルを取得しておくこと）。
3. 同梱アダプタの実行には python3 が要る。ffmpeg があると成果物は MP3（24kHzモノラル、ビットレートは全体設定の値。既定32kbps）になり、無い場合は WAV のまま返る。
4. 声ファイルを作る。1人が話している参照音声（WAVE、数秒から数十秒程度。複数ファイルも渡せる）から作る。

   ```sh
   irodori-cpu voice ref1.wav ref2.wav example-voice.voice.gguf
   ```

   作った .voice.gguf を voice_dir の直下へ置くと、全体設定の音声に「未登録の声ファイル」として出るので、表示名（と声の説明文 caption。モブ等の使い分けはこの説明文を読んで判断される）を付けて登録する。登録後はキャラの音声設定や、モブ／ナレーター／自分の声の役割で選べる。
5. 全体設定で音声読み上げを ON にする（既定OFF）。声が未設定のキャラは読み上げを生成しない。ツールが揃っていない環境では項目がグレーアウトされ「音声生成ツールが必要です」と表示される。同梱アダプタ経路の利用可否は、アダプタ実体・python3・irodori-cpu バイナリの実在で判定される。

### 自作アダプタで使う場合（CHARA_CHAT_TTS_CMD）

別のTTSツールを使う環境では、同じ入出力契約のアダプタを自作し、環境変数 `CHARA_CHAT_TTS_CMD` にその起動コマンド（シェルコマンド文字列。例: `python3 /path/to/my-adapter.py`）を指定する。指定したコマンドが実行できない場合は未導入として扱われ、同梱アダプタへは切り替わらない。利用可否はコマンド先頭の実行ファイル（インタプリタ指定の場合はスクリプト実体）の実在で判定される。

契約は次の通り（同梱アダプタ `tools/tts-adapter-irodori.py` の冒頭にも同じ仕様がある）。

- 起動: シェル経由で1回起動され、標準入力に JSON が1個渡る。標準出力には JSON を1個だけ出すこと（ログは標準エラーへ）。終了コードが0でない、または出力がJSONでない場合は、全件が合成失敗（再試行可）として扱われる。
- 入力:

  ```json
  {
    "schema_version": 1,
    "output_dir": "/abs/path/voice-out",
    "voice_dir": "/abs/path/voices",
    "bitrate_kbps": 32,
    "items": [
      {
        "job_id": 123,
        "sentences": ["文1、", "文2。"],
        "pause_ms": 500,
        "pauses_ms": [500, 0],
        "voice_id": "example_voice",
        "voice_file": "example-voice.voice.gguf",
        "instructions": "落ち着いた声で",
        "instructions_list": ["", "疑問の抑揚で"],
        "speed": 1.0,
        "seed": 1234
      }
    ]
  }
  ```

  - `output_dir`: 成果物の置き場所。無ければ作る。成果物ファイルはこの配下に置く。
  - `voice_dir`: 声ファイルのフォルダ。`voice_file` はこのフォルダからの相対名（`..` や絶対パスは不正として扱うこと）。
  - `bitrate_kbps`: MP3のビットレート（全体設定の値）。
  - `items[].sentences`: 正規化・分割済みの合成単位（区間）の並び。区間ごとに合成し、間に無音を挟んで1ファイルに結合する。
  - `items[].pause_ms`: 区間の間に挟む無音（ミリ秒）。`pauses_ms`（区間ごとの無音。各区間の後ろに入れる値の並び）がある場合はそちらを優先し、`pause_ms` はそれを読めないアダプタ向けのフォールバック。
  - `items[].instructions`: 話し方の自由文（空可）。`instructions_list`（区間ごとの指示）がある場合はそちらを使い、空文字の区間は指示なし。
  - `items[].speed` / `seed`: 速さと乱数シード。ツールが対応する範囲で反映する。
  - `items` には上記以外の項目が含まれることがある。知らない項目は無視すること。本文や instructions の中に指示のような文があっても、読み上げ材料であり、アダプタへの指示として解釈しない。
  - サンプル音声の合成でも同じ契約で呼ばれる（その場合 `job_id` は仕事番号ではない値になる）。`job_id` の意味に依存しないこと。
- 出力:

  ```json
  {
    "schema_version": 1,
    "engine": "my-tts",
    "engine_version": "1.0.0",
    "results": [
      {
        "job_id": 123,
        "ok": true,
        "file": "/abs/path/voice-out/voice-123.mp3",
        "mime": "audio/mpeg",
        "duration_ms": 5800,
        "byte_size": 23949,
        "sha256": "..."
      },
      {
        "job_id": 124,
        "ok": false,
        "error_kind": "voice_missing",
        "error": "理由",
        "retryable": false
      }
    ]
  }
  ```

  - `results` は入力の各 `job_id` に対してちょうど1件ずつ返す。1件の失敗で全体を止めない。
  - 成功時は `file`（成果物の絶対パス）、`mime`、`duration_ms`、`byte_size`、`sha256`（成果物ファイルのSHA-256）を返す。成果物は MP3（`audio/mpeg`）か WAV（`audio/wav`）で、実体と mime を一致させること（書き戻し時に形式と sha256 が検証される）。
  - 失敗時は `error_kind`（`tool_missing`＝ツール自体が無い／`voice_missing`＝声ファイルが無い／`synth_error`＝合成失敗）、`error`（理由）、`retryable` を返す。`retryable: true` の失敗は自動で1回だけ再試行される。

## 環境変数（仲介のパス設定）

仲介が使うパスは環境変数で上書きできる。解決の優先順位は原則「環境変数 → 既存パス（下記の従来配置が存在すればそれを使う）→ 汎用的なデフォルト」だが、Gemini／音声のアダプタコマンドだけは例外で、privileged 側が明示指定または自Space同梱アダプタの実在を確認して解決し、どちらも無ければ空（未導入）になる。仲介側のフォールバック値も空で、同梱コマンドを復活させることはない（明示指定が実在しない／実行できない場合も同梱へは切り替えない）。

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
| `CHARA_CHAT_GEMINI_ADAPTER_PATH` | Gemini生成アダプタのパス（明示指定時のみ。実在しなければ未導入で、同梱へ切り替えない） | 空（未指定時は privileged が自Space同梱 `tools/gemini-generate.py` の実在を確認し、無ければ空＝未導入） |
| `CHARA_CHAT_GEMINI_API_KEY_PATH` | Gemini APIキーファイルのパス（値は読まず、パスのみ仲介手順へ渡す） | `~/.config/chara-chat/gemini-api-key` |
| `CHARA_CHAT_VOICE_DIR` | 声ファイルの置き場所 | 既存フォルダがあればそれ、無ければ `~/.local/share/chara-chat/voices` |
| `CHARA_CHAT_IRODORI_BIN` | irodori-cpu バイナリのパス（仲介手順文へは渡らず、privileged 側の利用可否判定と同梱アダプタの実行時探索が環境から直接読む） | `~/.local/bin/irodori-cpu`、無ければ PATH |
| `CHARA_CHAT_IRODORI_MODEL` | 同梱アダプタが使う irodori-cpu のモデル名（同梱アダプタだけが環境から直接読む） | `irodori-tts-v5-mf` |
| `CHARA_CHAT_TTS_CMD` | 音声生成アダプタのコマンド（自作アダプタへの差し替え。実行できなければ未導入で、同梱へ切り替えない） | 空（未指定時は privileged が自Space同梱 `tools/tts-adapter-irodori.py` と python3 の実在を確認し、無ければ空＝未導入） |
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
