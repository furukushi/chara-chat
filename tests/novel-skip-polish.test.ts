import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { expect, test } from "bun:test";
import { kickWriting } from "../server/src/novel";
import { novelScenes, novels, novelWorkItems } from "../server/src/schema";
import { emptyNovelInputDraft, parseNovelInputDraft, serializeNovelInputDraft } from "../client/src/novel-input-draft";

test("自動推敲は既定で有効。省略設定だけの下書きも復元する", () => {
  expect(parseNovelInputDraft('{"skipReview":true}').skipPolish).toBe(false);
  const draft = { ...emptyNovelInputDraft(), skipPolish: true };
  expect(parseNovelInputDraft(serializeNovelInputDraft(draft))).toEqual(draft);
});

async function advance(options: {
  tier: "scene" | "short" | "medium" | "long";
  skip?: number;
  pending?: boolean;
  checked?: boolean;
  manual?: boolean;
}) {
  const sqlite = new Database(":memory:");
  try {
    for (const file of readdirSync("drizzle").filter(f => f.endsWith(".sql")).sort()) {
      sqlite.exec(readFileSync("drizzle/" + file, "utf8"));
    }
    const db = drizzle(sqlite);
    const [book] = await db.insert(novels).values({
      id: 1, confirmedPlanId: 1, lengthTier: options.tier, skipPolish: options.skip,
      status: options.manual ? "polishing" : "writing",
    }).returning();
    const scene = { novelId: 1, planId: 1, sceneNo: 1 };
    await db.insert(novelScenes).values({
      ...scene, status: "done", body: "　夕暮れ。", summary: options.checked ? "要約" : "",
      continuityJson: options.checked ? "{}" : "",
    });
    if (options.pending) await db.insert(novelScenes).values({ ...scene, sceneNo: 2 });
    await kickWriting(db as never, book!);
    const [saved] = await db.select().from(novels);
    const [first] = await db.select().from(novelScenes);
    return { saved, body: first!.body, jobs: (await db.select().from(novelWorkItems)).map(w => w.kind) };
  } finally { sqlite.close(); }
}

test("全長区分で最終本文から直接完成し、紹介文だけを予約する", async () => {
  for (const tier of ["scene", "short", "medium", "long"] as const) {
    const {saved, body, jobs} = await advance({ tier, skip: 1 });
    expect(saved!.status).toBe("done");
    expect(saved!.completionNotice).toBe(1);
    expect(body).toBe("夕暮れ。");
    expect(jobs).toEqual(["blurb"]);
  }
});

test("執筆途中の整合性検査、通常の推敲、明示的な再推敲を維持する", async () => {
  expect((await advance({ tier: "medium", pending: true, skip: 1 })).jobs).toEqual(["continuity"]);
  expect((await advance({ tier: "short" })).jobs).toEqual(["continuity"]);
  for (const tier of ["scene", "short"] as const) {
    const expected = tier === "scene" ? "polish_fix" : "polish_overall";
    expect((await advance({ tier, checked: true })).jobs).toEqual([expected]);
    expect((await advance({ tier, checked: true, skip: 1, manual: true })).jobs).toEqual([expected]);
  }
});

test("省略後に自動推敲を開始すると、最終シーンの整合性検査から補う", async () => {
  const { saved, jobs } = await advance({ tier: "short", skip: 1, manual: true });
  expect(saved!.status).toBe("polishing");
  expect(saved!.skipPolish).toBe(1);
  expect(jobs).toEqual(["continuity"]);
});
