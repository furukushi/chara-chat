import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { rateLimitResumeAt } from "../server/src/rate-limit";

// Antigravity CLI アダプタ（tools/antigravity-generate.py）を、偽の
// agy（ログイン状態と応答を環境変数で切り替える）で検証する。
// 実CLIはログインが必要なため、ここではアダプタ側の契約
// （連結・ツール無効化設定・エラー分類）だけを確認する。

const dir = mkdtempSync(join(tmpdir(), "antigravity-adapter-test-"));
const systemPath = join(dir, "system.txt");
const userPath = join(dir, "user.txt");
writeFileSync(systemPath, "システム材料");
writeFileSync(userPath, "ユーザー材料");
const fakeAgy = join(dir, "fake-agy.py");
writeFileSync(
  fakeAgy,
  `#!/usr/bin/env python3
import json, os, sys
if sys.argv[1:3] == ["login", "--status"]:
    if os.environ.get("FAKE_AGY_SIGNED_IN") == "1":
        print("signed in"); sys.exit(0)
    print("Error: not signed in; run 'agy login' to sign in", file=sys.stderr); sys.exit(1)
data = sys.stdin.read()
with open(os.environ["FAKE_AGY_CAPTURE"], "w") as f:
    json.dump({"argv": sys.argv[1:], "stdin": data,
               "gemini_key": os.environ.get("GEMINI_API_KEY")}, f)
mode = os.environ.get("FAKE_AGY_MODE", "ok")
if mode == "ok":
    print(json.dumps({"event": "result", "result": {"status": "SUCCESS", "response": "応答本文\\n"}}))
elif mode == "quota":
    print(json.dumps({"event": "result", "result": {"status": "ERROR", "response": "",
        "error": "Individual quota reached. Resets in 81h51m32s."}}))
    sys.exit(1)
elif mode == "empty":
    print(json.dumps({"event": "result", "result": {"status": "SUCCESS", "response": ""}}))
`,
);
chmodSync(fakeAgy, 0o755);
const adapter = join(process.cwd(), "tools", "antigravity-generate.py");

function runAdapter(extraArgs: string[], env: Record<string, string>) {
  const capture = join(dir, `capture-${Math.random()}.json`);
  try {
    const stdout = execFileSync(
      "python3",
      [adapter, "--model", "auto", "--system", systemPath, "--user", userPath, "--bin", fakeAgy, ...extraArgs],
      {
        encoding: "utf-8",
        env: { ...process.env, GEMINI_API_KEY: "dummy", FAKE_AGY_CAPTURE: capture, ...env },
      },
    );
    return { ok: true, stdout, stderr: "", capture };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    return { ok: false, stdout: err.stdout ?? "", stderr: err.stderr ?? "", capture };
  }
}

test("未ログインは生成を始めず ANTIGRAVITY_AUTH_ERROR で終わる", () => {
  const r = runAdapter([], { FAKE_AGY_SIGNED_IN: "0" });
  assert.equal(r.ok, false);
  assert.match(r.stderr, /^ANTIGRAVITY_AUTH_ERROR /);
});

test("成功時は応答本文だけを出し、連結とツール無効化設定を渡す", () => {
  const r = runAdapter([], { FAKE_AGY_SIGNED_IN: "1", FAKE_AGY_MODE: "ok" });
  assert.equal(r.ok, true);
  assert.equal(r.stdout, "応答本文\n");
  const capture = JSON.parse(
    execFileSync("cat", [r.capture], { encoding: "utf-8" }),
  ) as { argv: string[]; stdin: string; gemini_key: string | null };
  // APIキーは子プロセスへ渡さない（サブスクリプション枠で生成する）。
  assert.equal(capture.gemini_key, null);
  const settings = JSON.parse(capture.argv[capture.argv.indexOf("--settings") + 1]!) as {
    toolPermission: string;
    useG1Credits: boolean;
    permissions: { allow: string[]; deny: string[] };
  };
  assert.equal(settings.toolPermission, "strict");
  assert.equal(settings.useG1Credits, false);
  assert.deepEqual(settings.permissions.allow, []);
  assert.ok(settings.permissions.deny.includes("command(*)"));
  assert.ok(settings.permissions.deny.includes("read_url(*)"));
  // auto では --model を付けない。
  assert.ok(!capture.argv.includes("--model"));
  const prompt = (JSON.parse(capture.stdin) as { message: { content: string } }).message.content;
  assert.match(prompt, /システム材料/);
  assert.match(prompt, /ユーザー材料/);
});

test("Web検索オンでは read_url だけを許可する", () => {
  const r = runAdapter(["--web-search"], { FAKE_AGY_SIGNED_IN: "1", FAKE_AGY_MODE: "ok" });
  assert.equal(r.ok, true);
  const capture = JSON.parse(
    execFileSync("cat", [r.capture], { encoding: "utf-8" }),
  ) as { argv: string[] };
  const settings = JSON.parse(capture.argv[capture.argv.indexOf("--settings") + 1]!) as {
    permissions: { allow: string[]; deny: string[] };
  };
  assert.deepEqual(settings.permissions.allow, ["read_url(*)"]);
  assert.ok(!settings.permissions.deny.includes("read_url(*)"));
  assert.ok(settings.permissions.deny.includes("write_file(*)"));
});

test("枠の上限は ANTIGRAVITY_RATE_LIMITED、空応答は ANTIGRAVITY_ERROR", () => {
  const quota = runAdapter([], { FAKE_AGY_SIGNED_IN: "1", FAKE_AGY_MODE: "quota" });
  assert.equal(quota.ok, false);
  assert.match(quota.stderr, /^ANTIGRAVITY_RATE_LIMITED .*Resets in 81h51m32s/);
  const empty = runAdapter([], { FAKE_AGY_SIGNED_IN: "1", FAKE_AGY_MODE: "empty" });
  assert.equal(empty.ok, false);
  assert.match(empty.stderr, /^ANTIGRAVITY_ERROR /);
});

test("制限待ちの再開時刻は Resets in の残り時間を解釈する", () => {
  const heldAt = Date.UTC(2026, 11, 23, 10, 0, 0);
  const resume = rateLimitResumeAt(
    "ANTIGRAVITY_RATE_LIMITED Individual quota reached. Resets in 81h51m32s.",
    heldAt,
  );
  assert.equal(resume, heldAt + (81 * 3600 + 51 * 60 + 32) * 1000);
});
