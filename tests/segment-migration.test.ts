import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import test from "node:test";

// 履歴オフのまま続けて生成された回が同じ区間に入り、区切りの帯が
// 出なかった既存データの移行（0089）を検証する。
// 同じ区間内の2回目以降の履歴なし生成を、きっかけの利用者発言ごと
// 新しい区間へ分けることと、現在の区間番号が追随することを確認する。

function migratedDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE characters (id INTEGER PRIMARY KEY, current_segment_no INTEGER NOT NULL);
    CREATE TABLE groups (id INTEGER PRIMARY KEY, current_segment_no INTEGER NOT NULL);
    CREATE TABLE reply_requests (id INTEGER PRIMARY KEY, origin TEXT NOT NULL);
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY, character_id INTEGER NOT NULL, speaker TEXT NOT NULL,
      seq INTEGER NOT NULL, request_id INTEGER, no_history INTEGER NOT NULL DEFAULT 0,
      segment_no INTEGER NOT NULL DEFAULT 1, is_topic INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE group_messages (
      id INTEGER PRIMARY KEY, group_id INTEGER NOT NULL, kind TEXT NOT NULL,
      seq INTEGER NOT NULL, request_id INTEGER, no_history INTEGER NOT NULL DEFAULT 0,
      segment_no INTEGER NOT NULL DEFAULT 1, is_topic INTEGER NOT NULL DEFAULT 0,
      ai_authored INTEGER NOT NULL DEFAULT 0, user_authored INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO characters VALUES (1, 2);
    INSERT INTO groups VALUES (1, 2);
    INSERT INTO reply_requests VALUES (1, 'manual'), (2, 'auto'), (3, 'manual'), (4, 'auto');
  `);
  // グループ: 区間1は履歴あり、区間2で手動の履歴なし生成（seq3-5）の後に
  // スケジュールの履歴なし生成（seq6-7）が同じ区間へ入っている。
  const groupMsgs: [number, string, number, number | null, number, number][] = [
    [1, "user", 1, null, 0, 1],
    [2, "character", 2, 9, 0, 1],
    [3, "user", 3, null, 0, 2],
    [4, "character", 4, 1, 1, 2],
    [5, "character", 5, 1, 0, 2],
    [6, "character", 6, 2, 1, 2],
    [7, "character", 7, 2, 0, 2],
  ];
  // その後に自動議題（seq8、is_topic）から始まる履歴なし生成
  // （seq9）も同じ区間へ入っている。議題ごと新しい区間へ分かれる。
  for (const [id, kind, seq, req, noHistory, seg] of groupMsgs) {
    db.query(
      "INSERT INTO group_messages (id, group_id, kind, seq, request_id, no_history, segment_no) VALUES (?, 1, ?, ?, ?, ?, ?)",
    ).run(id, kind, seq, req, noHistory, seg);
  }
  db.query(
    "INSERT INTO group_messages (id, group_id, kind, seq, request_id, no_history, segment_no, is_topic) VALUES (8, 1, 'user', 8, NULL, 0, 2, 1)",
  ).run();
  db.query(
    "INSERT INTO group_messages (id, group_id, kind, seq, request_id, no_history, segment_no) VALUES (9, 1, 'character', 9, 4, 1, 2)",
  ).run();
  // 1対1: 区間2で手動の履歴なし生成が2回続く。2回目のきっかけ発言
  // （seq6）も新しい区間へ移る。
  const chatMsgs: [number, string, number, number | null, number, number][] = [
    [1, "user", 1, null, 0, 1],
    [2, "character", 2, 9, 0, 1],
    [3, "user", 3, null, 0, 2],
    [4, "character", 4, 1, 1, 2],
    [5, "character", 5, 1, 0, 2],
    [6, "user", 6, null, 0, 2],
    [7, "character", 7, 3, 1, 2],
    [8, "character", 8, 3, 0, 2],
  ];
  for (const [id, speaker, seq, req, noHistory, seg] of chatMsgs) {
    db.query(
      "INSERT INTO messages (id, character_id, speaker, seq, request_id, no_history, segment_no) VALUES (?, 1, ?, ?, ?, ?, ?)",
    ).run(id, speaker, seq, req, noHistory, seg);
  }
  const sql = readFileSync(
    new URL("../drizzle/0089_split_no_history_generations_into_segments.sql", import.meta.url),
    "utf8",
  );
  for (const stmt of sql.split("--> statement-breakpoint")) {
    if (stmt.trim()) db.exec(stmt);
  }
  return db;
}

test("同じ区間の2回目の履歴なし生成が新しい区間へ分かれる", () => {
  const db = migratedDb();
  const groupSegs = db
    .query("SELECT seq, segment_no FROM group_messages ORDER BY seq")
    .all() as { seq: number; segment_no: number }[];
  assert.deepEqual(
    groupSegs.map((r) => r.segment_no),
    [1, 1, 2, 2, 2, 3, 3, 4, 4],
  );
  const chatSegs = db
    .query("SELECT seq, segment_no FROM messages ORDER BY seq")
    .all() as { seq: number; segment_no: number }[];
  assert.deepEqual(
    chatSegs.map((r) => r.segment_no),
    [1, 1, 2, 2, 2, 3, 3, 3],
  );
  const group = db.query("SELECT current_segment_no FROM groups WHERE id = 1").get() as {
    current_segment_no: number;
  };
  const character = db.query("SELECT current_segment_no FROM characters WHERE id = 1").get() as {
    current_segment_no: number;
  };
  assert.equal(group.current_segment_no, 4);
  assert.equal(character.current_segment_no, 3);
});
