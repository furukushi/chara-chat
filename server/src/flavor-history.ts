import { parseJsonArray, getMeta, setMeta } from "./core";
import type { Db } from "./core";


// ------------------------------------------------------- フレーバー（旧「背景情報」の置き換え）
//
// フレーバーは、フレーバーツールで出力されたテキストをそのまま貼った文字列。
// 1つのチャット（1対1／グループ）に複数指定でき、生成時は全件が絶対の
// ルールとしてプロンプトへ含まれる（旧背景情報の扱い3条を全件へ適用）。
// 指定したフレーバーは、アプリ全体で共有する「フレーバー履歴」へ最大10件
// まで残る（meta の flavor_history、JSON配列文字列・新しい順）。履歴へ
// 登録されるのは、新しく指定された時だけ: すでに履歴にある同一内容は
// 重複登録せず、使い回しても履歴の内容・並びは変えない。10件を超えたら
// 古いもの（末尾）から外れる。

const FLAVOR_HISTORY_META_KEY = "flavor_history";
const FLAVOR_HISTORY_MAX = 10;

/** flavors カラム（JSON配列文字列）を文字列配列へ戻す。壊れた値は空として扱う。 */
export function parseFlavors(raw: string): string[] {
  return parseJsonArray(raw, (x): x is string => typeof x === "string")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** フレーバー履歴（アプリ全体で共有）を新しい順に読む。 */
export async function readFlavorHistory(db: Db): Promise<string[]> {
  return parseFlavors(await getMeta(db, FLAVOR_HISTORY_META_KEY));
}

/**
 * 新しく指定されたフレーバーを履歴へ登録する。登録は「履歴に未登録の
 * テキスト」に対してだけ行い、すでに履歴にある同一内容は重複登録せず、
 * その場合は履歴の内容・並びも一切変えない（再指定・使い回しでは登録
 * されない）。複数が一度に新しく指定された場合は、指定された順に1件
 * ずつ登録する（後に指定されたものほど新しい扱い）。10件を超えた分は、
 * 初回登録が古いものから外れる（履歴は新しい順なので末尾から落ちる）。
 */
export async function registerFlavorHistory(db: Db, texts: string[]): Promise<void> {
  const fresh = [...new Set(texts.map((t) => t.trim()).filter((t) => t.length > 0))];
  if (!fresh.length) return;
  const current = await readFlavorHistory(db);
  const known = new Set(current);
  const adding = fresh.filter((t) => !known.has(t));
  if (!adding.length) return;
  // 指定順に1件ずつ先頭へ積む: 同時指定の中では、先に指定されたものが
  // 初回登録順でも古くなる。まとめて先頭へ入れる旧実装は同時指定の
  // 先頭側を新しいものとして扱い、追い出しの順序が初回登録順と逆転した。
  const next = [...current];
  for (const t of adding) next.unshift(t);
  await setMeta(db, FLAVOR_HISTORY_META_KEY, JSON.stringify(next.slice(0, FLAVOR_HISTORY_MAX)));
}

export function flavorPromptSection(flavors: string[]): string[] {
  const list = flavors.map((f) => f.trim()).filter((f) => f.length > 0);
  if (!list.length) return [];
  const lines: string[] = ["--- フレーバー ---"];
  list.forEach((f, i) => {
    lines.push(`【フレーバー${i + 1}】`, f, "");
  });
  lines.push(
    "--- フレーバーの扱い ---",
    "- フレーバーは描写の前提。指定された点では設定・履歴より優先し、人物の言動や状況に自然に反映する。人物自身はフレーバーを認識せず、その内容を直接説明しない。",
    "",
  );
  return lines;
}
