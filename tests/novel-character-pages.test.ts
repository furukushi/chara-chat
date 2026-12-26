import { expect, test } from "bun:test";
import { loadNovelCharacters } from "../client/src/novel-character-pages";

test("70人の取得中に先頭へ追加されても、再取得して71人で終了する", async () => {
  const rows = Array.from({length: 70}, (_, id) => ({ id }));
  const offsets: number[] = [];
  let ids: number[] = [];
  await loadNovelCharacters(async (offset, limit) => {
    offsets.push(offset);
    if (offsets.length === 2) rows.unshift({ id: 70 });
    return { characters: rows.slice(offset, offset + limit), total: rows.length, categories: [] };
  }, (items) => { ids = items.map(c => c.id); }, () => false);
  expect(offsets).toEqual([0, 20, 0, 20, 50]);
  expect(ids).toEqual(rows.map(c => c.id));
});

test("同じページが繰り返し届く場合も再試行は一度まで", async () => {
  let calls = 0;
  await expect(loadNovelCharacters(async () => {
    calls++;
    return { characters: [{id: 1}], total: 2, categories: [] };
  }, () => {}, () => false)).rejects.toThrow("再読み込み");
  expect(calls).toBe(4);
});
