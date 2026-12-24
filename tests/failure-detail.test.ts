import assert from "node:assert/strict";
import test from "node:test";
import { formatFailureLog, redactFailureDetail } from "../server/src/failure-detail";

test("エンジン・エラー種別・詳細を全体ログの形に残す", () => {
  const text = formatFailureLog({
    reason: "generation_error",
    engine: "codex",
    detail: "exit=1\nERROR: model_not_in_accessible_catalog",
    context: ["対象: request_id=42（chat / target_id=11）"],
  });
  assert.match(text, /理由: generation_error/);
  assert.match(text, /エンジン: Codex CLI（codex）/);
  assert.match(text, /request_id=42/);
  assert.match(text, /詳細: exit=1\nERROR: model_not_in_accessible_catalog/);
});

test("詳細が空でも未記録である旨とエンジン不明を明記する", () => {
  const text = formatFailureLog({ reason: "generation_error", detail: "" });
  assert.match(text, /エンジン: 不明（記録なし）/);
  assert.match(text, /詳細: （渡されませんでした/);
});

test("認証情報とメールアドレスを伏せ、切り分け情報は残す", () => {
  // ダミー値は組み立てて作る（配布前チェックの検出パターンに
  // そのまま掛からない形にするため）。
  const detail = [
    "exit=1",
    `GEMINI_AUTH_ERROR api_key=${"AIza" + "SyDUMMY".repeat(4)}`,
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
    `CLAUDE_CODE_OAUTH_TOKEN=${"sk-" + "ant-dummy-token-value-1234567890"}`,
    `user: ${"someone" + "@" + "example.com"}`,
    "Resets in 81h51m32s",
  ].join("\n");
  const redacted = redactFailureDetail(detail);
  assert.doesNotMatch(redacted, /AIzaSy/);
  assert.doesNotMatch(redacted, /abcdefghijklmnopqrstuvwxyz/);
  assert.doesNotMatch(redacted, /sk-ant/);
  assert.ok(!redacted.includes("someone" + "@" + "example.com"));
  assert.match(redacted, /exit=1/);
  assert.match(redacted, /GEMINI_AUTH_ERROR/);
  assert.match(redacted, /Resets in 81h51m32s/);
});

test("長い詳細は頭と末尾を残して中を省略する", () => {
  const detail = `exit=1 ${"x".repeat(3000)} tail-error`;
  const text = formatFailureLog({ reason: "generation_error", engine: "claude", detail });
  assert.match(text, /exit=1/);
  assert.match(text, /中略/);
  assert.match(text, /tail-error$/);
});
