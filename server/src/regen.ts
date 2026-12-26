import { and, asc, eq, inArray } from "drizzle-orm";
import * as schema from "./schema";
import { findGenerationLog, appendRegenerationLog, targetLabel } from "./app-log";
import { notifyErrorStopped } from "./notify";
import { findCharacter, getMeta, setMeta, TEN_MIN_MS, stripLoudMarker, stripDialogueQuoteWrap } from "./core";
import type { Db, RequestRow, CharacterRow } from "./core";
import { sha256Hex } from "./images-fetch";
import { splitGroupOutput } from "./output-split";
import { ANTIGRAVITY_MODEL_LABELS, CLAUDE_MODEL_LABELS, COPILOT_MODEL_LABELS, CODEX_MODEL_LABELS, GEMINI_MODEL_LABELS, normalizeReplyAi, readReplyAiSettings, replyAiLabel } from "./reply-ai";
import { groupMemberRows } from "./state-builders";
import { rateLimitResumeAt, isGeminiQuotaExhausted, geminiQuotaExhaustedDetail, QUOTA_EXHAUSTED_REASON } from "./rate-limit";
import { elapsedContext, formatFailureLog } from "./failure-detail";
import { RELATION_APPLICATION_LINES, RELATION_BLOCK_HEADING, RELATION_BLOCK_OLD_HEADING } from "./profile";
import { settingsTextWithRelations } from "./character-relations";


// ------------------------------------------------------- 再生成
//
// レビューモード中に、生成1回分（バッチ）を単位として再生成を複数回・モデル別に
// 試し、結果を比較して選び直せるようにする。文脈は元の生成時点のものを厳密に
// 再現し（凍結）、キャラ設定だけを現在のものに差し替える。測定目的は、モデル
// ごとの性能比較・生成ごとの出力のブレ・キャラ設定の変化による出力の違い。
//
// 文脈の凍結は2経路ある:
// - snapshot: getWorkItems がプロンプト組み立て時に捕捉する文脈スナップショット
// （context_snapshots）。プロンプト全文と設定ブロックをそのまま保持する。
// - log: スナップショット導入前の既存バッチ。全体ログ（app_logs）に元プロンプト
// 全文が残っている場合に限り、プロンプトから設定ブロックを切り出して凍結
// 文脈とする。参加キャラ全員の設定ブロックを一意に特定でき、切り出した
// ブロックをそのまま戻すと元プロンプトと完全に一致すること（往復検証）を
// ボタンを出す条件とする。剪定済みバッチは対象外。
//
// 再生成の実行は専用の仕事種別（regenerations の pending 行）とし、仲介が
// getRegenerationWorkItems → beginRegeneration → completeRegeneration /
// failRegeneration で処理する。通常の completeRequest 経路は通らない。
// 再生成・選び直しは、自動話題の状態・スケジューラの状態・通知・最終活動
// 時刻を更新しない（auth_error の通知だけは通常生成と同じ扱い）。
// 例外は音声自動生成で、選び直しで本文が置き換わったバッチは通常の
// 返信生成と同じく音声仕事を作り直す（自動再生ONの端末では音声生成
// 待ちに戻してから再生するため。actions-regen.ts の adoptRegeneration）。

type RegenRow = typeof schema.regenerations.$inferSelect;

/** 再生成の解析後発言1件（regenerations.parsed_json の要素）。
 * guest_character_id: 旧ゲスト発言に付いていた登録キャラのID
 * （アイコン表示用）。過去の parsed_json の読み取りと選び直しの適用で
 * 引き継ぐためだけに残す。無い場合は null として扱う。 */
type RegenParsedLine = {
  kind: string;
  character_id: number | null;
  guest_character_id?: number | null;
  speaker_name: string;
  body: string;
  is_loud: boolean;
};

/** キャラごとの設定スナップショット1件（regenerations.settings_json の要素）。 */
type RegenSettingsEntry = {
  character_id: number;
  display_name: string;
  settings_text: string;
  relation_text: string;
  /** current = 現在の設定に差し替えた / frozen = 凍結側（元の設定）のまま。 */
  source: "current" | "frozen";
  hash: string;
};

/** 凍結文脈の設定ブロック1件（文脈スナップショットの blocks の要素）。 */
type FrozenBlock = {
  character_id: number;
  display_name: string;
  settings_text: string;
  relation_text: string;
};

/** 文脈スナップショット（context_snapshots.snapshot_json）の形。 */
type ContextSnapshotData = {
  v: 1;
  system_prompt: string;
  user_prompt: string;
  blocks: FrozenBlock[];
  history: { id: number; body: string }[];
  target: { id: number; body: string }[];
  flavors: string[];
  participant_ids: number[];
  ai: { engine: string; model: string };
  origin: string;
  base_time: string;
  // Web検索: その回の生成でWeb検索がオンだったか。
  // 再生成でも同じON/OFFを引き継ぐ。この仕組みより前のスナップショット
  // には無いため、読み側はオフとして扱う。
  web_search?: boolean;
  group: {
    allow_guests: boolean;
    allow_mobs: boolean;
    allow_narration: boolean;
    self_join_save: boolean;
    self_name: string;
    roleplay_character_id: number | null;
    // 旧ゲスト候補。旧スナップショット
    // の読み取り互換のためだけに残し、新規生成では書かない。
    guest_candidates?: { character_id: number; display_name: string }[];
    // 友好度: その回の生成に使った全体レベルとメンバーごとの
    // 実効レベル。この仕組みより前のスナップショットには無いため任意項目。
    friendliness_level?: number;
    friendliness_effective?: { display_name: string; effective: number }[];
    // トーン: 友好度と同じく、その回の生成に使った全体レベルと
    // メンバーごとの実効レベル。この仕組みより前のスナップショットには無い
    // ため任意項目。
    tone_level?: number;
    tone_effective?: { display_name: string; effective: number }[];
  } | null;
};

/** 解決済みの凍結文脈（スナップショット or ログ復元）。 */
type FrozenContext = {
  system_prompt: string;
  user_prompt: string;
  context_source: "snapshot" | "log";
  context_snapshot_id: number | null;
  context_hash: string;
  blocks: FrozenBlock[];
  snapshot: ContextSnapshotData | null;
};

function parseSnapshotData(text: string): ContextSnapshotData | null {
  try {
    const p: unknown = JSON.parse(text);
    if (!p || typeof p !== "object") return null;
    const o = p as ContextSnapshotData;
    if (typeof o.system_prompt !== "string" || typeof o.user_prompt !== "string" || !Array.isArray(o.blocks)) return null;
    return o;
  } catch {
    return null;
  }
}

/**
 * 旧プロンプト（ゲスト機能削除前に組み立てられたもの）から、アプリが
 * 生成したゲスト関連の指示部分だけを取り除く。
 * 対象はシステムプロンプトの「掛け合いのルール」以降のアプリ生成
 * セクションに限る: ゲスト候補一覧・設定要約の節、ゲストのルール節、
 * ゲスト・モブ共通節のうちゲスト条（モブ条は残し、見出しと共通注記を
 * モブ名義へ直す）。旧版の共通ルール行（「モブやゲストの登場…」）は
 * 完全一致する場合だけ現行文（「モブの登場…」）へ変換する。
 * キャラクター設定（利用者の文章）とフレーバー／
 * 背景情報（利用者の文章）は対象にしない。ユーザープロンプト（履歴・
 * 対象発言）も対象にしない。
 * 安全に再構築できない場合（未知の節が残る、除去後もアプリ生成部分に
 * 「ゲスト」が残る、掛け合いのルールの節が特定できない）は null を
 * 返し、呼び出し側はそのバッチの再生成を無効化する（履歴は保持）。
 */
export function stripLegacyGuestInstructions(systemPrompt: string): string | null {
  const hasGuestMarker =
    systemPrompt.includes("ゲスト") || systemPrompt.includes("参加者と同カテゴリのキャラクター");
  if (!hasGuestMarker) return systemPrompt;
  const lines = systemPrompt.split("\n");
  const rulesIdx = lines.indexOf("--- 掛け合いのルール ---");
  if (rulesIdx < 0) {
    // 1対1プロンプトにはゲスト機能は無く、設定本文（利用者の文章）に
    // 「ゲスト」と書かれているだけの場合はそのまま使う。
    if (lines.includes("--- 返答のルール ---")) return systemPrompt;
    return null;
  }
  const head = lines.slice(0, rulesIdx);
  // 掛け合いのルール以降を節に分ける。フレーバー／背景情報の本文は
  // 利用者の文章なので、扱いの節の見出しまでを不透明な塊として保つ。
  type Section = { heading: string; lines: string[]; opaque: boolean };
  const sections: Section[] = [];
  let current: Section = { heading: lines[rulesIdx]!, lines: [], opaque: false };
  sections.push(current);
  for (let i = rulesIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    const isHeading = /^--- .+ ---$/.test(line);
    if (current.opaque) {
      const endHeading =
        current.heading === "--- フレーバー ---" ? "--- フレーバーの扱い ---" : "--- 背景情報の扱い ---";
      if (line !== endHeading) {
        current.lines.push(line);
        continue;
      }
      current = { heading: line, lines: [], opaque: false };
      sections.push(current);
      continue;
    }
    if (isHeading) {
      current = {
        heading: line,
        lines: [],
        opaque: line === "--- フレーバー ---" || line === "--- 背景情報 ---",
      };
      sections.push(current);
    } else {
      current.lines.push(line);
    }
  }
  const knownHeadings = new Set([
    "--- 掛け合いのルール ---",
    "--- フレーバー ---",
    "--- フレーバーの扱い ---",
    "--- 背景情報 ---",
    "--- 背景情報の扱い ---",
    "--- 友好度（この会話の雰囲気）の指示 ---",
    "--- トーン（この会話のシリアス⇔コメディ）の指示 ---",
    "--- モブのルール ---",
    "--- ナレーションのルール ---",
    "--- Web検索のルール ---",
  ]);
  const isGuestCandidateHeading = (h: string) =>
    /^--- (ゲスト候補|参加者と同カテゴリのキャラクター)/.test(h);
  const isGuestOnlyRulesHeading = (h: string) => /^--- ゲスト(?!・モブ).*のルール ---$/.test(h);
  // 節内の条（「- 」で始まる行とその続き行）からゲスト条を取り除き、
  // ゲスト・モブ共通の注記をモブ名義へ直す。
  // 旧版の共通ルール（ゲスト設定のON/OFFによらず常時含まれる条）は、
  // 旧版の該当行と完全一致する場合だけ現行文へ変換する。この行が残ると除去後の安全確認に引っ掛かり、
  // ゲスト機能を使っていない旧グループ会話まで再生成できなくなる。
  // 対象は掛け合いのルール以降のアプリ生成セクション内だけなので、
  // キャラクター設定・フレーバー等の利用者の文章中の「ゲスト」や、
  // 文面が少しでも違う行は変換しない。
  const LEGACY_COMMON_RULE =
    "- この場で起きる出来事、場所の様子、小道具、モブやゲストの登場は、話を進めるために自由に作ってよい。";
  const CURRENT_COMMON_RULE =
    "- この場で起きる出来事、場所の様子、小道具、モブの登場は、話を進めるために自由に作ってよい。";
  const processBullets = (sectionLines: string[]): string[] => {
    const out: string[] = [];
    let skipping = false;
    for (const line of sectionLines) {
      if (line.startsWith("- ")) {
        skipping = /^- ゲスト[:：]/.test(line) || /^- ゲスト共通[:：]/.test(line);
        if (skipping) continue;
        if (line === LEGACY_COMMON_RULE) {
          out.push(CURRENT_COMMON_RULE);
          continue;
        }
        if (/^- ゲスト・モブ共通[:：]/.test(line)) {
          let fixed = line
            .replace(/^- ゲスト・モブ共通([:：])/, "- モブ共通$1")
            .replaceAll("ゲスト・モブ", "モブ")
            .replaceAll("ゲストやモブ", "モブ")
            .replaceAll("ゲストとモブ", "モブ");
          if (!fixed.includes("名前のあるキャラクターを登場させてはいけません")) {
            fixed += "参加キャラクター以外の、名前のあるキャラクターを登場させてはいけません。";
          }
          out.push(fixed);
          continue;
        }
        out.push(line);
      } else if (!skipping) {
        out.push(line);
      }
    }
    return out;
  };
  const outLines: string[] = [...head];
  for (const section of sections) {
    if (isGuestCandidateHeading(section.heading) || isGuestOnlyRulesHeading(section.heading)) {
      // 節ごと取り除く。直前の空行が残れば1つ落として詰める。
      if (outLines[outLines.length - 1] === "") outLines.pop();
      continue;
    }
    if (section.heading === "--- ゲスト・モブのルール ---") {
      outLines.push("--- モブのルール ---", ...processBullets(section.lines));
      continue;
    }
    if (!knownHeadings.has(section.heading)) {
      // ゲスト時代の未知の節（候補一覧の別名見出し等）の可能性を
      // 排除できないため、安全に再構築できないものとして扱う。
      return null;
    }
    outLines.push(
      section.heading,
      ...(section.opaque ? section.lines : processBullets(section.lines)),
    );
  }
  // 除去後もアプリ生成部分（設定本文とフレーバー等の利用者の文章を
  // 除く）に「ゲスト」や候補節の名残があれば、安全側に倒して無効化する。
  const tailForCheck = sections
    .filter((s) => !s.opaque && !isGuestCandidateHeading(s.heading) && !isGuestOnlyRulesHeading(s.heading))
    .map((s) => [s.heading, ...processBullets(s.lines)].join("\n"))
    .join("\n")
    .replaceAll("ゲスト・モブのルール", "モブのルール");
  if (tailForCheck.includes("ゲスト") || tailForCheck.includes("参加者と同カテゴリのキャラクター")) {
    return null;
  }
  while (outLines.length && outLines[outLines.length - 1] === "") outLines.pop();
  return outLines.join("\n");
}

export function parseParsedLines(text: string): RegenParsedLine[] {
  try {
    const p: unknown = JSON.parse(text);
    if (!Array.isArray(p)) return [];
    return p.filter(
      (x): x is RegenParsedLine =>
        typeof x === "object" && x !== null && typeof (x as RegenParsedLine).body === "string",
    );
  } catch {
    return [];
  }
}

export function parseSettingsEntries(text: string): RegenSettingsEntry[] {
  try {
    const p: unknown = JSON.parse(text);
    if (!Array.isArray(p)) return [];
    return p.filter(
      (x): x is RegenSettingsEntry =>
        typeof x === "object" && x !== null && typeof (x as RegenSettingsEntry).settings_text === "string",
    );
  } catch {
    return [];
  }
}

/**
 * 文脈スナップショットを保存する（getWorkItems のプロンプト組み立て時に呼ぶ）。
 * request_id ごとに1件で、組み立て直しのたびに最新へ上書きする（自動レビュー
 * 適用後に組み立て直された場合は、生成に実際に使われる材料が正になる）。
 */
export async function saveContextSnapshot(db: Db, req: RequestRow, data: ContextSnapshotData) {
  const json = JSON.stringify(data);
  const hash = await sha256Hex(json);
  const existing = await db
    .select({ id: schema.contextSnapshots.id })
    .from(schema.contextSnapshots)
    .where(eq(schema.contextSnapshots.requestId, req.id));
  if (existing[0]) {
    await db
      .update(schema.contextSnapshots)
      .set({ snapshotJson: json, snapshotHash: hash })
      .where(eq(schema.contextSnapshots.id, existing[0].id));
  } else {
    await db.insert(schema.contextSnapshots).values({
      requestId: req.id,
      targetKind: req.targetKind,
      targetId: req.targetId,
      snapshotJson: json,
      snapshotHash: hash,
    });
  }
}

/**
 * その回の生成で実際に使ったプロンプト全文と生成エンジンを、文脈
 * スナップショットから返す（生成後の推敲用）。推敲パスは
 * 生成時と同じ材料（キャラ設定・ルール・履歴）と、同じ生成エンジンで
 * 行うため、凍結したスナップショットが正になる。スナップショットが
 * 無い場合は null（推敲側は汎用の材料で形式・文章だけをチェックする）。
 */
export async function snapshotPromptsForRequest(
  db: Db,
  requestId: number,
): Promise<{ systemPrompt: string; userPrompt: string; engine: string; model: string } | null> {
  const rows = await db
    .select()
    .from(schema.contextSnapshots)
    .where(eq(schema.contextSnapshots.requestId, requestId));
  const snap = rows[0] ? parseSnapshotData(rows[0].snapshotJson) : null;
  if (!snap) return null;
  // 推敲も過去生成材料の再利用経路のため、旧ゲスト指示は送らない。
  // 安全に取り除けない場合は元の生成指示なし（汎用材料）で推敲する。
  const stripped = stripLegacyGuestInstructions(snap.system_prompt);
  return {
    systemPrompt: stripped ?? "",
    userPrompt: snap.user_prompt,
    engine: snap.ai?.engine ?? "",
    model: snap.ai?.model ?? "",
  };
}

/** 全体ログの生成記録の本文から、システム／ユーザープロンプトと生レスポンスを取り出す。 */
function parseGenerationLogPrompts(body: string): { system: string; user: string; response: string } | null {
  const sysMark = "--- システムプロンプト ---\n";
  const userMark = "\n\n--- ユーザープロンプト ---\n";
  const si = body.indexOf(sysMark);
  if (si < 0) return null;
  const rest = body.slice(si + sysMark.length);
  const ui = rest.indexOf(userMark);
  if (ui < 0) return null;
  const system = rest.slice(0, ui);
  let user = rest.slice(ui + userMark.length);
  let response = "";
  const respMark = "\n\n--- 生レスポンス ---\n";
  const ri = user.indexOf(respMark);
  if (ri >= 0) {
    response = user.slice(ri + respMark.length);
    user = user.slice(0, ri);
  }
  return { system, user, response };
}

/**
 * 1対1プロンプトから設定ブロック（設定本文と関係・呼び方）を切り出す。
 * 設定本文は「--- キャラクター設定 ---」見出しの直後から、次のセクション
 * 見出し（行頭の「--- 」）の直前まで。切り出せなければ null。
 */
export function extractChatBlocks(systemPrompt: string): { settings: string; relation: string } | null {
  const head = "--- キャラクター設定 ---\n";
  const hi = systemPrompt.indexOf(head);
  if (hi < 0 || systemPrompt.indexOf(head, hi + 1) >= 0) return null;
  const start = hi + head.length;
  const tail = systemPrompt.slice(start);
  const m = /\n--- [^\n]* ---\n/.exec(tail);
  if (!m) return null;
  // 設定本文の末尾は、セクション間の空行（"\n"）を取り除いた位置まで。
  let settings = tail.slice(0, m.index);
  if (settings.endsWith("\n")) settings = settings.slice(0, -1);
  if (!settings) return null;
  let relation = "";
  // 関係ブロックの見出しは新旧両方を読む（旧凍結プロンプトの再生成用）。
  // 新見出しでは見出し直後の適用指示2行＋空行を除き、relationText
  // 本体だけを切り出す（差し替え時に適用指示が二重にならないように）。
  const relHeads = [`${RELATION_BLOCK_HEADING}\n`, `${RELATION_BLOCK_OLD_HEADING}\n`];
  const relHead = relHeads.find((h) => systemPrompt.includes(h));
  const ri = relHead ? systemPrompt.indexOf(relHead) : -1;
  if (relHead && ri >= 0) {
    let rStart = ri + relHead.length;
    const application = `${RELATION_APPLICATION_LINES.join("\n")}\n\n`;
    if (systemPrompt.startsWith(application, rStart)) rStart += application.length;
    const rTail = systemPrompt.slice(rStart);
    const rm = /\n--- [^\n]* ---\n/.exec(rTail);
    if (!rm) return null;
    relation = rTail.slice(0, rm.index);
    if (relation.endsWith("\n")) relation = relation.slice(0, -1);
  }
  return { settings, relation };
}

/**
 * グループプロンプトから、キャラごとの設定ブロックを切り出す。
 * 「--- キャラクター設定: 表示名 ---」見出しごとに、その直後から次の
 * セクション見出しの直前までが設定本文。1件も無ければ空配列。
 */
function extractGroupBlocks(systemPrompt: string): { display_name: string; settings: string }[] {
  const out: { display_name: string; settings: string }[] = [];
  const re = /--- キャラクター設定: ([^\n]+) ---\n/g;
  let m: RegExpExecArray | null;
  const heads: { name: string; start: number; bodyStart: number }[] = [];
  while ((m = re.exec(systemPrompt)) !== null) {
    heads.push({ name: m[1]!, start: m.index, bodyStart: m.index + m[0].length });
  }
  for (let i = 0; i < heads.length; i++) {
    const h = heads[i]!;
    const tail = systemPrompt.slice(h.bodyStart);
    const nm = /\n--- [^\n]* ---\n/.exec(tail);
    if (!nm) return [];
    let settings = tail.slice(0, nm.index);
    if (settings.endsWith("\n")) settings = settings.slice(0, -1);
    if (!settings) return [];
    out.push({ display_name: h.name, settings });
  }
  return out;
}

/**
 * 凍結文脈を解決する。スナップショットがあればそれを使い、無ければ全体ログの
 * 元プロンプトから設定ブロックを切り出して復元する。復元では、切り出した
 * 元の設定ブロックをそのまま戻すと元プロンプトと完全に一致すること（往復
 * 検証）を満たす場合だけ成功とする。どちらもできなければ null。
 */
export async function resolveFrozenContext(db: Db, req: RequestRow): Promise<FrozenContext | null> {
  const snapRows = await db
    .select()
    .from(schema.contextSnapshots)
    .where(eq(schema.contextSnapshots.requestId, req.id));
  const snapRow = snapRows[0];
  if (snapRow) {
    const data = parseSnapshotData(snapRow.snapshotJson);
    if (data) {
      // 旧スナップショットのゲスト候補・ゲスト登場ルールは再生成へ
      // 送らない。安全に取り除けない場合は全体ログ側の復元も試し、
      // どちらも駄目なら再生成を無効化する（履歴は保持）。
      const stripped = stripLegacyGuestInstructions(data.system_prompt);
      if (stripped !== null) {
        const snapshot: ContextSnapshotData = {
          ...data,
          system_prompt: stripped,
          group: data.group
            ? { ...data.group, allow_guests: false, guest_candidates: undefined }
            : data.group,
        };
        return {
          system_prompt: stripped,
          user_prompt: data.user_prompt,
          context_source: "snapshot",
          context_snapshot_id: snapRow.id,
          context_hash: snapRow.snapshotHash,
          blocks: data.blocks,
          snapshot,
        };
      }
    }
  }
  const log = await findGenerationLog(db, req.id);
  if (!log) return null;
  const prompts = parseGenerationLogPrompts(log.body);
  if (!prompts) return null;
  const blocks: FrozenBlock[] = [];
  if (req.targetKind === "chat") {
    const c = await findCharacter(db, req.targetId);
    if (!c) return null;
    const ex = extractChatBlocks(prompts.system);
    if (!ex) return null;
    // 往復検証: 切り出したブロックをそのまま戻して元プロンプトと一致するか。
    if (!prompts.system.includes(ex.settings)) return null;
    blocks.push({ character_id: c.id, display_name: c.displayName, settings_text: ex.settings, relation_text: ex.relation });
  } else {
    const ex = extractGroupBlocks(prompts.system);
    if (!ex.length) return null;
    // 表示名 → キャラの対応付け（現在の参加者と、過去の発言に残る元参加者）。
    const memberRows = await groupMemberRows(db, req.targetId);
    const byName = new Map<string, CharacterRow>();
    for (const m of memberRows) if (m.character) byName.set(m.character.displayName, m.character);
    const gmsgs = await db
      .select({ characterId: schema.groupMessages.characterId })
      .from(schema.groupMessages)
      .where(eq(schema.groupMessages.groupId, req.targetId));
    const formerIds = [...new Set(gmsgs.map((x) => x.characterId).filter((x): x is number => x != null))];
    if (formerIds.length) {
      const formers = await db.select().from(schema.characters).where(inArray(schema.characters.id, formerIds));
      for (const f of formers) if (!byName.has(f.displayName)) byName.set(f.displayName, f);
    }
    for (const b of ex) {
      const c = byName.get(b.display_name);
      if (!c) return null; // 全員のブロックを一意に特定できない場合は対象外。
      if (!prompts.system.includes(b.settings)) return null; // 往復検証。
      blocks.push({ character_id: c.id, display_name: b.display_name, settings_text: b.settings, relation_text: "" });
    }
  }
  // 全体ログ復元でも旧ゲスト指示は送らない。安全に取り除けない
  // 旧バッチは再生成を無効化する（履歴は保持）。
  const strippedLogPrompt = stripLegacyGuestInstructions(prompts.system);
  if (strippedLogPrompt === null) return null;
  return {
    system_prompt: strippedLogPrompt,
    user_prompt: prompts.user,
    context_source: "log",
    context_snapshot_id: null,
    context_hash: await sha256Hex(`${prompts.system}\n\n${prompts.user}`),
    blocks,
    snapshot: null,
  };
}

/**
 * 凍結文脈のシステムプロンプトへ、現在のキャラ設定を差し替えてレンダリングする。
 * 検証条件: 元の設定のまま差し替えると、凍結した元プロンプトと完全一致する
 * （置換は凍結ブロックの出現位置に対してだけ行うため自明に満たす）。
 * 現在の設定を取得できないキャラ（削除等）は凍結側の設定のままにし、
 * その旨を entries の source = "frozen" として記録する。
 * 関係・呼び方は現在の生成では使わないため、現在のキャラがいる場合は
 * 旧凍結プロンプトの関係ブロック（見出し・適用指示ごと）を取り除く。
 * キャラが削除されている場合は凍結側のまま残す。
 */
export async function renderRegenSystemPrompt(
  db: Db,
  frozen: FrozenContext,
): Promise<{ system_prompt: string; entries: RegenSettingsEntry[]; settings_hash: string; template_hash: string } | null> {
  type Span = { start: number; end: number; text: string };
  const spans: Span[] = [];
  const entries: RegenSettingsEntry[] = [];
  const blockChars = await Promise.all(frozen.blocks.map((b) => findCharacter(db, b.character_id)));
  let searchFrom = 0;
  for (let i = 0; i < frozen.blocks.length; i++) {
    const block = frozen.blocks[i]!;
    const c = blockChars[i] ?? null;
    const otherMembers = frozen.blocks
      .map((other, idx) => {
        if (idx === i) return null;
        const oc = blockChars[idx];
        return oc
          ? { id: oc.id, name: oc.name, displayName: oc.displayName }
          : { id: other.character_id, name: other.display_name, displayName: other.display_name };
      })
      .filter((m): m is { id: number; name: string; displayName: string } => m != null);
    const usedSettings = c ? settingsTextWithRelations(c, otherMembers) : block.settings_text;
    const usedRelation = c ? "" : block.relation_text;
    const si = frozen.system_prompt.indexOf(block.settings_text, searchFrom);
    if (si < 0) return null;
    spans.push({ start: si, end: si + block.settings_text.length, text: usedSettings });
    if (block.relation_text) {
      const ri = frozen.system_prompt.indexOf(block.relation_text, si + block.settings_text.length);
      if (ri < 0) return null;
      if (c) {
        // 関係ブロック全体（直前の空行＋見出し＋適用指示＋本文）を
        // 取り除く。見出しが見つからない形では本文だけを消す。
        const heads = [
          `\n\n${RELATION_BLOCK_HEADING}\n`,
          `\n\n${RELATION_BLOCK_OLD_HEADING}\n`,
        ];
        let start = ri;
        for (const head of heads) {
          const hi = frozen.system_prompt.lastIndexOf(head, ri);
          if (hi >= si + block.settings_text.length) start = Math.min(start, hi);
        }
        spans.push({ start, end: ri + block.relation_text.length, text: "" });
      } else {
        spans.push({ start: ri, end: ri + block.relation_text.length, text: usedRelation });
      }
    }
    searchFrom = si + block.settings_text.length;
    entries.push({
      character_id: block.character_id,
      display_name: block.display_name,
      settings_text: usedSettings,
      relation_text: usedRelation,
      source: c ? "current" : "frozen",
      hash: await sha256Hex(`${usedSettings}\n${usedRelation}`),
    });
  }
  // 後ろから置換して位置ずれを防ぐ。雛形ハッシュは設定ブロックを除いた形で取る。
  const sorted = [...spans].sort((a, b) => b.start - a.start);
  let rendered = frozen.system_prompt;
  let template = frozen.system_prompt;
  for (const s of sorted) {
    rendered = rendered.slice(0, s.start) + s.text + rendered.slice(s.end);
    template = template.slice(0, s.start) + template.slice(s.end);
  }
  const settingsHash = await sha256Hex(JSON.stringify(entries.map((e) => [e.character_id, e.settings_text, e.relation_text])));
  return { system_prompt: rendered, entries, settings_hash: settingsHash, template_hash: await sha256Hex(template) };
}

/** 全体ログの見出しに残るAI表示（例: "Claude / Sonnet"）から engine / model を復元する。
 * 表示名の表に無いモデル名は自由入力の値そのものなので、そのまま保持する。 */
function parseAiLabelFromLogTitle(title: string): { engine: string; model: string } | null {
  const m = /【(.+?)】/.exec(title);
  if (!m) return null;
  const label = m[1]!;
  if (label === "Muse") return { engine: "muse", model: "sonnet" };
  const mm = /^Claude \/ (.+)$/.exec(label);
  if (mm) {
    const model = Object.entries(CLAUDE_MODEL_LABELS).find(([, v]) => v === mm[1])?.[0] ?? mm[1]!;
    return { engine: "claude", model };
  }
  const cm = /^GitHub Copilot \/ (.+)$/.exec(label);
  if (cm) {
    const model = Object.entries(COPILOT_MODEL_LABELS).find(([, v]) => v === cm[1])?.[0] ?? cm[1]!;
    return { engine: "copilot", model };
  }
  const xm = /^Codex CLI \/ (.+)$/.exec(label);
  if (xm) {
    const model = Object.entries(CODEX_MODEL_LABELS).find(([, v]) => v === xm[1])?.[0] ?? xm[1]!;
    return { engine: "codex", model };
  }
  const am = /^Antigravity CLI \/ (.+)$/.exec(label);
  if (am) {
    const model = Object.entries(ANTIGRAVITY_MODEL_LABELS).find(([, v]) => v === am[1])?.[0] ?? am[1]!;
    return { engine: "antigravity", model };
  }
  const gm = /^Gemini \/ (.+)$/.exec(label);
  if (gm) {
    const model = Object.entries(GEMINI_MODEL_LABELS).find(([, v]) => v === gm[1])?.[0] ?? gm[1]!;
    return { engine: "gemini", model };
  }
  return null;
}

/** バッチの現在の発言列を、再生成候補の parsed 形式へ変換する（連番0の材料）。 */
async function currentBatchParsedLines(db: Db, req: RequestRow): Promise<RegenParsedLine[]> {
  if (req.targetKind === "chat") {
    const c = await findCharacter(db, req.targetId);
    const rows = await db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.characterId, req.targetId), eq(schema.messages.requestId, req.id)))
      .orderBy(asc(schema.messages.seq));
    return rows
      .filter((m) => m.speaker === "character")
      .map((m) => ({
        kind: "character",
        character_id: req.targetId,
        guest_character_id: null,
        speaker_name: c?.displayName ?? "",
        body: m.body,
        is_loud: m.isLoud === 1,
      }));
  }
  const rows = await db
    .select()
    .from(schema.groupMessages)
    .where(and(eq(schema.groupMessages.groupId, req.targetId), eq(schema.groupMessages.requestId, req.id)))
    .orderBy(asc(schema.groupMessages.seq));
  return rows.map((m) => ({
    kind: m.kind,
    character_id: m.characterId,
    guest_character_id: m.guestCharacterId ?? null,
    speaker_name: m.speakerName,
    body: m.body,
    is_loud: m.isLoud === 1,
  }));
}

/**
 * 連番0（元の生成）の記録を用意する。既にあればそれを返し、無ければ凍結文脈が
 * 解決できる場合に限り、現在のバッチ発言と全体ログから作る。作れなければ null。
 */
export async function ensureOriginalRegeneration(db: Db, req: RequestRow): Promise<RegenRow | null> {
  const existing = await db
    .select()
    .from(schema.regenerations)
    .where(and(eq(schema.regenerations.requestId, req.id), eq(schema.regenerations.seqNo, 0)));
  if (existing[0]) return existing[0];
  const frozen = await resolveFrozenContext(db, req);
  if (!frozen) return null;
  const parsed = await currentBatchParsedLines(db, req);
  if (!parsed.length) return null;
  const log = await findGenerationLog(db, req.id);
  const prompts = log ? parseGenerationLogPrompts(log.body) : null;
  const aiFromSnapshot = frozen.snapshot?.ai;
  const aiFromLog = log ? parseAiLabelFromLogTitle(log.title) : null;
  const ai = aiFromSnapshot ?? aiFromLog ?? (await readReplyAiSettings(db));
  const entries: RegenSettingsEntry[] = [];
  for (const b of frozen.blocks) {
    entries.push({
      character_id: b.character_id,
      display_name: b.display_name,
      settings_text: b.settings_text,
      relation_text: b.relation_text,
      source: "frozen",
      hash: await sha256Hex(`${b.settings_text}\n${b.relation_text}`),
    });
  }
  const settingsHash = await sha256Hex(JSON.stringify(entries.map((e) => [e.character_id, e.settings_text, e.relation_text])));
  const rendered = await renderRegenSystemPrompt(db, {
    ...frozen,
    blocks: frozen.blocks.map((b) => ({ ...b })),
  });
  const ins = await db
    .insert(schema.regenerations)
    .values({
      requestId: req.id,
      targetKind: req.targetKind,
      targetId: req.targetId,
      sessionId: "",
      seqNo: 0,
      engine: ai.engine,
      model: ai.model,
      modelLabel: replyAiLabel(normalizeReplyAi(ai.engine, ai.model)),
      nonIsolated: ai.engine === "muse" ? 1 : 0,
      webSearch: frozen.snapshot?.web_search ? 1 : 0,
      settingsJson: JSON.stringify(entries),
      settingsHash,
      contextSnapshotId: frozen.context_snapshot_id,
      contextHash: frozen.context_hash,
      contextSource: frozen.context_source,
      promptText: `--- システムプロンプト ---\n${frozen.system_prompt}\n\n--- ユーザープロンプト ---\n${frozen.user_prompt}`,
      systemPrompt: frozen.system_prompt,
      userPrompt: frozen.user_prompt,
      rawResponse: prompts?.response ?? "",
      parsedJson: JSON.stringify(parsed),
      choicesJson: "[]",
      status: "done",
      genParams: "指定なし",
      templateHash: rendered?.template_hash ?? "",
      adopted: 1,
      adoptedAt: req.finishedAt ?? req.createdAt,
      finishedAt: req.finishedAt ?? req.createdAt,
      createdAt: req.finishedAt ?? req.createdAt,
    })
    .returning();
  return ins[0] ?? null;
}

/**
 * 生成の成功時（completeRequest）に連番0の記録を作る。材料は文脈スナップショット
 * （getWorkItems が保存したもの）を正とし、設定は生成時点の凍結側として記録する。
 * 失敗しても生成自体は成立させるため、呼び出し側で例外を握る。
 */
export async function recordOriginalRegeneration(
  db: Db,
  req: RequestRow,
  rawOutput: string,
  parsed: RegenParsedLine[],
  choices: string[],
) {
  const existing = await db
    .select({ id: schema.regenerations.id })
    .from(schema.regenerations)
    .where(and(eq(schema.regenerations.requestId, req.id), eq(schema.regenerations.seqNo, 0)));
  if (existing.length) return;
  const frozen = await resolveFrozenContext(db, req);
  const ai = frozen?.snapshot?.ai ?? (await readReplyAiSettings(db));
  const entries: RegenSettingsEntry[] = [];
  if (frozen) {
    for (const b of frozen.blocks) {
      entries.push({
        character_id: b.character_id,
        display_name: b.display_name,
        settings_text: b.settings_text,
        relation_text: b.relation_text,
        source: "frozen",
        hash: await sha256Hex(`${b.settings_text}\n${b.relation_text}`),
      });
    }
  }
  const settingsHash = await sha256Hex(JSON.stringify(entries.map((e) => [e.character_id, e.settings_text, e.relation_text])));
  const rendered = frozen ? await renderRegenSystemPrompt(db, frozen) : null;
  await db.insert(schema.regenerations).values({
    requestId: req.id,
    targetKind: req.targetKind,
    targetId: req.targetId,
    sessionId: "",
    seqNo: 0,
    engine: ai.engine,
    model: ai.model,
    modelLabel: replyAiLabel(normalizeReplyAi(ai.engine, ai.model)),
    nonIsolated: ai.engine === "muse" ? 1 : 0,
    webSearch: frozen?.snapshot?.web_search ? 1 : 0,
    settingsJson: JSON.stringify(entries),
    settingsHash,
    contextSnapshotId: frozen?.context_snapshot_id ?? null,
    contextHash: frozen?.context_hash ?? "",
    contextSource: frozen?.context_source ?? "",
    promptText: frozen ? `--- システムプロンプト ---\n${frozen.system_prompt}\n\n--- ユーザープロンプト ---\n${frozen.user_prompt}` : "",
    systemPrompt: frozen?.system_prompt ?? "",
    userPrompt: frozen?.user_prompt ?? "",
    rawResponse: rawOutput,
    parsedJson: JSON.stringify(parsed),
    choicesJson: JSON.stringify(choices.slice(0, 2)),
    status: "done",
    genParams: "指定なし",
    templateHash: rendered?.template_hash ?? "",
    adopted: 1,
    adoptedAt: new Date(),
    finishedAt: new Date(),
  });
}

/**
 * 会話画面へ返すバッチごとの再生成情報（request_id 単位）。
 * can_regenerate は、文脈スナップショットがあるか、全体ログから凍結文脈を
 * 復元できるバッチだけ true（旧ゲスト指示を安全に取り除けない旧バッチは
 * 履歴を保持したまま false）。has_history は再生成履歴（連番0含む）の有無、
 * has_regen は実際の再生成（連番1以上）の記録の有無（「再生成履歴」ボタンは
 * これがある時だけ出す。連番0は生成完了時に常時作られるため、has_history
 * だけでは再生成したかどうかを判定できない）、running はそのバッチで
 * 再生成が実行中（pending / processing）かどうか。
 */
export async function regenBatchInfo(
  db: Db,
  _kind: "chat" | "group",
  _targetId: number,
  requestIds: number[],
): Promise<Map<number, { can_regenerate: boolean; has_history: boolean; has_regen: boolean; running: boolean }>> {
  const out = new Map<number, { can_regenerate: boolean; has_history: boolean; has_regen: boolean; running: boolean }>();
  const ids = [...new Set(requestIds)];
  if (!ids.length) return out;
  for (const id of ids) out.set(id, { can_regenerate: false, has_history: false, has_regen: false, running: false });
  const snapRows = await db
    .select({
      requestId: schema.contextSnapshots.requestId,
      snapshotJson: schema.contextSnapshots.snapshotJson,
    })
    .from(schema.contextSnapshots)
    .where(inArray(schema.contextSnapshots.requestId, ids));
  const snapByRequestId = new Map(snapRows.map((r) => [r.requestId, r.snapshotJson]));
  const regenRows = await db
    .select({ requestId: schema.regenerations.requestId, status: schema.regenerations.status, seqNo: schema.regenerations.seqNo })
    .from(schema.regenerations)
    .where(inArray(schema.regenerations.requestId, ids));
  for (const r of regenRows) {
    const e = out.get(r.requestId);
    if (!e) continue;
    e.has_history = true;
    if (r.seqNo >= 1) e.has_regen = true;
    if (r.status === "pending" || r.status === "processing" || r.status === "auth_wait" || r.status === "rate_wait") e.running = true;
  }
  const reqRows = await db.select().from(schema.replyRequests).where(inArray(schema.replyRequests.id, ids));
  for (const req of reqRows) {
    const e = out.get(req.id);
    if (!e) continue;
    const snapJson = snapByRequestId.get(req.id);
    if (snapJson !== undefined) {
      const data = parseSnapshotData(snapJson);
      // 旧ゲスト指示を安全に取り除けないスナップショットは、全体ログ
      // 側の復元可否で判定し直す（どちらも駄目なら再生成不可）。
      if (data && stripLegacyGuestInstructions(data.system_prompt) !== null) {
        e.can_regenerate = true;
        continue;
      }
    }
    // スナップショットが無い既存バッチは、全体ログからの復元可否で判定する。
    e.can_regenerate = (await resolveFrozenContext(db, req)) !== null;
  }
  return out;
}

// 選び直しの適用ロック（meta 保持）: 適用中はそのチャットの新規生成・再生成・
// 別の選び直しを止める。適用は1アクション内で完結するため通常は一瞬で消えるが、
// プロセス異常終了で残留しても時間切れ（10分）で自動解除される。runSignalAll の
// 走査でも古いロックは掃除する。
const REGEN_LOCK_TTL_MS = 10 * 60 * 1000;
function regenLockKey(kind: "chat" | "group", targetId: number): string {
  return `regen_lock:${kind}:${targetId}`;
}
export async function isRegenLocked(db: Db, kind: "chat" | "group", targetId: number): Promise<boolean> {
  const raw = await getMeta(db, regenLockKey(kind, targetId));
  const at = Number(raw || "0");
  return at > 0 && Date.now() - at < REGEN_LOCK_TTL_MS;
}
export async function setRegenLock(db: Db, kind: "chat" | "group", targetId: number) {
  await setMeta(db, regenLockKey(kind, targetId), String(Date.now()));
}
export async function clearRegenLock(db: Db, kind: "chat" | "group", targetId: number) {
  await setMeta(db, regenLockKey(kind, targetId), "");
}

/** 再生成失敗の切り分け文脈（全体ログ用）。 */
export function regenFailureContext(r: RegenRow): string[] {
  return [
    `対象: regeneration_id=${r.id}（request_id=${r.requestId}、${r.targetKind} / target_id=${r.targetId}、失敗前の状態: ${r.status}）`,
    elapsedContext("投入時刻", r.createdAt),
    elapsedContext("開始時刻", r.startedAt),
  ];
}

/**
 * 再生成の段が失敗確定したことの通知（全体設定「エラーが出た時にMuseに
 * 通知する」、既定 ON）。同じバッチの複数段が同じ理由で失敗しても
 * 30分に1件までに抑える。ログイン切れ・制限待ちは保留になるため対象外。
 */
export async function notifyRegenerationFailed(
  db: Db,
  r: RegenRow,
  reason: string,
  detail: string,
): Promise<void> {
  if (reason === "auth_error" || reason === "rate_limited" || reason === "cancelled") return;
  const name = await targetLabel(db, r.targetKind, r.targetId, "request");
  await notifyErrorStopped(db, {
    key: `regeneration:${r.requestId}:${reason}`,
    what: `${name}の再生成`,
    reason,
    detail,
    hint: "失敗した段は再生成履歴に残っています。",
    dedupeWindowMs: 30 * 60 * 1000,
  });
}

/** 再生成の見張り: processing のまま10分を超えた段を failed(timeout) に確定する。 */
export async function sweepRegenTimeouts(db: Db) {
  const cutoff = Date.now() - TEN_MIN_MS;
  const stale = await db
    .select()
    .from(schema.regenerations)
    .where(eq(schema.regenerations.status, "processing"));
  for (const r of stale) {
    if (r.startedAt && r.startedAt.getTime() < cutoff) {
      await db
        .update(schema.regenerations)
        .set({ status: "failed", error: "timeout: 処理開始から10分を超えたため、失敗として確定しました。", finishedAt: new Date() })
        .where(eq(schema.regenerations.id, r.id));
      await appendRegenerationLog(
        db,
        r,
        "失敗",
        formatFailureLog({
          reason: "timeout",
          engine: r.engine,
          engineNote: r.modelLabel,
          detail: "処理開始から10分を超えたため、失敗として確定しました。",
          context: regenFailureContext(r),
        }),
      );
      await notifyRegenerationFailed(db, r, "timeout", "処理開始から10分を超えたため、失敗として確定しました。");
    }
  }
}

/**
 * ログイン切れ保留（auth_wait）中の再生成の段を、保留からの
 * 経過時間によらず全て pending へ戻す。runSignalAll から呼び、戻した
 * 件数を返す（返信・レビュー側の releaseAuthHeldRequestsAndReviews と
 * 同じ考え方。時間条件を置かない理由は failures.ts の auth_wait 節の
 * 修正コメント参照）。
 */
export async function releaseAuthHeldRegenerations(db: Db): Promise<number> {
  const held = await db
    .select()
    .from(schema.regenerations)
    .where(eq(schema.regenerations.status, "auth_wait"));
  let released = 0;
  for (const r of held) {
    const res = await db
      .update(schema.regenerations)
      .set({ status: "pending", startedAt: null, finishedAt: null })
      .where(and(eq(schema.regenerations.id, r.id), eq(schema.regenerations.status, "auth_wait")))
      .returning({ id: schema.regenerations.id });
    released += res.length;
  }
  return released;
}

/**
 * 使用量上限の制限待ち（rate_wait）中の再生成の段のうち、
 * 再開予定時刻（error に残した失敗の詳細のリセット時刻。解釈できなければ
 * 保留から60分後）を過ぎたものを pending へ戻す。runSignalAll から呼び、
 * 戻した件数を返す（考え方は failures.ts の
 * releaseRateHeldRequestsAndReviews と同じ）。
 */
export async function releaseRateHeldRegenerations(db: Db): Promise<number> {
  const now = Date.now();
  const held = await db
    .select()
    .from(schema.regenerations)
    .where(eq(schema.regenerations.status, "rate_wait"));
  let released = 0;
  for (const r of held) {
    // Gemini のクレジット不足・クォータ枯渇で制限待ちに入っている
    // 段は、再開予定を待たず quota_exhausted の失敗として確定させる。
    if (isGeminiQuotaExhausted(r.engine, "rate_limited", r.error)) {
      const detail = geminiQuotaExhaustedDetail(r.error.replace(/^rate_limited:\s*/, ""));
      const res = await db
        .update(schema.regenerations)
        .set({ status: "failed", error: `${QUOTA_EXHAUSTED_REASON}: ${detail}`, finishedAt: new Date(now) })
        .where(and(eq(schema.regenerations.id, r.id), eq(schema.regenerations.status, "rate_wait")))
        .returning({ id: schema.regenerations.id });
      if (res.length) {
        await appendRegenerationLog(
          db,
          r,
          "失敗",
          formatFailureLog({
            reason: QUOTA_EXHAUSTED_REASON,
            engine: r.engine,
            engineNote: r.modelLabel,
            detail,
            context: regenFailureContext(r),
            note: "制限待ちにしていた使用制限が、クレジットを増やすか上限・課金設定を見直さない限り復帰しない種類のため、再試行せずエラーとして止めました。",
          }),
        );
        await notifyRegenerationFailed(db, r, QUOTA_EXHAUSTED_REASON, detail);
        released += 1;
      }
      continue;
    }
    const heldAt = (r.finishedAt ?? r.createdAt).getTime();
    if (now < rateLimitResumeAt(r.error, heldAt)) continue;
    const res = await db
      .update(schema.regenerations)
      .set({ status: "pending", startedAt: null, finishedAt: null })
      .where(and(eq(schema.regenerations.id, r.id), eq(schema.regenerations.status, "rate_wait")))
      .returning({ id: schema.regenerations.id });
    released += res.length;
  }
  return released;
}

/**
 * 再生成の出力を解析する（completeRequest と同じ規則。通常生成の保存経路には
 * 乗せず、解析結果だけを返す）。グループの分割条件（モブ／ナレーション
 * 許可・自参加の選択肢切り分け）は、文脈スナップショットに残した生成時点の
 * 条件を正とし、無い場合（ログ復元）は現在のグループ設定と元のリクエストの
 * 発生源から求める。
 */
export async function parseRegenOutput(
  db: Db,
  regen: RegenRow,
  output: string,
): Promise<{ lines: RegenParsedLine[]; choices: string[] } | null> {
  if (regen.targetKind === "chat") {
    // 通常生成（completeRequest）と解析規則を揃える: 段落分割・大声
    // マーカー除去に加え、「」包みの出力側正規化も同じ
    // 手順で適用する。包み判定の順序も通常生成に揃え、段落分割の前に
    // 返答全体を対象に包み判定・除去を行ってから段落ごとに判定する
    // （複数段落にまたがる返答全体の包みを外すため）。
    const wholeUnwrapped = stripDialogueQuoteWrap(output);
    const bubbles = wholeUnwrapped
      .split(/\r?\n(?:[ \t　]*\r?\n)+/)
      .map((p) => {
        const loudSplit = stripLoudMarker(p.trim());
        const unwrapped = stripDialogueQuoteWrap(loudSplit.body);
        if (unwrapped === loudSplit.body) return loudSplit;
        const inner = stripLoudMarker(unwrapped);
        return { body: inner.body, loud: loudSplit.loud || inner.loud };
      })
      .filter((p) => p.body !== "");
    if (!bubbles.length) return null;
    const c = await findCharacter(db, regen.targetId);
    return {
      lines: bubbles.map((b) => ({
        kind: "character",
        character_id: regen.targetId,
        speaker_name: c?.displayName ?? "",
        body: b.body,
        is_loud: b.loud,
      })),
      choices: [],
    };
  }
  const grows = await db.select().from(schema.groups).where(eq(schema.groups.id, regen.targetId));
  const g = grows[0];
  if (!g) return null;
  const memberRows = await groupMemberRows(db, g.id);
  const present = memberRows.filter((m) => m.character);
  let extraSpeakers = g.allowMobs === 1;
  let allowNarration = g.allowNarration === 1;
  let selfJoinSave = false;
  let selfName = g.selfName.trim() || "あなた";
  // ゲスト機能は削除済みのため、分割条件はモブ許可だけを見る
  // （旧スナップショットの allow_guests は無視する）。
  const snapRows = regen.contextSnapshotId
    ? await db.select().from(schema.contextSnapshots).where(eq(schema.contextSnapshots.id, regen.contextSnapshotId))
    : [];
  const snap = snapRows[0] ? parseSnapshotData(snapRows[0].snapshotJson) : null;
  if (snap?.group) {
    extraSpeakers = snap.group.allow_mobs;
    allowNarration = snap.group.allow_narration;
    selfJoinSave = snap.group.self_join_save;
    selfName = snap.group.self_name || selfName;
  } else {
    const reqRows = await db.select().from(schema.replyRequests).where(eq(schema.replyRequests.id, regen.requestId));
    const req = reqRows[0];
    selfJoinSave = !!req && req.origin === "manual" && g.selfJoin === 1 && g.roleplayCharacterId == null;
  }
  const { lines, choices } = splitGroupOutput(
    output,
    present.map((m) => ({ characterId: m.characterId, displayName: m.character!.displayName })),
    extraSpeakers || allowNarration || selfJoinSave
      ? { extraSpeakers, allowNarration, selfJoin: selfJoinSave, selfName }
      : undefined,
  );
  if (!lines.length) return null;
  return {
    lines: lines.map((l) => ({
      kind: l.kind,
      character_id: l.characterId,
      guest_character_id: null,
      speaker_name: l.speakerName,
      body: l.body,
      is_loud: l.loud,
    })),
    choices: choices.slice(0, 2),
  };
}
