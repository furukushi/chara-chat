// 小説の生成結果は、仲介エージェントの文脈を経由させずファイルで渡す。
// 以前は標準出力を base64 化した一行（novel64:…）を仲介がそのまま
// completeNovelWork の output へ書き写す方式だったが、シーン本文級の
// 長さ（数万字）では書き写しが信頼できず、生成自体は成功していても
// generation_error になる事故があった。そのため生成コマンドの標準出力は
// output.txt へ直接書き、仲介は終了コードとバイト数だけを見て、
// output_file_base64 に {"$file": output.txt のパス} を渡す。
// 実バイト列は実行環境が base64 化して届け、サーバ側で一度だけ復号する。
export const NOVEL_OUTPUT_PATH = "{{runtime_dir}}/novel-<work_id>-<attempt_id>/output.txt";

export function shellPath(path: string) {
  const quote = (s: string) => "'" + s.replaceAll("'", `'"'"'`) + "'";
  return path.startsWith("~/") ? '"$HOME"/' + quote(path.slice(2)) : quote(path);
}

export function novelCommand(command: string, outputPath: string = NOVEL_OUTPUT_PATH) {
  const path = shellPath(outputPath);
  // pipefail はこの生成だけに適用（POSIX /bin/sh のように非対応のシェルでは安全にスキップ）。
  // 呼び出し元の errexit に関係なく結果を報告する。
  return `(s=0; n=0; (if (set -o pipefail) 2>/dev/null; then set -o pipefail; fi; ${command}) > ${path} || s=$?; if [ "$s" = 0 ]; then n=$(wc -c < ${path}) || s=$?; fi; echo "novel_exit=$s novel_bytes=$((n+0))")`;
}

/** output_file_base64（output.txt の実バイト列）から生成本文を復元する。 */
export function decodeNovelFileOutput(base64: string, expectedBytes: number): string {
  const text = base64.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 !== 0) {
    throw new Error("小説の転送形式が不正です");
  }
  const bytes = Buffer.from(text, "base64");
  if (!bytes.length || bytes.length !== expectedBytes || bytes.toString("base64") !== text) {
    throw new Error("小説の転送データが欠落または破損しています");
  }
  const output = bytes.toString("utf8");
  if (!output.trim() || output.length > 400000 || !Buffer.from(output, "utf8").equals(bytes)) {
    throw new Error("小説の転送データが欠落または破損しています");
  }
  return output;
}

// 旧方式（novel64 一行の書き写し）と、仲介自身が書く平文の互換用。
export function decodeNovelOutput(raw: string): string {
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
