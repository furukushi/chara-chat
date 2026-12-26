import assert from "node:assert/strict";
import test from "node:test";
import { errorDetailExcerpt, errorReasonLabel } from "../server/src/notify";

test("エラー理由コードは通知文用の表示名になる", () => {
  assert.equal(errorReasonLabel("timeout"), "タイムアウト");
  assert.equal(errorReasonLabel("pending_timeout"), "生成が開始されないまま停止");
  assert.equal(errorReasonLabel("auth_error"), "ログイン切れ");
  assert.equal(errorReasonLabel("character_deleted"), "登場キャラクターの削除");
  // 未知のコードはそのまま出す（理由が消えない）。
  assert.equal(errorReasonLabel("unknown_reason"), "unknown_reason");
});

test("詳細の抜粋は伏せ字処理をして1行に畳む", () => {
  const excerpt = errorDetailExcerpt("exit=1\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz");
  assert.doesNotMatch(excerpt, /abcdefghijklmnopqrstuvwxyz/);
  assert.doesNotMatch(excerpt, /\n/);
  assert.match(excerpt, /exit=1/);
});

test("長い詳細は抜粋で切られ、空の詳細は空になる", () => {
  const excerpt = errorDetailExcerpt("あ".repeat(300));
  assert.equal(excerpt.length, 201);
  assert.ok(excerpt.endsWith("…"));
  assert.equal(errorDetailExcerpt("  \n "), "");
});
