import assert from "node:assert/strict";
import test from "node:test";
import { activeState, validateContinuity, writingMemory } from "../server/src/novel-continuity";
import type { NovelSceneRow } from "../server/src/novel";

const fact = { kind: "fact", holder: "", key: "鍵の持ち主", value: "甲", quote: "甲が鍵を持つ" };
const belief = { kind: "belief", holder: "乙", key: "鍵", value: "紛失", quote: "乙はなくしたと思った" };
function scene(sceneNo: number, changes: typeof fact[]) {
  return { sceneNo, body: changes.map(c => c.quote).join("。"), continuityJson: JSON.stringify({ changes }) } as NovelSceneRow;
}

test("同じ項目の更新と解消を順に適用し、不在人物の認識や未来の変化を渡さない", () => {
  const rows = [scene(1, [fact, belief]), scene(2, [{ ...fact, value: "丙" }]), scene(3, [{ ...belief, kind: "end" }])];
  assert.equal(activeState(rows, 2)[0]?.value, "甲");
  assert.deepEqual(activeState(rows, 3).map(c => c.value), ["紛失", "丙"]);
  assert.deepEqual(activeState(rows, 4).map(c => c.value), ["丙"]);
  assert(!writingMemory(rows, 3, ["甲"]).join("").includes("紛失"));
  assert(writingMemory(rows, 3, ["乙"]).join("").includes("紛失"));
});

test("検査対象の取り違え、本文にない引用、未来を根拠にした矛盾を採用しない", () => {
  const rows = [scene(1, [fact]), scene(2, [belief])];
  const prior = activeState(rows, 2);
  const issue = { prior_scene: 1, prior_quote: fact.quote, quote: belief.quote, reason: "確認" };
  const record = { scene_no: 2, changes: [belief], issues: [issue], corrected_summary: "" };
  const check = (patch: object) => validateContinuity({ scenes: [{ ...record, ...patch }] }, rows.slice(1), prior);
  assert.equal(check({})[0]?.issues.length, 1);
  assert.throws(() => check({ scene_no: 1 }));
  assert.throws(() => check({ changes: [fact] }));
  assert.throws(() => check({ issues: [{ ...issue, prior_scene: 3 }] }));
});
