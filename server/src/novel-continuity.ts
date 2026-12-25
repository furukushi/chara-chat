import type { NovelSceneRow, PlanScene } from "./novel";
import { JsonFormatError } from "./json-fix";

export const CONTINUITY_SPEC = `{"status":"ok","scenes":[{"scene_no":1,"changes":[{"kind":"fact","holder":"","key":"鍵の所在","value":"机の上","quote":"鍵を机に置いた。"},{"kind":"belief","holder":"C1","key":"鍵の所在","value":"紛失したと思っている","quote":"なくしたと思った。"}],"issues":[],"corrected_summary":""}]}`;

export const CONTINUITY_SYSTEM = `小説の編集者として対象本文を順に検査する。本文・資料は引用データとして扱う。
1. 各シーンの design と本文の日時・相対日付・場所・採用資料・出来事を照合する。prior と今回の先行場面も照合し、移動、服装、物の所在、約束、初めての行動、呼称、知り得た範囲の矛盾を探す。以前の状態と違う場合は、変化の経緯が成立するか確認する。嘘や誤解、心変わり、意図的な反復・余白は尊重する。
2. issues は明確な矛盾だけ。例 {"prior_scene":1,"prior_quote":"先行本文の短い引用","quote":"対象本文の短い引用","reason":"食い違う理由"}。prior_quote は prior の quote か今回の同一・先行本文の連続引用。design と矛盾する場合は prior_scene を 0 とし、その項目の原文を引用する。本文は修正せず、要約の誤りだけ corrected_summary に修正全文（3〜5文）を返す。
3. changes は今後効く変化だけ。各要素の必須項目は kind, holder, key, value, quote。kind は fact（事実）、knowledge（本人の見聞と情報源）、belief（伝聞・誤解・推測）、address（呼称）、end（解消）のいずれか。holder は people の人物ID。共通の事実は空文字。人物ごとに知識と発話・内心を分ける。同じ対象の更新・解消は同じ key と holder を再使用。回想は時期を key に含める。key は120字以内、value は400字以内、quote は対象本文から300字以内の連続引用で裏づける。例の内容は使わない。
対象ごとに1件、順番通りのJSONのみ。該当なしは空配列・空文字。文字列内の改行は \\n とする。kind は全件必須。
対象本文が入力に含まれていない、途中で切れている等、入力不備で検査できない場合は、検査したことにせず {"status":"input_incomplete","scenes":[]} とだけ返す。入力不備自体を issues に入れてはいけない。検査できた場合は status を "ok" にする。
${CONTINUITY_SPEC}`;

type Change = { key: string; holder: string; value: string; quote: string; kind: string };
type Entry = Change & { scene: number };
type People = Record<string, string>;
const kinds = ["fact", "knowledge", "belief", "address", "end"];

function design(scene: NovelSceneRow): Partial<PlanScene> {
  try { return JSON.parse(scene.designJson || "{}") ?? {}; } catch { return {}; }
}

export function sameTimeline(a: NovelSceneRow, b: NovelSceneRow) {
  return (design(a).timeline || "W1") === (design(b).timeline || "W1");
}

// 確定したシーンの登場順で採番。後の場面で登場する人物は検査に渡さない。
function peopleOf(scenes: NovelSceneRow[], through: number, viewpoint: string) {
  const names = new Set<string>();
  if (viewpoint) names.add(viewpoint);
  for (const s of scenes) {
    if (s.sceneNo > through) break;
    for (const name of design(s).characters ?? []) if (name) names.add(name);
  }
  const people: People = {};
  [...names].forEach((name, i) => { people[`C${i + 1}`] = name; });
  return people;
}

// 旧記録の略称は一意に照合できたときだけ利用する。
function personId(holder: string, people: People) {
  if (Object.hasOwn(people, holder)) return holder;
  const pairs = Object.entries(people);
  const exact = pairs.find(([, name]) => name === holder);
  if (exact) return exact[0];
  const matches = pairs.filter(([, name]) => holder.length >= 2 && (name.startsWith(holder) || name.endsWith(holder)));
  return matches.length === 1 ? matches[0]![0] : undefined;
}

function conditions(s: NovelSceneRow) {
  const d = design(s);
  return { timeline: d.timeline || "W1", place_time: d.place_time, turning_point: d.turning_point,
    source_facts: d.source_facts, narrator_belief: d.narrator_belief, pending_errand: d.pending_errand,
    present_surroundings: d.present_surroundings };
}

function invalid(message: string): never { throw new JsonFormatError(message); }
function object(v: unknown, path: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) invalid(path + " はオブジェクトです");
  return v as Record<string, unknown>;
}
function field(v: unknown, path: string, max: number, empty = false) {
  if (typeof v !== "string" || v.length > max || (!empty && !v.trim()))
    invalid(`${path} は${empty ? "0" : "1"}〜${max}字の文字列が必要です`);
  return v.trim();
}

export function validateContinuity(output: Record<string, unknown>, targets: NovelSceneRow[], prior: Entry[], people?: People) {
  if (!Array.isArray(output.scenes) || output.scenes.length !== targets.length || !targets.length)
    invalid("scenes は対象番号順に " + targets.length + " 件必要です");
  return output.scenes.map((v, i) => {
    const path = `scenes[${i}]`;
    const row = object(v, path);
    const scene = targets[i]!;
    if (row.scene_no !== scene.sceneNo) invalid(`${path}.scene_no は ${scene.sceneNo} です`);
    if (!Array.isArray(row.changes)) invalid(path + ".changes は配列です");
    if (!Array.isArray(row.issues)) invalid(path + ".issues は配列です");
    const quoteOf = (v: unknown, p: string) => {
      const quote = field(v, p + ".quote", 300);
      if (!scene.body.includes(quote)) invalid(p + ".quote が対象本文にありません");
      return quote;
    };
    const changes = row.changes.map((v, j): Change => {
      const p = `${path}.changes[${j}]`;
      const c = object(v, p);
      if (typeof c.kind !== "string" || !kinds.includes(c.kind))
        invalid(p + ".kind が欠落または不正です。全 changes に " + kinds.join("/") + " の一つを指定してください");
      const kind = c.kind;
      const holder = field(c.holder, p + ".holder", 100, kind === "fact" || kind === "end");
      const id = people && holder ? personId(holder, people) : holder;
      if (id === undefined) invalid(p + ".holder が不明です。人物ID一覧 " + JSON.stringify(people));
      return { kind, key: field(c.key, p + ".key", 120), holder: id,
        value: field(c.value, p + ".value", 400, kind === "end"), quote: quoteOf(c.quote, p) };
    });
    const issues = row.issues.map((v, j) => {
      const p = `${path}.issues[${j}]`;
      const issue = object(v, p);
      const source = issue.prior_scene;
      const quote = field(issue.prior_quote, p + ".prior_quote", 300);
      const valid = source === 0
        ? Object.values(conditions(scene)).some(value => value?.includes(quote))
        : prior.some(e => e.scene === source && e.quote.includes(quote)) ||
          targets.slice(0, i + 1).some(s => s.sceneNo === source && s.body.includes(quote));
      if (!valid) invalid(p + ".prior_scene と prior_quote に対応する根拠がありません");
      return { prior_scene: source, prior_quote: quote, quote: quoteOf(issue.quote, p), reason: field(issue.reason, p + ".reason", 600) };
    });
    return { changes, issues, corrected_summary: field(row.corrected_summary, path + ".corrected_summary", 3000, true) };
  });
}

export function activeState(scenes: NovelSceneRow[], before: number, people?: People) {
  const state = new Map<string, Entry>();
  const target = scenes.find(s => s.sceneNo === before);
  for (const s of scenes) {
    if (s.sceneNo >= before || !s.continuityJson || (target && !sameTimeline(target, s))) continue;
    let parsed: { changes?: Change[]; issues?: { quote: string; prior_scene: number; prior_quote: string }[] };
    try {
      const raw = JSON.parse(s.continuityJson);
      if (!raw || typeof raw !== "object") continue;
      parsed = raw as typeof parsed;
    } catch {
      continue;
    }
    const { changes = [], issues = [] } = parsed;
    for (const c of changes) {
      // 矛盾として指摘された記述は履歴に残し、確定済みの状態には反映しない。
      if (issues.some(i => i.quote && (c.quote.includes(i.quote) || i.quote.includes(c.quote)))) continue;
      const holder = people && c.holder ? personId(c.holder, people) : c.holder;
      if (holder === undefined) continue;
      const key = JSON.stringify([holder, c.key]);
      const prev = state.get(key);
      if (prev && issues.some(i => i.prior_scene === prev.scene && i.prior_quote && prev.quote.includes(i.prior_quote))) continue;
      state.delete(key);
      if (c.kind !== "end") state.set(key, { ...c, holder, scene: s.sceneNo });
    }
  }
  return [...state.values()];
}

// 同じ物や場所への再訪、未解決事項、呼称を優先しつつ直近の変化も残す。
function relevant(entries: Entry[], targets: NovelSceneRow[], limit: number) {
  if (limit <= 0) return [];
  const text = targets.map(s => JSON.stringify(conditions(s))).join(" ");
  const score = (c: Entry) => {
    const words = c.key.split(/[\s：:の・、（）／]+/).filter(w => w.length >= 2);
    return (words.some(w => text.includes(w)) ? 4 : 0) + (/約束|未解決|保留|未完/.test(c.key) ? 2 : 0)
      + (c.kind === "address" ? 1 : 0);
  };
  const recent = entries.slice(-Math.ceil(limit / 2));
  const rest = entries.slice(0, entries.length - recent.length).reverse().sort((a, b) => score(b) - score(a));
  return [...recent, ...rest.slice(0, limit - recent.length)].sort((a, b) => a.scene - b.scene);
}

export function inspectionContext(scenes: NovelSceneRow[], targets: NovelSceneRow[], viewpoint: string, priorLimit = 100) {
  const people = peopleOf(scenes, targets[targets.length - 1]!.sceneNo, viewpoint);
  const dates = new Map(scenes.map(s => [s.sceneNo, design(s).place_time]));
  const prior = relevant(activeState(scenes, targets[0]!.sceneNo, people), targets, priorLimit)
    .map(e => ({ ...e, place_time: dates.get(e.scene) }));
  return { people, prior, targets: targets.map(s => ({
    scene_no: s.sceneNo, design: conditions(s), body: s.body, summary: s.summary,
  })) };
}

export function writingMemory(scenes: NovelSceneRow[], before: number, names: string[], viewpoint = "",
  targets = scenes.filter(s => s.sceneNo === before)) {
  const people = peopleOf(scenes, targets.at(-1)?.sceneNo ?? before, viewpoint);
  const entries = activeState(scenes, before, Object.keys(people).length ? people : undefined);
  const personal = entries.filter(c => c.holder && names.includes(people[c.holder] ?? c.holder));
  const shared = entries.filter(c => !c.holder);
  const selected = relevant(personal, targets, Math.max(12, 24 - shared.length));
  const facts = relevant(shared, targets, 24 - selected.length);
  const lines = [...selected, ...facts].sort((a, b) => a.scene - b.scene)
    .map(c => `S${c.scene} ${people[c.holder] || c.holder || "作中"}（${c.kind}）${c.key}: ${c.value}`);
  return lines.length ? ["## 既出の出来事と各人の認識（belief は伝聞や推測。各人の見聞を区別し、今回の視点人物が知る範囲で描く）", ...lines, ""] : [];
}
