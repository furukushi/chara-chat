import { describe, expect, test } from "bun:test";
import {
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
