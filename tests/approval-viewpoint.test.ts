import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { expect, test } from "bun:test";
import { approvePendingImport, stagePendingImport } from "../server/src/pending-import";
import { savePlanVersion } from "../server/src/novel";
import * as schema from "../server/src/schema";

function database() {
  const sqlite = new Database(":memory:");
  for (const f of readdirSync("drizzle").filter(f => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync("drizzle/" + f, "utf8"));
  }
  const db = drizzle(sqlite);
  // 本番の ctx.db には batch があるが、テスト用の drizzle 接続には無いため補う。
  (db as { batch?: unknown }).batch = async (statements: PromiseLike<unknown>[]) => {
    const results: unknown[] = [];
    for (const statement of statements) results.push(await statement);
    return results;
  };
  return { sqlite, db };
}

for (const edited of [true, false]) {
  test(edited ? "承認前の記憶の編集を保護する" : "設定が同じなら承認できる", async () => {
    const { sqlite, db } = database();
    try {
      const profile = {format: "avatar-profile", name: "A", summary: "old", avatar_memory: "before"};
      const [c] = await db.insert(schema.characters).values({
        name: "A", displayName: "A", settingsText: "old", sourceJson: JSON.stringify(profile),
      }).returning();
      const ctx = {} as never;
      const result = await stagePendingImport(ctx, db as never, c!, {
        json: JSON.stringify({...profile, summary: "new"}),
      });
      expect(result.diff.map(d => d.path)).toEqual(["summary"]);
      if (edited) {
        await db.update(schema.characters).set({sourceJson: JSON.stringify({...profile, avatar_memory: "manual"})});
      }
      const approval = approvePendingImport(ctx, db as never, result.pendingId!);
      if (edited) await expect(approval).rejects.toThrow("もう一度取り込み");
      else await approval;
      const [saved] = await db.select().from(schema.characters);
      expect(JSON.parse(saved!.sourceJson)).toMatchObject(edited
        ? {summary: "old", avatar_memory: "manual"}
        : {summary: "new", avatar_memory: "before"});
    } finally { sqlite.close(); }
  });
}

test("構想で一人称から客観三人称へ変更すると作品と構想の両方で視点名が空になる", async () => {
  const { sqlite, db } = database();
  try {
    const [novel] = await db.insert(schema.novels).values({id: 1, viewpointName: "A", viewpointPerson: "first"}).returning();
    const plan = await savePlanVersion(db as never, novel!, {
      title: "", synopsis: "", ending: "", chapters: [], scenes: [], characters: [],
      viewpoint: {name: "", person: "third"}, reasoning: "", disclosures: [], missing_info: [], memo_proposals: [],
    }, { id: 1 } as never, { allowTitleOverwrite: false });
    for (const row of [plan, ...(await db.select().from(schema.novels))]) {
      expect(row.viewpointName).toBe("");
      expect(row.viewpointPerson).toBe("third");
    }
  } finally { sqlite.close(); }
});
