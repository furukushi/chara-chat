import assert from "node:assert/strict";
import test from "node:test";
import { removeCatchphrase, reviewProfileJson } from "../server/src/speech";
import { SETTINGS_GUIDE } from "../server/src/settings-guide";

test("旧欄だけを除外し、話し方や人称は維持する", () => {
  const profile = { speech: { style: "困った時に軽口を言う", structured: { catchphrase: "旧欄", first_person: "私" } } };
  const expected = { speech: { style: profile.speech.style, structured: { first_person: "私" } } };
  assert.deepEqual(JSON.parse(reviewProfileJson(JSON.stringify(profile))), expected);
  assert.equal(removeCatchphrase(profile), true);
  assert.deepEqual(profile, expected);
  assert.equal(removeCatchphrase(profile), false);
});

test("設定作成と見直しでは特徴的な言い回しを話し方にまとめる", () => {
  assert.doesNotMatch(SETTINGS_GUIDE, /catchphrase|口癖/);
  assert.match(SETTINGS_GUIDE, /speech\.style.*特徴的な言い回し/);
});
