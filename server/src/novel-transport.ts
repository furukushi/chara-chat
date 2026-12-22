// 仲介の標準出力がバイト境界で分割されても、UTF-8 の復号はサーバーで一度だけ行う。
// Bash の pipefail で外部 CLI の終了コード（timeout 等）を保持する。
export function novelCommand(command: string) {
  return `(set -o pipefail; ${command} | (if command -v python3 >/dev/null; then python3 -c 'import sys,base64; b=sys.stdin.buffer.read(); b and print("novel64:%d:"%len(b)+base64.b64encode(b).decode("ascii"))'; else cat; fi))`;
}

export function decodeNovelOutput(raw: string): string {
  // Muse 自身の生成と従来の仲介は従来通り平文。
  const text = raw.trim();
  if (!text.startsWith("novel64:")) {
    if (raw.length > 400000) throw new Error("生成結果が長すぎます");
    return raw;
  }
  const match = /^novel64:(\d+):([A-Za-z0-9+/=]+)$/.exec(text);
  if (!match) throw new Error("小説の転送形式が不正です");
  const bytes = Buffer.from(match[2]!, "base64");
  const output = bytes.toString("utf8");
  if (!output.trim() || output.length > 400000 || bytes.length !== Number(match[1]) ||
      bytes.toString("base64") !== match[2] || !Buffer.from(output, "utf8").equals(bytes)) {
    throw new Error("小説の転送データが欠落または破損しています");
  }
  return output;
}
