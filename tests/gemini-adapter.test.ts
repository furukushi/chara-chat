import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Gemini API アダプタ（tools/gemini-generate.py）のエラー分類を、
// 偽の接続ヘルパー（エラー応答を環境変数で切り替える）で検証する。
// クレジット不足・クォータ枯渇は GEMINI_QUOTA_EXHAUSTED（再試行せず
// エラーとして止める）、一時的なレート制限は GEMINI_RATE_LIMITED
// （制限待ち）に分ける。

const dir = mkdtempSync(join(tmpdir(), "gemini-adapter-test-"));
const systemPath = join(dir, "system.txt");
const userPath = join(dir, "user.txt");
writeFileSync(systemPath, "システム材料");
writeFileSync(userPath, "ユーザー材料");
const fakeHelper = join(dir, "fake-helper.py");
writeFileSync(
  fakeHelper,
  `#!/usr/bin/env python3
import json, os, sys
sys.stdin.read()
mode = os.environ.get("FAKE_GEMINI_MODE", "ok")
def error(status, message, details=None):
    body = {"error": {"code": status, "message": message, "status": "RESOURCE_EXHAUSTED"}}
    if details:
        body["error"]["details"] = details
    print(json.dumps({"error": {"status": status, "body": json.dumps(body)}}))
if mode == "ok":
    print(json.dumps({"candidates": [{"content": {"parts": [{"text": "応答本文"}]}}]}))
elif mode == "credits":
    error(402, "Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing.")
elif mode == "spending_cap":
    error(429, "Your project has exceeded its monthly spending cap.")
elif mode == "quota":
    error(429, "You exceeded your current quota, please check your plan and billing details.")
elif mode == "per_minute":
    error(429, "You exceeded your current quota, please check your plan and billing details.",
          [{"violations": [{"quotaId": "GenerateRequestsPerMinutePerProjectPerModel-FreeTier"}]},
           {"retryDelay": "53s"}])
elif mode == "per_day":
    error(429, "You exceeded your current quota, please check your plan and billing details.",
          [{"violations": [{"quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]}])
elif mode == "rate_limit":
    error(429, "Rate limit exceeded. Please retry in 30s.")
elif mode == "auth":
    error(403, "API key not valid. Please pass a valid API key.")
`,
);
const adapter = join(process.cwd(), "tools", "gemini-generate.py");

function runAdapter(mode: string) {
  try {
    const stdout = execFileSync(
      "python3",
      [adapter, "--model", "auto", "--system", systemPath, "--user", userPath, "--helper-path", fakeHelper],
      { encoding: "utf-8", env: { ...process.env, FAKE_GEMINI_MODE: mode } },
    );
    return { ok: true, stdout, stderr: "" };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    return { ok: false, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

test("成功時は応答本文だけを出す", () => {
  const r = runAdapter("ok");
  assert.equal(r.ok, true);
  assert.equal(r.stdout, "応答本文\n");
});

test("クレジット枯渇・支出上限・クォータ枯渇は GEMINI_QUOTA_EXHAUSTED", () => {
  for (const mode of ["credits", "spending_cap", "quota"]) {
    const r = runAdapter(mode);
    assert.equal(r.ok, false, mode);
    assert.match(r.stderr, /^GEMINI_QUOTA_EXHAUSTED /, mode);
  }
});

test("分単位・日単位の上限と一時的なレート制限は GEMINI_RATE_LIMITED", () => {
  for (const mode of ["per_minute", "per_day", "rate_limit"]) {
    const r = runAdapter(mode);
    assert.equal(r.ok, false, mode);
    assert.match(r.stderr, /^GEMINI_RATE_LIMITED /, mode);
  }
  // 分類の手掛かり（quotaId・retryDelay）が詳細に残る。
  const perMinute = runAdapter("per_minute");
  assert.match(perMinute.stderr, /quotaId=GenerateRequestsPerMinutePerProjectPerModel-FreeTier/);
  assert.match(perMinute.stderr, /retryDelay=53s/);
});

test("APIキー無効は GEMINI_AUTH_ERROR のまま", () => {
  const r = runAdapter("auth");
  assert.equal(r.ok, false);
  assert.match(r.stderr, /^GEMINI_AUTH_ERROR /);
});
