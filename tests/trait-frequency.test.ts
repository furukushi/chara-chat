import assert from "node:assert/strict";
import test from "node:test";
import { flavorLevelOf, traitFrequencyOf } from "../server/src/trait-frequency";

test("実効頻度と全体の量が同じ場合は追従と個別指定を区別する", () => {
  const level = flavorLevelOf({});
  assert.equal(level, 3);
  assert.equal(traitFrequencyOf({ frequency: null, effective_frequency: 3 }, level), null);
  assert.equal(traitFrequencyOf({ frequency: 3, effective_frequency: 3 }, level), 3);
  assert.equal(traitFrequencyOf({ frequency: 0 }, level), 0);
});

test("取り込み値が食い違うときは生成に有効な値を編集可能にする", () => {
  assert.equal(traitFrequencyOf({ frequency: 2, effective_frequency: 0 }, 3), 0);
  assert.equal(traitFrequencyOf({ frequency: null, effective_frequency: 1 }, 3), 1);
  assert.equal(traitFrequencyOf({ effective_frequency: 4 }, 3), 4);
  assert.equal(traitFrequencyOf({ frequency: 1, effective_frequency: 3 }, 3), 3);
});
