#!/usr/bin/env python3
"""キャラクターチャット 音声読み上げアダプタ（irodori-cpu 用・第一版）。

環境差の吸収境界はこのスクリプトの入出力契約に置く（設計書
voice-reading-design.md §4・§12.3）。別TTSツールを使う環境では、
同じ契約のアダプタを環境変数 CHARA_CHAT_TTS_CMD で差し替える。

契約:
  入力（stdin、JSON 1個）:
    {
      "schema_version": 1,
      "output_dir": "/abs/path",          # 成果物の置き場所（作る）
      "voice_dir": "/abs/path",           # 声ファイルのフォルダ
      "bitrate_kbps": 32,                 # MP3 のビットレート
      "items": [
        {
          "job_id": 123,
          "sentences": ["文1、", "文2。"],  # 正規化・分割済みの合成単位
          "pause_ms": 500,               # 区間と区間の間に挟む無音（ms）
          "pauses_ms": [500, 0],         # 区間ごとの無音（任意。各区間の後）
          "voice_id": "example_voice",
          "voice_file": "example-voice.voice.gguf",  # voice_dir 相対
          "instructions": "落ち着いた声で",  # 話し方の自由文（空可）
          "instructions_list": ["", "疑問の抑揚で"],  # 区間ごとの指示（任意）
          "speed": 1.0,
          "seed": 1234
        }
      ]
    }
  出力（stdout、JSON 1個）:
    {
      "schema_version": 1,
      "engine": "irodori-cpu",
      "engine_version": "0.2.0",
      "results": [
        {
          "job_id": 123,
          "ok": true,
          "file": "/abs/path/voice-123.mp3",  # ホスト内の成果物参照
          "mime": "audio/mpeg",
          "duration_ms": 5800,
          "byte_size": 23949,
          "sha256": "..."
        },
        {
          "job_id": 124,
          "ok": false,
          "error_kind": "voice_missing",  # tool_missing / voice_missing / synth_error
          "error": "理由",
          "retryable": false
        }
      ]
    }

合成は irodori-cpu の worker モード（JSON Lines 常駐）でモデルを
1回だけ読み込み、区間ごとに流す。PCM（48kHz モノラル s16le）を
区間の間に無音を挟んで結合する。無音は pauses_ms（区間ごと）が
あればその値、無ければ pause_ms（既定0.3秒。チャットの読み上げは
区切り記号の後に0.5秒空けるため500、小説は文・段落などの区切りで
間を変えるため pauses_ms が付く）。最後に ffmpeg で MP3
（24kHz モノラル）へ変換する。ffmpeg が無い環境では WAV のまま
返す（mime: audio/wav）。予測長が合成可能範囲（0.5〜60秒）の外で
弾かれた区間は、duration_scale で長さを範囲内へ寄せて再試行する
（短い台詞が塊全体を失敗させるのを防ぐ）。シェル引数は文字列連結
せず、本文や instructions を指示として解釈しない。
"""

import base64
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys

SAMPLE_RATE = 48000
SILENCE_SECONDS = 0.3
MODEL = os.environ.get("CHARA_CHAT_IRODORI_MODEL", "irodori-tts-v5-mf")


def find_irodori():
    env = os.environ.get("CHARA_CHAT_IRODORI_BIN", "").strip()
    if env:
        return os.path.expanduser(env)
    home_bin = os.path.expanduser("~/.local/bin/irodori-cpu")
    if os.path.exists(home_bin):
        return home_bin
    return shutil.which("irodori-cpu") or ""


def engine_version(binary):
    try:
        out = subprocess.run(
            [binary, "--version"], capture_output=True, text=True, timeout=15
        )
        text = (out.stdout or out.stderr or "").strip().splitlines()
        return text[0].strip() if text else ""
    except Exception:
        return ""


def write_wav(path, pcm):
    with open(path, "wb") as f:
        data_size = len(pcm)
        f.write(b"RIFF")
        f.write(struct.pack("<I", 36 + data_size))
        f.write(b"WAVEfmt ")
        f.write(struct.pack("<IHHIIHH", 16, 1, 1, SAMPLE_RATE, SAMPLE_RATE * 2, 2, 16))
        f.write(b"data")
        f.write(struct.pack("<I", data_size))
        f.write(pcm)


def trim_silence(pcm, keep_ms=40, threshold=300):
    """PCM（s16le モノラル）の前後の無音を切り詰める。

    合成結果自体が前後に無音を持つと、区間の間に挟む無音と合わさって
    間が pause_ms より長くなってしまうため、区切り記号の後の間が
    ほぼ固定（0.5秒）になるよう、発話の前後 keep_ms だけ残して切る。
    """
    total = len(pcm) // 2
    if total == 0:
        return pcm
    samples = struct.unpack(f"<{total}h", pcm[: total * 2])
    first = None
    last = None
    for idx, value in enumerate(samples):
        if abs(value) > threshold:
            if first is None:
                first = idx
            last = idx
    if first is None or last is None:
        return pcm
    keep = int(SAMPLE_RATE * keep_ms / 1000)
    start = max(0, first - keep)
    end = min(total, last + 1 + keep)
    return pcm[start * 2 : end * 2]


def main():
    request = json.load(sys.stdin)
    items = request.get("items", [])
    output_dir = request.get("output_dir", "")
    voice_dir = os.path.expanduser(request.get("voice_dir", ""))
    bitrate = int(request.get("bitrate_kbps", 32) or 32)
    os.makedirs(output_dir, exist_ok=True)

    binary = find_irodori()
    results = {}
    if not binary or not os.path.exists(binary):
        for item in items:
            results[item["job_id"]] = {
                "job_id": item["job_id"],
                "ok": False,
                "error_kind": "tool_missing",
                "error": "irodori-cpu が見つかりません",
                "retryable": False,
            }
        print(json.dumps({
            "schema_version": 1,
            "engine": "irodori-cpu",
            "engine_version": "",
            "results": [results[i["job_id"]] for i in items],
        }, ensure_ascii=False))
        return

    # 声ファイルの実在を先に確認し、使える声だけ worker へ登録する。
    voice_names = {}
    runnable = []
    for item in items:
        voice_file = item.get("voice_file", "")
        voice_path = os.path.join(voice_dir, voice_file) if voice_file else ""
        if not voice_file or ".." in voice_file or voice_file.startswith("/") or not os.path.exists(voice_path):
            results[item["job_id"]] = {
                "job_id": item["job_id"],
                "ok": False,
                "error_kind": "voice_missing",
                "error": f"声ファイルがありません: {voice_file}",
                "retryable": False,
            }
            continue
        name = item.get("voice_id") or f"job{item['job_id']}"
        voice_names[name] = voice_path
        runnable.append(item)

    if runnable:
        cmd = [binary, "worker", MODEL]
        for name, path in voice_names.items():
            cmd += ["--add-voice", f"{name}={path}"]
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
        )
        try:
            # ready 行を読み飛ばす。
            ready = proc.stdout.readline()
            if not ready:
                raise RuntimeError("worker が起動しませんでした")
            for item in runnable:
                job_id = item["job_id"]
                try:
                    # 区間と区間の間の無音。チャットは区切り記号の後に
                    # 0.5秒空けるため pause_ms=500 が渡る（記号が連続
                    # しても区間は1つにまとまるので間は固定）。小説は
                    # pauses_ms（区間ごとの間）が渡り、文・段落などの
                    # 区切りの強さで間が変わる。
                    pause_ms = item.get("pause_ms")
                    default_pause_seconds = (
                        max(0, int(pause_ms)) / 1000
                        if pause_ms is not None
                        else SILENCE_SECONDS
                    )
                    pauses_ms = item.get("pauses_ms") or []
                    instructions_list = item.get("instructions_list") or []

                    def silence_after(prev_idx):
                        if prev_idx is not None and prev_idx < len(pauses_ms):
                            seconds = max(0, int(pauses_ms[prev_idx])) / 1000
                        else:
                            seconds = default_pause_seconds
                        return b"\x00\x00" * int(SAMPLE_RATE * seconds)

                    def synthesize(req):
                        """区間1つを合成してPCMチャンク列を返す。

                        irodori-tts は予測長÷速さが0.5〜60秒の外だと
                        out_of_range で弾く。「バカ」「ねえ」の様な短い
                        台詞は速さ1.30だと0.5秒未満になり、塊全体が
                        失敗して再生成しても同じ所で止まっていた
                        （2026-12-19 利用者報告）。弾かれた区間だけ
                        duration_scale で長さを範囲内（短ければ約0.58秒、
                        長ければ約58秒）へ寄せて1回だけ再試行する。
                        """
                        for attempt in range(2):
                            proc.stdin.write(
                                json.dumps(req, ensure_ascii=False) + "\n"
                            )
                            proc.stdin.flush()
                            chunks = []
                            error = None
                            while True:
                                line = proc.stdout.readline()
                                if not line:
                                    raise RuntimeError("worker が終了しました")
                                msg = json.loads(line)
                                if msg.get("id") != req["id"]:
                                    continue
                                if msg.get("type") == "chunk":
                                    chunks.append(
                                        base64.b64decode(msg.get("pcm", ""))
                                    )
                                elif msg.get("type") == "end":
                                    break
                                elif msg.get("type") == "error":
                                    error = msg.get("error", {})
                                    break
                            if error is None:
                                return chunks
                            message = error.get("message", "")
                            match = re.search(
                                r"is ([\d.]+) s, outside", message
                            )
                            if (
                                attempt == 0
                                and error.get("code") == "out_of_range"
                                and match
                            ):
                                length = float(match.group(1))
                                if length < 0.5:
                                    req = {
                                        **req,
                                        "duration_scale": 0.58 / length,
                                    }
                                    continue
                                if length > 60:
                                    req = {
                                        **req,
                                        "duration_scale": 58 / length,
                                    }
                                    continue
                            raise RuntimeError(
                                f"{error.get('code', 'error')}: {message}"
                            )
                        return []

                    pcm_parts = []
                    prev_idx = None
                    for idx, sentence in enumerate(item.get("sentences", [])):
                        if not sentence.strip():
                            continue
                        req = {
                            "id": f"{job_id}-{idx}",
                            "type": "synthesize",
                            "text": sentence,
                            "voice": item.get("voice_id") or f"job{job_id}",
                            "language": "ja",
                        }
                        if item.get("seed") is not None:
                            req["seed"] = int(item["seed"]) + idx
                        if item.get("speed"):
                            req["speed"] = float(item["speed"])
                        # 区間ごとの指示があればそれを使い（空なら指示
                        # なし）、無ければ全体の指示を使う。
                        if instructions_list:
                            segment_instructions = (
                                instructions_list[idx]
                                if idx < len(instructions_list)
                                else ""
                            )
                        else:
                            segment_instructions = item.get("instructions") or ""
                        if segment_instructions:
                            req["instructions"] = segment_instructions
                        chunks = synthesize(req)
                        if chunks:
                            if pcm_parts:
                                pcm_parts.append(silence_after(prev_idx))
                            pcm_parts.append(trim_silence(b"".join(chunks)))
                            prev_idx = idx
                    pcm = b"".join(pcm_parts)
                    if not pcm:
                        raise RuntimeError("合成結果が空でした")
                    duration_ms = int(len(pcm) / 2 / SAMPLE_RATE * 1000)
                    wav_path = os.path.join(output_dir, f"voice-{job_id}.wav")
                    write_wav(wav_path, pcm)
                    out_path = wav_path
                    mime = "audio/wav"
                    ffmpeg = shutil.which("ffmpeg")
                    if ffmpeg:
                        mp3_path = os.path.join(output_dir, f"voice-{job_id}.mp3")
                        conv = subprocess.run(
                            [
                                ffmpeg, "-y", "-v", "error",
                                "-i", wav_path,
                                "-codec:a", "libmp3lame",
                                "-b:a", f"{bitrate}k",
                                "-ar", "24000", "-ac", "1",
                                mp3_path,
                            ],
                            capture_output=True,
                            timeout=120,
                        )
                        if conv.returncode == 0 and os.path.exists(mp3_path):
                            out_path = mp3_path
                            mime = "audio/mpeg"
                            os.remove(wav_path)
                    with open(out_path, "rb") as f:
                        data = f.read()
                    results[job_id] = {
                        "job_id": job_id,
                        "ok": True,
                        "file": out_path,
                        "mime": mime,
                        "duration_ms": duration_ms,
                        "byte_size": len(data),
                        "sha256": hashlib.sha256(data).hexdigest(),
                    }
                except Exception as e:  # 1件の失敗で全体を止めない
                    results[job_id] = {
                        "job_id": job_id,
                        "ok": False,
                        "error_kind": "synth_error",
                        "error": str(e)[:500],
                        "retryable": True,
                    }
        finally:
            try:
                proc.stdin.close()
            except Exception:
                pass
            try:
                proc.wait(timeout=30)
            except Exception:
                proc.kill()

    print(json.dumps({
        "schema_version": 1,
        "engine": "irodori-cpu",
        "engine_version": engine_version(binary),
        "results": [results[i["job_id"]] for i in items],
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
