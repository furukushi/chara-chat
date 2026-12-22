import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { decodeNovelOutput, novelCommand } from "../server/src/novel-transport";

test("8192バイト境界をまたぐ日本語と改行を復元し、欠落は検出する", () => {
  const input = "a".repeat(8191) + "冬の空。\n".repeat(3000);
  const result = spawnSync("bash", ["-c", novelCommand("cat")], { input });
  assert.equal(result.status, 0);
  let raw = "";
  for (let i = 0; i < result.stdout.length; i += 8192)
    raw += result.stdout.subarray(i, i + 8192).toString("utf8");
  assert.match(raw, /^novel64:/);
  assert.equal(decodeNovelOutput(raw), input);
  assert.equal(decodeNovelOutput(input), input);
  assert.throws(() => decodeNovelOutput(raw.trim().slice(0, -4)));
  assert.throws(() => decodeNovelOutput("novel64:1:/w=="));
});

test("外部CLIの失敗コードと空出力を保持する", () => {
  const result = spawnSync("bash", ["-c", novelCommand("bash -c 'exit 124'")]);
  assert.equal(result.status, 124);
  assert.equal(result.stdout.length, 0);
});
