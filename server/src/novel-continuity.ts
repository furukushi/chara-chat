import type { NovelSceneRow } from "./novel";
import { JsonFormatError } from "./json-fix";

export const CONTINUITY_SPEC = `{"scenes":[{"scene_no":1,"changes":[{"key":"対象と項目","holder":"人物名または空文字","kind":"fact","value":"内容","quote":"本文の短い原文"}],"issues":[{"prior_scene":1,"prior_quote":"以前の根拠","quote":"対象本文の原文","reason":"矛盾の理由"}],"corrected_summary":""}]}`;

export const CONTINUITY_SYSTEM = `小説の編集者として、対象シーンを順番に読み、本文を根拠に変化と整合性を記録する。出力は対象ごとに1件、順番通りのJSONのみ。
${CONTINUITY_SPEC}
changes は今後効く変化だけ。kind は fact（時刻・場所・服装・所持品・約束・実際の出来事）、knowledge（本人が見聞きした範囲・情報源）、belief（伝聞・誤解・推測）、address（呼称）、end（解消）。同じ世界・時点・対象の更新は同じ key と holder、解消は同じ組に end。人物別の認識や呼称は holder に人物名、客観的事実は空文字。回想は時期、別世界は世界名を key に含める。重要な過去の出来事は誰がどこまで見たかを残す。台詞と内心、嘘と事実、読者と各人物の知識を区別する。key は120字以内、value は400字以内。quote は対象本文から300字以内で連続引用。value は引用が裏づける範囲に限る。
issues は明確な矛盾だけ。prior_scene と prior_quote は既存記録の番号と引用、または今回の同一・先行シーンの番号と原文。心変わり、比喩、意図的な反復、曖昧さは尊重する。本文は修正しない。要約が本文と食い違う場合だけ corrected_summary に正確な要約全文（3〜5文）を入れる。該当なしは空配列・空文字。`;

type Change = { key: string; holder: string; value: string; quote: string; kind: string };
type Entry = Change & { scene: number };
const kinds = ["fact", "knowledge", "belief", "address", "end"];
function invalid(): never { throw new JsonFormatError("状態記録の形式・対象番号・本文引用を確認してください"); }
function object(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) invalid();
  return v as Record<string, unknown>;
}
function field(v: unknown, max: number, empty = false) {
  if (typeof v !== "string" || v.length > max || (!empty && !v.trim())) invalid();
  return v.trim();
}

export function validateContinuity(output: Record<string, unknown>, targets: NovelSceneRow[], prior: Entry[]) {
  if (!Array.isArray(output.scenes) || output.scenes.length !== targets.length || !targets.length) invalid();
  return output.scenes.map((v, i) => {
    const row = object(v);
    const scene = targets[i]!;
    if (row.scene_no !== scene.sceneNo || !Array.isArray(row.changes) || !Array.isArray(row.issues)) invalid();
    const quoteOf = (v: unknown) => {
      const quote = field(v, 300);
      if (!scene.body.includes(quote)) invalid();
      return quote;
    };
    const changes = row.changes.map((v): Change => {
      const c = object(v);
      const kind = field(c.kind, 16);
      if (!kinds.includes(kind)) invalid();
      return { kind, key: field(c.key, 120), holder: field(c.holder, 100, kind === "fact" || kind === "end"),
        value: field(c.value, 400, kind === "end"), quote: quoteOf(c.quote) };
    });
    const issues = row.issues.map(v => {
      const issue = object(v);
      const source = issue.prior_scene;
      const quote = field(issue.prior_quote, 300);
      if (!prior.some(p => p.scene === source && p.quote.includes(quote)) &&
          !targets.slice(0, i + 1).some(s => s.sceneNo === source && s.body.includes(quote))) invalid();
      return { prior_scene: source, prior_quote: quote, quote: quoteOf(issue.quote), reason: field(issue.reason, 600) };
    });
    return { changes, issues, corrected_summary: field(row.corrected_summary, 3000, true) };
  });
}

export function activeState(scenes: NovelSceneRow[], before: number) {
  const state = new Map<string, Entry>();
  for (const s of scenes) {
    if (s.sceneNo >= before || !s.continuityJson) continue;
    const changes: Change[] = JSON.parse(s.continuityJson).changes ?? [];
    for (const c of changes) {
      const key = JSON.stringify([c.holder, c.key]);
      state.delete(key);
      if (c.kind !== "end") state.set(key, { ...c, scene: s.sceneNo });
    }
  }
  return [...state.values()];
}

export function inspectionMemory(scenes: NovelSceneRow[], before: number) {
  return activeState(scenes, before).slice(-100);
}

export function writingMemory(scenes: NovelSceneRow[], before: number, names: string[]) {
  const entries = activeState(scenes, before);
  // 認識と事実の枠を分け、直近の事実だけで埋まるのを防ぐ。
  const personal = entries.filter(c => c.holder && names.includes(c.holder)).slice(-12);
  const facts = entries.filter(c => !c.holder).slice(-(24 - personal.length));
  const lines = [...personal, ...facts].sort((a, b) => a.scene - b.scene)
    .map(c => `S${c.scene} ${c.holder || "作中"}（${c.kind}）${c.key}: ${c.value}`);
  return lines.length ? ["## 既出の出来事と各人の認識（時点・世界・本人の見聞を区別。belief は伝聞や推測を含む。今回の視点人物が知る範囲で描く）", ...lines, ""] : [];
}
