import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { characterCreateDrafts } from "../server/src/schema";
import { failCharacterCreateDraft, retryCharacterCreateDraftOnce } from "../server/src/character-create";

test("既存下書きの試行IDを移行し、旧試行の失敗・再試行を拒否する", async () => {
  const sqlite = new Database(":memory:");
  try {
    for (const name of readdirSync("drizzle").sort().filter(n => /^00(82|83|87|90|91|92|93)_/.test(n))) {
      if (name.startsWith("0092")) {
        sqlite.exec("INSERT INTO character_create_drafts(name,created_at,status) VALUES ('A',0,'processing'),('B',0,'pending')");
      }
      sqlite.exec(readFileSync("drizzle/" + name, "utf8"));
    }
    const db = drizzle(sqlite);
    const [old, other] = await db.select().from(characterCreateDrafts);
    assert.ok(old?.attemptId && other?.attemptId && old.attemptId !== other.attemptId);
    sqlite.exec("UPDATE character_create_drafts SET attempt_id='next' WHERE id=1");
    const opts = {fromStatuses: ["processing" as const]};
    assert.equal(await failCharacterCreateDraft(db as never, old, "timeout", "", opts), false);
    assert.equal(await retryCharacterCreateDraftOnce({} as never, db as never, old, "timeout", "", opts), false);
    assert.equal((await db.select().from(characterCreateDrafts))[0]?.status, "processing");
  } finally { sqlite.close(); }
});
