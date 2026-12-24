import { ENGINE_LABELS, isReplyEngine } from "./reply-ai";

// ------------------------------------------------------- 失敗理由の詳細記録
//
// 生成・見直し・再生成・小説・議題・キャラクター自動作成の失敗を全体ログへ
// 残す時の共通整形。以前は経路によって「理由: generation_error」だけが
// 残り、エンジンも元エラーも追えず切り分けできなかった（2026-12-23 の
// ログ7・9・14）。ここで形を一本化し、どの経路でも
//   理由 / エンジン / 対象の文脈 / 詳細（元エラーの要旨）
// を必ず残す。詳細が渡されなかった場合は、その旨自体を明記する
// （空欄と「詳細なし」を区別できるようにするため）。
// 保留・再試行の挙動はここでは変えない。記録の形だけを揃える。

/** 詳細として全体ログへ残す最大文字数。超えた分は頭と末尾を残して中を省略する。 */
const DETAIL_LOG_MAX = 2000;

/**
 * 失敗詳細から認証情報・個人情報を伏せる。仲介が渡す detail は生成コマンドの
 * 標準エラー末尾の原文のため、トークンやメールアドレスが混ざる可能性を
 * サーバ側でも潰す（仲介手順の「伏せて入れる」指示だけに頼らない）。
 * エラー種別・終了コード・リセット時刻などの切り分け情報は残す。
 */
export function redactFailureDetail(detail: string): string {
  let s = detail;
  // Authorization ヘッダ・Bearer トークン（JSONキーの引用符付きも含む）
  s = s.replace(/(authorization["']?\s*[:=]\s*["']?)(?:bearer\s+)?[^\s"',}]+/gi, "$1[伏せ字]");
  s = s.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [伏せ字]");
  // key=value / key: value 形式の秘密（環境変数名・JSONキー・クエリパラメータ含む）
  s = s.replace(
    /\b([A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|oauth[_-]?token|auth[_-]?token|token|secret|password|passwd|credential)[A-Za-z0-9_.-]*["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s"',}&]+)/gi,
    "$1[伏せ字]",
  );
  // 既知のトークン形式
  s = s.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[伏せ字]");
  s = s.replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, "[伏せ字]");
  s = s.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[伏せ字]");
  s = s.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[伏せ字]");
  s = s.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[伏せ字]");
  // JWT（3分割の base64url）
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[伏せ字]");
  // メールアドレス
  s = s.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[メールアドレス伏せ字]");
  return s;
}

/** 長い詳細は頭と末尾を残す（終了コードは頭、エラー本文は末尾に出ることが多い）。 */
function clipDetailForLog(detail: string): string {
  if (detail.length <= DETAIL_LOG_MAX) return detail;
  const head = detail.slice(0, 500);
  const tail = detail.slice(-(DETAIL_LOG_MAX - 500));
  return `${head}\n…（中略 ${detail.length - DETAIL_LOG_MAX}字）…\n${tail}`;
}

export type FailureLogInput = {
  /** エラー種別（generation_error / timeout / auth_error など）。 */
  reason: string;
  /** 失敗したエンジン（muse / claude / codex など）。不明なら空・省略。 */
  engine?: string;
  /** モデル表示名など、エンジンに添える補足（再生成の modelLabel 等）。 */
  engineNote?: string;
  /** 元エラーメッセージ・終了コード・標準エラー末尾など。空でもよい。 */
  detail?: string;
  /** 対象ID・状態・経過時間など、切り分け用の文脈行。 */
  context?: string[];
  /** 結果の説明文（「失敗として確定せず保留しました」等）。あれば先頭に置く。 */
  note?: string;
};

/**
 * 全体ログへ残す失敗記録の本文を組み立てる。
 * 詳細は伏せ字処理をしてから載せる。詳細が空の場合は未記録である旨を明記する。
 */
export function formatFailureLog(input: FailureLogInput): string {
  const lines: string[] = [];
  if (input.note?.trim()) lines.push(input.note.trim());
  lines.push(`理由: ${input.reason}`);
  const engine = (input.engine ?? "").trim();
  if (engine && isReplyEngine(engine)) {
    lines.push(
      `エンジン: ${ENGINE_LABELS[engine]}（${engine}）${input.engineNote?.trim() ? ` / ${input.engineNote.trim()}` : ""}`,
    );
  } else if (input.engineNote?.trim()) {
    lines.push(`エンジン: ${input.engineNote.trim()}`);
  } else {
    lines.push("エンジン: 不明（記録なし）");
  }
  for (const line of input.context ?? []) {
    if (line.trim()) lines.push(line.trim());
  }
  const detail = redactFailureDetail((input.detail ?? "").trim());
  if (detail) {
    lines.push(`詳細: ${clipDetailForLog(detail)}`);
  } else {
    lines.push("詳細: （渡されませんでした。終了コード・標準エラー出力は未記録です）");
  }
  return lines.join("\n");
}

/** 経過時間の文脈行（投入・開始時刻が分かる場合）。時刻はISOで残す。 */
export function elapsedContext(label: string, from: Date | null | undefined, now = Date.now()): string {
  if (!from) return `${label}: 不明`;
  const sec = Math.max(0, Math.round((now - from.getTime()) / 1000));
  return `${label}: ${from.toISOString()}（経過 ${sec}秒）`;
}
