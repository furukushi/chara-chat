import { z } from "@hatch/space-sdk";
import { objRec } from "./core";


// ------------------------------------------------------- キャラ設定フォーム（編集・新規作成で共用）
//
// 「設定を編集する」と「一から作成する」は同じ項目フォーマットのフォームを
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
  user_relationship: z.string().max(2000),
  call_user_as: z.string().max(200),
  speech_style: z.string().max(5000),
  speech_first_person: z.string().max(100),
  speech_second_person: z.string().max(100),
  speech_catchphrase: z.string().max(1000),
  speech_memo: z.string().max(2000),
  avatar_memory: z.string().max(5000),
  elements: z.array(z.object({ key: z.string().max(100), value: z.string().max(1000) })).max(50),
  traits: z
    .array(
      z.object({
        id: z.string().max(100),
        label: z.string().max(200),
        examples: z.array(z.string().max(1000)).max(10),
        enabled: z.boolean(),
      }),
    )
    .max(50),
};

export const characterSettingsFormSchema = z.object(characterSettingsFormFields);
type CharacterSettingsFormArgs = z.infer<typeof characterSettingsFormSchema>;

/**
 * フォーム入力をプロファイルJSONへ反映する（編集・新規作成で共用）。
 * 土台の profile に対してフォームの項目だけを書き換える。フォームに無い
 * 項目（テーマカラー、portrayal_focus_status、特性の frequency / scenes 等）
 * は土台の既存値を保持する。新規作成では土台が空の avatar-profile のため、
 * それらの項目は既定の扱い（profileToParts 側の既定値）になる。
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
  profile["call_user_as"] = orNull(args.call_user_as);

  const bg = objRec(profile["background"]);
  bg["text"] = args.background_text;
  bg["links"] = args.background_links.map((l) => l.trim()).filter(Boolean);
  bg["link_summary"] = orNull(args.link_summary);
  // 新形式の項目（v3.0）。portrayal_focus_status などフォーム外の項目は
  // bg の既存値をそのまま保持する（この代入では触れない）。
  bg["portrayal_focus"] = orNull(args.portrayal_focus);
  bg["video_urls"] = args.video_urls.map((l) => l.trim()).filter(Boolean);
  bg["video_notes"] = orNull(args.video_notes);
  bg["user_relationship"] = orNull(args.user_relationship);
  profile["background"] = bg;

  const speech = objRec(profile["speech"]);
  speech["style"] = orNull(args.speech_style);
  const st = objRec(speech["structured"]);
  st["first_person"] = orNull(args.speech_first_person);
  st["second_person"] = orNull(args.speech_second_person);
  st["catchphrase"] = orNull(args.speech_catchphrase);
  st["memo"] = orNull(args.speech_memo);
  speech["structured"] = st;
  profile["speech"] = speech;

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
  flavor["traits"] = args.traits
    .filter((t) => t.label.trim())
    .map((t, i) => {
      const prev = existingTraits.get(t.id) ?? {};
      return {
        ...prev,
        id: t.id || `manual-${Date.now()}-${i}`,
        label: t.label.trim(),
        examples: t.examples.map((e) => e.trim()).filter(Boolean),
        scenes: Array.isArray(prev["scenes"]) ? prev["scenes"] : [],
        enabled: t.enabled,
        frequency: typeof prev["frequency"] === "number" ? prev["frequency"] : null,
        auto_examples: prev["auto_examples"] === true,
        source: typeof prev["source"] === "string" && prev["source"] ? prev["source"] : "manual",
      };
    });
  profile["flavor"] = flavor;
  return profile;
}
