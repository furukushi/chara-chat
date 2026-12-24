import type { AutoCreateDraftInput } from "./character-auto-form";
import type { ManualCreateInput, RelationDraft, TraitDraft } from "./settings-form";
import type { SelectedImage } from "./image-edit";

// キャラクターを追加ページの入力途中の控え。
// 入力中にアプリを離れて再読み込みされても続きから入力できるよう、
// 自動作成・手動作成・取り込みJSONの入力内容をまとめてサーバ側
// （meta、全体で1件）へ保存する。次に開いた時はまず作成方法の
// 選択画面を出し、復帰した入力は自動／手動（取り込みは展開）を
// 選んだ先の画面で出す。埋め込み表示では
// ブラウザ側ストレージが保持されない場合があるため、localStorage
// には頼らない（画面の控え・テーマカラーと同じ理由）。
// 保存は追加ページ側が入力の変化を受けて少し遅らせて行い、作成・
// 取り込みが完了した分は控えから消す。内容が何も無ければ控え自体を
// 消すため、空のフォームを開いただけでは次回もメニューから始まる。

export type CharacterInputDraftMode = "menu" | "auto" | "manual";

export type CharacterInputDraft = {
  mode: CharacterInputDraftMode;
  auto: AutoCreateDraftInput;
  manual: ManualCreateInput;
  importJson: string;
};

export const EMPTY_AUTO_INPUT: AutoCreateDraftInput = {
  name: "",
  description: "",
  image: null,
  imageUrl: "",
};

export const EMPTY_MANUAL_INPUT: ManualCreateInput = {
  image: null,
  imageUrl: "",
  name: "",
  summary: "",
  greeting: "",
  backgroundText: "",
  linksText: "",
  linkSummary: "",
  portrayalFocus: "",
  videoUrlsText: "",
  videoNotes: "",
  speechStyle: "",
  firstPerson: "",
  secondPerson: "",
  speechMemo: "",
  themeColor: "",
  avatarMemory: "",
  elements: [],
  flavorLevel: 3,
  traits: [],
  relations: [],
};

export function emptyCharacterInputDraft(): CharacterInputDraft {
  return {
    mode: "menu",
    auto: { ...EMPTY_AUTO_INPUT },
    manual: { ...EMPTY_MANUAL_INPUT, elements: [], traits: [], relations: [] },
    importJson: "",
  };
}

export function autoCreateDraftHasContent(auto: AutoCreateDraftInput): boolean {
  return (
    auto.name.trim() !== "" ||
    auto.description.trim() !== "" ||
    auto.image !== null ||
    auto.imageUrl.trim() !== ""
  );
}

export function manualCreateDraftHasContent(manual: ManualCreateInput): boolean {
  const texts = [
    manual.imageUrl,
    manual.name,
    manual.summary,
    manual.greeting,
    manual.backgroundText,
    manual.linksText,
    manual.linkSummary,
    manual.portrayalFocus,
    manual.videoUrlsText,
    manual.videoNotes,
    manual.speechStyle,
    manual.firstPerson,
    manual.secondPerson,
    manual.speechMemo,
    manual.themeColor,
    manual.avatarMemory,
  ];
  return (
    manual.image !== null ||
    texts.some((t) => t.trim() !== "") ||
    manual.elements.some((el) => el.key.trim() !== "" || el.value.trim() !== "") ||
    manual.flavorLevel !== 3 ||
    manual.traits.length > 0 ||
    manual.relations.some((r) => r.target_name.trim() !== "" || r.attitude.trim() !== "")
  );
}

/** 控えに残す内容があるか（開いていた画面だけでは残さない）。 */
export function characterInputDraftHasContent(draft: CharacterInputDraft): boolean {
  return (
    autoCreateDraftHasContent(draft.auto) ||
    manualCreateDraftHasContent(draft.manual) ||
    draft.importJson.trim() !== ""
  );
}

/** 保存用の文字列。内容が無ければ空文字（控えを消す合図）。 */
export function serializeCharacterInputDraft(draft: CharacterInputDraft): string {
  if (!characterInputDraftHasContent(draft)) return "";
  return JSON.stringify({
    v: 1,
    mode: draft.mode,
    auto: draft.auto,
    manual: draft.manual,
    importJson: draft.importJson,
  });
}

// ------------------------------------------------------------ 読み戻し
// 保存した文字列を検証しながら組み立て直す。壊れている・形が違う
// 部分は空として扱い、読める部分だけ復帰する。

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function asImage(v: unknown): SelectedImage | null {
  const r = asRecord(v);
  const base64 = asString(r.image_base64);
  const mime = asString(r.image_mime);
  return base64 && mime ? { image_base64: base64, image_mime: mime } : null;
}

function parseAuto(v: unknown): AutoCreateDraftInput {
  const r = asRecord(v);
  return {
    name: asString(r.name),
    description: asString(r.description),
    image: asImage(r.image),
    imageUrl: asString(r.imageUrl),
  };
}

function parseTrait(v: unknown): TraitDraft {
  const r = asRecord(v);
  const frequency =
    typeof r.frequency === "number" && Number.isInteger(r.frequency)
      ? Math.min(5, Math.max(0, r.frequency))
      : null;
  const customFrequency =
    typeof r.customFrequency === "number" && Number.isInteger(r.customFrequency)
      ? Math.min(5, Math.max(0, r.customFrequency))
      : (frequency ?? 3);
  const strings = (x: unknown): string[] =>
    Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : [];
  return {
    id: asString(r.id),
    label: asString(r.label),
    examplesText: asString(r.examplesText),
    enabled: r.enabled !== false,
    frequency,
    customFrequency,
    scenes: strings(r.scenes),
    customScenes: strings(r.customScenes),
    sceneInput: asString(r.sceneInput),
  };
}

function parseRelation(v: unknown): RelationDraft {
  const r = asRecord(v);
  const targetId =
    typeof r.target_character_id === "number" &&
    Number.isInteger(r.target_character_id) &&
    r.target_character_id > 0
      ? r.target_character_id
      : null;
  return {
    target_name: asString(r.target_name),
    target_character_id: targetId,
    attitude: asString(r.attitude),
    always_include: r.always_include === true,
  };
}

function parseManual(v: unknown): ManualCreateInput {
  const r = asRecord(v);
  const flavorLevel =
    typeof r.flavorLevel === "number" && Number.isInteger(r.flavorLevel)
      ? Math.min(5, Math.max(0, r.flavorLevel))
      : 3;
  return {
    image: asImage(r.image),
    imageUrl: asString(r.imageUrl),
    name: asString(r.name),
    summary: asString(r.summary),
    greeting: asString(r.greeting),
    backgroundText: asString(r.backgroundText),
    linksText: asString(r.linksText),
    linkSummary: asString(r.linkSummary),
    portrayalFocus: asString(r.portrayalFocus),
    videoUrlsText: asString(r.videoUrlsText),
    videoNotes: asString(r.videoNotes),
    speechStyle: asString(r.speechStyle),
    firstPerson: asString(r.firstPerson),
    secondPerson: asString(r.secondPerson),
    speechMemo: asString(r.speechMemo),
    themeColor: asString(r.themeColor),
    avatarMemory: asString(r.avatarMemory),
    elements: Array.isArray(r.elements)
      ? r.elements.map((el) => {
          const e = asRecord(el);
          return { key: asString(e.key), value: asString(e.value) };
        })
      : [],
    flavorLevel,
    traits: Array.isArray(r.traits) ? r.traits.map(parseTrait) : [],
    relations: Array.isArray(r.relations) ? r.relations.map(parseRelation) : [],
  };
}

export function parseCharacterInputDraft(json: string): CharacterInputDraft {
  if (!json) return emptyCharacterInputDraft();
  try {
    const r = asRecord(JSON.parse(json) as unknown);
    const draft: CharacterInputDraft = {
      mode: r.mode === "auto" || r.mode === "manual" ? r.mode : "menu",
      auto: parseAuto(r.auto),
      manual: parseManual(r.manual),
      importJson: asString(r.importJson),
    };
    // 内容が無い控え（画面だけ等）は空として扱い、メニューから始める。
    return characterInputDraftHasContent(draft) ? draft : emptyCharacterInputDraft();
  } catch {
    return emptyCharacterInputDraft();
  }
}
