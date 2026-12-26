import assert from "node:assert/strict";
import test from "node:test";
import { creationPerson, novelStyle } from "../server/src/novel";

test("新規作成時の視点と文体の7通りには個別の指示がある", () => {
  const instructions = new Set<string>();
  for (const style of ["objective", "emotional", "minimal", "subjective"] as const) {
    assert.equal(creationPerson(style, "A"), style === "objective" ? "third" : "first");
    instructions.add(novelStyle(style, "A").instruction);
    if (style === "subjective") {
      assert.throws(() => creationPerson(style, ""), /視点キャラ/);
    } else {
      assert.equal(creationPerson(style, ""), "third");
      instructions.add(novelStyle(style, "").instruction);
    }
  }
  assert.equal(instructions.size, 7);
  assert.equal(novelStyle("objective", "A").label, "観察的");
});
