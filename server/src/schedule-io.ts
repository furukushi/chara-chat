import { z } from "@hatch/space-sdk";
import { eq } from "drizzle-orm";
import * as schema from "./schema";
import { parseJsonIntArray, parseJsonStringArray } from "./core";
import type { ScheduleRow, Db } from "./core";
import { parseFlavors } from "./flavor-history";
import { allCategoryRows } from "./state-builders";


// フレーバーの上限（1チャットあたりの件数と、1件の文字数）。スケジュール
// 入力スキーマからも参照するため、フレーバーのヘルパーより前に置く。
export const FLAVOR_MAX_PER_TARGET = 20;
export const FLAVOR_TEXT_MAX = 20000;

// ------------------------------------------------------- スケジュール入出力（設計書 v2.0 / B・E）

export const scheduleOutSchema = z.object({
  id: z.number(),
  name: z.string(),
  enabled: z.boolean(),
  frequency: z.string(),
  weekdays: z.array(z.number()),
  times: z.array(z.string()),
  target_type: z.string(),
  target_group_id: z.number().nullable(),
  target_group_name: z.string().nullable(),
  category_ids: z.array(z.number()),
  min_members: z.number(),
  max_members: z.number(),
  allow_guests: z.boolean(),
  allow_mobs: z.boolean(),
  allow_narration: z.boolean(),
  // Web検索（2026-12-13）: 新規チャット型で作成されるグループへ引き継ぐ。
  web_search: z.boolean(),
  // 友好度（2026-12-07 追加要望）: 新規チャット型で作成されるグループの全体レベル。
  friendliness_level: z.number(),
  // トーン（2026-12-07）: 新規チャット型で作成されるグループの全体レベル。
  tone_level: z.number(),
  // ゲージのランダム設定（2026-12-07 変更）: true の間はそのゲージは
  // 「ランダム」として保存され、発火のたびに 1〜5 を振り直す。
  // friendliness_level / tone_level はランダム解除時に戻る固定値として保持。
  friendliness_random: z.boolean(),
  tone_random: z.boolean(),
  auto_topic_start: z.boolean(),
  auto_topic_unrelated: z.enum(["none", "sometimes", "often", "always"]),
  auto_topic_request: z.string(),
  flavors: z.array(z.string()),
  last_fired_slot: z.string().nullable(),
  last_group_id: z.number().nullable(),
});

export function scheduleToOut(s: ScheduleRow, targetGroupName: string | null): z.infer<typeof scheduleOutSchema> {
  return {
    id: s.id,
    name: s.name,
    enabled: s.enabled === 1,
    frequency: s.frequency,
    weekdays: parseJsonIntArray(s.weekdays),
    times: parseJsonStringArray(s.times),
    target_type: s.targetType,
    target_group_id: s.targetGroupId,
    target_group_name: targetGroupName,
    category_ids: parseJsonIntArray(s.categoryIds),
    min_members: s.minMembers,
    max_members: s.maxMembers,
    allow_guests: s.allowGuests === 1,
    allow_mobs: s.allowMobs === 1,
    allow_narration: s.allowNarration === 1,
    web_search: s.webSearchEnabled === 1,
    friendliness_level: s.friendlinessLevel,
    tone_level: s.toneLevel,
    friendliness_random: s.friendlinessRandom === 1,
    tone_random: s.toneRandom === 1,
    auto_topic_start: s.autoTopicStart === 1,
    auto_topic_unrelated: s.autoTopicUnrelated,
    auto_topic_request: s.autoTopicRequest,
    flavors: parseFlavors(s.flavors),
    last_fired_slot: s.lastFiredSlot,
    last_group_id: s.lastGroupId,
  };
}

export const scheduleInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  frequency: z.enum(["daily", "weekly"]),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7),
  times: z
    .array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "時刻は HH:MM 形式で指定してください"))
    .min(1)
    .max(10),
  target_type: z.enum(["existing", "new"]),
  target_group_id: z.number().int().positive().nullable(),
  category_ids: z.array(z.number().int().positive()).max(100),
  min_members: z.number().int().min(1).max(8),
  max_members: z.number().int().min(1).max(8),
  allow_guests: z.boolean(),
  allow_mobs: z.boolean(),
  allow_narration: z.boolean(),
  // Web検索（2026-12-13）: 新規チャット型でのみ意味を持ち、作成される
  // グループの web_search_enabled へ引き継ぐ。既存グループ型では使わない
  // （保存はする）。default(false) により、未指定の呼び出しでもオフになる。
  web_search: z.boolean().default(false),
  // 友好度（2026-12-07 追加要望）: 新規チャット型で作成されるグループ全体の
  // 友好度レベル（1〜5）。既定 3。既存グループ型では使わない（保存はする）。
  // .default(3) により、未指定の呼び出し（旧クライアント等）でも従来どおり 3。
  friendliness_level: z.number().int().min(1).max(5).default(3),
  // トーン（2026-12-07）: 新規チャット型で作成されるグループ全体のトーン
  // レベル（1〜5）。既定 3。友好度とは独立。既存グループ型では使わない。
  tone_level: z.number().int().min(1).max(5).default(3),
  // ゲージのランダム設定（2026-12-07 変更）: true の間はそのゲージは
  // 「ランダム」として保存され、発火してグループを作るたびに 1〜5 を
  // 振り直す。レベル側はランダム解除時に戻る固定値として保持される。
  // .default(false) により、未指定の呼び出し（旧クライアント等）でも
  // 従来どおり固定値になる。
  friendliness_random: z.boolean().default(false),
  tone_random: z.boolean().default(false),
  auto_topic_start: z.boolean(),
  auto_topic_unrelated: z.enum(["none", "sometimes", "often", "always"]),
  auto_topic_request: z.string().trim().max(2000),
  flavors: z.array(z.string().trim().min(1).max(FLAVOR_TEXT_MAX)).max(FLAVOR_MAX_PER_TARGET),
});

type ScheduleInput = z.infer<typeof scheduleInputSchema>;

/** スケジュール入力の検証（作成・更新・有効化で共通）。対象グループのなりきり設定もここで弾く。 */
export async function validateScheduleInput(db: Db, input: ScheduleInput) {
  if (input.frequency === "weekly" && ![...new Set(input.weekdays)].length) {
    throw new Error("毎週の場合は曜日を1つ以上選んでください");
  }
  if (input.target_type === "existing") {
    if (input.target_group_id == null) throw new Error("対象のグループチャットを選んでください");
    const grows = await db.select().from(schema.groups).where(eq(schema.groups.id, input.target_group_id));
    const g = grows[0];
    if (!g) throw new Error("対象のグループが見つかりません");
    if (g.status !== "active") throw new Error("解散したグループはスケジュールの対象にできません");
    if (g.roleplayCharacterId != null) {
      throw new Error("なりきり設定が有効なグループはスケジュールの対象にできません");
    }
  } else {
    // 新規チャット型ではカテゴリ未指定を
    // 許可し、その場合は全キャラが抽選対象になる。指定がある場合だけ存在を検証する。
    if (input.category_ids.length) {
      const catRows = await allCategoryRows(db);
      if (input.category_ids.some((id) => !catRows.some((c) => c.id === id))) {
        throw new Error("カテゴリが見つかりません");
      }
    }
    if (input.min_members > input.max_members) throw new Error("人数の最小は最大以下にしてください");
  }
}

export function scheduleInputToValues(input: ScheduleInput) {
  return {
    name: input.name,
    enabled: input.enabled ? 1 : 0,
    frequency: input.frequency,
    weekdays: JSON.stringify([...new Set(input.weekdays)].sort((a, b) => a - b)),
    times: JSON.stringify([...new Set(input.times)].sort()),
    targetType: input.target_type,
    targetGroupId: input.target_type === "existing" ? input.target_group_id : null,
    categoryIds: JSON.stringify([...new Set(input.category_ids)]),
    minMembers: input.min_members,
    maxMembers: input.max_members,
    allowGuests: input.allow_guests ? 1 : 0,
    allowMobs: input.allow_mobs ? 1 : 0,
    allowNarration: input.allow_narration ? 1 : 0,
    webSearchEnabled: input.web_search ? 1 : 0,
    friendlinessLevel: input.friendliness_level,
    toneLevel: input.tone_level,
    friendlinessRandom: input.friendliness_random ? 1 : 0,
    toneRandom: input.tone_random ? 1 : 0,
    autoTopicStart: input.auto_topic_start ? 1 : 0,
    autoTopicUnrelated: input.auto_topic_unrelated,
    autoTopicRequest: input.auto_topic_request,
    flavors: JSON.stringify(input.target_type === "new" ? input.flavors : []),
  };
}

/** スケジュール行を入力形式（ScheduleInput）へ戻す（有効化時の再検証などで使う）。 */
export function scheduleRowToInput(s: ScheduleRow): ScheduleInput {
  return {
    name: s.name,
    enabled: s.enabled === 1,
    frequency: s.frequency,
    weekdays: parseJsonIntArray(s.weekdays),
    times: parseJsonStringArray(s.times),
    target_type: s.targetType,
    target_group_id: s.targetGroupId,
    category_ids: parseJsonIntArray(s.categoryIds),
    min_members: s.minMembers,
    max_members: s.maxMembers,
    allow_guests: s.allowGuests === 1,
    allow_mobs: s.allowMobs === 1,
    allow_narration: s.allowNarration === 1,
    web_search: s.webSearchEnabled === 1,
    friendliness_level: s.friendlinessLevel,
    tone_level: s.toneLevel,
    friendliness_random: s.friendlinessRandom === 1,
    tone_random: s.toneRandom === 1,
    auto_topic_start: s.autoTopicStart === 1,
    auto_topic_unrelated: s.autoTopicUnrelated,
    auto_topic_request: s.autoTopicRequest,
    flavors: parseFlavors(s.flavors),
  };
}
