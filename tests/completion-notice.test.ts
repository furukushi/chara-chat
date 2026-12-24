import assert from "node:assert/strict";
import test from "node:test";
import {
  hasNovelCompletionNotice,
  withoutNovelCompletionNotice,
} from "../client/src/completion-notice";

// 小説を開いた時に完成通知のキャッシュからその作品だけを除く操作。
// 一覧へ戻った直後に、開いた作品の通知だけが消えていて、まだ開いて
// いない作品の通知は残ることを確認する。

const data = {
  notices: [
    { novel_id: 1, title: "一作目" },
    { novel_id: 2, title: "二作目" },
  ],
};

test("含まれている通知を判定できる", () => {
  assert.equal(hasNovelCompletionNotice(data, 1), true);
  assert.equal(hasNovelCompletionNotice(data, 3), false);
  assert.equal(hasNovelCompletionNotice(undefined, 1), false);
});

test("開いた作品の通知だけを除く", () => {
  assert.deepEqual(withoutNovelCompletionNotice(data, 1), {
    notices: [{ novel_id: 2, title: "二作目" }],
  });
  // 元の一覧は書き換えない。
  assert.equal(data.notices.length, 2);
});

test("含まれていない作品では一覧が変わらない", () => {
  assert.deepEqual(withoutNovelCompletionNotice(data, 3), data);
  assert.equal(withoutNovelCompletionNotice(undefined, 1), undefined);
});
