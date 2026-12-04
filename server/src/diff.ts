import { z } from "@hatch/space-sdk";


/** 差分1件の応答スキーマ（複数の応答で共用）。 */
export const diffEntryOut = z.object({ path: z.string(), before: z.string(), after: z.string() });

// ------------------------------------------------------- JSON diff (v1.5)

export type DiffEntry = { path: string; before: string; after: string };

function diffDisplayValue(v: unknown): string {
  if (v === undefined) return "（なし）";
  if (typeof v === "string") return v;
  return JSON.stringify(v, null, 2) ?? "";
}

export function collectDiff(path: string, before: unknown, after: unknown, out: DiffEntry[]) {
  const isObj = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === "object" && !Array.isArray(v);
  if (isObj(before) && isObj(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    for (const k of keys) collectDiff(path ? `${path}.${k}` : k, before[k], after[k], out);
    return;
  }
  // 配列同士は要素ごとに再帰し、変わった要素だけを「path[番号]」として
  // 特定する。配列全体を1件の差分として JSON 丸ごと並べると、どの要素の
  // 何が変わったか読み取れないため（例: flavor.traits の1件の label 変更）。
  if (Array.isArray(before) && Array.isArray(after)) {
    const len = Math.max(before.length, after.length);
    for (let i = 0; i < len; i++) collectDiff(`${path}[${i}]`, before[i], after[i], out);
    return;
  }
  if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) {
    out.push({ path: path || "（全体）", before: diffDisplayValue(before), after: diffDisplayValue(after) });
  }
}

/** 改訂の diff（JSON文字列）を DiffEntry[] へ読み解く。壊れていれば空配列。 */
export function parseRevisionDiff(rev: { diff: string }): DiffEntry[] {
  try {
    const parsed = JSON.parse(rev.diff) as DiffEntry[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 差分の要約（プロンプト材料用）: 先頭8件を「path: 「変更前」→「変更後」」で並べる。 */
export function briefDiff(diff: DiffEntry[]): string {
  return diff
    .slice(0, 8)
    .map((d) => `${d.path}: 「${d.before.slice(0, 60)}」→「${d.after.slice(0, 60)}」`)
    .join(" / ");
}
