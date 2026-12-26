# 音声読み上げの設定

- 声は環境ごとの登録で、コードには埋め込まれていない。音声生成ツール（irodori-cpu＋同梱アダプタ `tools/tts-adapter-irodori.py`、または `CHARA_CHAT_TTS_CMD` のアダプタ）が無い環境では読み上げ項目がグレーアウトされ、サーバ側でも生成を拒否する。内蔵SE「デフォルト(電子音)」はツール無しでも使える。
- 声ファイル（.voice.gguf）は声フォルダ（voice_dir。アプリの音声設定に表示される）の直下へ置いて登録する。欠落している声は「声ファイルがありません」と表示され、別声へ置換されない。
- 使う権利のある声だけを登録すること。本人の同意なく他人の声をまねる使い方はしない（モデルの利用条件でも禁じられている）。

## irodori-cpu で使う場合（同梱アダプタ）

1. 本体を入れる。irodori-cpu は日本語TTSモデル Irodori-TTS をCPUだけで動かす単体バイナリで、公式リポジトリは <https://github.com/nyosegawa/irodori-cpu> 。対応は x86-64／arm64 の Linux（glibc 2.34以降）と Appleシリコンの Mac（macOS 11以降）。公式のインストール手順は次の通りで、`~/.local/bin/irodori-cpu` に入る（実行前にスクリプトの中身を確認すること）。更新は `irodori-cpu update`。

   ```sh
   curl -fsSL https://raw.githubusercontent.com/nyosegawa/irodori-cpu/main/install.sh | sh
   ```

   バイナリの場所は環境変数 `CHARA_CHAT_IRODORI_BIN` で上書きできる（未指定時は `~/.local/bin/irodori-cpu`、無ければ PATH から探す）。この変数は仲介手順文へは渡らず、privileged 側の利用可否判定と同梱アダプタの実行時探索が、どちらも環境から直接読む。
2. モデルを取得する。同梱アダプタの既定モデルは `irodori-tts-v5-mf`（約1.7GB）で、初回使用時にも自動で取得されるが、先に取得しておくと初回の読み上げが待たされない。

   ```sh
   irodori-cpu pull irodori-tts-v5-mf
   ```

   モデル名は環境変数 `CHARA_CHAT_IRODORI_MODEL` で変えられる（privileged 側のサンプル合成および同梱アダプタの実行時探索が環境から直接読む。irodori-cpu が受け付けるモデル名または `.gguf` 実体パスを指定すること）。
3. 同梱アダプタの実行には python3 が要る。ffmpeg があると成果物は MP3（24kHzモノラル、ビットレートは全体設定の値。既定32kbps）になり、無い場合は WAV のまま返る（ffmpeg は任意で、URL取り込み時の画像トリミングにも利用され、無い場合はトリミング前の画像をそのまま使う）。
4. 声ファイルを作る。1人が話している参照音声（WAVE、数秒から数十秒程度。複数ファイルも渡せる）から作る。

   ```sh
   irodori-cpu voice ref1.wav ref2.wav example-voice.voice.gguf
   ```

   作った .voice.gguf を voice_dir の直下へ置くと、全体設定の音声に「未登録の声ファイル」として出るので、表示名（と声の説明文 caption。モブ等の使い分けはこの説明文を読んで判断される）を付けて登録する。登録後はキャラの音声設定や、モブ／ナレーター／自分の声の役割で選べる。
5. 全体設定で音声読み上げを ON にする（既定OFF）。声が未設定のキャラは読み上げを生成しない。ツールが揃っていない環境では項目がグレーアウトされ「音声生成ツールが必要です」と表示される。同梱アダプタ経路の利用可否は、アダプタ実体・python3・irodori-cpu バイナリの実在で判定される。
6. privileged 側の実行環境からホーム配下（`~/.local/bin/irodori-cpu` や声フォルダ・モデルキャッシュ）が見えず、導入・合成確認済みでも「音声生成ツールが必要です」のままになる環境では、環境変数を設定する仕組みが無ければ `server/src/env-defaults.ts` の `DEFAULT_VOICE_DIR` / `DEFAULT_IRODORI_BIN` / `DEFAULT_IRODORI_MODEL` へ実在確認済みのパスを宣言し、声フォルダを ts-spaces 配下の slug とは別の固定フォルダへ置く場合だけ `DEFAULT_VOICE_DIR_FIXED` を true にする（自Space内を指す宣言では false のままにし、slug・ホームへ追随させる。固定フォルダが privileged 側から見えない場合は、自Space内 `voices/` へも同じ声ファイルをコピーして揃える）。`DEFAULT_DECLARED_VOICES` へ用意済みの声（id・表示名・ファイル名・説明・読点／句点の間）を書いて `setupDeclaredVoices` アクションを実行する（未登録の声だけ登録し、音声読み上げを有効化する）。privileged 側のサンプル合成まで通すには、声ファイル・バイナリ・モデル実体（.gguf）を privileged 側から見える場所（自Space内の `voices/`・`tools/irodori-cpu`・`models/` 等。いずれも .gitignore 対象）へ置き、そのパスを宣言する（モデル名指定のままだとキャッシュが見えず取得待ちで実行予算を超える）。宣言した値は環境固有のため公開リポジトリへ戻さない。宣言前に、同梱アダプタで実際に1件合成できることを確認すること。

## 自作アダプタで使う場合（CHARA_CHAT_TTS_CMD）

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
