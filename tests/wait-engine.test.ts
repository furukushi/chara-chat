import assert from "node:assert/strict";
import test from "node:test";
import { waitEngineOf } from "../server/src/reply-ai";

test("記録済みの保留エンジンを優先する", () => {
  assert.equal(waitEngineOf("gemini", "GEMINI_RATE_LIMITED HTTP 429"), "gemini");
  assert.equal(waitEngineOf("codex", ""), "codex");
  assert.equal(waitEngineOf("antigravity", ""), "antigravity");
});

test("列追加前の保留行は失敗詳細のアダプタ接頭辞から補う", () => {
  assert.equal(
    waitEngineOf("", "novel_exit=1\nGEMINI_AUTH_ERROR Gemini APIキーが未設定です"),
    "gemini",
  );
  assert.equal(waitEngineOf("", "novel_exit=1\nGEMINI_RATE_LIMITED HTTP 429"), "gemini");
  assert.equal(waitEngineOf("", "ANTIGRAVITY_AUTH_ERROR authentication required"), "antigravity");
  assert.equal(waitEngineOf("", "ANTIGRAVITY_RATE_LIMITED quota reached"), "antigravity");
});

test("分からない保留は空を返し、呼び出し側の補完に任せる", () => {
  assert.equal(waitEngineOf("", "You've hit your 5-hour limit"), "");
  assert.equal(waitEngineOf("muse", ""), "");
  assert.equal(waitEngineOf("unknown", ""), "");
});
