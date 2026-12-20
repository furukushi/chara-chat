// 音声ファイル形式の判定（先頭バイト列による）。
//
// MP3 と ADTS 形式の AAC はどちらも 0xFF 0xEx〜0xFx の同期パターンで
// 始まるため、同期ビットだけでは区別できない。フレームヘッダの
// レイヤービットで分ける: MP3（MPEG Audio）はレイヤーが 00 以外、
// ADTS はレイヤーが常に 00 で、同期は12ビット（0xFFF）である。

export type AudioKind = "mp3" | "wav" | "ogg" | "m4a" | "aac" | "";

/** 先頭バイト列から音声形式を判定する。判定できない場合は空文字。 */
export function sniffAudioKind(bytes: Uint8Array): AudioKind {
  if (bytes.length < 4) return "";
  const b0 = bytes[0]!;
  const b1 = bytes[1]!;
  const b2 = bytes[2]!;
  const b3 = bytes[3]!;
  // WAV: RIFF チャンク + WAVE フォーム
  if (
    bytes.length >= 12 &&
    b0 === 0x52 && b1 === 0x49 && b2 === 0x46 && b3 === 0x46 && // "RIFF"
    bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45 // "WAVE"
  ) {
    return "wav";
  }
  // OGG: "OggS"
  if (b0 === 0x4f && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) return "ogg";
  // M4A 等の MP4 コンテナ: 先頭ボックスが ftyp
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70 // "ftyp"
  ) {
    return "m4a";
  }
  // MP3: ID3 タグ
  if (b0 === 0x49 && b1 === 0x44 && b2 === 0x33) return "mp3"; // "ID3"
  // フレーム同期（MP3 / ADTS 共通の入口）
  if (b0 === 0xff && (b1 & 0xe0) === 0xe0) {
    const layer = (b1 >> 1) & 0x03;
    if (layer === 0) {
      // レイヤー 00 は MPEG Audio では予約値。同期12ビット
      // （0xFFF、ID ビットを除く）なら ADTS 形式の AAC。
      return (b1 & 0xf6) === 0xf0 ? "aac" : "";
    }
    // MP3: バージョン予約値（01）と、ビットレート指数15・
    // サンプリング周波数指数3（いずれも予約値）を除く。
    const version = (b1 >> 3) & 0x03;
    const bitrateIndex = (b2 >> 4) & 0x0f;
    const sampleRateIndex = (b2 >> 2) & 0x03;
    if (version === 1 || bitrateIndex === 15 || sampleRateIndex === 3) return "";
    return "mp3";
  }
  return "";
}
