import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { expect, test } from "bun:test";
import { buildWorkPrompt } from "../server/src/novel-prompts";
import { novelScenes, novels, novelWorkItems } from "../server/src/schema";

test("推敲は文体と視点に合わせて地の文を点検し、修正・再試行でも原文の分量と台詞を守る", async () => {
  const sqlite = new Database(":memory:");
  try {
    for (const file of readdirSync("drizzle").filter(f => f.endsWith(".sql")).sort()) {
      sqlite.exec(readFileSync("drizzle/" + file, "utf8"));
    }
    const db = drizzle(sqlite);
    const [novel] = await db.insert(novels).values({ id: 1 }).returning();
    const body = "「もういいよ」\n少しだけ声が震えた気がした。";
    await db.insert(novelScenes).values({ id: 1, novelId: 1, planId: 1, sceneNo: 1, body, status: "done" });
    const [work] = await db.insert(novelWorkItems).values({
      novelId: 1, kind: "polish_style", payloadJson: JSON.stringify({ scene_nos: [1] }),
    }).returning();
    const focuses = new Set<string>();
    for (const viewpointName of ["", "A"]) {
      for (const stylePreset of ["objective", "emotional", "minimal", "subjective"]) {
        if (!viewpointName && stylePreset === "subjective") continue;
        const viewpointPerson = viewpointName && stylePreset !== "objective" ? "first" as const : "third" as const;
        const book = { ...novel!, stylePreset, viewpointName, viewpointPerson };
        const check = await buildWorkPrompt(db as never, book, work!);
        expect(check.user).toContain(body);
        expect(check.system).toContain("判断に迷う箇所は残す");
        if (stylePreset === "subjective") expect(check.system).toContain("本人が意識する理由のない自分の外見描写");
        focuses.add(check.system);
        for (const light of [false, true]) {
          const fix = await buildWorkPrompt(db as never, book, {
            ...work!, kind: "polish_fix",
            payloadJson: JSON.stringify({ scene_id: 1, light, retry_feedback: { level: 2 } }),
          });
          expect(fix.system.includes("判断に迷う箇所は残す")).toBe(light);
          expect(fix.system).toContain("原文の分量と段落の流れ");
          expect(fix.system).toContain("句読点も含めて原文を保つ");
          expect(fix.system).toContain("本文を省略せず全文返す");
          expect(fix.system).not.toContain("出力を前回より短く");
          expect(fix.system).toContain("===修正なし===");
        }
      }
    }
    expect(focuses.size).toBe(7);
  } finally { sqlite.close(); }
});
