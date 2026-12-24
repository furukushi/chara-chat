import assert from "node:assert/strict";
import test from "node:test";
import {
  countGarbleInText,
  countGarbleInValue,
  isSmallGarble,
  repairGarbledText,
  repairGarbledValue,
} from "../server/src/json-fix";

test("置換文字の連続を1箇所として数える", () => {
  assert.deepEqual(countGarbleInText("見逃が���ない"), { chars: 3, runs: 1 });
  assert.deepEqual(countGarbleInText("通常の文章"), { chars: 0, runs: 0 });
});

test("元の欄と化けた箇所を除けば一致する場合は元の値を復元する", () => {
  assert.equal(
    repairGarbledText("見逃が���ないでよねっ", "見逃がさないでよねっ"),
    "見逃がさないでよねっ",
  );
});

test("元と一致しない場合は化けた箇所だけ除去する", () => {
  assert.equal(repairGarbledText("新しい�文章", "元の文章"), "新しい文章");
  assert.equal(repairGarbledText("新しい�文章", undefined), "新しい文章");
});

test("JSON値全体を欄ごとに対応付けて修復する", () => {
  const before = { greeting: "見逃がさない", traits: [{ label: "苦手" }] };
  const value = { greeting: "見逃が���ない", traits: [{ label: "苦�手" }], summary: "要約�" };
  assert.deepEqual(repairGarbledValue(value, before), {
    greeting: "見逃がさない",
    traits: [{ label: "苦手" }],
    summary: "要約",
  });
  assert.deepEqual(countGarbleInValue(value), { chars: 5, runs: 3 });
});

test("少量と多量の境目", () => {
  assert.equal(isSmallGarble({ chars: 3, runs: 1 }), true);
  assert.equal(isSmallGarble({ chars: 13, runs: 1 }), false);
  assert.equal(isSmallGarble({ chars: 5, runs: 5 }), false);
});

test("全体が文字化けまたは短すぎる文字列は元の文へ過剰復元しない", () => {
  assert.equal(repairGarbledText("\uFFFD", "ありがとう"), "");
  assert.equal(repairGarbledText("あ\uFFFD", "ありがとう"), "あ");
});

test("オブジェクトのキー自体が文字化けしても元キーと一意に一致すれば復元する", () => {
  const before = { greeting: "こんにちは" };
  const value = { "greet\uFFFDng": "こん\uFFFDちは" };
  assert.deepEqual(repairGarbledValue(value, before), { greeting: "こんにちは" });
});
