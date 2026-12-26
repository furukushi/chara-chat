import assert from "node:assert/strict";
import test from "node:test";
import {
  sortCharacterLike,
  sortCharacterOccurrencesByCategory,
  type CharacterSortKeys,
} from "../server/src/character-list";

type Item = CharacterSortKeys;

const keys = (item: Item) => item;
const ids = (list: readonly Item[]) => list.map((c) => c.id);

// settingsUpdatedAt は id の新旧と逆転させ、作成順ではなく
// 更新順の判定日時で並ぶことを確かめる（id 1 が最も新しい）。
const characters: Item[] = [
  { id: 1, displayName: "うみ", isFavorite: false, lastActivityAt: "2026-12-20T00:00:00.000Z", settingsUpdatedAt: "2026-12-24T00:00:00.000Z", categoryIds: [2] },
  { id: 2, displayName: "あい", isFavorite: false, lastActivityAt: null, settingsUpdatedAt: "2026-12-21T00:00:00.000Z", categoryIds: [] },
  { id: 3, displayName: "かぜ", isFavorite: true, lastActivityAt: "2026-12-22T00:00:00.000Z", settingsUpdatedAt: "2026-12-20T00:00:00.000Z", categoryIds: [1] },
  { id: 4, displayName: "えき", isFavorite: false, lastActivityAt: "2026-12-23T00:00:00.000Z", settingsUpdatedAt: "2026-12-23T00:00:00.000Z", categoryIds: [1] },
];

test("更新順は判定日時が新しいキャラが上（お気に入りは常に前）", () => {
  assert.deepEqual(ids(sortCharacterLike(characters, "newest", keys)), [3, 1, 4, 2]);
});

test("更新順は設定の更新日時と最後に話した日時のうち新しい方で判定する", () => {
  const items: Item[] = [
    // 最後に話した日時（25日）が設定の更新日時（20日）より新しい。
    { id: 1, displayName: "あ", isFavorite: false, lastActivityAt: "2026-12-25T00:00:00.000Z", settingsUpdatedAt: "2026-12-20T00:00:00.000Z", categoryIds: [] },
    // 設定の更新日時（24日）が最後に話した日時（21日）より新しい。
    { id: 2, displayName: "い", isFavorite: false, lastActivityAt: "2026-12-21T00:00:00.000Z", settingsUpdatedAt: "2026-12-24T00:00:00.000Z", categoryIds: [] },
    // 会話が無ければ設定の更新日時（23日）だけで判定する。
    { id: 3, displayName: "う", isFavorite: false, lastActivityAt: null, settingsUpdatedAt: "2026-12-23T00:00:00.000Z", categoryIds: [] },
    { id: 4, displayName: "え", isFavorite: false, lastActivityAt: "2026-12-22T00:00:00.000Z", settingsUpdatedAt: "2026-12-19T00:00:00.000Z", categoryIds: [] },
    // id 3 と判定日時が同じなら id の大きい方が上。
    { id: 5, displayName: "お", isFavorite: false, lastActivityAt: null, settingsUpdatedAt: "2026-12-23T00:00:00.000Z", categoryIds: [] },
  ];
  assert.deepEqual(ids(sortCharacterLike(items, "newest", keys)), [1, 2, 5, 3, 4]);
});

test("五十音順は名前の五十音順", () => {
  assert.deepEqual(ids(sortCharacterLike(characters, "gojuon", keys)), [3, 2, 1, 4]);
});

test("カテゴリ順は区画の木順で未分類が最後、区画内はお気に入り優先で五十音順", () => {
  const categories = [
    { id: 1, parentId: null },
    { id: 2, parentId: null },
  ];
  const occurrences = sortCharacterOccurrencesByCategory(characters, keys, categories);
  assert.deepEqual(
    occurrences.map((o) => [o.item.id, o.sectionId]),
    [
      [3, 1],
      [4, 1],
      [1, 2],
      [2, null],
    ],
  );
  assert.deepEqual(ids(sortCharacterLike(characters, "category", keys, categories)), [3, 4, 1, 2]);
});
