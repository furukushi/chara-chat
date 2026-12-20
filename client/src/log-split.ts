// 全体ログの生成記録（チャット生成・再生成・小説の各工程・レビューの
// JSON形式修正）を「リクエスト（AIへ送った内容）」と「レスポンス
// （AIから貰った返信）」のブロック列へ分ける共通ロジック（2026-12-11）。
//
// 保存形式は全経路共通で、本文は `--- 見出し ---` 区切りの節の並び:
// システムプロンプト／ユーザープロンプトがリクエスト、生レスポンスや
// 失敗・保留などの結果節がレスポンス。JSON形式の自動修正が入った場合は
// 「JSON形式違反」節（レスポンス）→「JSON形式の修正指示」節＋修正指示の
// プロンプト（リクエスト）→ 生レスポンス（レスポンス）と続くため、
// 往復の順序通りにブロックを並べ、修正指示の往復には印を付ける。
//
// 節の区切りとして認めるのはログ側が付ける見出しだけにする。プロンプト
// 本文の中にも `--- キャラクター設定 ---` のような見出し行が多数あるため、
// それらまで区切りにするとリクエストの中身が並び替わってしまう。
// 分けられない形（プロンプト節も生レスポンス節も無い等）は null を返し、
// 呼び出し側は従来通り本文をそのまま表示する（小説の取り込み・複製の
// 記録やレビュー結果の要約など、生成記録でないログが該当する）。

export type PromptResponseBlock = {
  side: "request" | "response";
  /** JSON形式の修正指示の往復（修正指示のリクエストとその返信）かどうか。 */
  jsonFix: boolean;
  text: string;
};

export type SplitLogBody = {
  /** 最初の節より前にある前書き（レビューログの「指摘: …／結果: …」など）。 */
  preface: string;
  blocks: PromptResponseBlock[];
};

const REQUEST_TITLES = new Set(["システムプロンプト", "ユーザープロンプト"]);
const RESPONSE_TITLES = new Set([
  "生レスポンス",
  // 推敲（2026-12-20）: 生成ログ内の「推敲前の原文」節と、推敲ログの
  // 「推敲結果」節。以前は推敲前の原文がユーザープロンプト節の末尾へ
  // 埋まって表示されていた。
  "推敲前の原文",
  "推敲結果",
  "失敗",
  "保留",
  "ログイン待ち",
  "制限待ち",
  "表紙画像",
  "リサーチ未完了",
  "JSON形式違反（修正指示を自動実行）",
  "違反した出力",
]);
const JSON_FIX_TITLES = new Set(["JSON形式の修正指示（プロンプト）", "JSON形式の修正指示"]);

export function splitPromptResponseLog(body: string): SplitLogBody | null {
  const sections: { title: string; text: string }[] = [];
  const prefaceLines: string[] = [];
  let cur: { title: string; lines: string[] } | null = null;
  for (const line of body.split("\n")) {
    const m = /^--- (.+) ---$/.exec(line);
    const title = m?.[1];
    if (title && (REQUEST_TITLES.has(title) || RESPONSE_TITLES.has(title) || JSON_FIX_TITLES.has(title))) {
      if (cur) sections.push({ title: cur.title, text: cur.lines.join("\n").trim() });
      cur = { title, lines: [] };
      continue;
    }
    if (cur) cur.lines.push(line);
    else prefaceLines.push(line);
  }
  if (cur) sections.push({ title: cur.title, text: cur.lines.join("\n").trim() });
  // 生成記録とみなせる節（プロンプト／生レスポンス／違反した出力）が
  // 無い本文は分けない。
  const hasRecord = sections.some(
    (s) =>
      REQUEST_TITLES.has(s.title) ||
      s.title === "生レスポンス" ||
      s.title === "違反した出力" ||
      s.title === "推敲結果" ||
      s.title === "推敲前の原文",
  );
  if (!hasRecord) return null;

  const blocks: PromptResponseBlock[] = [];
  const appendToLast = (side: "request" | "response", rendered: string): boolean => {
    const last = blocks[blocks.length - 1];
    if (!last || last.side !== side) return false;
    last.text = last.text ? `${last.text}\n\n${rendered}` : rendered;
    return true;
  };
  for (const s of sections) {
    if (JSON_FIX_TITLES.has(s.title)) {
      // 修正指示は新しいリクエストとして始める（直前がリクエストでも
      // 混ぜない）。続くシステム／ユーザープロンプト節はここへ足される。
      blocks.push({
        side: "request",
        jsonFix: true,
        text: s.text ? `--- ${s.title} ---\n${s.text}` : "",
      });
    } else if (REQUEST_TITLES.has(s.title)) {
      const rendered = `--- ${s.title} ---\n${s.text}`;
      if (!appendToLast("request", rendered)) {
        blocks.push({ side: "request", jsonFix: false, text: rendered });
      }
    } else {
      const rendered = s.title === "生レスポンス" ? s.text : `--- ${s.title} ---\n${s.text}`;
      if (!appendToLast("response", rendered)) {
        // 修正指示のリクエスト直後のレスポンスは、その返信として印を付ける。
        const prev = blocks[blocks.length - 1];
        blocks.push({ side: "response", jsonFix: prev?.side === "request" && prev.jsonFix, text: rendered });
      }
    }
  }
  const filled = blocks.filter((b) => b.text.trim());
  if (!filled.length) return null;
  return { preface: prefaceLines.join("\n").trim(), blocks: filled };
}
