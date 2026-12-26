# 音声読み上げの設定

利用する権利のある声だけを登録する。他人の声を使う場合は本人の同意を得る。内蔵の効果音だけなら音声生成ツールは不要。

## 同梱アダプタで読み上げる

[公式の irodori-cpu](https://github.com/nyosegawa/irodori-cpu) と Python 3 を使う。対象は Linux（x86-64／arm64、glibc 2.34以降）と Appleシリコン搭載のMac（macOS 11以降）。ffmpeg があればMP3（24kHzモノラル、既定32kbps）、なければWAVで保存する。

1. 公式スクリプトの内容を確認してから本体を導入する。既定の配置先は `~/.local/bin/irodori-cpu`。更新には `irodori-cpu update` を使う。

   ```sh
   curl -fsSL https://raw.githubusercontent.com/nyosegawa/irodori-cpu/main/install.sh | sh
   ```

2. 初回の待ち時間を短くするには、既定モデル（約1.7GB）を先に取得する。

   ```sh
   irodori-cpu pull irodori-tts-v5-mf
   ```

3. 1人分の参照音声（WAVE、数秒〜数十秒）から声ファイルを作る。複数ファイルも指定できる。

   ```sh
   irodori-cpu voice ref1.wav ref2.wav example-voice.voice.gguf
   ```

4. 音声設定に表示される `voice_dir` 直下へ `.voice.gguf` を置く。「未登録の声ファイル」で表示名と説明を登録する。説明はモブなどの声を選ぶ際に使われる。
5. 全体設定で音声読み上げをオンにし、キャラクターや役割に声を割り当ててサンプルを確認する。声が未設定のキャラクターは読み上げない。

### 「音声生成ツールが必要です」と表示される場合

- privileged 側から `tools/tts-adapter-irodori.py`、Python 3、irodori-cpu を確認できるか調べる。実行ファイルは `CHARA_CHAT_IRODORI_BIN`、モデル名やファイルは `CHARA_CHAT_IRODORI_MODEL` で指定する。詳しくは[音声の環境変数](muse-environment.md#音声)を参照する。
- ホームが見えない場合は、自Space内の `voices/`、`tools/irodori-cpu`、`models/` などに実体を置く。モデルはキャッシュに依存しないよう `.gguf` のパスで指定する。固定の声フォルダが見えなければ同じファイルを `voices/` にもコピーする。
- 環境変数も使えない場合は、同梱アダプタで1件合成してから、環境内に限り `server/src/env-defaults.ts` に確認済みの値を設定する。公開差分には含めない。
- `DEFAULT_DECLARED_VOICES` に声のID、表示名、ファイル名、説明、読点・句点の間を設定し、`setupDeclaredVoices` を実行すると、未登録の声を追加して読み上げを有効にできる。

## 自作アダプタを使う

`CHARA_CHAT_TTS_CMD` に起動コマンド（例 `python3 /path/to/my-adapter.py`）を設定する。実行ファイルや指定スクリプトが存在しない場合は未導入扱いになる。

シェル経由で1回起動し、標準入力と標準出力でJSONを1件ずつ受け渡す。ログは標準エラーへ出す。終了コードが0以外、または出力がJSON以外の場合は全件が再試行可能な合成失敗になる。

### 入力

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

### 出力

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
