import assert from "node:assert/strict";
import test from "node:test";
import { activeState, inspectionContext, validateContinuity, writingMemory } from "../server/src/novel-continuity";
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

test("一意の略称と人物IDを統合し、同姓の略称は推測しない", () => {
  const rows = [scene(1, [{ ...belief, holder: "山田" }]), scene(2, []), scene(3, [])];
  rows[0]!.designJson = JSON.stringify({ characters: ["山田花子"] });
  rows[2]!.designJson = JSON.stringify({ characters: ["山田太郎"] });
  const { people, prior } = inspectionContext(rows, [rows[1]!], "山田花子");
  assert.deepEqual(people, { C1: "山田花子" });
  assert.equal(prior[0]?.holder, "C1");
  assert(writingMemory(rows, 2, ["山田花子"]).join("").includes("紛失"));
  assert.deepEqual(inspectionContext(rows, [rows[2]!], "山田花子").prior, []);
  rows[0]!.continuityJson = JSON.stringify({ changes: [{ ...belief, holder: "C1" }] });
  assert(writingMemory(rows, 3, ["山田花子"]).join("").includes("紛失"));
});

test("別世界を経由しても元の時間軸の事実を参照する", () => {
  const rows = [scene(1, [fact]), scene(2, [{ ...fact, value: "丙" }]), scene(3, [])];
  rows[1]!.designJson = JSON.stringify({ timeline: "W2" });
  assert.deepEqual(activeState(rows, 2), []);
  assert.equal(activeState(rows, 3)[0]?.value, "甲");
});

test("設計との矛盾は実在する引用だけを記録し、矛盾する更新を後続に渡さない", () => {
  const change = { ...fact, value: "乙", quote: "乙が鍵を持つ" };
  const target = scene(2, [change]);
  target.designJson = JSON.stringify({ source_facts: fact.quote });
  const issue = { prior_scene: 0, prior_quote: fact.quote, quote: change.quote, reason: "持ち主が違う" };
  const check = (patch: object) => validateContinuity({ scenes: [{
    scene_no: 2, changes: [change], issues: [issue], corrected_summary: "", ...patch,
  }] }, [target], [], {});
  assert.throws(() => check({ issues: [{ ...issue, prior_quote: "架空の引用" }] }), /prior_quote/);
  assert.throws(() => check({ changes: [{ ...change, kind: undefined }] }), /changes\[0\]\.kind/);
  assert.throws(() => check({ changes: [{ ...change, holder: "C9" }] }), /holder/);
  target.continuityJson = JSON.stringify(check({})[0]);
  assert.equal(activeState([scene(1, [fact]), target], 3)[0]?.value, "甲");
});

test("古い関連情報と直近の状態を併せて24件まで渡す", () => {
  const changes = Array.from({ length: 40 }, (_, i) => ({ ...fact, key: "別件" + i }));
  const target = scene(2, []);
  target.designJson = JSON.stringify({ turning_point: "鍵の持ち主を探す" });
  const lines = writingMemory([scene(1, [fact, ...changes]), target], 2, []);
  assert.equal(lines.length, 26);
  assert(lines.join("").includes("鍵の持ち主"));
  assert(lines.join("").includes("別件39"));
});
