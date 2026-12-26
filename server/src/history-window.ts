import { and, asc, desc, eq, lt, sql } from "drizzle-orm";
import type { Db } from "./core";
import { messages, groupMessages } from "./schema";

// seq は削除・再生成で飛ぶことがある。件数を seq から引かず索引を逆順にたどる。
export async function historyWindow(
  db: Db, kind: "chat" | "group", id: number, lastRead: number,
  args: { history_before?: number; history_from?: number; recent?: boolean },
) {
  const table = kind === "chat" ? messages : groupMessages;
  const owner = eq(kind === "chat" ? messages.characterId : groupMessages.groupId, id);
  if (!args.recent) return { from: 0, more: false };
  const [[first], [edge]] = await Promise.all([
    db.select({ seq: table.seq }).from(table).where(owner).orderBy(asc(table.seq)).limit(1),
    db.select({ seq: table.seq }).from(table)
      .where(and(owner, args.history_before ? lt(table.seq, args.history_before) : undefined))
      .orderBy(desc(table.seq)).limit(1).offset(39),
  ]);
  if (!first) return { from: 0, more: false };
  // 未読・表示保留中の発言と、一度表示した範囲を定期更新でも保持する。
  const from = Math.min(edge?.seq ?? first.seq, lastRead + 1, args.history_from ?? Infinity);
  return { from, more: first.seq < from };
}

export const messageCount = sql<number>`count(*)`;
