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

/**
 * 生成プロンプトへ含めるフレーバーのセクション（見出し＋全件＋扱い3条）。
 * フレーバーが無い場合は空配列を返し、プロンプトは従来と同一になる。
 * 扱い3条は旧「背景情報の扱い」と同じ内容をフレーバーへ読み替えたもの:
 * 絶対のルール／過去の履歴より優先／キャラクター自身は内容を認識して
 * おらず台詞で直接口にしない。
 */
export function flavorPromptSection(flavors: string[]): string[] {
  const list = flavors.map((f) => f.trim()).filter((f) => f.length > 0);
  if (!list.length) return [];
  const lines: string[] = ["--- フレーバー ---"];
  list.forEach((f, i) => {
    lines.push(`【フレーバー${i + 1}】`, f, "");
  });
  lines.push(
    "--- フレーバーの扱い ---",
    "- フレーバーに書かれた内容は絶対のルールです。すべてのキャラクターは、フレーバーの内容に基づいて振る舞わなければなりません。キャラクター設定やこれまでの掛け合いと食い違う場合は、フレーバーを優先してください。",
    "- これまでの掛け合いの中でフレーバーに沿っていない部分があっても、それに引きずられないでください。今後の掛け合いは、必ずフレーバーに従ってください。",
    "- フレーバーの内容そのものは、キャラクター自身が認識している事柄ではありません。キャラクターがフレーバーの内容を直接口にしたり、説明したりしないでください。フレーバーは、キャラクターの振る舞いや状況の前提としてだけ静かに反映してください。",
    "",
  );
  return lines;
}
