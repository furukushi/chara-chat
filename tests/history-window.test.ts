import assert from "node:assert/strict";
import test from "node:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { historyWindow } from "../server/src/history-window";

for (const kind of ["chat", "group"] as const) {
  test(`${kind} の履歴は欠番を含めて40件ずつ、未読と読み込み済みの範囲は保持する`, async () => {
    const sqlite = new Database(":memory:");
    try {
      const table = kind === "chat" ? "messages" : "group_messages";
      const key = kind === "chat" ? "character_id" : "group_id";
      sqlite.exec(`CREATE TABLE ${table} (${key} INTEGER, seq INTEGER)`);
      const db = drizzle(sqlite);
      const read = (lastRead: number, opts = {}) =>
        historyWindow(db as never, kind, 1, lastRead, {recent: true, ...opts});
      assert.deepEqual(await read(0), {from: 0, more: false});
      const add = sqlite.prepare(`INSERT INTO ${table} VALUES (?, ?)`);
      for (let i = 1; i <= 99; i++) {
        add.run(1, i * 2);
        add.run(2, i * 3);
      }
      assert.deepEqual(await read(198), {from: 120, more: true});
      assert.deepEqual(await read(198, {history_before: 120}), {from: 40, more: true});
      assert.deepEqual(await read(198, {history_before: 40}), {from: 2, more: false});
      assert.deepEqual(await read(198, {history_from: 40}), {from: 40, more: true});
      assert.deepEqual(await read(20), {from: 21, more: true});
      assert.deepEqual(await read(0), {from: 1, more: false});
    } finally { sqlite.close(); }
  });
}
