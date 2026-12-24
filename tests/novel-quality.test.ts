import assert from "node:assert/strict";
import test from "node:test";
import { followupChecks, designEchoes, volume, qualityChecks } from "../server/src/novel-quality";
import { reviewProfileJson } from "../server/src/speech";

const scene = {
  sceneNo: 4, body: "雨".repeat(600),
  designJson: JSON.stringify({target_chars: 1000}), continuityJson: "",
};

test("分量の境界と未設定の旧作品を扱い、再検査では字数補正を繰り返さない", () => {
  for (const n of [599, 600, 1600, 1601]) {
    const current = { ...scene, body: "𠮷".repeat(n) };
    assert.equal(volume(current)?.ratio, n / 1000);
    assert.equal(qualityChecks([current]).length, Number(n < 600 || n > 1600));
    assert.deepEqual(qualityChecks([current], true), []);
  }
  assert.equal(volume({ ...scene, designJson: "" }), null);
});

test("整合性候補は前後の引用を残す。本文に無くなった引用は除く", () => {
  const issue = { prior_scene: 1, prior_quote: "晴れ", quote: "雨", reason: "天気の変化" };
  const s = { ...scene, continuityJson: JSON.stringify({issues: [issue]}) };
  for (const recheck of [false, true]) {
    assert.match(qualityChecks([s], recheck)[0]!.issue, /シーン1「晴れ」.*「雨」.*天気/);
    assert.deepEqual(qualityChecks([{ ...s, body: "晴".repeat(700) }], recheck), []);
  }
});

test("読点や語尾が変わった設計文も文体検査の候補にする", () => {
  const s = { ...scene, body: "二人は、車が交差点を曲がるところまで見届ける範囲に留まった。",
    designJson: JSON.stringify({source_facts: "二人は車が交差点を曲がるところまで見届ける範囲に留まる。"}) };
  assert.equal(designEchoes(s).length, 1);
  assert.deepEqual(designEchoes(scene), []);
});

test("口癖欄の有無に関わらずレビュー用のJSONから利用者固有欄を外す", () => {
  const raw = JSON.stringify({call_user_as:"非公開", background:{user_relationship:"非公開",text:"残す"}});
  assert.deepEqual(JSON.parse(reviewProfileJson(raw)), {background:{text:"残す"}});
  assert.throws(() => reviewProfileJson(raw.slice(0,-1)));
});

test("追加修正は変更以降かつ指定章内に限り、一巡で打ち切る", () => {
  const continuityJson = JSON.stringify({issues:[{quote:"雨", prior_quote:"晴", prior_scene:1}]});
  const scenes = [2,3,4].map(sceneNo => ({ ...scene, sceneNo, chapterId:sceneNo === 4 ? 20 : 10, continuityJson }));
  const chapters = [{id:10, chapterNo:1}, {id:20, chapterNo:2}];
  const state = {changed_from:3, target_chapter_no:1, rechecked:false};
  assert.deepEqual(followupChecks(scenes, state, chapters).map(p => p.scene_no), [3]);
  assert.deepEqual(followupChecks(scenes, {...state, rechecked:true}, chapters), []);
  assert.deepEqual(followupChecks(scenes, {...state, changed_from:0}, chapters), []);
});
