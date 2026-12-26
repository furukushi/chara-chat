import assert from "node:assert/strict";
import test from "node:test";
import {
  isGeminiQuotaExhausted,
  normalizeGeminiQuotaFailure,
  QUOTA_EXHAUSTED_REASON,
} from "../server/src/rate-limit";

// Gemini API の使用制限のうち、クレジット不足・クォータ枯渇のように
// クレジットを増やすか上限・課金設定を見直さない限り復帰しないものは
// quota_exhausted として即座に止め、一時的なレート制限は従来通り
// rate_limited（制限待ち）に載せる判定の検証。

test("クレジット枯渇・課金・支出上限は quota_exhausted", () => {
  const details = [
    "GEMINI_QUOTA_EXHAUSTED HTTP 402 Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing.",
    "exit=1 GEMINI_ERROR HTTP 402 Your prepayment credits are depleted.",
    "GEMINI_RATE_LIMITED HTTP 429 Your project has exceeded its monthly spending cap.",
    "GEMINI_RATE_LIMITED HTTP 429 Your billing account has exceeded its monthly spending cap.",
    "GEMINI_RATE_LIMITED HTTP 429 Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-3.8-flash",
    "GEMINI_RATE_LIMITED HTTP 429 You exceeded your current quota, please check your plan and billing details.",
  ];
  for (const detail of details) {
    assert.equal(isGeminiQuotaExhausted("gemini", "rate_limited", detail), true, detail);
    assert.equal(isGeminiQuotaExhausted("", "rate_limited", detail), true, detail);
  }
  // 旧アダプタが generation_error にしていた 402 も読み替える。
  assert.equal(
    isGeminiQuotaExhausted("gemini", "generation_error", "GEMINI_ERROR HTTP 402 Your prepayment credits are depleted."),
    true,
  );
  // 理由コード自体が quota_exhausted なら詳細によらない。
  assert.equal(isGeminiQuotaExhausted("gemini", QUOTA_EXHAUSTED_REASON, ""), true);
});

test("一時的なレート制限は制限待ちのまま", () => {
  const details = [
    "GEMINI_RATE_LIMITED HTTP 429 quotaId=GenerateRequestsPerMinutePerProjectPerModel-FreeTier retryDelay=53s You exceeded your current quota, please check your plan and billing details.",
    "GEMINI_RATE_LIMITED HTTP 429 quotaId=GenerateRequestsPerDayPerProjectPerModel-FreeTier You exceeded your current quota, please check your plan and billing details.",
    "GEMINI_RATE_LIMITED HTTP 429 Resource has been exhausted (e.g. check quota).",
    "GEMINI_RATE_LIMITED HTTP 429 Rate limit exceeded. Please retry in 30s.",
    "GEMINI_RATE_LIMITED HTTP 429 RESOURCE_EXHAUSTED",
  ];
  for (const detail of details) {
    assert.equal(isGeminiQuotaExhausted("gemini", "rate_limited", detail), false, detail);
  }
});

test("他エンジン・別種の失敗は読み替えない", () => {
  // Copilot のクレジット枯渇は従来通り制限待ち。
  assert.equal(
    isGeminiQuotaExhausted("copilot", "rate_limited", "AI credits depleted. quota exceeded."),
    false,
  );
  assert.equal(
    isGeminiQuotaExhausted("antigravity", "rate_limited", "ANTIGRAVITY_RATE_LIMITED Individual quota reached. Resets in 81h51m32s."),
    false,
  );
  // タイムアウトは詳細に quota の語があっても読み替えない。
  assert.equal(
    isGeminiQuotaExhausted("gemini", "timeout", "quota exceeded"),
    false,
  );
});

test("読み替え後の詳細は原因が分かり、元のエラーも残る", () => {
  const original = "exit=1 GEMINI_RATE_LIMITED HTTP 402 Your prepayment credits are depleted.";
  const normalized = normalizeGeminiQuotaFailure("gemini", "rate_limited", original);
  assert.equal(normalized.reason, QUOTA_EXHAUSTED_REASON);
  assert.match(normalized.detail, /Gemini APIのクレジット不足・クォータ枯渇/);
  assert.match(normalized.detail, /再試行せずエラーとして止めました/);
  assert.ok(normalized.detail.includes(original));
  // 二重に読み替えても文面が増えない。
  const again = normalizeGeminiQuotaFailure("gemini", normalized.reason, normalized.detail);
  assert.equal(again.detail, normalized.detail);
  // 対象外はそのまま。
  assert.deepEqual(
    normalizeGeminiQuotaFailure("gemini", "rate_limited", "GEMINI_RATE_LIMITED HTTP 429 Rate limit exceeded."),
    { reason: "rate_limited", detail: "GEMINI_RATE_LIMITED HTTP 429 Rate limit exceeded." },
  );
});
