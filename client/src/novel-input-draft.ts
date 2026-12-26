// 小説の新規作成画面の入力途中の控え。
// 入力中にアプリを離れて再読み込みされても続きから入力できるよう、
// キャラ作成の控えと同じ方式でサーバ側（meta、全体で1件）へ保存する。
// 保存は新規作成画面側が入力の変化を受けて少し遅らせて行い、作成が
// 完了したら控えを消す。内容が何も無ければ控え自体を消すため、
// 空のフォームを開いただけでは次回も初期値から始まる。
//
// 長さ（tier / targetChars）は控えにも含めるが、それだけでは控えを
// 残さない。前回作成時の長さ引き継ぎで自動的に入る値のため、
// 長さだけの控えを残すと開くたびに「復帰しました」が出てしまう。
// 他の入力と一緒に入力されていた長さは、その入力と一緒に復帰する。

export type NovelInputDraft = {
  step: 1 | 2;
  characterIds: number[];
  tier: "scene" | "short" | "medium" | "long";
  targetChars: string;
  theme: string;
  seed: string;
  styleSample: string;
  style: "objective" | "emotional" | "subjective" | "minimal";
  viewpointId: number | null;
  interval: {
    kind: "immediate" | "minutes" | "weekly";
    minutes: number | null;
    weekdays: number[];
    time: string;
  };
  skipReview: boolean;
  skipPolish: boolean;
  engine: string;
  model: string;
};

export function emptyNovelInputDraft(): NovelInputDraft {
  return {
    step: 1,
    characterIds: [],
    tier: "short",
    targetChars: "",
    theme: "",
    seed: "",
    styleSample: "",
    style: "objective",
    viewpointId: null,
    interval: { kind: "immediate", minutes: 60, weekdays: [], time: "" },
    skipReview: false,
    skipPolish: false,
    engine: "",
    model: "",
  };
}

/** 控えに残す内容があるか（長さと表示ステップだけでは残さない）。 */
export function novelInputDraftHasContent(draft: NovelInputDraft): boolean {
  return (
    draft.characterIds.length > 0 ||
    draft.theme !== "" ||
    draft.seed.trim() !== "" ||
    draft.styleSample.trim() !== "" ||
    draft.style !== "objective" ||
    draft.viewpointId !== null ||
    draft.interval.kind !== "immediate" ||
    draft.skipReview ||
    draft.skipPolish ||
    draft.engine !== ""
  );
}

/** 保存用の文字列。内容が無ければ空文字（控えを消す合図）。 */
export function serializeNovelInputDraft(draft: NovelInputDraft): string {
  if (!novelInputDraftHasContent(draft)) return "";
  return JSON.stringify({ v: 1, ...draft });
}

//
// ------------------------------------------------------------ 読み戻し
// 保存した文字列を検証しながら組み立て直す。壊れている・形が違う
// 部分は初期値として扱い、読める部分だけ復帰する。

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function parseNovelInputDraft(json: string): NovelInputDraft {
  const empty = emptyNovelInputDraft();
  if (!json) return empty;
  try {
    const r = asRecord(JSON.parse(json) as unknown);
    const interval = asRecord(r.interval);
    const draft: NovelInputDraft = {
      step: r.step === 2 ? 2 : 1,
      characterIds: Array.isArray(r.characterIds)
        ? [...new Set(r.characterIds.filter((v): v is number => typeof v === "number" && Number.isInteger(v) && v > 0))].slice(0, 16)
        : [],
      tier:
        r.tier === "scene" || r.tier === "medium" || r.tier === "long" ? r.tier : "short",
      targetChars: asString(r.targetChars),
      theme: asString(r.theme),
      seed: asString(r.seed),
      styleSample: asString(r.styleSample),
      style:
        r.style === "emotional" || r.style === "subjective" || r.style === "minimal"
          ? r.style
          : "objective",
      viewpointId:
        typeof r.viewpointId === "number" && Number.isInteger(r.viewpointId) && r.viewpointId > 0
          ? r.viewpointId
          : null,
      interval: {
        kind:
          interval.kind === "minutes" || interval.kind === "weekly" ? interval.kind : "immediate",
        minutes:
          typeof interval.minutes === "number" && Number.isInteger(interval.minutes) && interval.minutes > 0
            ? interval.minutes
            : 60,
        weekdays: Array.isArray(interval.weekdays)
          ? interval.weekdays.filter(
              (v): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 6,
            )
          : [],
        time: asString(interval.time),
      },
      skipReview: r.skipReview === true,
      skipPolish: r.skipPolish === true,
      engine: asString(r.engine),
      model: asString(r.model),
    };
    if (draft.viewpointId == null && draft.style === "subjective") draft.style = "objective";
    // 内容が無い控え（長さだけ等）は空として扱い、初期値から始める。
    return novelInputDraftHasContent(draft) ? draft : empty;
  } catch {
    return empty;
  }
}

export function styleAfterViewpointChange(style: NovelInputDraft["style"], before: number | null, after: number | null) {
  if (after == null && style === "subjective") return "objective";
  if (before == null && after != null && style === "objective") return "subjective";
  return style;
}
