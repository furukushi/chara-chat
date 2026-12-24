import type { NovelSceneRow } from "./novel";

type Scene = Pick<NovelSceneRow, "sceneNo" | "body" | "designJson" | "continuityJson">;
type Problem = { scene_no: number; issue: string };

function record(raw: string) {
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object") return value as Record<string, unknown>;
  } catch { /* 設計の無い旧作品も推敲できるようにする */ }
  return {};
}

export function volume(s: Scene) {
  const target = record(s.designJson).target_chars;
  if (typeof target !== "number" || !Number.isFinite(target) || target <= 0) return null;
  const count = Array.from(s.body).length;
  const ratio = count / target;
  return { ratio, label: `シーン${s.sceneNo} 予定${target}字、本文${count}字（${Math.round(ratio * 100)}%）` };
}

export function continuityCandidates(s: Scene): Problem[] {
  const issues = record(s.continuityJson).issues;
  if (!Array.isArray(issues)) return [];
  return issues.flatMap(i => {
    if (!i || typeof i.quote !== "string" || !i.quote || typeof i.prior_quote !== "string" || !i.prior_quote || !s.body.includes(i.quote)) return [];
    const from = i.prior_scene === 0 ? "場面の前提" : `シーン${i.prior_scene}`;
    return [{ scene_no: s.sceneNo, issue:
      `矛盾候補（要照合） ${from}「${i.prior_quote}」と本文「${i.quote}」。${typeof i.reason === "string" ? i.reason : ""}` }];
  });
}

// 修正で後続シーンの検査記録が無効になる前に、根拠をキューと一緒に保存する。
export function qualityChecks(scenes: Scene[], recheck = false, opts?: { includeContinuity?: boolean }): Problem[] {
  const includeContinuity = opts?.includeContinuity ?? true;
  return scenes.flatMap(s => {
    const checks = includeContinuity ? continuityCandidates(s) : [];
    const size = volume(s);
    if (!recheck && size && (size.ratio < 0.6 || size.ratio > 1.6)) {
      const focus = size.ratio < 1
        ? "要約で済ませた重要な判断や相手の反応を具体的な場面に展開する"
        : "重複した説明や同じ感情の言い直しを整理する";
      checks.push({ scene_no: s.sceneNo, issue: `${size.label}。${focus}。意図的な緩急を尊重し、字数だけで改稿しない。` });
    }
    return checks;
  });
}

// 設計文から長く一致する部分を抽出し、台詞や固有名詞の一致は推敲担当が判断する。
export function designEchoes(s: Scene): string[] {
  const design = record(s.designJson);
  const body = s.body.replace(/[\s、。]/g, "");
  const matches = [];
  for (const key of ["source_facts", "relationship_shift", "character_drive", "narrator_belief", "pace", "turning_point"]) {
    const value = design[key];
    if (typeof value !== "string") continue;
    const chars = Array.from(value.replace(/[\s、。]/g, ""));
    for (let i = 0; i + 18 <= chars.length; i++) {
      const sample = chars.slice(i, i + 18).join("");
      if (body.includes(sample)) {
        matches.push(`シーン${s.sceneNo} 設計文との一致候補「${sample}…」`);
        break;
      }
    }
  }
  return matches;
}

export function followupChecks(
  scenes: (Scene & Pick<NovelSceneRow, "chapterId">)[],
  state: { changed_from: number; rechecked: boolean; target_chapter_no: number },
  chapters: { id: number; chapterNo: number }[],
) {
  if (!state.changed_from || state.rechecked) return [];
  const chapter = chapters.find(c => c.chapterNo === state.target_chapter_no);
  if (state.target_chapter_no && !chapter) return [];
  return qualityChecks(scenes.filter(s =>
    s.sceneNo >= state.changed_from && (!state.target_chapter_no || s.chapterId === chapter?.id)
  ), true);
}
