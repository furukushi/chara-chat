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

const characters: Item[] = [
  { id: 1, displayName: "うみ", isFavorite: false, lastActivityAt: "2026-12-20T00:00:00.000Z", categoryIds: [2] },
  { id: 2, displayName: "あい", isFavorite: false, lastActivityAt: null, categoryIds: [] },
  { id: 3, displayName: "かぜ", isFavorite: true, lastActivityAt: "2026-12-22T00:00:00.000Z", categoryIds: [1] },
  { id: 4, displayName: "えき", isFavorite: false, lastActivityAt: "2026-12-23T00:00:00.000Z", categoryIds: [1] },
];

test("新しい順は作成が新しいキャラが上、古い順はその逆（お気に入りは常に前）", () => {
  assert.deepEqual(ids(sortCharacterLike(characters, "newest", keys)), [3, 4, 2, 1]);
  assert.deepEqual(ids(sortCharacterLike(characters, "oldest", keys)), [3, 1, 2, 4]);
});

test("最近話した順は最終発言が新しい順で、会話が無いキャラは古い順で後ろ", () => {
  assert.deepEqual(ids(sortCharacterLike(characters, "recent", keys)), [3, 4, 1, 2]);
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
