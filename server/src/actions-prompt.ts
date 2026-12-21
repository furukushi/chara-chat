import { defineAction, z } from "@hatch/space-sdk";
import { getDb } from "./core";
import { PROMPT_CATALOG, buildPromptPreview } from "./prompt-catalog";

/**
 * プロンプト確認ページ（全体設定の「上級者向け」）用の読み取り専用
 * アクション。項目一覧と、条件選択に応じた実組み立てのプレビューを
 * 返す。材料はプレースホルダで、実データは含めない。
 */
export const promptActions = {
  getPromptCatalog: defineAction({
    description:
      "プロンプト確認ページの項目一覧（カテゴリ・タイトル・説明・条件グループ定義）を返します。AIにプロンプトを与えて生成を行う場所を網羅します。",
    request: z.object({}),
    response: z.object({
      entries: z.array(
        z.object({
          id: z.string(),
          category: z.string(),
          title: z.string(),
          description: z.string(),
          groups: z.array(
            z.object({
              id: z.string(),
              label: z.string(),
              kind: z.enum(["single", "flag"]),
              choices: z.array(z.object({ value: z.string(), label: z.string() })),
              default_value: z.string(),
            }),
          ),
        }),
      ),
    }),
    async handler() {
      return {
        entries: PROMPT_CATALOG.map((entry) => ({
          id: entry.id,
          category: entry.category,
          title: entry.title,
          description: entry.description,
          groups: entry.groups.map((group) => ({
            id: group.id,
            label: group.label,
            kind: group.kind,
            choices: group.choices,
            default_value: group.defaultValue,
          })),
        })),
      };
    },
  }),

  getPromptPreview: defineAction({
    description:
      "プロンプト確認ページの1項目について、条件選択（options）に応じたプロンプトを実生成と同じ組み立て関数で作って返します。回ごとに変わる材料は〈…〉のプレースホルダです。",
    request: z.object({
      entry_id: z.string().trim().min(1).max(64),
      options: z.record(z.string().max(64), z.string().max(64)),
    }),
    response: z.object({
      sections: z.array(z.object({ label: z.string(), text: z.string() })),
    }),
    async handler(ctx, args) {
      const entry = PROMPT_CATALOG.find((e) => e.id === args.entry_id);
      if (!entry) throw new Error("未知のプロンプト項目です。");
      // 条件はカタログ定義の範囲だけを受け付ける（未知のキー・値は既定へ）。
      const options: Record<string, string> = {};
      for (const group of entry.groups) {
        const raw = args.options[group.id];
        if (group.kind === "flag") {
          options[group.id] = raw === "on" || raw === "off" ? raw : group.defaultValue;
        } else {
          options[group.id] =
            raw != null && group.choices.some((c) => c.value === raw) ? raw : group.defaultValue;
        }
      }
      const sections = await buildPromptPreview(getDb(ctx), entry.id, options);
      return { sections };
    },
  }),
};
