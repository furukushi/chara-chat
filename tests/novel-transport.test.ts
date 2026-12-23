import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decodeNovelFileOutput, decodeNovelOutput, novelCommand } from "../server/src/novel-transport";

test("生成本文はファイルへ書き、標準出力には終了コードとバイト数だけ出る", () => {
  const input = "a".repeat(8191) + "冬の空。\n".repeat(3000);
  const dir = mkdtempSync(join(tmpdir(), "novel-transport-"));
  const outputPath = join(dir, "output.txt");
  const result = spawnSync("bash", ["-c", novelCommand("cat", outputPath)], { input });
  assert.equal(result.status, 0);
  const stdout = result.stdout.toString("utf8");
  assert.match(stdout, new RegExp(`^novel_exit=0 novel_bytes=${Buffer.byteLength(input)}\\n$`));
  const bytes = readFileSync(outputPath);
  assert.equal(bytes.toString("utf8"), input);
  // 仲介は output_file_base64 にファイルを指定するだけで、本文を書き写さない。
  assert.equal(decodeNovelFileOutput(bytes.toString("base64")), input);
  assert.throws(() => decodeNovelFileOutput(bytes.toString("base64").slice(0, -2)));
  assert.throws(() => decodeNovelFileOutput(Buffer.from([0xff]).toString("base64")));
  assert.throws(() => decodeNovelFileOutput(""));
});

test("外部CLIの失敗コードと空出力を保持する", () => {
  const dir = mkdtempSync(join(tmpdir(), "novel-transport-"));
  const outputPath = join(dir, "output.txt");
  const result = spawnSync("bash", ["-c", novelCommand("bash -c 'exit 124'", outputPath)]);
  assert.equal(result.stdout.toString("utf8"), "novel_exit=124 novel_bytes=0\n");
  assert.equal(readFileSync(outputPath).length, 0);
});

test("旧方式の novel64 と平文も引き続き受け付ける", () => {
  const input = "冬の空。\n".repeat(100);
  const legacy = `novel64:${Buffer.byteLength(input)}:${Buffer.from(input, "utf8").toString("base64")}`;
  assert.equal(decodeNovelOutput(legacy), input);
  assert.equal(decodeNovelOutput(input), input);
  assert.throws(() => decodeNovelOutput(legacy.slice(0, -4)));
  assert.throws(() => decodeNovelOutput("novel64:1:/w=="));
});
