import { flavorLevelOf, traitFrequencyOf } from "./trait-frequency";
import { z } from "@hatch/space-sdk";
import { objRec, strVal } from "./core";
import { parseCharacterRelations } from "./character-relations";


// ------------------------------------------------------- キャラ設定フォーム（編集・新規作成で共用）
//
// 「設定を編集する」と「手動で作成する」は同じ項目フォーマットのフォームを
// 使うため、入力項目のスキーマと、フォーム入力から avatar-profile JSON を
// 組み立てる処理を共用する。新規作成は土台を空の avatar-profile として
// 同じ組み立てを通し、取り込みで追加したキャラと全く同じ形のキャラ行を
// 作る（保持JSONも avatar-profile 形式で保存されるため、編集・レビュー・
// JSON書き出しの対象にもそのままなる）。

export const characterSettingsFormFields = {
  name: z.string().trim().min(1).max(200),
  summary: z.string().max(5000),
  greeting: z.string().max(5000),
  background_text: z.string().max(20000),
  background_links: z.array(z.string().max(2000)).max(20),
  link_summary: z.string().max(5000),
  portrayal_focus: z.string().max(2000),
  video_urls: z.array(z.string().max(2000)).max(20),
  video_notes: z.string().max(5000),
  speech_style: z.string().max(5000),
  speech_first_person: z.string().max(100),
  speech_second_person: z.string().max(100),
  speech_memo: z.string().max(2000),
  // テーマカラー: #rrggbb か空文字（未設定）。設定があれば
  // アバターの枠色等に使う（表示側は従来から theme_color を参照している）。
  theme_color: z
    .string()
    .trim()
    .max(7)
    .regex(/^$|^#[0-9a-fA-F]{6}$/, "テーマカラーは #rrggbb 形式か空欄で入力してください"),
  avatar_memory: z.string().max(5000),
  elements: z.array(z.object({ key: z.string().max(100), value: z.string().max(1000) })).max(50),
  // 特徴の出やすさ（flavor.level、0〜5）。特徴の個別頻度が未設定
  // （frequency=null）の特性はこの量に従う。
  flavor_level: z.number().int().min(0).max(5),
  traits: z
    .array(
      z.object({
        id: z.string().max(100),
        label: z.string().max(200),
        examples: z.array(z.string().max(1000)).max(10),
        enabled: z.boolean(),
        // 個別頻度（0〜5）。null＝全体の量（flavor_level）に従う。
        frequency: z.number().int().min(0).max(5).nullable(),
        // 出る場面。画面ではプリセット（挨拶時／完了時／成功時／失敗時／
        // ふだん）のチップと自由入力で選ぶ。プリセット外の値（自由入力・
        // 取り込み済み）も壊さないよう文字列のまま受ける。
        scenes: z.array(z.string().trim().min(1).max(100)).max(10),
      }),
    )
    .max(50),
  // 他キャラとの関係: 相手名（必須）＋接し方（必須）＋不在時常時含有フラグ。
  // target_character_id は同アプリ内キャラ選択時の補助ヒントで、相手削除後も
  // target_name で照合を継続するため任意。
  character_relations: z
    .array(
      z.object({
        target_name: z.string().max(200),
        target_character_id: z.number().int().positive().nullable().optional(),
        attitude: z.string().max(2000),
        always_include: z.boolean(),
      }),
    )
    .max(50)
    .optional()
    .default([]),
};

export const characterSettingsFormSchema = z.object(characterSettingsFormFields);
type CharacterSettingsFormArgs = z.infer<typeof characterSettingsFormSchema>;

/**
 * フォーム入力をプロファイルJSONへ反映する（編集・新規作成で共用）。
 * 土台の profile に対してフォームの項目だけを書き換える。フォームに無い
 * 項目（portrayal_focus_status、speech.tuning 等）は土台の既存値を
 * 保持する。新規作成では土台が空の avatar-profile のため、それらの項目は
 * 既定の扱い（profileToParts 側の既定値）になる。
 */
export function applySettingsFormToProfile(
  profile: Record<string, unknown>,
  args: CharacterSettingsFormArgs,
): Record<string, unknown> {
  const orNull = (s: string): string | null => (s.trim() ? s : null);

  profile["name"] = args.name;
  profile["summary"] = args.summary;
  profile["greeting"] = args.greeting;
  profile["avatar_memory"] = args.avatar_memory;
  // 関係・呼び方（background.user_relationship / call_user_as）は
  // アバター管理の項目でこのアプリでは扱わないため、フォームに無く、
  // 土台の既存値をそのまま保持する（表示・生成にも出さない。
  // profile.ts 参照）。土台にキーが無い新規作成では、avatar-profile
  // の形として null で残す。
  if (!("call_user_as" in profile)) profile["call_user_as"] = null;

  const bg = objRec(profile["background"]);
  bg["text"] = args.background_text;
  bg["links"] = args.background_links.map((l) => l.trim()).filter(Boolean);
  bg["link_summary"] = orNull(args.link_summary);
  // 新形式の項目。portrayal_focus_status などフォーム外の項目は
  // bg の既存値をそのまま保持する（この代入では触れない）。
  bg["portrayal_focus"] = orNull(args.portrayal_focus);
  bg["video_urls"] = args.video_urls.map((l) => l.trim()).filter(Boolean);
  bg["video_notes"] = orNull(args.video_notes);
  if (!("user_relationship" in bg)) bg["user_relationship"] = null;
  profile["background"] = bg;

  const speech = objRec(profile["speech"]);
  speech["style"] = orNull(args.speech_style);
  const st = objRec(speech["structured"]);
  st["first_person"] = orNull(args.speech_first_person);
  st["second_person"] = orNull(args.speech_second_person);
  delete st["catchphrase"];
  st["memo"] = orNull(args.speech_memo);
  speech["structured"] = st;
  // 話し方チューニング（speech.tuning）はこのアプリでは使わないため
  // フォームに無く、土台の既存値をそのまま保持する（表示・生成にも
  // 出さない。profile.ts 参照）。
  profile["speech"] = speech;

  // テーマカラー: 空欄は未設定（キーごと消し、表示は通常の色に戻る）。
  // 色を変えた時は手動指定として記録し、アバター管理へ書き戻しても
  // 自動取得で上書きされないようにする。同じ色のままなら出自は触らない。
  const themeColor = args.theme_color.trim().toLowerCase();
  if (!themeColor) {
    delete profile["theme_color"];
    delete profile["theme_color_source"];
  } else {
    const prevThemeColor =
      typeof profile["theme_color"] === "string"
        ? (profile["theme_color"] as string).trim().toLowerCase()
        : "";
    profile["theme_color"] = themeColor;
    if (themeColor !== prevThemeColor) profile["theme_color_source"] = "manual";
  }

  const imageBase = objRec(profile["image_base"]);
  const elements: Record<string, string> = {};
  for (const e of args.elements) {
    const k = e.key.trim();
    if (k) elements[k] = e.value;
  }
  imageBase["elements"] = elements;
  profile["image_base"] = imageBase;

  const flavor = objRec(profile["flavor"]);
  const existingTraits = new Map<string, Record<string, unknown>>();
  for (const t of Array.isArray(flavor["traits"]) ? flavor["traits"] : []) {
    const to = objRec(t);
    if (typeof to["id"] === "string" && to["id"]) existingTraits.set(to["id"], to);
  }
  flavor["level"] = args.flavor_level;
  flavor["traits"] = args.traits
    .filter((t) => t.label.trim())
    .map((t, i) => {
      const prev = existingTraits.get(t.id) ?? {};
      const next: Record<string, unknown> = {
        ...prev,
        id: t.id || `manual-${Date.now()}-${i}`,
        label: t.label.trim(),
        examples: t.examples.map((e) => e.trim()).filter(Boolean),
        scenes: [...new Set(t.scenes.map((s) => s.trim()).filter(Boolean))],
        enabled: t.enabled,
        frequency: t.frequency,
        auto_examples: prev["auto_examples"] === true,
        source: typeof prev["source"] === "string" && prev["source"] ? prev["source"] : "manual",
      };
      // 実効頻度は frequency ?? level の派生値。量・頻度を変えた直後に
      // 取り込み時の古い値が残ると生成がそちらを優先してしまうため消し、
      // profileToParts 側で現在の値から求め直させる。
      delete next["effective_frequency"];
      delete next["frequency_is_custom"];
      return next;
    });
  profile["flavor"] = flavor;

  const cleanedRelations = (args.character_relations ?? [])
    .map((r) => ({
      target_name: r.target_name.trim(),
      target_character_id:
        typeof r.target_character_id === "number" &&
        Number.isInteger(r.target_character_id) &&
        r.target_character_id > 0
          ? r.target_character_id
          : null,
      attitude: r.attitude.trim(),
      always_include: r.always_include === true,
    }))
    .filter((r) => r.target_name !== "" && r.attitude !== "")
    .map((r) =>
      r.target_character_id != null
        ? r
        : {
            target_name: r.target_name,
            attitude: r.attitude,
            always_include: r.always_include,
          },
    );
  profile["character_relations"] = cleanedRelations;
  return profile;
}

/** 設定フォームの応答項目（getCharacterSettingsForm と自動作成の下書き詳細で共用）。 */
export const settingsFormResponseFields = {
  name: z.string(),
  summary: z.string(),
  greeting: z.string(),
  background_text: z.string(),
  background_links: z.array(z.string()),
  link_summary: z.string(),
  portrayal_focus: z.string(),
  video_urls: z.array(z.string()),
  video_notes: z.string(),
  speech_style: z.string(),
  speech_first_person: z.string(),
  speech_second_person: z.string(),
  speech_memo: z.string(),
  theme_color: z.string(),
  avatar_memory: z.string(),
  elements: z.array(z.object({ key: z.string(), value: z.string() })),
  flavor_level: z.number(),
  traits: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      examples: z.array(z.string()),
      enabled: z.boolean(),
      frequency: z.number().nullable(),
      scenes: z.array(z.string()),
    }),
  ),
  character_relations: z.array(
    z.object({
      target_name: z.string(),
      target_character_id: z.number().nullable(),
      attitude: z.string(),
      always_include: z.boolean(),
    }),
  ),
};

/**
 * avatar-profile JSON を設定フォームの初期値へ変換する
 * （getCharacterSettingsForm と自動作成の確認画面の手編集で共用）。
 * profile が null の場合は空の初期値（名前とテーマカラーだけ入る）。
 */
export function profileToSettingsForm(
  profile: Record<string, unknown> | null,
  fallback: { name: string; themeColor: string },
) {
  const base = {
    name: fallback.name,
    summary: "",
    greeting: "",
    background_text: "",
    background_links: [] as string[],
    link_summary: "",
    portrayal_focus: "",
    video_urls: [] as string[],
    video_notes: "",
    speech_style: "",
    speech_first_person: "",
    speech_second_person: "",
    speech_memo: "",
    theme_color: fallback.themeColor,
    avatar_memory: "",
    elements: [] as { key: string; value: string }[],
    flavor_level: 3,
    traits: [] as {
      id: string;
      label: string;
      examples: string[];
      enabled: boolean;
      frequency: number | null;
      scenes: string[];
    }[],
    character_relations: [] as {
      target_name: string;
      target_character_id: number | null;
      attitude: string;
      always_include: boolean;
    }[],
  };
  if (!profile) return base;
  const bg = objRec(profile["background"]);
  const speech = objRec(profile["speech"]);
  const st = objRec(speech["structured"]);
  const imageBase = objRec(profile["image_base"]);
  const elementsObj = objRec(imageBase["elements"]);
  const flavor = objRec(profile["flavor"]);
  const traitsRaw = Array.isArray(flavor["traits"]) ? flavor["traits"] : [];
  const flavorLevel = flavorLevelOf(flavor);
  const strArray = (v: unknown): string[] =>
    (Array.isArray(v) ? v : []).filter((l): l is string => typeof l === "string");
  return {
    ...base,
    name: strVal(profile["name"]) || fallback.name,
    summary: strVal(profile["summary"]),
    greeting: strVal(profile["greeting"]),
    background_text: strVal(bg["text"]),
    background_links: strArray(bg["links"]),
    link_summary: strVal(bg["link_summary"]),
    portrayal_focus: strVal(bg["portrayal_focus"]),
    video_urls: strArray(bg["video_urls"]),
    video_notes: strVal(bg["video_notes"]),
    speech_style: strVal(speech["style"]),
    speech_first_person: strVal(st["first_person"]),
    speech_second_person: strVal(st["second_person"]),
    speech_memo: strVal(st["memo"]),
    // JSONに色が無くてもカラムに残っている色はフォームに出し、
    // 保存でJSON側へも書き戻す。
    theme_color: strVal(profile["theme_color"]) || fallback.themeColor,
    avatar_memory: strVal(profile["avatar_memory"]),
    elements: Object.entries(elementsObj)
      .filter(([, v]) => typeof v === "string")
      .map(([key, value]) => ({ key, value: value as string })),
    flavor_level: flavorLevel,
    traits: traitsRaw.map((t, i) => {
      const to = objRec(t);
      return {
        id: strVal(to["id"]) || `trait-${i}`,
        label: strVal(to["label"]),
        examples: strArray(to["examples"]),
        enabled: to["enabled"] !== false,
        frequency: traitFrequencyOf(to, flavorLevel),
        scenes: strArray(to["scenes"]).filter((x) => x.trim() !== ""),
      };
    }),
    character_relations: parseCharacterRelations(profile),
  };
}
