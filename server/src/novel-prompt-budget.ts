// 小説生成プロンプトの入力サイズ管理と、入力不備（切り詰め）申告の検出。
//
// 背景: 推敲（全体チェック）のプロンプトが約241KBに達し、Antigravity CLI
// 側で末尾約50KBが切り詰められ、後半にあった検査対象本文が届かなかった。
// モデルは「本文が渡されていない」と申告したが、それが形式違反として
// 扱われ、同じ失敗を繰り返した。対策は三つ:
// 1. 送信前に system+user のUTF-8バイト数を計測し、安全ライン
//    （150KB）を超える場合は優先度の低い文脈セクションから自動で
//    トリミングする（検査対象本文など必須セクションは切らない）。
// 2. 入力不備は JSON の status: "input_incomplete" で正規に報告させる
//    （仕様は novel-prompts.ts）。旧形式の申告文（truncated 等）も
//    ここで検出し、推敲記録へ取り込まず入力不備として扱う。
// 3. 同じ申告が2回連続したら再生成・JSON修正指示を行わず即停止し、
//    入力サイズ超過として記録する（novel.ts の handleWorkFailure）。

/** プロンプト全体（system+user）の安全ライン。CLI側の切り詰めが
 * 起きた約241KBより十分下に置く。 */
export const PROMPT_BYTE_LIMIT = 150_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

export function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

/** 入力不備（本文欠落・切り詰め）の申告であることを示す例外。
 * JSON形式違反とは区別し、形式修正指示の対象にしない。 */
export class InputIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputIncompleteError";
  }
}

// 入力不備の申告とみなす表現。作品本文そのものの欠落を指摘する
// 正当な問題点（「シーンの結末が欠落している」等）を拾わないよう、
// 入力・プロンプト・検査対象本文の欠落に限定する。
const INPUT_INCOMPLETE_PATTERNS: RegExp[] = [
  /<truncated\s+\d+\s*bytes>/i,
  /\btruncated\b/i,
  /input_incomplete/i,
  /切り詰め/,
  /入力(プロンプト)?の末尾が?[^。\n]{0,30}(途切れ|切れ|欠落)/,
  /プロンプトが(途中で)?(切れ|途切れ)/,
  /(検査対象|対象シーン|対象)の?本文が(渡されて|提供されて|届いて|含まれて)い(ない|ません)/,
  /本文が(渡されて|提供されて|届いて)い(ない|ません)[^。\n]{0,40}(ため|点検|確認|実施|できません)/,
  /(検査対象|対象シーン)[^。\n]{0,40}本文が(欠落|ありません|ない)/,
  /入力不備/,
  /入力が(途中で)?(切れ|途切れ|欠落)/,
];

export function isInputIncompleteText(text: string): boolean {
  if (!text) return false;
  return INPUT_INCOMPLETE_PATTERNS.some((re) => re.test(text));
}

/**
 * 生成結果全体が入力不備の申告かどうかを判定する。
 * JSON の status: "input_incomplete" が正規の形。旧形式の申告文は、
 * 出力が短い（申告だけの応答）場合に限って拾う。本文生成の出力に
 * たまたま同じ言い回しが含まれても誤検出しないため。
 */
export function detectInputIncompleteOutput(output: string): string | null {
  const trimmed = output.trim();
  // コードフェンス付きでも拾えるよう、最初の { から最後の } を試す。
  // 本文・要約を含む正規のシーン出力内に登場する申告文やJSONは作中の文章。
  if (/^===(?:シーン[0-9]+|意図|修正なし)===/u.test(trimmed)) return null;
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        if (parsed.status === "input_incomplete") {
          const note = typeof parsed.note === "string" && parsed.note.trim() ? parsed.note.trim() : "";
          return note || "入力不備（status: input_incomplete）が報告されました";
        }
        // JSONとして解釈できる出力は status だけで判定する。問題点に
        // 申告が混入した旧形式は、取り込み側（readPolishProblems）が
        // 申告だけを除いて実在の問題点を残す。
        return null;
      }
    } catch {
      // JSONでなければ下の申告文判定へ。
    }
  }
  if (trimmed.length <= 2000 && isInputIncompleteText(trimmed)) {
    return trimmed.slice(0, 500);
  }
  return null;
}

// ------------------------------------------------------- サイズ調整

const OMISSION_MARKER = "\n（入力サイズ上限のため、この節の中間部を省略しています）\n";

/** UTF-8バイト上限で文字列の途中を省略し、先頭と末尾を残す。
 * 要約節（古い順）では末尾＝直近、構想節では末尾＝開示の設計が
 * 残るため、末尾を捨てる単純な切り捨てより情報の損失が小さい。 */
export function truncateMiddleUtf8(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  const markerBytes = utf8Bytes(OMISSION_MARKER);
  if (maxBytes <= markerBytes + 60) {
    // 見出し程度しか残せない場合は先頭だけを残す。
    return sliceUtf8(text, Math.max(0, maxBytes));
  }
  const budget = maxBytes - markerBytes;
  const headBudget = Math.floor(budget * 0.55);
  const tailBudget = budget - headBudget;
  let head = sliceUtf8(text, headBudget);
  let tail = sliceUtf8Tail(text, tailBudget);
  // 行の途中で切らないよう、近くの改行へ寄せる（寄せ過ぎない範囲で）。
  const headNl = head.lastIndexOf("\n");
  if (headNl > head.length * 0.7) head = head.slice(0, headNl);
  const tailNl = tail.indexOf("\n");
  if (tailNl >= 0 && tailNl < tail.length * 0.3) tail = tail.slice(tailNl + 1);
  return head + OMISSION_MARKER + tail;
}

function sliceUtf8(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  return decoder.decode(bytes.slice(0, maxBytes)).replace(/�+$/u, "");
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  return decoder.decode(bytes.slice(bytes.length - maxBytes)).replace(/^�+/u, "");
}

type Section = { heading: string; text: string; priority: number };

/**
 * 節の見出しからトリミング優先度を決める。数値が小さい節から先に
 * 省略する。検査対象本文・直前の末尾・問題点・利用者指示など、
 * 工程の成立に必須の節は Infinity（切らない）。
 * 優先順位は Gemini 案の構成順（本文 > 作品メモ・分量 > 登場キャラ
 * 設定 > 要約 > 構想）の逆順に合わせる。
 */
function sectionPriority(heading: string): number {
  const h = heading;
  if (
    /検査対象|直前の末尾|直前シーンの全文|前のシーンの末尾|次のシーンの冒頭|修正するシーン|今回書く範囲|この場面の前提|問題点|利用者からの指示|ユーザーの指摘|編集者の指摘|今回シーン割り|調べる事柄|機械計測|作品の条件/.test(h)
  ) {
    return Number.POSITIVE_INFINITY;
  }
  if (/構想/.test(h)) return 10;
  if (/要約|これまでの流れ/.test(h)) return 20;
  if (/執筆用資料|作品メモ|調査結果/.test(h)) return 30;
  if (/設定|文体の手本|文体設計|文体見本/.test(h)) return 40;
  if (/分量|一致候補|既出の出来事|矛盾候補/.test(h)) return 50;
  if (h === "") return 60; // 見出し前の前文（視点・文体など短い行が多い）
  return 70;
}

function splitSections(user: string): Section[] {
  const lines = user.split("\n");
  const sections: Section[] = [];
  let heading = "";
  let buf: string[] = [];
  const flush = () => {
    if (buf.length || heading) {
      sections.push({ heading, text: buf.join("\n"), priority: sectionPriority(heading) });
    }
  };
  for (const line of lines) {
    // 作中の Markdown 見出しで保護対象の本文が別節に分断されるのを防ぐ。
    const inBody = /^(検査対象 シーン|修正するシーン|直前シーンの全文)/.test(heading);
    const nextSection = /^## (検査対象 シーン\d+|問題点|利用者からの指示|作品メモ（執筆の前提）|作品全体の分量|登場キャラの設定|機械計測|前のシーンの末尾|次のシーンの冒頭|この場面の前提|今回書く範囲)/.test(line);
    if (/^##\s/.test(line) && (!inBody || nextSection)) {
      flush();
      heading = line.replace(/^##\s*/, "").trim();
      buf = [line];
    } else {
      buf.push(line);
    }
  }
  flush();
  return sections;
}

/**
 * system+user が上限を超える場合、user の優先度の低い節から
 * 中間部を省略して上限以下に収める。必須節だけで上限を超える
 * 場合はそのまま返す（呼び出し側のガードで入力サイズ超過として
 * 止める。必須の本文を黙って切って点検したことにはしない）。
 * JSON形式の user（continuity）は節分割で壊れるため対象外とし、
 * 呼び出し側で材料側を絞る。
 */
export function fitPromptToByteLimit(
  system: string,
  user: string,
  limit: number = PROMPT_BYTE_LIMIT,
): { system: string; user: string; bytes: number; trimmed: boolean } {
  const total = () => utf8Bytes(system) + utf8Bytes(user);
  if (total() <= limit) return { system, user, bytes: total(), trimmed: false };
  if (user.trimStart().startsWith("{")) {
    return { system, user, bytes: total(), trimmed: false };
  }
  const sections = splitSections(user);
  const systemBytes = utf8Bytes(system);
  const separators = Math.max(0, sections.length - 1); // "\n" 連結分
  let excess = systemBytes + separators + sections.reduce((sum, s) => sum + utf8Bytes(s.text), 0) - limit;
  // 優先度の低い順（同順位は後ろの節から）に、各節を必要な分だけ縮める。
  const order = sections
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => Number.isFinite(s.priority))
    .sort((a, b) => a.s.priority - b.s.priority || b.i - a.i);
  for (const { s } of order) {
    if (excess <= 0) break;
    const before = utf8Bytes(s.text);
    // 見出し行は残す。節全体を消す場合も見出し＋省略注記だけにする。
    const headingLine = s.text.split("\n", 1)[0] ?? "";
    const minBytes = utf8Bytes(headingLine) + utf8Bytes(OMISSION_MARKER) + 30;
    const target = Math.max(minBytes, before - excess);
    if (target >= before) continue;
    s.text = truncateMiddleUtf8(s.text, target);
    excess -= before - utf8Bytes(s.text);
  }
  const fitted = sections.map((s) => s.text).join("\n");
  return { system, user: fitted, bytes: utf8Bytes(system) + utf8Bytes(fitted), trimmed: fitted !== user };
}
