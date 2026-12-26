import { describe, expect, test } from "bun:test";
import {
  clearListSnapshot,
  pruneListSnapshots,
  parseListSnapshot,
  readListSnapshot,
  serializeListSnapshot,
  writeListSnapshot,
} from "../client/src/list-snapshot";

describe("list snapshot", () => {
  test("保存形式を往復できる", () => {
    const data = { items: [{ id: 1, name: "a" }], total: 1 };
    const raw = serializeListSnapshot(data);
    expect(raw).not.toBeNull();
    expect(parseListSnapshot(raw)).toEqual(data);
  });

  test("壊れた控えは読み捨てる", () => {
    expect(parseListSnapshot(null)).toBeNull();
    expect(parseListSnapshot("not json")).toBeNull();
    expect(parseListSnapshot(JSON.stringify({ v: 2, data: {} }))).toBeNull();
    expect(parseListSnapshot(JSON.stringify({ v: 1 }))).toBeNull();
  });

  test("大きすぎる控えは保存形式にしない", () => {
    const huge = { text: "あ".repeat(600_000) };
    expect(serializeListSnapshot(huge)).toBeNull();
  });

  test("メモリ控えを読み書きでき、形が合わなければ捨てる", () => {
    writeListSnapshot("test-key", { items: [1, 2] });
    expect(readListSnapshot("test-key")).toEqual({ items: [1, 2] });
    expect(
      readListSnapshot("test-key", (v) =>
        Array.isArray((v as { items?: unknown }).items),
      ),
    ).toEqual({ items: [1, 2] });
    expect(readListSnapshot("test-key", () => false)).toBeNull();
    expect(readListSnapshot("test-key")).toBeNull();
  });
});

test("期限切れ・時刻なしの控えは読み捨てる", () => {
  expect(parseListSnapshot(JSON.stringify({ v: 1, at: Date.now() - 86400000, data: 1 }))).toBeNull();
  expect(parseListSnapshot(JSON.stringify({ v: 1, data: 1 }))).toBeNull();
});

test("会話本文と画像の元URLを保存しない", () => {
  const data = {items: [{last_message_preview: "private", last_message_speaker: "private", source_image_url: "private"}]};
  expect(serializeListSnapshot(data)).not.toContain("private");
});

test("承認はメモリだけに保持し、旧版・保存失敗時の控えを消す", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const values = new Map([["chara-chat.list-snapshot.v1.pending-review-approvals", "private"], ["other", "keep"]]);
  let quota = false;
  const localStorage = {
    get length() { return values.size; },
    key: (i: number) => [...values.keys()][i],
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => values.delete(key),
    setItem(key: string, raw: string) {
      if (quota) throw new Error("quota");
      values.set(key, raw);
    },
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage } });
  try {
    pruneListSnapshots();
    writeListSnapshot("pending-review-approvals", { reviews: ["private"] });
    expect(readListSnapshot("pending-review-approvals")).toEqual({ reviews: ["private"] });
    expect([...values.keys()]).toEqual(["other"]);
    writeListSnapshot("personal-page50", { items: [1] });
    expect(values.size).toBe(2);
    quota = true;
    writeListSnapshot("personal-page50", { items: [2] });
    expect([...values.keys()]).toEqual(["other"]);
  } finally {
    clearListSnapshot("personal-page50");
    clearListSnapshot("pending-review-approvals");
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
