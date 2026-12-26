import { exportGeneration } from "./novel-generation";
import { defineAction, z } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, asc, desc, eq, gt, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { deviceKeyArg, okResponse } from "./action-shared";
import { addAppLog } from "./app-log";
import { deviceMetaKey, findCharacter, getDb, getMeta, getMetaMany, objRec, setMeta, strVal } from "./core";
import type { Db } from "./core";
import {
NOVEL_THEMES,
STYLE_PRESETS,
creationPerson,
novelStyle,
cancelUnfinishedWork,
computeNextRunAt,
clearNovelFail,
confirmPlan,
coerceScene,
createMemoVersion,
frozenMemoItems,
diffPlans,
enqueueNovelWork,
getLatestMemo,
getNovelOrThrow,
getPlanById,
kickWriting,
memoItemsOf,
missingCharacters,
newMemoItemId,
novelMainCharacters,
parseJsonArraySafe,
parseJsonObjectSafe,
planDataFromRow,
reservePolishRecheck,
SKIPPABLE_NOVEL_STAGES,
skipNovelStage,
resolveNovelAi,
splitSourceFromBody,
startPreResearch,
startResearchOrAdvance,
unfinishedWork,
updateNovel,
} from "./novel";
import type { MemoItem, NovelRow, NovelWorkRow } from "./novel";
import { MODEL_NAME_MAX, MODEL_NAME_PATTERN, isReplyEngine, normalizeReplyAi, readReplyAiSettings, replyAiLabel, sanitizeNovelAi, waitEngineOf } from "./reply-ai";
import { runSignalAll } from "./signal";
import { rateLimitResumeAt } from "./rate-limit";
import { validImageMime } from "./images-fetch";
// 作品ごとのAI指定のモデル。空文字は「全体設定のそのエンジン用モデル」。
// 自由入力のモデル名も受ける（検証の正は reply-ai.ts の
// isValidModelName と同じ形）。
const novelModelSchema = z.union([
  z.literal(""),
  z.string().trim().min(1).max(MODEL_NAME_MAX).regex(MODEL_NAME_PATTERN),
]);


// ------------------------------------------------------- 小説の利用者向けアクション
//
// 一覧・作成・作品の詳細・構想レビューと版の復帰・確定・作品設定の変更・
// 一時停止と再開・再リサーチ・作品メモの直接編集・「構想に戻す」・
// 完成作品の「執筆前に戻して複製」（duplicateNovelForRewrite）・書き出し・
// 完成作品のJSON書き出し（exportNovelJson）と取り込み（importNovelJson）・
// 完全削除。生成そのものは novel_work_items 経由で仲介が担う。

const novelIdArg = z.number().int().positive();

// 本文ページの読み方設定（表示オプション・文字の向き・改行の空き・
// フォント・文字サイズ・行間）の保存先（meta）。デバイスごとに別々の値を保持する
// （PCとスマホで別々に）。localStorage は埋め込み
// 表示で保持されないため、端末側で作ったデバイス識別子のハッシュ
// （device_key。端末の種類・画面寸法などから作り、個人を特定する値は
// 含まない）をキーに含めてサーバ側へ保存する。デバイス別の値がまだ無い
// 端末は、従来の全体共通の値を引き継いで表示し、その端末で変更した時
// からデバイス別の値として保存される（他の端末には影響しない）。
// フォント・文字サイズ・行間は更に文字の向き（横書き／縦書き）ごとに
// 別々の値を保持する（デバイス×向きの組み合わせ
// ごと）。向き別の値がまだ無い組み合わせは、向き分け前の値（デバイス別
// →全体共通の順）を両向きの初期値として引き継ぎ、その向きで変更した
// 時から向き別の値として保存される（もう一方の向きには影響しない）。
// 改行の空きは向きによらない（横書き・縦書きの両方に同じ方法を効かせる）。
// 未設定は通常・縦書き・そのまま。フォント・文字サイズ・行間の未設定時の
// 既定値は向きごとに異なり、縦書きはしっぽり明朝・18px・行間1.8、
// 横書きは標準・16px・行間1.6（DEFAULT_READER_TYPOGRAPHY）。
// フォントの保存キーは既定をゴシックから標準へ戻す際に切り替えた
// （従来キーの選択は引き継がず、全員いったん標準から始まる）。
const READER_DISPLAY_META_KEY = "pref_novel_reader_display";
const READER_ORIENTATION_META_KEY = "pref_novel_reader_orientation";
const READER_BLANK_LINE_META_KEY = "pref_novel_reader_blank_line";
const READER_FONT_META_KEY = "pref_novel_reader_font_v2";
const READER_FONT_SIZE_META_KEY = "pref_novel_reader_font_size";
const READER_LINE_HEIGHT_META_KEY = "pref_novel_reader_line_height";
const READER_TYPOGRAPHY_META_KEYS = [
  READER_FONT_META_KEY,
  READER_FONT_SIZE_META_KEY,
  READER_LINE_HEIGHT_META_KEY,
] as const;

// 読み方設定の値集合の正はこの3定数。検証（zod enum）も保存値の
// フォールバック判定もここを参照する。
const READER_DISPLAY_MODES = ["normal", "detail", "json"] as const;
const READER_ORIENTATIONS = ["horizontal", "vertical"] as const;
// 改行時の空きの表示方法。生成AIによって段落の改行ごとに空行を
// 入れる場合と入れない場合があるため、表示側でそろえる
// （as_is=そのまま／spaced=空行が無い改行に空行を1行入れる／
// compact=1行の空行を詰める。2行以上空いている所はどの方法でも
// そのまま。本文データ自体は変えない）。
const READER_BLANK_LINE_MODES = ["as_is", "spaced", "compact"] as const;
const READER_FONTS = [
  "shippori_mincho",
  "biz_ud_mincho",
  "klee_one",
  "gothic",
  "maru",
  "default",
] as const;
type ReaderDisplayMode = (typeof READER_DISPLAY_MODES)[number];
type ReaderOrientation = (typeof READER_ORIENTATIONS)[number];
type ReaderBlankLineMode = (typeof READER_BLANK_LINE_MODES)[number];
type ReaderFont = (typeof READER_FONTS)[number];
type ReaderTypography = { font: ReaderFont; font_size: number; line_height: number };
/** 文字の向きの既定値（未設定のデバイスは縦書きで開く）。 */
const DEFAULT_READER_ORIENTATION: ReaderOrientation = "vertical";
/** フォント・文字サイズ・行間の既定値（向きごと。保存値が無い向きに使う）。 */
const DEFAULT_READER_TYPOGRAPHY: Record<ReaderOrientation, ReaderTypography> = {
  vertical: { font: "shippori_mincho", font_size: 18, line_height: 1.8 },
  horizontal: { font: "default", font_size: 16, line_height: 1.6 },
};
const LEGACY_READER_FONT_MAP: Record<string, ReaderFont> = {
  mincho: "shippori_mincho",
};

function resolveReaderFont(savedFont: string, orientation: ReaderOrientation): ReaderFont {
  if ((READER_FONTS as readonly string[]).includes(savedFont)) {
    return savedFont as ReaderFont;
  }
  return LEGACY_READER_FONT_MAP[savedFont] ?? DEFAULT_READER_TYPOGRAPHY[orientation].font;
}
const readerOrientationArg = z.enum(READER_ORIENTATIONS).optional();
const readerTypographyOutSchema = z.object({
  font: z.enum(READER_FONTS),
  font_size: z.number().int().min(12).max(24),
  line_height: z.number().min(1.4).max(2.6),
});

/** フォント・文字サイズ・行間の保存キー（向き別）。 */
function readerTypographyMetaKey(
  base: string,
  orientation: ReaderOrientation,
  deviceKey: string | undefined,
): string {
  return deviceMetaKey(`${base}_${orientation}`, deviceKey);
}

/** デバイス別→全体共通の順の読み取りキー（デバイス未指定は全体共通だけ）。 */
function readerMetaKeys(base: string, deviceKey: string | undefined): string[] {
  return deviceKey ? [deviceMetaKey(base, deviceKey), base] : [base];
}

/**
 * 向き別の値の読み取りキー（優先順）。向き別の値が無ければ向き分け前の
 * 値（デバイス別→全体共通）を引き継ぎ、それも無ければ全体共通の向き別値・
 * 従来値の順に読む。
 */
function readerTypographyMetaKeys(
  base: string,
  orientation: ReaderOrientation,
  deviceKey: string | undefined,
): string[] {
  return [
    ...(deviceKey
      ? [readerTypographyMetaKey(base, orientation, deviceKey), deviceMetaKey(base, deviceKey)]
      : []),
    readerTypographyMetaKey(base, orientation, undefined),
    base,
  ];
}

/** 優先順のキー列から、最初に見つかった保存値を返す（空文字は未保存扱い）。 */
function pickReaderMeta(values: Map<string, string>, keys: string[]): string {
  for (const key of keys) {
    const value = values.get(key);
    if (value) return value;
  }
  return "";
}

/**
 * 指定した向きのフォント・文字サイズ・行間。保存値が無い項目は向きごとの
 * 既定値（縦書き: しっぽり明朝・18px・1.8／横書き: 標準・16px・1.6）。
 */
function readerTypographyFromMeta(
  values: Map<string, string>,
  orientation: ReaderOrientation,
  deviceKey: string | undefined,
): ReaderTypography {
  const defaults = DEFAULT_READER_TYPOGRAPHY[orientation];
  const saved = (base: string) =>
    pickReaderMeta(values, readerTypographyMetaKeys(base, orientation, deviceKey));
  const savedFont = saved(READER_FONT_META_KEY);
  const savedSize = Number(saved(READER_FONT_SIZE_META_KEY));
  const savedLineHeight = Number(saved(READER_LINE_HEIGHT_META_KEY));
  return {
    font: resolveReaderFont(savedFont, orientation),
    font_size:
      Number.isInteger(savedSize) && savedSize >= 12 && savedSize <= 24
        ? savedSize
        : defaults.font_size,
    line_height:
      Number.isFinite(savedLineHeight) && savedLineHeight >= 1.4 && savedLineHeight <= 2.6
        ? Math.round(savedLineHeight * 10) / 10
        : defaults.line_height,
  };
}

/**
 * 本文ページの読み方設定一式（表示オプション・文字の向き・改行の空き・
 * 両向き分のフォント・文字サイズ・行間）を、meta の1回の取得で
 * まとめて読む。
 */
async function getReaderSettings(
  db: Db,
  deviceKey: string | undefined,
): Promise<{
  displayMode: ReaderDisplayMode;
  orientation: ReaderOrientation;
  blankLineMode: ReaderBlankLineMode;
  typography: Record<ReaderOrientation, ReaderTypography>;
}> {
  const keys = [
    ...new Set([
      ...readerMetaKeys(READER_DISPLAY_META_KEY, deviceKey),
      ...readerMetaKeys(READER_ORIENTATION_META_KEY, deviceKey),
      ...readerMetaKeys(READER_BLANK_LINE_META_KEY, deviceKey),
      ...READER_ORIENTATIONS.flatMap((orientation) =>
        READER_TYPOGRAPHY_META_KEYS.flatMap((base) =>
          readerTypographyMetaKeys(base, orientation, deviceKey),
        ),
      ),
    ]),
  ];
  const values = await getMetaMany(db, keys);
  const savedDisplay = pickReaderMeta(values, readerMetaKeys(READER_DISPLAY_META_KEY, deviceKey));
  const savedOrientation = pickReaderMeta(
    values,
    readerMetaKeys(READER_ORIENTATION_META_KEY, deviceKey),
  );
  const savedBlankLine = pickReaderMeta(
    values,
    readerMetaKeys(READER_BLANK_LINE_META_KEY, deviceKey),
  );
  return {
    displayMode: savedDisplay === "detail" || savedDisplay === "json" ? savedDisplay : "normal",
    orientation:
      savedOrientation === "horizontal" || savedOrientation === "vertical"
        ? savedOrientation
        : DEFAULT_READER_ORIENTATION,
    blankLineMode:
      savedBlankLine === "spaced" || savedBlankLine === "compact"
        ? savedBlankLine
        : "as_is",
    typography: {
      horizontal: readerTypographyFromMeta(values, "horizontal", deviceKey),
      vertical: readerTypographyFromMeta(values, "vertical", deviceKey),
    },
  };
}

/** フォント・文字サイズ・行間を保存する。orientation を指定したらその
 *  向きの値だけを、省略したら両向き（と従来キー）を同じ値にする。 */
async function setReaderTypographyMeta(
  db: Db,
  base: string,
  orientation: ReaderOrientation | undefined,
  deviceKey: string | undefined,
  value: string,
): Promise<void> {
  if (orientation) {
    await setMeta(db, readerTypographyMetaKey(base, orientation, deviceKey), value);
    return;
  }
  await setMeta(db, readerTypographyMetaKey(base, "horizontal", deviceKey), value);
  await setMeta(db, readerTypographyMetaKey(base, "vertical", deviceKey), value);
  await setMeta(db, deviceMetaKey(base, deviceKey), value);
}

// 縦書きで最後に見ていたページの位置（novels.last_read_anchor の JSON）。ページ数は画面寸法・文字サイズ等で変わる
// ため、ページ先頭の文が本文のどこだったかを記録し、目次ページの
// 「続きから読む」では snippet（ページ先頭付近の本文の抜粋）を本文中
// から探してその位置のページへ戻る。item_index / char_offset /
// global_offset は、snippet が見つからない時（本文が書き換わった時等）
// の大体の復帰先として併せて持つ。横書きのスクロール位置は記録しない。
// page / total_pages は、そのページを見ていた時の章内のページ数で、
// 一覧下部の「最後に読んだ小説」の進捗％（作品全体に対する割合）を
// 割り出すために持つ。progress_known は、そのページ位置が
// 最後に読んだ位置として使えるかどうか。横書きやJSON表示で読んだ後は
// 位置が分からないため false にし、％表示を出さない（復帰用の
// snippet 等は残す）。この欄が無い旧記録は、端末の向き設定が縦書きの
// 時だけ global_offset から大体の進捗を割り出す。
type NovelReadAnchor = {
  chapter_no: number | null;
  item_index: number;
  char_offset: number;
  global_offset: number;
  snippet: string;
  page?: number;
  total_pages?: number;
  progress_known?: boolean;
};

/** novels.last_read_anchor の JSON を読み、形が合わなければ null。 */
function parseNovelReadAnchor(raw: string): NovelReadAnchor | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    if (
      (v.chapter_no !== null && typeof v.chapter_no !== "number") ||
      typeof v.item_index !== "number" ||
      typeof v.char_offset !== "number" ||
      typeof v.global_offset !== "number" ||
      typeof v.snippet !== "string"
    ) {
      return null;
    }
    const page =
      typeof v.page === "number" && Number.isInteger(v.page) && v.page > 0 ? v.page : undefined;
    const totalPages =
      typeof v.total_pages === "number" &&
      Number.isInteger(v.total_pages) &&
      v.total_pages > 0 &&
      page != null &&
      page <= v.total_pages
        ? v.total_pages
        : undefined;
    return {
      chapter_no: v.chapter_no as number | null,
      item_index: v.item_index,
      char_offset: v.char_offset,
      global_offset: v.global_offset,
      snippet: v.snippet,
      ...(page != null && totalPages != null ? { page, total_pages: totalPages } : {}),
      ...(typeof v.progress_known === "boolean" ? { progress_known: v.progress_known } : {}),
    };
  } catch {
    return null;
  }
}

// 小説JSONの形式識別子。exportNovelJson が書き出し、importNovelJson が
// この接頭辞で小説の書き出しJSONかどうかを判定する。
const NOVEL_JSON_FORMAT = "chara-chat-novel/1.0";

const planDataShape = z.object({
title: z.string(),
synopsis: z.string(),
ending: z.string(),
chapters: z.array(z.object({ title: z.string(), design: z.string()})),
scenes: z.array(
z.object({
chapter: z.number().nullable(),
purpose: z.string(),
characters: z.array(z.string()),
place_time: z.string(),
turning_point: z.string(),
target_chars: z.number(),
narrator_belief: z.string(),
pending_errand: z.string(),
timeline: z.string().optional(),
source_facts: z.string().optional(),
present_surroundings: z.string(),
character_drive: z.string(),
relationship_shift: z.string(),
pace: z.string(),
}),
),
characters: z.array(
z.object({
kind: z.string(),
character_id: z.number().nullable(),
name: z.string(),
role: z.string(),
reason: z.string(),
profile: z.string(),
exists: z.boolean(),
}),
),
viewpoint: z.object({ name: z.string(), person: z.string()}),
reasoning: z.string(),
disclosures: z.array(
z.object({
topic: z.string(),
known_from: z.string(),
false_belief: z.string(),
}),
),
missing_info: z.array(z.string()),
});

// ------------------------------------------------------- 作品ページ表示用の軽い取得
//
// 作品ページの初回表示を速くするため、表示に
// 使う列だけを読み、キャラの存在確認・名前引きも settings_text 等の重い
// 列を読まずにまとめて行う。構想の prompt_text / raw_response、メモの
// prompt_text / raw_response、シーン本文、推敲の before_body のような
// 表示に要らない（または開いた時だけ要る）実体はここでは読まない。

/** キャラID → 表示名。実在するキャラだけが入る（存在確認も兼ねる）。 */
async function characterNames(db: Db, ids: (number | null)[]): Promise<Map<number, string>> {
  const uniq = [...new Set(ids.filter((id): id is number => id != null))];
  if (!uniq.length) return new Map();
  const rows = await db
    .select({ id: schema.characters.id, displayName: schema.characters.displayName })
    .from(schema.characters)
    .where(inArray(schema.characters.id, uniq));
  return new Map(rows.map((r) => [r.id, r.displayName]));
}

/** メインキャラ一覧（名前と実在の有無つき）。 */
async function mainCharactersOut(db: Db, novelId: number) {
  const mains = await db
    .select({ characterId: schema.novelMainCharacters.characterId })
    .from(schema.novelMainCharacters)
    .where(eq(schema.novelMainCharacters.novelId, novelId))
    .orderBy(asc(schema.novelMainCharacters.sortOrder));
  const names = await characterNames(db, mains.map((m) => m.characterId));
  return mains.map((m) => ({
    character_id: m.characterId,
    name: names.get(m.characterId) ?? "（削除済みのキャラクター）",
    exists: names.has(m.characterId),
  }));
}

/** 未完了の仕事（表示用）。payload は対象シーン番号、fail_detail は
 *  制限待ちの再開時刻の解釈と、保留エンジン（engine）の補完にだけ使う。
 *  engine はログイン待ち・制限待ちの理由表示用で、その保留を作った
 *  生成エンジン（記録が無い旧行は失敗詳細の接頭辞、次に作品指定・
 *  全体設定のエンジンで補う）。保留でない時は空。 */
async function workOut(db: Db, novelId: number) {
  const rows = await db
    .select({
      id: schema.novelWorkItems.id,
      kind: schema.novelWorkItems.kind,
      status: schema.novelWorkItems.status,
      payloadJson: schema.novelWorkItems.payloadJson,
      failDetail: sql<string>`case when ${schema.novelWorkItems.status} in ('auth_wait', 'rate_wait') then ${schema.novelWorkItems.failDetail} else '' end`,
      failEngine: schema.novelWorkItems.failEngine,
      createdAt: schema.novelWorkItems.createdAt,
      finishedAt: schema.novelWorkItems.finishedAt,
    })
    .from(schema.novelWorkItems)
    .where(
      and(
        eq(schema.novelWorkItems.novelId, novelId),
        inArray(schema.novelWorkItems.status, ["pending", "processing", "auth_wait", "rate_wait"]),
      ),
    )
    .orderBy(asc(schema.novelWorkItems.id))
    .limit(1);
  const work = rows[0];
  if (!work) return null;
  const payload = parseJsonObjectSafe(work.payloadJson);
  let engine = "";
  if (work.status === "auth_wait" || work.status === "rate_wait") {
    engine = waitEngineOf(work.failEngine, work.failDetail);
    if (!engine) {
      const novelRows = await db
        .select({ engine: schema.novels.engine })
        .from(schema.novels)
        .where(eq(schema.novels.id, novelId));
      const novelEngine = novelRows[0]?.engine ?? "";
      const fallback = isReplyEngine(novelEngine) ? novelEngine : (await readReplyAiSettings(db)).engine;
      engine = fallback === "muse" ? "" : fallback;
    }
  }
  return {
    id: work.id,
    // 構想前の事前リサーチは表示上だけ分ける（仕事の kind は research）。
    kind: work.kind === "research" && payload.phase === "pre_plan" ? "pre_research" : work.kind,
    status: work.status,
    engine,
    created_at: work.createdAt.toISOString(),
    scene_nos: Array.isArray(payload.scene_nos)
      ? payload.scene_nos.filter((x): x is number => typeof x === "number")
      : [],
    resume_at:
      work.status === "rate_wait"
        ? new Date(rateLimitResumeAt(work.failDetail, (work.finishedAt ?? work.createdAt).getTime())).toISOString()
        : "",
  };
}

const workShape = z
  .object({
    id: z.number(),
    kind: z.string(),
    status: z.string(),
    // ログイン待ち・制限待ちの理由表示用エンジン（保留でない時は空）。
    engine: z.string(),
    created_at: z.string(),
    resume_at: z.string(),
    scene_nos: z.array(z.number()),
  })
  .nullable();

const memoShape = z.object({
  version: z.number(),
  items: z.array(
    z.object({ id: z.string(), heading: z.string(), body: z.string(), source: z.string(), origin: z.string() }),
  ),
  total_chars: z.number(),
});

function memoOut(version: number, itemsJson: string | null) {
  const items = memoItemsOf(itemsJson == null ? null : { itemsJson });
  return {
    version,
    items,
    total_chars: items.reduce((a, i) => a + i.heading.length + i.body.length, 0),
  };
}

/** 構想の表示用出力。prompt_text / raw_response は読まない。 */
async function planOut(db: Db, planId: number | null) {
  if (planId == null) return null;
  const rows = await db
    .select({
      id: schema.novelPlans.id,
      version: schema.novelPlans.version,
      titleDraft: schema.novelPlans.titleDraft,
      synopsis: schema.novelPlans.synopsis,
      ending: schema.novelPlans.ending,
      chaptersJson: schema.novelPlans.chaptersJson,
      scenesJson: schema.novelPlans.scenesJson,
      viewpointName: schema.novelPlans.viewpointName,
      viewpointPerson: schema.novelPlans.viewpointPerson,
      reasoning: schema.novelPlans.reasoning,
      disclosuresJson: schema.novelPlans.disclosuresJson,
      missingInfoJson: schema.novelPlans.missingInfoJson,
      memoVersionApplied: schema.novelPlans.memoVersionApplied,
      createdAt: schema.novelPlans.createdAt,
    })
    .from(schema.novelPlans)
    .where(eq(schema.novelPlans.id, planId))
    .limit(1);
  const plan = rows[0];
  if (!plan) return null;
  const chars = await db
    .select({
      kind: schema.novelPlanCharacters.kind,
      characterId: schema.novelPlanCharacters.characterId,
      name: schema.novelPlanCharacters.name,
      role: schema.novelPlanCharacters.role,
      reason: schema.novelPlanCharacters.reason,
      profile: schema.novelPlanCharacters.profile,
    })
    .from(schema.novelPlanCharacters)
    .where(eq(schema.novelPlanCharacters.planId, plan.id))
    .orderBy(asc(schema.novelPlanCharacters.id));
  const existing = await characterNames(db, chars.map((c) => c.characterId));
  return {
    id: plan.id,
    version: plan.version,
    created_at: plan.createdAt.toISOString(),
    memo_version_applied: plan.memoVersionApplied,
    data: {
      title: plan.titleDraft,
      synopsis: plan.synopsis,
      ending: plan.ending,
      chapters: parseJsonArraySafe<{ title: string; design: string }>(plan.chaptersJson),
      scenes: parseJsonArraySafe<unknown>(plan.scenesJson).map(coerceScene),
      characters: chars.map((c) => ({
        kind: c.kind,
        character_id: c.characterId,
        name: c.name,
        role: c.role,
        reason: c.reason,
        profile: c.profile,
        exists: c.characterId == null ? true : existing.has(c.characterId),
      })),
      viewpoint: { name: plan.viewpointName, person: plan.viewpointPerson },
      reasoning: plan.reasoning,
      disclosures: parseJsonArraySafe<{ topic: string; known_from: string; false_belief: string }>(
        plan.disclosuresJson,
      ),
      missing_info: parseJsonArraySafe<string>(plan.missingInfoJson),
    },
  };
}

/**
 * 作品レビューで選べる登場キャラ: その作品に登場する登録キャラだけ。
 * 確定済み構想（無ければ現在の構想）の登場キャラ一覧とメインキャラの
 * 和集合から、登録キャラとして実在するものだけを重複なく返す。
 * この小説限りのキャラ（AI追加の未登録人物）は character_id を持たない
 * ため、ここには入らない（選択肢に出さない）。
 */
async function reviewableCharacters(
  db: Db,
  novel: { id: number; confirmedPlanId: number | null; currentPlanId: number | null },
) {
  const planId = novel.confirmedPlanId ?? novel.currentPlanId;
  const [planChars, mains] = await Promise.all([
    planId == null
      ? Promise.resolve([] as { characterId: number | null; kind: string }[])
      : db
          .select({ characterId: schema.novelPlanCharacters.characterId, kind: schema.novelPlanCharacters.kind })
          .from(schema.novelPlanCharacters)
          .where(eq(schema.novelPlanCharacters.planId, planId))
          .orderBy(asc(schema.novelPlanCharacters.id)),
    db
      .select({ characterId: schema.novelMainCharacters.characterId })
      .from(schema.novelMainCharacters)
      .where(eq(schema.novelMainCharacters.novelId, novel.id))
      .orderBy(asc(schema.novelMainCharacters.sortOrder)),
  ]);
  const candidates = [
    ...planChars.map((c) => ({ characterId: c.characterId, kind: c.kind })),
    ...mains.map((m) => ({ characterId: m.characterId as number | null, kind: "main" })),
  ];
  const names = await characterNames(db, candidates.map((c) => c.characterId));
  const out: { character_id: number; name: string; kind: string }[] = [];
  const seen = new Set<number>();
  for (const c of candidates) {
    if (c.characterId == null || seen.has(c.characterId)) continue;
    const name = names.get(c.characterId);
    if (name == null) continue;
    seen.add(c.characterId);
    out.push({ character_id: c.characterId, name, kind: c.kind });
  }
  return out;
}

/** 確定前に削除された登録キャラ（表示用。novel.ts の missingCharacters と
 *  同じ判定で、名前・存在確認だけを軽く引く）。確定済みは対象外。 */
async function missingCharactersOut(
  db: Db,
  novel: { id: number; confirmedPlanId: number | null; currentPlanId: number | null },
) {
  if (novel.confirmedPlanId != null) return [];
  const [mains, planChars] = await Promise.all([
    db
      .select({ characterId: schema.novelMainCharacters.characterId })
      .from(schema.novelMainCharacters)
      .where(eq(schema.novelMainCharacters.novelId, novel.id))
      .orderBy(asc(schema.novelMainCharacters.sortOrder)),
    novel.currentPlanId == null
      ? Promise.resolve([] as { characterId: number | null; name: string }[])
      : db
          .select({ characterId: schema.novelPlanCharacters.characterId, name: schema.novelPlanCharacters.name })
          .from(schema.novelPlanCharacters)
          .where(eq(schema.novelPlanCharacters.planId, novel.currentPlanId))
          .orderBy(asc(schema.novelPlanCharacters.id)),
  ]);
  const existing = await characterNames(db, [
    ...mains.map((m) => m.characterId),
    ...planChars.map((c) => c.characterId),
  ]);
  const out: { character_id: number; name: string; kind: string }[] = [];
  for (const m of mains) {
    if (!existing.has(m.characterId)) {
      out.push({
        character_id: m.characterId,
        name: `（削除済みのキャラクター #${m.characterId}）`,
        kind: "main",
      });
    }
  }
  for (const c of planChars) {
    if (c.characterId == null || existing.has(c.characterId)) continue;
    if (out.some((x) => x.character_id === c.characterId)) continue;
    out.push({ character_id: c.characterId, name: c.name, kind: "added" });
  }
  return out;
}

const intervalShape = {
interval_kind: z.enum(["immediate", "minutes", "weekly"]),
interval_minutes: z.number().int().positive().max(10080).nullable(),
weekly_weekdays: z.array(z.number().int().min(0).max(6)).max(7),
weekly_time: z.string().max(5),
};

function validateInterval(args: {
interval_kind: "immediate" | "minutes" | "weekly";
interval_minutes: number | null;
weekly_weekdays: number[];
weekly_time: string;
}) {
if (args.interval_kind === "minutes" && ![5, 30, 60, 360, 720, 1440].includes(args.interval_minutes?? 0)) {
throw new Error("時間単位の間隔は5分／30分／1時間／6時間／12時間／24時間から選んでください");
}
if (args.interval_kind === "weekly") {
if (!args.weekly_weekdays.length) throw new Error("曜日・時刻指定では曜日を1つ以上選んでください");
if (!/^\d{1,2}:\d{2}$/.test(args.weekly_time)) throw new Error("曜日・時刻指定では時刻を指定してください");
}
}

// 一覧ページ下部の「最後に読んだ小説」セル。
// ×で閉じた時は、その時点の読み位置（作品ID＋最後に本文を開いた時刻＋
// 章番号）を meta へ記録し、同じ読み位置の間は出さない。再度その小説
// （または別の小説）の本文を開くと last_read_at が進んで記録と一致し
// なくなるため、再び表示される。last_read_at の記録が始まる前に読んだ
// 作品（章番号だけ残っている）も対象にし、その場合は時刻 0 として扱う。
const LAST_READ_NOVEL_DISMISSED_META_KEY = "pref_novel_last_read_dismissed";

type LastReadNovelCandidate = {
  id: number;
  title: string;
  coverBlobKey: string | null;
  coverThumbBlobKey: string | null;
  chapterNo: number | null;
  chapterTitle: string | null;
  lastReadAt: Date | null;
  anchor: NovelReadAnchor | null;
  dismissKey: string;
};

function lastReadDismissKey(id: number, lastReadAt: Date | null, chapterNo: number | null): string {
  return `${id}:${lastReadAt?.getTime() ?? 0}:${chapterNo ?? "whole"}`;
}

/** 最後に読んだ、本文へ戻れる作品を1件返す（無ければ null）。
 *  最後に読んだ章が作り直し中などで読めない作品は飛ばし、次に新しい
 *  読める作品を返す。 */
async function lastReadNovelCandidate(db: Db): Promise<LastReadNovelCandidate | null> {
  const rows = await db
    .select({
      id: schema.novels.id,
      title: schema.novels.title,
      coverBlobKey: schema.novels.coverBlobKey,
      coverThumbBlobKey: schema.novels.coverThumbBlobKey,
      lastReadChapterNo: schema.novels.lastReadChapterNo,
      lastReadAt: schema.novels.lastReadAt,
      lastReadAnchor: schema.novels.lastReadAnchor,
    })
    .from(schema.novels)
    .where(or(isNotNull(schema.novels.lastReadAt), isNotNull(schema.novels.lastReadChapterNo)))
    .orderBy(desc(schema.novels.lastReadAt), desc(schema.novels.lastViewedAt), desc(schema.novels.id))
    .limit(20);
  for (const row of rows) {
    const anchor = parseNovelReadAnchor(row.lastReadAnchor);
    const chapterNo = row.lastReadChapterNo ?? anchor?.chapter_no ?? null;
    let chapterTitle: string | null = null;
    if (chapterNo != null) {
      const chapters = await db
        .select({ id: schema.novelChapters.id, title: schema.novelChapters.title })
        .from(schema.novelChapters)
        .where(
          and(
            eq(schema.novelChapters.novelId, row.id),
            eq(schema.novelChapters.chapterNo, chapterNo),
          ),
        )
        .limit(1);
      const chapter = chapters[0];
      if (!chapter) continue;
      chapterTitle = chapter.title;
      const done = await db
        .select({ id: schema.novelScenes.id })
        .from(schema.novelScenes)
        .where(
          and(
            eq(schema.novelScenes.novelId, row.id),
            eq(schema.novelScenes.chapterId, chapter.id),
            eq(schema.novelScenes.status, "done"),
          ),
        )
        .limit(1);
      if (!done.length) continue;
    } else {
      const done = await db
        .select({ id: schema.novelScenes.id })
        .from(schema.novelScenes)
        .where(and(eq(schema.novelScenes.novelId, row.id), eq(schema.novelScenes.status, "done")))
        .limit(1);
      if (!done.length) continue;
    }
    return {
      id: row.id,
      title: row.title,
      coverBlobKey: row.coverBlobKey,
      coverThumbBlobKey: row.coverThumbBlobKey,
      chapterNo,
      chapterTitle,
      lastReadAt: row.lastReadAt,
      anchor,
      dismissKey: lastReadDismissKey(row.id, row.lastReadAt, chapterNo),
    };
  }
  return null;
}

/** 最後に読んだ位置から、作品全体に対する進捗％を割り出す。
 *縦書きで見ていたページ（章内の
 *  page / total_pages）を、その章の本文量に換算し、前の章までの
 *  本文量と合わせて、生成済み本文全体に対する割合にする。
 *  横書き・JSON表示で読んだ後（progress_known=false）や、位置の
 *  記録が無い・章が合わない時は割り出せないため null（％を出さない）。
 *  page を持たない旧記録は、端末の向き設定が縦書き（JSON表示でない）
 *  時だけ、ページ先頭の文字位置（global_offset）から大体を割り出す。
 *  分母は生成済みシーンの本文だけなので、未生成の章がある作品では
 *  生成が進むと％が下がることがある。 */
async function lastReadProgressPercent(
  db: Db,
  candidate: LastReadNovelCandidate,
  deviceKey: string | undefined,
): Promise<number | null> {
  const anchor = candidate.anchor;
  if (!anchor || anchor.chapter_no !== candidate.chapterNo) return null;
  const pageRatio =
    anchor.progress_known && anchor.page != null && anchor.total_pages != null
      ? anchor.page / anchor.total_pages
      : null;
  if (pageRatio == null) {
    // progress_known=false は横書き等で位置が分からなくなった記録。
    // 欄自体が無い旧記録だけ、向き設定を見て大体を割り出す。
    if (anchor.progress_known !== undefined) return null;
    const settings = await getReaderSettings(db, deviceKey);
    if (settings.orientation !== "vertical" || settings.displayMode === "json") return null;
  }
  const chapters = await db
    .select({ id: schema.novelChapters.id, chapterNo: schema.novelChapters.chapterNo })
    .from(schema.novelChapters)
    .where(eq(schema.novelChapters.novelId, candidate.id))
    .orderBy(asc(schema.novelChapters.chapterNo));
  const sceneLengths = await db
    .select({
      chapterId: schema.novelScenes.chapterId,
      chars: sql<number>`coalesce(sum(length(${schema.novelScenes.body})), 0)`,
    })
    .from(schema.novelScenes)
    .where(
      and(eq(schema.novelScenes.novelId, candidate.id), eq(schema.novelScenes.status, "done")),
    )
    .groupBy(schema.novelScenes.chapterId);
  let beforeChars = 0;
  let currentChars = 0;
  let totalChars = 0;
  if (candidate.chapterNo == null) {
    // 章が無い作品は全体で1単位。章があるのに章番号が無い記録は
    // 位置を特定できないため出さない。
    if (chapters.length > 0) return null;
    totalChars = sceneLengths.reduce((sum, row) => sum + Number(row.chars || 0), 0);
    currentChars = totalChars;
  } else {
    const charsByChapterId = new Map(
      sceneLengths
        .filter((row) => row.chapterId != null)
        .map((row) => [row.chapterId as number, Number(row.chars || 0)]),
    );
    let foundCurrent = false;
    for (const chapter of chapters) {
      const chars = charsByChapterId.get(chapter.id) ?? 0;
      totalChars += chars;
      if (chapter.chapterNo < candidate.chapterNo) beforeChars += chars;
      if (chapter.chapterNo === candidate.chapterNo) {
        currentChars = chars;
        foundCurrent = true;
      }
    }
    if (!foundCurrent) return null;
  }
  if (totalChars <= 0 || currentChars <= 0) return null;
  const chapterRatio =
    pageRatio ?? Math.min(1, Math.max(0, anchor.global_offset / currentChars));
  const readChars = beforeChars + chapterRatio * currentChars;
  let percent = Math.round((readChars / totalChars) * 100);
  // 読み始めた作品で0%にならないよう下限を1にし、最後まで読んで
  // いない間は100%にしない。
  if (readChars > 0) percent = Math.max(1, percent);
  if (readChars < totalChars) percent = Math.min(99, percent);
  return Math.min(100, Math.max(0, percent));
}

// 新規作成で最後に選んだ長さ（長さ区分＋目標文字数）の控え（meta）。
// 次の新規作成では長さだけをこの値から引き継ぎ、他の項目は従来通り
// 初期値に戻す。取り込み・複製・作品設定での長さ変更では更新しない
// （「作成した時に選んだ長さ」だけを覚える）。
const NOVEL_LAST_CREATE_LENGTH_KEY = "novel_last_create_length";

// 小説の新規作成画面の入力途中の控え（meta、全体で1件）。
// キャラ作成の控えと同じ方式で、中身の組み立てと検証は画面側
// （client/src/novel-input-draft.ts）が行い、サーバでは JSON 文字列の
// まま保持する。作成が確定した時は、控えが今回の作成内容
// （選択キャラと物語の種）と一致する場合だけ消す。
const NOVEL_INPUT_DRAFT_META_KEY = "novel_input_draft";
const NOVEL_LENGTH_TIERS = ["scene", "short", "medium", "long"] as const;
type NovelLengthTier = (typeof NOVEL_LENGTH_TIERS)[number];

function parseNovelLengthTier(value: unknown): NovelLengthTier | null {
  return typeof value === "string" && (NOVEL_LENGTH_TIERS as readonly string[]).includes(value)
    ? (value as NovelLengthTier)
    : null;
}

function parseNovelTargetChars(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 10000000
    ? value
    : null;
}

export const novelActions = {
getLastReadNovel: defineAction({
  description:
    "最後に本文を読んだ小説を1件返します（一覧ページ下部の続き表示用）。作品ID・タイトル・表紙URL（縮小版があれば縮小版）・最後に読んだ章の番号とタイトル（章が無い作品はどちらも null）・最後に本文を開いた時刻・進捗％（progress_percent。縦書きで最後に見ていたページから作品全体に対する割合を割り出した整数で、横書き等で位置が分からない時は null）が入ります。device_key は、ページ数を記録する前の旧い読み位置で進捗を割り出せるか（その端末の向き設定が縦書きかどうか）の判定に使います。一度も読んでいない場合と、dismissLastReadNovel で閉じた後まだ小説の本文を開き直していない場合は novel が null です。",
  request: z.object({ device_key: deviceKeyArg }),
  response: z.object({
    novel: z
      .object({
        id: z.number(),
        title: z.string(),
        cover_url: z.string().nullable(),
        cover_has_thumb: z.boolean(),
        last_read_chapter_no: z.number().nullable(),
        last_read_chapter_title: z.string().nullable(),
        last_read_at: z.string().nullable(),
        progress_percent: z.number().int().min(0).max(100).nullable(),
      })
      .nullable(),
  }),
  async handler(ctx, args) {
    const db = getDb(ctx);
    const candidate = await lastReadNovelCandidate(db);
    if (!candidate) return { novel: null };
    const dismissed = await getMeta(db, LAST_READ_NOVEL_DISMISSED_META_KEY);
    if (dismissed === candidate.dismissKey) return { novel: null };
    const coverKey = candidate.coverThumbBlobKey ?? candidate.coverBlobKey;
    return {
      novel: {
        id: candidate.id,
        title: candidate.title,
        cover_url: coverKey ? await ctx.blobs.getUrl(coverKey).catch(() => null) : null,
        cover_has_thumb: candidate.coverThumbBlobKey != null,
        last_read_chapter_no: candidate.chapterNo,
        last_read_chapter_title: candidate.chapterTitle,
        last_read_at: candidate.lastReadAt ? candidate.lastReadAt.toISOString() : null,
        progress_percent: await lastReadProgressPercent(db, candidate, args.device_key),
      },
    };
  },
}),

dismissLastReadNovel: defineAction({
  description:
    "一覧ページ下部の「最後に読んだ小説」表示を閉じます。閉じた時点の読み位置を記録し、再度小説の本文を開くまで getLastReadNovel はその表示を返しません。",
  request: z.object({ novel_id: novelIdArg }),
  response: okResponse,
  async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
    const db = getDb(ctx);
    const rows = await db
      .select({
        id: schema.novels.id,
        lastReadChapterNo: schema.novels.lastReadChapterNo,
        lastReadAt: schema.novels.lastReadAt,
        lastReadAnchor: schema.novels.lastReadAnchor,
      })
      .from(schema.novels)
      .where(eq(schema.novels.id, args.novel_id))
      .limit(1);
    const row = rows[0];
    if (row) {
      const chapterNo =
        row.lastReadChapterNo ?? parseNovelReadAnchor(row.lastReadAnchor)?.chapter_no ?? null;
      await setMeta(
        db,
        LAST_READ_NOVEL_DISMISSED_META_KEY,
        lastReadDismissKey(row.id, row.lastReadAt, chapterNo),
      );
    }
    return { ok: true };
  },
}),

listNovelCompletionNotices: defineAction({
description:
"完成通知が未消去の小説（completion_notice=1）を完成した順に返します。メインページの一覧上部に「小説「名前」が完成しました！」の通知セルを出すための一覧で、その小説を開く（作品ページ・目次・本文のいずれでも）か、通知セルの×ボタンを押して dismissNovelCompletionNotices で消すまで表示し続けます。小説タブを開いただけでは消えません。取り込みで完成済みとして入った作品は含まれません。",
request: z.object({}),
response: z.object({
notices: z.array(z.object({ novel_id: z.number(), title: z.string() })),
}),
async handler(ctx) {
const db = getDb(ctx);
const rows = await db
.select({ id: schema.novels.id, title: schema.novels.title })
.from(schema.novels)
.where(eq(schema.novels.completionNotice, 1))
.orderBy(asc(schema.novels.finishedAt), asc(schema.novels.id));
return { notices: rows.map((r) => ({ novel_id: r.id, title: r.title })) };
},
}),

dismissNovelCompletionNotices: defineAction({
description:
"指定した小説の完成通知を消します。通知セルの×ボタンを押した時と、通知セルを押して作品へ遷移した時に画面側が呼びます（通知セル以外からその小説を開いた場合は、作品ページ・目次・本文の取得側で消えます）。消した通知は再表示されません（再推敲で再完成した時は改めて表示されます）。",
request: z.object({ novel_ids: z.array(novelIdArg).max(100) }),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
if (args.novel_ids.length) {
await db
.update(schema.novels)
.set({ completionNotice: 0 })
.where(inArray(schema.novels.id, args.novel_ids));
}
ctx.invalidateQueries();
return { ok: true };
},
}),

listNovels: defineAction({
description:
"小説の作品一覧を、一覧表示に必要な項目だけ返します（本文・構想・メモ・紹介文などは含みません。作品の詳細は getNovel で取ります）。各作品に状態・進捗（生成済みシーン数／全シーン数）・次回生成予定・お気に入り・要対応や再試行待ちの印が付きます。生成仕事がログイン待ち（auth_wait。GeminiはAPIキー認証待ち）・制限待ち（rate_wait）の時は work_status と、その保留を作ったエンジン work_engine（理由表示用）と、制限待ちの再開予定 work_resume_at が付きます。構想が出来上がって利用者の確認待ちの作品（status=reviewing で未完了の仕事が無く要対応でもない）には awaiting_confirmation が付きます。cover_url は一覧表示用の表紙URLで、縮小版があれば縮小版（cover_has_thumb=true）、無ければ原寸を指します。並び替えは新しい順（newest、作成が新しい作品が上）／古い順（oldest、作成が古い作品が上）／最近読んだ順（recently_read、最後に開いた作品が上）／五十音順（gojuon、タイトルの五十音順）で、既定は新しい順です。お気に入りは並び替えによらず常に前に並びます。",
request: z.object({
page: z.number().int().nonnegative().optional(),
page_size: z.number().int().min(1).max(100).optional(),
take: z.number().int().min(1).max(100).optional(),
sort: z.enum(["newest", "oldest", "recently_read", "gojuon"]).default("newest"),
}),
response: z.object({
total: z.number(),
novels: z.array(
z.object({
id: z.number(),
title: z.string(),
status: z.string(),
length_tier: z.string(),
is_favorite: z.boolean(),
done_scenes: z.number(),
total_scenes: z.number(),
body_chars: z.number(),
next_run_at: z.string().nullable(),
needs_attention: z.boolean(),
retry_wait: z.boolean(),
awaiting_confirmation: z.boolean(),
work_status: z.string(),
work_engine: z.string(),
work_resume_at: z.string(),
cover_url: z.string().nullable(),
cover_has_thumb: z.boolean(),
main_character_names: z.array(z.string()),
}),
),
// 登録キャラクターが1人以上いるか（小説タブの「新規作成」の
// 有効判定用。一覧表示のためにキャラ全件取得を待たせない）。
has_characters: z.boolean(),
}),
async handler(ctx, args) {
const db = getDb(ctx);
// 完成した長編では本文
// だけで数十万字あり、一覧を開くたび・15秒ごとの再取得のたびにそれを
// 全部読んでいたのが「小説タブが遅い」主因。必要な集計だけを SQL 側で
// 済ませ、作品数によらない定数回のクエリで返す。
// body_chars は length(body)（SQLite の文字数）で数える。従来の JS の
// 文字列長（UTF-16 コードユニット数）と違い、絵文字等のサロゲートペアも
// 1文字として数えるため、表示される「n文字」としてはこちらが正確。
// 続く軽量化: 集計は novel_scenes_list_agg_idx
// （novel_id / status / length(body) のカバリング索引）だけで済ませ、
// 本文・プロンプト・生レスポンスの実体には触れない。novels 行も一覧に
// 出す列だけを読む（seed・執筆用資料・文体見本・紹介文・推敲データ等の
// 重い列は読まない）。表紙は縮小版があればそちらを返し、原寸（生成表紙
// は数MB）は一覧では読ませない。
const allRows = await db
.select({
id: schema.novels.id,
title: schema.novels.title,
status: schema.novels.status,
lengthTier: schema.novels.lengthTier,
isFavorite: schema.novels.isFavorite,
nextRunAt: schema.novels.nextRunAt,
needsAttention: schema.novels.needsAttention,
failStage: schema.novels.failStage,
engine: schema.novels.engine,
coverBlobKey: schema.novels.coverBlobKey,
coverThumbBlobKey: schema.novels.coverThumbBlobKey,
createdAt: schema.novels.createdAt,
lastViewedAt: schema.novels.lastViewedAt,
})
.from(schema.novels)
.orderBy(asc(schema.novels.id));
// 並び替え: 新しい順は作成時刻の新しい順、最近読んだ順は最終閲覧時刻の
// 新しい順、五十音順はタイトルの五十音順。古い順は新しい順の列を
// そのまま逆順にする（作成時刻が同じ作品同士の並びも逆になる、
// 従来の作成順・降順と同じ）。お気に入りは並び替えによらず常に前に
// 寄せる（キャラ一覧の sortCharactersBy と同じ規則: 並べ替えた列を、
// お気に入りかどうかで安定分割して前に寄せる）。
allRows.sort((a, b) => {
if (args.sort === "gojuon") {
const byName = a.title.localeCompare(b.title, "ja");
return byName !== 0 ? byName : b.createdAt.getTime() - a.createdAt.getTime();
}
if (args.sort === "recently_read") return (b.lastViewedAt?.getTime() ?? 0) - (a.lastViewedAt?.getTime() ?? 0) || b.createdAt.getTime() - a.createdAt.getTime();
return b.createdAt.getTime() - a.createdAt.getTime();
});
if (args.sort === "oldest") allRows.reverse();
const ordered = [...allRows.filter((n) => n.isFavorite === 1), ...allRows.filter((n) => n.isFavorite !== 1)];
const size = args.page_size ?? 30;
const start = Math.min(args.page ?? 0, Math.max(0, Math.ceil(ordered.length / size) - 1)) * size;
const rows = args.page === undefined ? ordered : ordered.slice(start, start + Math.min(size, args.take ?? size));
const ids = rows.map(n => n.id);
const [sceneAgg, mainRows, workRows, charCountRows] = await Promise.all([
db
.select({
novelId: schema.novelScenes.novelId,
total: sql<number>`count(*)`,
done: sql<number>`sum(case when ${schema.novelScenes.status} = 'done' then 1 else 0 end)`,
bodyChars: sql<number>`coalesce(sum(case when ${schema.novelScenes.status} = 'done' then length(${schema.novelScenes.body}) else 0 end), 0)`,
})
.from(schema.novelScenes)
.where(inArray(schema.novelScenes.novelId, ids))
.groupBy(schema.novelScenes.novelId),
db
.select({ novelId: schema.novelMainCharacters.novelId, characterId: schema.novelMainCharacters.characterId })
.from(schema.novelMainCharacters)
.where(inArray(schema.novelMainCharacters.novelId, ids))
.orderBy(asc(schema.novelMainCharacters.novelId), asc(schema.novelMainCharacters.sortOrder)),
db
.select({
novelId: schema.novelWorkItems.novelId,
status: schema.novelWorkItems.status,
// fail_detail は制限待ちの再開時刻の解釈と保留エンジンの補完にだけ
// 使う。エラー出力の末尾が入る列なので、それ以外の状態では読まない。
failDetail: sql<string>`case when ${schema.novelWorkItems.status} in ('auth_wait', 'rate_wait') then ${schema.novelWorkItems.failDetail} else '' end`,
failEngine: schema.novelWorkItems.failEngine,
finishedAt: schema.novelWorkItems.finishedAt,
createdAt: schema.novelWorkItems.createdAt,
})
.from(schema.novelWorkItems)
.where(and(inArray(schema.novelWorkItems.novelId, ids), inArray(schema.novelWorkItems.status, ["pending", "processing", "auth_wait", "rate_wait"])))
.orderBy(asc(schema.novelWorkItems.id)),
db.select({ n: sql<number>`count(*)` }).from(schema.characters),
]);
const sceneByNovel = new Map(sceneAgg.map((s) => [s.novelId, s]));
// 未完了の仕事は作品ごとに最初の1件（unfinishedWork と同じ規則）。
const workByNovel = new Map<number, (typeof workRows)[number]>();
for (const w of workRows) if (!workByNovel.has(w.novelId)) workByNovel.set(w.novelId, w);
// メインキャラ名は必要なキャラだけをまとめて引く（settings_text 等の
// 重い列は読まない）。
const mainCharIds = [...new Set(mainRows.map((m) => m.characterId))];
const charRows = mainCharIds.length
? await db
.select({ id: schema.characters.id, displayName: schema.characters.displayName })
.from(schema.characters)
.where(inArray(schema.characters.id, mainCharIds))
: [];
const charNameById = new Map(charRows.map((c) => [c.id, c.displayName]));
const namesByNovel = new Map<number, string[]>();
for (const m of mainRows) {
const names = namesByNovel.get(m.novelId) ?? [];
names.push(charNameById.get(m.characterId) ?? "（削除済みのキャラクター）");
namesByNovel.set(m.novelId, names);
}
// 表紙URLの発行も並行に行う（直列だと作品数ぶん待ちが積み重なる）。
// 一覧表示用なので、縮小版があれば縮小版、無ければ原寸を返す。
const coverUrls = await Promise.all(
rows.map((n) => {
const key = n.coverThumbBlobKey ?? n.coverBlobKey;
return key ? ctx.blobs.getUrl(key).catch(() => null) : Promise.resolve(null);
}),
);
// ログイン待ち・制限待ちの理由表示用エンジンの補完先（全体設定）。
// 保留行に記録が無い旧行だけが使うため、保留がある時だけ読む。
const globalEngine = workRows.some((w) => w.status === "auth_wait" || w.status === "rate_wait")
? (await readReplyAiSettings(db)).engine
: "";
const out = rows.map((n, i) => {
const scenes = sceneByNovel.get(n.id);
const doneScenes = scenes?.done ?? 0;
const work = workByNovel.get(n.id) ?? null;
const workEngine =
work && (work.status === "auth_wait" || work.status === "rate_wait")
? waitEngineOf(work.failEngine, work.failDetail) ||
(isReplyEngine(n.engine) && n.engine !== "muse" ? n.engine : globalEngine === "muse" ? "" : globalEngine)
: "";
return {
id: n.id,
title: n.title,
status: n.status,
length_tier: n.lengthTier,
is_favorite: n.isFavorite === 1,
done_scenes: doneScenes,
total_scenes: scenes?.total ?? 0,
// 本文の実文字数: 生成済みシーンの本文の合計。完成作品の概要で
// 「中編（n文字）」の形で表示するために返す。
body_chars: scenes?.bodyChars ?? 0,
next_run_at: n.nextRunAt ? n.nextRunAt.toISOString() : null,
needs_attention: n.needsAttention === 1,
retry_wait: !work && n.needsAttention === 0 && n.failStage !== "",
// 確認待ち: 構想が出来上がってレビュー中（reviewing）で、生成中の
// 仕事が無く、要対応でもない時だけ true。生成中（未完了の仕事あり）
// の作品には付けない。
awaiting_confirmation: n.status === "reviewing" && !work && n.needsAttention === 0,
work_status: work ? work.status : "",
// ログイン待ち・制限待ちの理由表示用エンジン（保留でない時は空）。
work_engine: workEngine,
// 制限待ち（rate_wait）の再開予定時刻。一覧で「◯◯の使用量上限で
// 制限待ち（◯/◯ ◯:◯◯ 再開予定）」と示すために返す。それ以外の
// 状態では空。
work_resume_at:
work && work.status === "rate_wait"
? new Date(rateLimitResumeAt(work.failDetail, (work.finishedAt ?? work.createdAt).getTime())).toISOString()
: "",
cover_url: coverUrls[i] ?? null,
cover_has_thumb: n.coverThumbBlobKey != null,
main_character_names: namesByNovel.get(n.id) ?? [],

};
});
return { novels: out, total: ordered.length, has_characters: (charCountRows[0]?.n ?? 0) > 0 };
},
}),

saveNovelInputDraft: defineAction({
  description:
    "小説の新規作成画面の入力途中の内容（選択キャラクター・長さ・テーマ・物語の種・文体・文体見本・視点・生成間隔・AI指定など）を控えとして保存します。入力中にアプリを離れても、次に開いた時に続きから入力できるようにするためのもので、小説の作成は行いません。空文字を保存すると控えを消します。",
  request: z.object({
    draft_json: z.string().max(200_000),
  }),
  response: z.object({ ok: z.literal(true) }),
  async handler(ctx, args): Promise<{ ok: true }> {
    if (args.draft_json) {
      // 壊れた控えを残さないよう、JSONオブジェクトであることだけ確認する。
      let parsed: unknown;
      try {
        parsed = JSON.parse(args.draft_json);
      } catch {
        throw new Error("入力の控えを保存できませんでした");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("入力の控えを保存できませんでした");
      }
    }
    const db = getDb(ctx);
    await setMeta(db, NOVEL_INPUT_DRAFT_META_KEY, args.draft_json);
    return { ok: true };
  },
}),

getNovelInputDraft: defineAction({
  description:
    "saveNovelInputDraft で保存した小説の新規作成画面の入力途中の控えを返します。控えが無い場合は draft_json が空文字です。",
  request: z.object({}),
  response: z.object({
    draft_json: z.string(),
  }),
  async handler(ctx) {
    const db = getDb(ctx);
    return { draft_json: await getMeta(db, NOVEL_INPUT_DRAFT_META_KEY) };
  },
}),

getNovelCreateDefaults: defineAction({
  description:
    "小説の新規作成画面で長さの初期値に使う、前回作成した時に選んだ長さ（length_tier = 長さ区分、target_chars = 目標文字数。未指定なら null）を返します。まだ一度も作成していない場合は、既存の最新作品の長さ、それも無ければ短編・目標文字数なしを返します。長さ以外の項目は引き継ぎません。",
  request: z.object({}),
  response: z.object({
    length_tier: z.enum(NOVEL_LENGTH_TIERS),
    target_chars: z.number().nullable(),
  }),
  async handler(ctx) {
    const db = getDb(ctx);
    const saved = await getMeta(db, NOVEL_LAST_CREATE_LENGTH_KEY);
    if (saved) {
      try {
        const parsed = JSON.parse(saved) as { length_tier?: unknown; target_chars?: unknown };
        const tier = parseNovelLengthTier(parsed.length_tier);
        if (tier) return { length_tier: tier, target_chars: parseNovelTargetChars(parsed.target_chars) };
      } catch {
        // 控えが壊れていれば既存作品からの推定へ落とす。
      }
    }
    // この控えを入れる前に作成した作品しか無い環境でも、直近に作成した
    // 作品の長さを引き継げるようにする。
    const latest = await db
      .select({ lengthTier: schema.novels.lengthTier, targetChars: schema.novels.targetChars })
      .from(schema.novels)
      .orderBy(desc(schema.novels.id))
      .limit(1);
    const row = latest[0];
    const tier = row ? parseNovelLengthTier(row.lengthTier) : null;
    if (row && tier) return { length_tier: tier, target_chars: parseNovelTargetChars(row.targetChars) };
    return { length_tier: "short" as const, target_chars: null };
  },
}),

createNovel: defineAction({
// 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
privileged: [privileged.resolveMediatorPaths],
description:
"skip_polish が true の場合は本文完成後の自動推敲を省略します（既定は false）。小説を新規作成し、構想前の事前リサーチ（テーマ・物語の種・メインキャラから物語の前提になる現実の事実をWeb検索し、作品メモへ入れる）から開始して、続けて構想生成、構想後の不足情報リサーチと構想批評へ進みます。Web検索は、検索が可能なエンジン（Muse / Antigravity CLI / Claude / Codex CLI / Gemini）ではそのエンジンで有効化され、GitHub Copilot の時だけ仲介が検索します。メインキャラは登録キャラクターから最大16人。engine / model で作品ごとのAI指定ができます（engine = antigravity / claude / muse / copilot / codex / gemini、空文字で全体設定に従う。model はそのエンジンのモデルで、選択肢に無いモデル名の自由入力も可。英数字と . _ - / : @ + のみ、100文字まで。空文字で全体設定のそのエンジン用モデル）。視点未指定なら三人称で主観的は選択不可。視点指定時は objective が三人称限定視点、他は一人称。viewpoint_person は互換用で指定は無視します。文体見本は作成時点から設定でき、最初のシーン生成から使われます。構想レビューのスキップを選んだ場合は、生成間隔の指定が必須です（シーン級は一括生成のため除く）。作成時に選んだ長さ（length_tier と target_chars）だけは覚え、次回の新規作成画面の長さの初期値に引き継ぎます（getNovelCreateDefaults）。",
request: z.object({
character_ids: z.array(z.number().int().positive()).min(1).max(16),
length_tier: z.enum(["scene", "short", "medium", "long"]),
target_chars: z.number().int().positive().max(10000000).nullable(),
theme: z.string().max(50),
seed: z.string().trim().max(4000),
// 文体見本: 作成フォームの設定ステップでも
// 入力できるようにし、作成時点から保存する。これまでは作品設定シートで
// しか入れられず、レビュー中に保存すると構造項目も一緒に送られて構想が
// 作り直されていた。保存先は updateNovelSettings と同じ style_sample 列。
style_sample: z.string().max(20000).optional(),
style_preset: z.enum(["objective", "emotional", "subjective", "minimal"]),
viewpoint_name: z.string().trim().max(100),
viewpoint_person: z.enum(["first", "third"]).optional(),
skip_review: z.boolean(),
skip_polish: z.boolean().optional(),
engine: z.string().max(20),
model: novelModelSchema,
...intervalShape,
}),
response: z.object({ novel_id: z.number()}),
async handler(ctx, args) {
const db = getDb(ctx);
if (!(NOVEL_THEMES as readonly string[]).includes(args.theme)) throw new Error("テーマの指定が正しくありません");
validateInterval(args);
if (args.skip_review && args.length_tier!== "scene" && args.interval_kind === undefined) {
throw new Error("構想レビューをスキップする場合は生成間隔の指定が必須です");
}
const chars = [];
for (const id of args.character_ids) {
const c = await findCharacter(db, id);
if (!c) throw new Error("選択したキャラクターが見つかりません");
chars.push(c);
}
const viewpointName = args.viewpoint_name;
const viewpointPerson = creationPerson(args.style_preset, viewpointName);
const ins = await db
.insert(schema.novels)
.values({
title: "",
status: "planning",
lengthTier: args.length_tier,
targetChars: args.target_chars,
theme: args.theme,
seed: args.seed,
styleSample: args.style_sample ?? "",
stylePreset: args.style_preset,
viewpointName,
viewpointPerson,
skipReview: args.skip_review? 1: 0,
skipPolish: args.skip_polish? 1: 0,
...sanitizeNovelAi(args.engine, args.model),
intervalKind: args.length_tier === "scene"? "immediate": args.interval_kind,
intervalMinutes: args.interval_minutes,
weeklyWeekdays: JSON.stringify(args.weekly_weekdays),
weeklyTime: args.weekly_time,
})
.returning({ id: schema.novels.id});
const novelId = ins[0]!.id;
// 次回の新規作成で長さだけを引き継ぐため、今回選んだ長さを覚える。
await setMeta(
  db,
  NOVEL_LAST_CREATE_LENGTH_KEY,
  JSON.stringify({ length_tier: args.length_tier, target_chars: args.target_chars }),
);
// 入力途中の控えが今回の作成内容（選択キャラと物語の種）と一致する
// 場合は、送信済みの入力として控えを消す。作成の応答が画面へ届か
// ないまま生成が始まっても、入力画面へ戻った時に送信済みの内容が
// 残って「送れたのか分からない」状態にならないようにするため。
// 一致しない控え（画面以外からの作成など）は消さない。
{
  const rawDraft = await getMeta(db, NOVEL_INPUT_DRAFT_META_KEY);
  if (rawDraft) {
    try {
      const draft = JSON.parse(rawDraft) as { characterIds?: unknown; seed?: unknown };
      const draftIds = Array.isArray(draft.characterIds)
        ? draft.characterIds.filter((v): v is number => typeof v === "number")
        : [];
      const sameIds =
        draftIds.length === args.character_ids.length &&
        [...draftIds].sort((a, b) => a - b).every((id, i) => id === [...args.character_ids].sort((a, b) => a - b)[i]);
      if (sameIds && typeof draft.seed === "string" && draft.seed.trim() === args.seed.trim()) {
        await setMeta(db, NOVEL_INPUT_DRAFT_META_KEY, "");
      }
    } catch {
      // 壊れた控えはそのままにする（読み戻し側で空として扱う）。
    }
  }
}
for (let i = 0; i < args.character_ids.length; i++) {
await db
.insert(schema.novelMainCharacters)
.values({ novelId, characterId: args.character_ids[i]!, sortOrder: i});
}
// 二段構えの前段: 構想生成の前に事前リサーチを入れ、結果を作品メモに
// 入れてから構想生成へ進む（finishResearch の pre_plan）。
await startPreResearch(db, novelId);
ctx.invalidateQueries();
// 事前リサーチの開始は投入時点で仲介を起こす（予備の巡回待ちにしない）。
await runSignalAll(ctx, db);
return { novel_id: novelId};
},
}),

// 作品ページの段階表示: 作品ページを開いた時、
// 全部の読み込みを待たず、まず上部（タイトル・状態・本文への導線・表紙の
// 枠）を表示して操作できるようにし、構想・作品メモ・執筆用資料・推敲・
// レビューなど残りは読み込み次第その下へ表示する。そのため取得を
// getNovelHeader（上部だけ、軽い）と getNovelDetail（残り）に分ける。
// どちらも表示に要る列だけを読み、並行に取得する。本文・要約・推敲前の
// 本文・生成プロンプト・生レスポンスは作品ページでは読まない（推敲前の
// 本文は開いた時だけ getNovelPolishBeforeBody で取る）。目次・本文ページ
// は従来通り getNovel（本文込み）を使う。
getNovelHeader: defineAction({
  description:
    "小説の作品ページ上部だけを返します（タイトル・状態・長さ区分／テーマ／文体・メインキャラ名・進捗と本文文字数・最後に読んだ章・表紙URL・生成中の仕事の種類）。作品ページを開いた直後の表示用で、構想・メモ・本文などは含みません（残りは getNovelDetail）。開いた作品は最近読んだ順の並び替えに使うため最終閲覧時刻を更新し、あわせてその作品の完成通知（あれば）を消します。",
  request: z.object({ novel_id: novelIdArg }),
  response: z.object({
    novel: z.object({
      id: z.number(),
      title: z.string(),
      status: z.string(),
      length_tier: z.string(),
      theme: z.string(),
      style_label: z.string(),
      skip_review: z.boolean(),
      skip_polish: z.boolean(),
      is_favorite: z.boolean(),
      next_run_at: z.string().nullable(),
      body_chars: z.number(),
      done_scenes: z.number(),
      total_scenes: z.number(),
      // 本文欄に出す章（最後に読んだ章、無ければ第1章）。章が無い作品は null。
      last_read_chapter: z.object({ chapter_no: z.number(), title: z.string() }).nullable(),
      cover_url: z.string().nullable(),
      cover_thumb_url: z.string().nullable(),
    }),
    main_character_names: z.array(z.string()),
    // 生成中の仕事の種類（無ければ空）。表紙欄の「生成中」表示に使う。
    work_kind: z.string(),
  }),
  async handler(ctx, args) {
    const db = getDb(ctx);
    const rows = await db
      .select({
        id: schema.novels.id,
        title: schema.novels.title,
        status: schema.novels.status,
        lengthTier: schema.novels.lengthTier,
        theme: schema.novels.theme,
        stylePreset: schema.novels.stylePreset,
        viewpointName: schema.novels.viewpointName,
        skipReview: schema.novels.skipReview,
        skipPolish: schema.novels.skipPolish,
        isFavorite: schema.novels.isFavorite,
        nextRunAt: schema.novels.nextRunAt,
        lastReadChapterNo: schema.novels.lastReadChapterNo,
        coverBlobKey: schema.novels.coverBlobKey,
        coverThumbBlobKey: schema.novels.coverThumbBlobKey,
      })
      .from(schema.novels)
      .where(eq(schema.novels.id, args.novel_id))
      .limit(1);
    const novel = rows[0];
    if (!novel) throw new Error("作品が見つかりません");
    const [, sceneAgg, mains, chapterRows, workRows, coverUrl, coverThumbUrl] = await Promise.all([
      // 作品ページを開いたら完成通知は消す（×ボタンでも消せる。
      // それまでは小説タブを開いても通知は残る）。
      updateNovel(db, novel.id, { lastViewedAt: new Date(), completionNotice: 0 }),
      // 進捗と本文文字数は集計だけ（カバリング索引で済み、本文は読まない）。
      db
        .select({
          total: sql<number>`count(*)`,
          done: sql<number>`sum(case when ${schema.novelScenes.status} = 'done' then 1 else 0 end)`,
          bodyChars: sql<number>`coalesce(sum(case when ${schema.novelScenes.status} = 'done' then length(${schema.novelScenes.body}) else 0 end), 0)`,
        })
        .from(schema.novelScenes)
        .where(eq(schema.novelScenes.novelId, novel.id)),
      mainCharactersOut(db, novel.id),
      db
        .select({ chapterNo: schema.novelChapters.chapterNo, title: schema.novelChapters.title })
        .from(schema.novelChapters)
        .where(eq(schema.novelChapters.novelId, novel.id))
        .orderBy(asc(schema.novelChapters.chapterNo)),
      db
        .select({ kind: schema.novelWorkItems.kind })
        .from(schema.novelWorkItems)
        .where(
          and(
            eq(schema.novelWorkItems.novelId, novel.id),
            inArray(schema.novelWorkItems.status, ["pending", "processing", "auth_wait", "rate_wait"]),
          ),
        )
        .orderBy(asc(schema.novelWorkItems.id))
        .limit(1),
      novel.coverBlobKey ? ctx.blobs.getUrl(novel.coverBlobKey).catch(() => null) : Promise.resolve(null),
      novel.coverThumbBlobKey
        ? ctx.blobs.getUrl(novel.coverThumbBlobKey).catch(() => null)
        : Promise.resolve(null),
    ]);
    const agg = sceneAgg[0];
    const lastRead =
      chapterRows.find((ch) => ch.chapterNo === novel.lastReadChapterNo) ?? chapterRows[0] ?? null;
    const preset = novelStyle(novel.stylePreset, novel.viewpointName);
    return {
      novel: {
        id: novel.id,
        title: novel.title,
        status: novel.status,
        length_tier: novel.lengthTier,
        theme: novel.theme,
        style_label: preset.label,
        skip_review: novel.skipReview === 1,
        skip_polish: novel.skipPolish === 1,
        is_favorite: novel.isFavorite === 1,
        next_run_at: novel.nextRunAt ? novel.nextRunAt.toISOString() : null,
        body_chars: agg?.bodyChars ?? 0,
        done_scenes: agg?.done ?? 0,
        total_scenes: agg?.total ?? 0,
        last_read_chapter: lastRead ? { chapter_no: lastRead.chapterNo, title: lastRead.title } : null,
        cover_url: coverUrl,
        cover_thumb_url: coverThumbUrl,
      },
      main_character_names: mains.map((m) => m.name),
      work_kind: workRows[0]?.kind ?? "",
    };
  },
}),

getNovelDetail: defineAction({
  description:
    "小説の作品ページの上部以外（紹介文・生成状態と失敗の記録・構想と版一覧・構想レビュー履歴・作品メモと履歴・執筆用資料・文体見本・推敲履歴・作品レビュー履歴と選べる登場キャラ・章とシーンの目録・生成条件スナップショット・作品設定に要る項目）を返します。作品ページを開いた後、上部の表示に続けて読み込むためのもので、シーン本文・要約・推敲前の本文は含みません（推敲前の本文は getNovelPolishBeforeBody、本文は getNovel）。",
  request: z.object({ novel_id: novelIdArg }),
  response: z.object({
    novel: z.object({
      id: z.number(),
      title: z.string(),
      status: z.string(),
      length_tier: z.string(),
      target_chars: z.number().nullable(),
      theme: z.string(),
      seed: z.string(),
      viewpoint_name: z.string(),
      style_preset: z.string(),
      skip_review: z.boolean(),
      skip_polish: z.boolean(),
      ever_confirmed: z.boolean(),
      engine: z.string(),
      model: z.string(),
      interval_kind: z.string(),
      interval_minutes: z.number().nullable(),
      weekly_weekdays: z.array(z.number()),
      weekly_time: z.string(),
      next_run_at: z.string().nullable(),
      is_favorite: z.boolean(),
      fail_stage: z.string(),
      fail_target: z.string(),
      fail_reason: z.string(),
      fail_detail: z.string(),
      needs_attention: z.boolean(),
      skip_available: z.boolean(),
      retry_wait: z.boolean(),
      polish_stage: z.string(),
      material_text: z.string(),
      style_sample: z.string(),
      style_design: z.string(),
      blurb: z.string(),
      cover_url: z.string().nullable(),
      cover_thumb_url: z.string().nullable(),
    }),
    main_characters: z.array(z.object({ character_id: z.number(), name: z.string(), exists: z.boolean() })),
    missing_characters: z.array(z.object({ character_id: z.number(), name: z.string(), kind: z.string() })),
    current_plan: z
      .object({
        id: z.number(),
        version: z.number(),
        created_at: z.string(),
        memo_version_applied: z.number(),
        data: planDataShape,
      })
      .nullable(),
    plan_versions: z.array(z.object({ version: z.number(), title: z.string(), created_at: z.string() })),
    reviews: z.array(
      z.object({
        id: z.number(),
        kind: z.string(),
        from_version: z.number(),
        to_version: z.number().nullable(),
        feedback: z.string(),
        intent: z.string(),
        diff: z.array(z.object({ item: z.string(), change: z.string(), before: z.string(), after: z.string() })),
        created_at: z.string(),
      }),
    ),
    memo: memoShape,
    frozen_memo: memoShape.nullable(),
    memo_history: z.array(
      z.object({
        version: z.number(),
        change_kind: z.string(),
        intent: z.string(),
        diff_summary: z.string(),
        created_at: z.string(),
      }),
    ),
    chapters: z.array(z.object({ id: z.number(), chapter_no: z.number(), title: z.string() })),
    scenes: z.array(
      z.object({
        id: z.number(),
        scene_no: z.number(),
        chapter_id: z.number().nullable(),
        purpose: z.string(),
        status: z.string(),
      }),
    ),
    polish_records: z.array(
      z.object({
        id: z.number(),
        stage: z.string(),
        scene_id: z.number().nullable(),
        scene_no: z.number().nullable(),
        chapter_no: z.number().nullable(),
        intent: z.string(),
        detail: z.string(),
        has_before_body: z.boolean(),
        created_at: z.string(),
      }),
    ),
    work_reviews: z.array(
      z.object({
        id: z.number(),
        verdict: z.string(),
        feedback: z.string(),
        character_id: z.number().nullable(),
        character_name: z.string(),
        scene_id: z.number().nullable(),
        scene_no: z.number().nullable(),
        linked_review_id: z.number().nullable(),
        linked_review_status: z.string(),
        linked_review_intent: z.string(),
        created_at: z.string(),
      }),
    ),
    reviewable_characters: z.array(z.object({ character_id: z.number(), name: z.string(), kind: z.string() })),
    work: workShape,
    snapshot: z.object({ engine_label: z.string(), character_names: z.array(z.string()) }).nullable(),
  }),
  async handler(ctx, args) {
    const db = getDb(ctx);
    const rows = await db
      .select({
        id: schema.novels.id,
        title: schema.novels.title,
        status: schema.novels.status,
        lengthTier: schema.novels.lengthTier,
        targetChars: schema.novels.targetChars,
        theme: schema.novels.theme,
        seed: schema.novels.seed,
        viewpointName: schema.novels.viewpointName,
        stylePreset: schema.novels.stylePreset,
        skipReview: schema.novels.skipReview,
        skipPolish: schema.novels.skipPolish,
        everConfirmed: schema.novels.everConfirmed,
        engine: schema.novels.engine,
        model: schema.novels.model,
        intervalKind: schema.novels.intervalKind,
        intervalMinutes: schema.novels.intervalMinutes,
        weeklyWeekdays: schema.novels.weeklyWeekdays,
        weeklyTime: schema.novels.weeklyTime,
        nextRunAt: schema.novels.nextRunAt,
        isFavorite: schema.novels.isFavorite,
        failStage: schema.novels.failStage,
        failTarget: schema.novels.failTarget,
        failReason: schema.novels.failReason,
        failDetail: schema.novels.failDetail,
        needsAttention: schema.novels.needsAttention,
        polishStage: schema.novels.polishStage,
        materialText: schema.novels.materialText,
        styleSample: schema.novels.styleSample,
        styleDesign: schema.novels.styleDesign,
        blurb: schema.novels.blurb,
        coverBlobKey: schema.novels.coverBlobKey,
        coverThumbBlobKey: schema.novels.coverThumbBlobKey,
        currentPlanId: schema.novels.currentPlanId,
        confirmedPlanId: schema.novels.confirmedPlanId,
        frozenMemoVersion: schema.novels.frozenMemoVersion,
      })
      .from(schema.novels)
      .where(eq(schema.novels.id, args.novel_id))
      .limit(1);
    const novel = rows[0];
    if (!novel) throw new Error("作品が見つかりません");
    const [
      mains,
      missing,
      currentPlan,
      versionRows,
      reviewRows,
      latestMemoRows,
      frozenMemoRows,
      memoHistoryRows,
      chapterRows,
      sceneRows,
      polishRows,
      workReviewRows,
      reviewable,
      work,
      snapRows,
      coverUrl,
      coverThumbUrl,
    ] = await Promise.all([
      mainCharactersOut(db, novel.id),
      missingCharactersOut(db, novel),
      planOut(db, novel.currentPlanId),
      db
        .select({
          version: schema.novelPlans.version,
          titleDraft: schema.novelPlans.titleDraft,
          createdAt: schema.novelPlans.createdAt,
        })
        .from(schema.novelPlans)
        .where(eq(schema.novelPlans.novelId, novel.id))
        .orderBy(asc(schema.novelPlans.version)),
      db
        .select({
          id: schema.novelPlanReviews.id,
          kind: schema.novelPlanReviews.kind,
          fromVersion: schema.novelPlanReviews.fromVersion,
          toVersion: schema.novelPlanReviews.toVersion,
          feedback: schema.novelPlanReviews.feedback,
          intent: schema.novelPlanReviews.intent,
          diffJson: schema.novelPlanReviews.diffJson,
          createdAt: schema.novelPlanReviews.createdAt,
        })
        .from(schema.novelPlanReviews)
        .where(eq(schema.novelPlanReviews.novelId, novel.id))
        .orderBy(asc(schema.novelPlanReviews.id)),
      db
        .select({ version: schema.novelMemos.version, itemsJson: schema.novelMemos.itemsJson })
        .from(schema.novelMemos)
        .where(eq(schema.novelMemos.novelId, novel.id))
        .orderBy(desc(schema.novelMemos.version))
        .limit(1),
      novel.frozenMemoVersion == null || novel.frozenMemoVersion <= 0
        ? Promise.resolve([] as { itemsJson: string }[])
        : db
            .select({ itemsJson: schema.novelMemos.itemsJson })
            .from(schema.novelMemos)
            .where(
              and(
                eq(schema.novelMemos.novelId, novel.id),
                eq(schema.novelMemos.version, novel.frozenMemoVersion),
              ),
            )
            .limit(1),
      db
        .select({
          version: schema.novelMemos.version,
          changeKind: schema.novelMemos.changeKind,
          intent: schema.novelMemos.intent,
          diffSummary: schema.novelMemos.diffSummary,
          createdAt: schema.novelMemos.createdAt,
        })
        .from(schema.novelMemos)
        .where(eq(schema.novelMemos.novelId, novel.id))
        .orderBy(asc(schema.novelMemos.version)),
      db
        .select({
          id: schema.novelChapters.id,
          chapterNo: schema.novelChapters.chapterNo,
          title: schema.novelChapters.title,
        })
        .from(schema.novelChapters)
        .where(eq(schema.novelChapters.novelId, novel.id))
        .orderBy(asc(schema.novelChapters.chapterNo)),
      // シーンは目録だけ（本文・要約・プロンプトは読まない）。purpose は
      // 作品レビューの対象シーン選択に出すため design_json から抜く。
      db
        .select({
          id: schema.novelScenes.id,
          sceneNo: schema.novelScenes.sceneNo,
          chapterId: schema.novelScenes.chapterId,
          status: schema.novelScenes.status,
          purpose: sql<string>`coalesce(json_extract(${schema.novelScenes.designJson}, '$.purpose'), '')`,
        })
        .from(schema.novelScenes)
        .where(eq(schema.novelScenes.novelId, novel.id))
        .orderBy(asc(schema.novelScenes.sceneNo)),
      // 推敲履歴は before_body（修正前の本文）を読まず、有無だけ返す。
      // 本文は開いた時に getNovelPolishBeforeBody で取る。
      db
        .select({
          id: schema.novelPolishRecords.id,
          stage: schema.novelPolishRecords.stage,
          sceneId: schema.novelPolishRecords.sceneId,
          chapterNo: schema.novelPolishRecords.chapterNo,
          intent: schema.novelPolishRecords.intent,
          detail: schema.novelPolishRecords.detail,
          hasBeforeBody: sql<number>`case when length(${schema.novelPolishRecords.beforeBody}) > 0 then 1 else 0 end`,
          createdAt: schema.novelPolishRecords.createdAt,
        })
        .from(schema.novelPolishRecords)
        .where(eq(schema.novelPolishRecords.novelId, novel.id))
        .orderBy(asc(schema.novelPolishRecords.id)),
      db
        .select({
          id: schema.novelWorkReviews.id,
          verdict: schema.novelWorkReviews.verdict,
          feedback: schema.novelWorkReviews.feedback,
          characterId: schema.novelWorkReviews.characterId,
          characterName: schema.novelWorkReviews.characterName,
          sceneId: schema.novelWorkReviews.sceneId,
          sceneNo: schema.novelWorkReviews.sceneNo,
          linkedReviewId: schema.novelWorkReviews.linkedReviewId,
          createdAt: schema.novelWorkReviews.createdAt,
        })
        .from(schema.novelWorkReviews)
        .where(eq(schema.novelWorkReviews.novelId, novel.id))
        .orderBy(asc(schema.novelWorkReviews.id)),
      reviewableCharacters(db, novel),
      workOut(db, novel.id),
      // スナップショットは表示用の名前だけ抜く（settings_json にはキャラ
      // 設定の全文が入っているため、そのまま読まない）。
      db
        .select({
          engine: schema.novelSnapshots.engine,
          model: schema.novelSnapshots.model,
          namesJson: sql<string>`coalesce((select json_group_array(json_extract(value, '$.name')) from json_each(${schema.novelSnapshots.settingsJson})), '[]')`,
        })
        .from(schema.novelSnapshots)
        .where(eq(schema.novelSnapshots.novelId, novel.id))
        .limit(1),
      novel.coverBlobKey ? ctx.blobs.getUrl(novel.coverBlobKey).catch(() => null) : Promise.resolve(null),
      novel.coverThumbBlobKey
        ? ctx.blobs.getUrl(novel.coverThumbBlobKey).catch(() => null)
        : Promise.resolve(null),
    ]);
    // 作品レビューに紐付いたキャラ設定レビューの状態・意図はまとめて引く。
    const linkedIds = [
      ...new Set(workReviewRows.map((r) => r.linkedReviewId).filter((id): id is number => id != null)),
    ];
    const linkedRows = linkedIds.length
      ? await db
          .select({ id: schema.reviews.id, status: schema.reviews.status, intent: schema.reviews.intent })
          .from(schema.reviews)
          .where(inArray(schema.reviews.id, linkedIds))
      : [];
    const linkedById = new Map(linkedRows.map((r) => [r.id, r]));
    const sceneNoById = new Map(sceneRows.map((s) => [s.id, s.sceneNo]));
    const latestMemo = latestMemoRows[0];
    const snap = snapRows[0];
    return {
      novel: {
        id: novel.id,
        title: novel.title,
        status: novel.status,
        length_tier: novel.lengthTier,
        target_chars: novel.targetChars,
        theme: novel.theme,
        seed: novel.seed,
        viewpoint_name: novel.viewpointName,
        style_preset: novel.stylePreset,
        skip_review: novel.skipReview === 1,
        skip_polish: novel.skipPolish === 1,
        ever_confirmed: novel.everConfirmed === 1,
        engine: novel.engine,
        model: novel.model,
        interval_kind: novel.intervalKind,
        interval_minutes: novel.intervalMinutes,
        weekly_weekdays: parseJsonArraySafe<number>(novel.weeklyWeekdays),
        weekly_time: novel.weeklyTime,
        next_run_at: novel.nextRunAt ? novel.nextRunAt.toISOString() : null,
        is_favorite: novel.isFavorite === 1,
        fail_stage: novel.failStage,
        fail_target: novel.failTarget,
        fail_reason: novel.failReason,
        fail_detail: novel.failDetail,
        needs_attention: novel.needsAttention === 1,
        skip_available: novel.needsAttention === 1 && SKIPPABLE_NOVEL_STAGES.has(novel.failStage),
        retry_wait: !work && novel.needsAttention === 0 && novel.failStage !== "",
        polish_stage: novel.polishStage,
        material_text: novel.materialText,
        style_sample: novel.styleSample,
        style_design: novel.styleDesign,
        blurb: novel.blurb,
        cover_url: coverUrl,
        cover_thumb_url: coverThumbUrl,
      },
      main_characters: mains,
      missing_characters: missing,
      current_plan: currentPlan,
      plan_versions: versionRows.map((v) => ({
        version: v.version,
        title: v.titleDraft,
        created_at: v.createdAt.toISOString(),
      })),
      reviews: reviewRows.map((r) => ({
        id: r.id,
        kind: r.kind,
        from_version: r.fromVersion,
        to_version: r.toVersion,
        feedback: r.feedback,
        intent: r.intent,
        diff: parseJsonArraySafe<{ item: string; change: string; before: string; after: string }>(r.diffJson),
        created_at: r.createdAt.toISOString(),
      })),
      memo: memoOut(latestMemo?.version ?? 0, latestMemo?.itemsJson ?? null),
      frozen_memo:
        novel.frozenMemoVersion == null
          ? null
          : memoOut(novel.frozenMemoVersion, frozenMemoRows[0]?.itemsJson ?? null),
      memo_history: memoHistoryRows.map((m) => ({
        version: m.version,
        change_kind: m.changeKind,
        intent: m.intent,
        diff_summary: m.diffSummary,
        created_at: m.createdAt.toISOString(),
      })),
      chapters: chapterRows.map((c) => ({ id: c.id, chapter_no: c.chapterNo, title: c.title })),
      scenes: sceneRows.map((s) => ({
        id: s.id,
        scene_no: s.sceneNo,
        chapter_id: s.chapterId,
        purpose: typeof s.purpose === "string" ? s.purpose : "",
        status: s.status,
      })),
      polish_records: polishRows.map((r) => ({
        id: r.id,
        stage: r.stage,
        scene_id: r.sceneId,
        scene_no: r.sceneId != null ? (sceneNoById.get(r.sceneId) ?? null) : null,
        chapter_no: r.chapterNo,
        intent: r.intent,
        detail: r.detail,
        has_before_body: r.hasBeforeBody === 1,
        created_at: r.createdAt.toISOString(),
      })),
      work_reviews: workReviewRows.map((r) => {
        const linked = r.linkedReviewId != null ? linkedById.get(r.linkedReviewId) : undefined;
        return {
          id: r.id,
          verdict: r.verdict,
          feedback: r.feedback,
          character_id: r.characterId,
          character_name: r.characterName,
          scene_id: r.sceneId,
          scene_no: r.sceneNo,
          linked_review_id: r.linkedReviewId,
          linked_review_status: linked?.status ?? "",
          linked_review_intent: linked?.intent ?? "",
          created_at: r.createdAt.toISOString(),
        };
      }),
      reviewable_characters: reviewable,
      work,
      snapshot: snap
        ? {
            engine_label: replyAiLabel(normalizeReplyAi(snap.engine, snap.model)),
            character_names: parseJsonArraySafe<string>(snap.namesJson).filter(
              (n): n is string => typeof n === "string",
            ),
          }
        : null,
    };
  },
}),

getNovelPolishBeforeBody: defineAction({
  description:
    "推敲履歴1件の修正前の本文を返します。作品ページの推敲履歴で「修正前の本文」を開いた時にだけ取得します（作品ページの初回読み込みでは本文を読まないため）。",
  request: z.object({ novel_id: novelIdArg, record_id: z.number().int().positive() }),
  response: z.object({ before_body: z.string() }),
  async handler(ctx, args) {
    const db = getDb(ctx);
    const rows = await db
      .select({ beforeBody: schema.novelPolishRecords.beforeBody })
      .from(schema.novelPolishRecords)
      .where(
        and(
          eq(schema.novelPolishRecords.id, args.record_id),
          eq(schema.novelPolishRecords.novelId, args.novel_id),
        ),
      )
      .limit(1);
    const row = rows[0];
    if (!row) throw new Error("推敲履歴が見つかりません");
    return { before_body: row.beforeBody };
  },
}),

getNovel: defineAction({
description:
"小説の作品詳細を返します。作品情報（完成時の紹介文 blurb を含む）・現在の構想（版・登場キャラ一覧・シーン割り）・構想の版一覧・レビュー履歴・作品メモ（最新版と履歴）・章とシーン（本文と要約）・推敲履歴・生成条件スナップショット・失敗の記録・削除されたキャラの一覧を含みます。あわせて、完成作品へのレビュー履歴（work_reviews）と、作品レビューで選べる登場登録キャラ（reviewable_characters。この小説限りの未登録キャラは含みません）も返します。開いた作品は最近読んだ順の並び替えに使うため最終閲覧時刻を更新し、あわせてその作品の完成通知（あれば）を消します。本文ページの表示オプション（reader_display_mode: normal / detail / json）と文字の向き（reader_orientation: horizontal / vertical）と改行の空き（reader_blank_line_mode: as_is=そのまま / spaced=空行が無い改行に空行を1行入れる / compact=1行の空行を詰める。2行以上空いている所はどの方法でもそのまま）とフォント・文字サイズ（px）・行間（文字サイズに対する倍率）も返します。フォント・文字サイズ・行間は文字の向き（横書き／縦書き）ごとに別々に保持され、reader_typography.horizontal / reader_typography.vertical に両向き分が入ります（reader_font / reader_font_size / reader_line_height は現在の向きの値です）。これらはデバイスごとに保持されるため、device_key（端末側で作るデバイス識別子のハッシュ）を渡すとそのデバイスの値を返し、デバイス別の値が無い端末では従来の全体共通の値を返します。向き別の値が無い組み合わせでは、向き分け前の値を両向きの初期値として返します。未設定のデバイスでは向きは縦書き、改行の空きはそのまま、フォント・文字サイズ・行間は縦書き用がしっぽり明朝・18px・1.8、横書き用が標準・16px・1.6 です。あわせて、最後に読んだ章（novel.last_read_chapter_no）・最後に本文ページを開いた時刻（novel.last_read_at。未読は null）・縦書きで最後に見ていたページの位置（novel.last_read_anchor。ページ先頭の文の記録で、目次の「続きから読む」の復帰先に使う。未記録は null）も返します。",
request: z.object({ novel_id: novelIdArg, device_key: deviceKeyArg}),
response: z.object({
novel: z.object({
id: z.number(),
title: z.string(),
title_edited: z.boolean(),
status: z.string(),
length_tier: z.string(),
target_chars: z.number().nullable(),
theme: z.string(),
seed: z.string(),
style_preset: z.string(),
style_label: z.string(),
viewpoint_name: z.string(),
viewpoint_person: z.string(),
skip_review: z.boolean(),
skip_polish: z.boolean(),
ever_confirmed: z.boolean(),
engine: z.string(),
model: z.string(),
interval_kind: z.string(),
interval_minutes: z.number().nullable(),
weekly_weekdays: z.array(z.number()),
weekly_time: z.string(),
next_run_at: z.string().nullable(),
is_favorite: z.boolean(),
fail_stage: z.string(),
fail_target: z.string(),
fail_reason: z.string(),
fail_detail: z.string(),
needs_attention: z.boolean(),
retry_wait: z.boolean(),
polish_stage: z.string(),
material_text: z.string(),
style_sample: z.string(),
style_design: z.string(),
blurb: z.string(),
cover_url: z.string().nullable(),
cover_thumb_url: z.string().nullable(),
body_chars: z.number(),
last_read_chapter_no: z.number().nullable(),
// 最後に本文ページを開いた時刻（未読は null）と、縦書きで最後に見て
// いたページの位置（ページ先頭の文の記録。未記録は null）。
last_read_at: z.string().nullable(),
last_read_anchor: z
.object({
chapter_no: z.number().nullable(),
item_index: z.number(),
char_offset: z.number(),
global_offset: z.number(),
snippet: z.string(),
page: z.number().int().positive().optional(),
total_pages: z.number().int().positive().optional(),
progress_known: z.boolean().optional(),
})
.nullable(),
created_at: z.string(),
finished_at: z.string().nullable(),
}),
main_characters: z.array(z.object({ character_id: z.number(), name: z.string(), exists: z.boolean()})),
missing_characters: z.array(z.object({ character_id: z.number(), name: z.string(), kind: z.string()})),
current_plan: z
.object({
id: z.number(),
version: z.number(),
created_at: z.string(),
memo_version_applied: z.number(),
data: planDataShape,
})
.nullable(),
confirmed_plan_id: z.number().nullable(),
plan_versions: z.array(z.object({ version: z.number(), title: z.string(), created_at: z.string()})),
reviews: z.array(
z.object({
id: z.number(),
kind: z.string(),
from_version: z.number(),
to_version: z.number().nullable(),
feedback: z.string(),
intent: z.string(),
diff: z.array(z.object({ item: z.string(), change: z.string(), before: z.string(), after: z.string()})),
created_at: z.string(),
}),
),
memo: z.object({
version: z.number(),
items: z.array(z.object({ id: z.string(), heading: z.string(), body: z.string(), source: z.string(), origin: z.string()})),
total_chars: z.number(),
}),
// 確定時のメモ（確定前メモの凍結版、読み取り専用）。未確定の作品では null。
frozen_memo: z
.object({
version: z.number(),
items: z.array(z.object({ id: z.string(), heading: z.string(), body: z.string(), source: z.string(), origin: z.string()})),
total_chars: z.number(),
})
.nullable(),
memo_history: z.array(
z.object({ version: z.number(), change_kind: z.string(), intent: z.string(), diff_summary: z.string(), created_at: z.string()}),
),
chapters: z.array(
z.object({ id: z.number(), chapter_no: z.number(), title: z.string(), design: z.string(), summary: z.string()}),
),
scenes: z.array(
z.object({
id: z.number(),
scene_no: z.number(),
chapter_id: z.number().nullable(),
purpose: z.string(),
characters: z.array(z.string()),
place_time: z.string(),
turning_point: z.string(),
target_chars: z.number(),
narrator_belief: z.string(),
pending_errand: z.string(),
timeline: z.string().optional(),
source_facts: z.string().optional(),
present_surroundings: z.string(),
character_drive: z.string(),
relationship_shift: z.string(),
pace: z.string(),
body: z.string(),
summary: z.string(),
status: z.string(),
attempts: z.number(),
generated_at: z.string().nullable(),
}),
),
polish_records: z.array(
z.object({
id: z.number(),
stage: z.string(),
scene_id: z.number().nullable(),
scene_no: z.number().nullable(),
chapter_no: z.number().nullable(),
intent: z.string(),
detail: z.string(),
before_body: z.string(),
created_at: z.string(),
}),
),
work_reviews: z.array(
z.object({
id: z.number(),
verdict: z.string(),
feedback: z.string(),
character_id: z.number().nullable(),
character_name: z.string(),
scene_id: z.number().nullable(),
scene_no: z.number().nullable(),
linked_review_id: z.number().nullable(),
linked_review_status: z.string(),
linked_review_intent: z.string(),
created_at: z.string(),
}),
),
reviewable_characters: z.array(
z.object({ character_id: z.number(), name: z.string(), kind: z.string()}),
),
work: workShape,
snapshot: z.object({ engine_label: z.string(), character_names: z.array(z.string())}).nullable(),
// 本文ページの表示オプション（保存済みの選択。未設定は normal）。
reader_display_mode: z.enum(READER_DISPLAY_MODES),
// 本文ページの文字の向き（保存済みの選択。未設定は vertical）。
reader_orientation: z.enum(READER_ORIENTATIONS),
// 本文ページの改行の空き（保存済みの選択。未設定は as_is）。
reader_blank_line_mode: z.enum(READER_BLANK_LINE_MODES),
// 本文ページのフォント・文字サイズ・行間（現在の向きの値。未設定時の
// 既定値は向きごとで、縦書きは shippori_mincho / 18 / 1.8、
// 横書きは default / 16 / 1.6）。
reader_font: z.enum(READER_FONTS),
reader_font_size: z.number().int().min(12).max(24),
reader_line_height: z.number().min(1.4).max(2.6),
// フォント・文字サイズ・行間の横書き用／縦書き用（デバイス×向きごと）。
reader_typography: z.object({
horizontal: readerTypographyOutSchema,
vertical: readerTypographyOutSchema,
}),
}),
async handler(ctx, args) {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
// 目次・本文ページを開いたら完成通知は消す（×ボタンでも消せる。
// それまでは小説タブを開いても通知は残る）。
await updateNovel(db, novel.id, { lastViewedAt: new Date(), completionNotice: 0});
const mains = await novelMainCharacters(db, novel.id);
const mainOut = [];
for (const m of mains) {
const c = await findCharacter(db, m.characterId);
mainOut.push({ character_id: m.characterId, name: c? c.displayName: "（削除済みのキャラクター）", exists:!!c});
}
const missing = await missingCharacters(db, novel);
const currentPlan = await planOut(db, novel.currentPlanId);
const versionRows = await db
.select()
.from(schema.novelPlans)
.where(eq(schema.novelPlans.novelId, novel.id))
.orderBy(asc(schema.novelPlans.version));
const reviewRows = await db
.select()
.from(schema.novelPlanReviews)
.where(eq(schema.novelPlanReviews.novelId, novel.id))
.orderBy(asc(schema.novelPlanReviews.id));
const memo = await getLatestMemo(db, novel.id);
const memoItems = memoItemsOf(memo);
const memoRows = await db
.select()
.from(schema.novelMemos)
.where(eq(schema.novelMemos.novelId, novel.id))
.orderBy(asc(schema.novelMemos.version));
const chapterRows = await db
.select()
.from(schema.novelChapters)
.where(eq(schema.novelChapters.novelId, novel.id))
.orderBy(asc(schema.novelChapters.chapterNo));
const sceneRows = await db
.select()
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novel.id))
.orderBy(asc(schema.novelScenes.sceneNo));
const polishRows = await db
.select()
.from(schema.novelPolishRecords)
.where(eq(schema.novelPolishRecords.novelId, novel.id))
.orderBy(asc(schema.novelPolishRecords.id));
const sceneNoById = new Map(sceneRows.map((s) => [s.id, s.sceneNo]));
const work = await unfinishedWork(db, novel.id);
const snapRows = await db.select().from(schema.novelSnapshots).where(eq(schema.novelSnapshots.novelId, novel.id));
const snap = snapRows[0];
const preset = novelStyle(novel.stylePreset, novel.viewpointName);
const readerSettings = await getReaderSettings(db, args.device_key);
const readerDisplayMode = readerSettings.displayMode;
const readerOrientation = readerSettings.orientation;
const readerBlankLineMode = readerSettings.blankLineMode;
const readerTypography = readerSettings.typography;
const currentTypography = readerTypography[readerOrientation];
const readerFont = currentTypography.font;
const readerFontSize = currentTypography.font_size;
const readerLineHeight = currentTypography.line_height;
return {
novel: {
id: novel.id,
title: novel.title,
title_edited: novel.titleEdited === 1,
status: novel.status,
length_tier: novel.lengthTier,
target_chars: novel.targetChars,
theme: novel.theme,
seed: novel.seed,
style_preset: novel.stylePreset,
style_label: preset.label,
viewpoint_name: novel.viewpointName,
viewpoint_person: novel.viewpointPerson,
skip_review: novel.skipReview === 1,
skip_polish: novel.skipPolish === 1,
ever_confirmed: novel.everConfirmed === 1,
engine: novel.engine,
model: novel.model,
interval_kind: novel.intervalKind,
interval_minutes: novel.intervalMinutes,
weekly_weekdays: parseJsonArraySafe<number>(novel.weeklyWeekdays),
weekly_time: novel.weeklyTime,
next_run_at: novel.nextRunAt? novel.nextRunAt.toISOString(): null,
is_favorite: novel.isFavorite === 1,
fail_stage: novel.failStage,
fail_target: novel.failTarget,
fail_reason: novel.failReason,
fail_detail: novel.failDetail,
needs_attention: novel.needsAttention === 1,
retry_wait: !work && novel.needsAttention === 0 && novel.failStage!== "",
polish_stage: novel.polishStage,
material_text: novel.materialText,
style_sample: novel.styleSample,
style_design: novel.styleDesign,
blurb: novel.blurb,
// cover_url は原寸（端末への保存・JSON書き出し用）。画面表示は
// cover_thumb_url（縮小版）があればそちらを使う。
cover_url: novel.coverBlobKey? await ctx.blobs.getUrl(novel.coverBlobKey): null,
cover_thumb_url: novel.coverThumbBlobKey? await ctx.blobs.getUrl(novel.coverThumbBlobKey).catch(() => null): null,
// 本文の実文字数: 生成済みシーンの本文の合計。完成作品の概要で
// 「中編（n文字）」の形で表示するために返す。
body_chars: sceneRows.filter((s) => s.status === "done").reduce((a, s) => a + (s.body ?? "").length, 0),
last_read_chapter_no: novel.lastReadChapterNo,
last_read_at: novel.lastReadAt ? novel.lastReadAt.toISOString() : null,
last_read_anchor: parseNovelReadAnchor(novel.lastReadAnchor),
created_at: novel.createdAt.toISOString(),
finished_at: novel.finishedAt? novel.finishedAt.toISOString(): null,
},
main_characters: mainOut,
missing_characters: missing,
current_plan: currentPlan,
confirmed_plan_id: novel.confirmedPlanId,
plan_versions: versionRows.map((v) => ({
version: v.version,
title: v.titleDraft,
created_at: v.createdAt.toISOString(),
})),
reviews: reviewRows.map((r) => ({
id: r.id,
kind: r.kind,
from_version: r.fromVersion,
to_version: r.toVersion,
feedback: r.feedback,
intent: r.intent,
diff: parseJsonArraySafe<{ item: string; change: string; before: string; after: string}>(r.diffJson),
created_at: r.createdAt.toISOString(),
})),
memo: {
version: memo?.version?? 0,
items: memoItems,
total_chars: memoItems.reduce((a, i) => a + i.heading.length + i.body.length, 0),
},
frozen_memo:
novel.frozenMemoVersion == null
? null
: await (async () => {
const items = (await frozenMemoItems(db, novel))?? [];
return {
version: novel.frozenMemoVersion ?? 0,
items,
total_chars: items.reduce((a, i) => a + i.heading.length + i.body.length, 0),
};
})(),
memo_history: memoRows.map((m) => ({
version: m.version,
change_kind: m.changeKind,
intent: m.intent,
diff_summary: m.diffSummary,
created_at: m.createdAt.toISOString(),
})),
chapters: chapterRows.map((c) => ({
id: c.id,
chapter_no: c.chapterNo,
title: c.title,
design: c.design,
summary: c.summary,
})),
scenes: sceneRows.map((s) => {
const d = parseJsonArraySafe<never>(s.designJson);
void d;
const design = JSON.parse(s.designJson || "{}") as Record<string, unknown>;
return {
id: s.id,
scene_no: s.sceneNo,
chapter_id: s.chapterId,
purpose: typeof design.purpose === "string"? design.purpose: "",
characters: Array.isArray(design.characters)? (design.characters as string[]): [],
place_time: typeof design.place_time === "string"? design.place_time: "",
turning_point: typeof design.turning_point === "string"? design.turning_point: "",
target_chars: typeof design.target_chars === "number"? design.target_chars: 0,
narrator_belief: typeof design.narrator_belief === "string"? design.narrator_belief: "",
timeline: strVal(design.timeline),
source_facts: strVal(design.source_facts),
pending_errand: typeof design.pending_errand === "string"? design.pending_errand: "",
present_surroundings: typeof design.present_surroundings === "string"? design.present_surroundings: "",
character_drive: typeof design.character_drive === "string"? design.character_drive: "",
relationship_shift: typeof design.relationship_shift === "string"? design.relationship_shift: "",
pace: typeof design.pace === "string"? design.pace: "",
body: s.body,
summary: s.summary,
status: s.status,
attempts: s.attempts,
generated_at: s.generatedAt? s.generatedAt.toISOString(): null,
};
}),
polish_records: polishRows.map((r) => ({
id: r.id,
stage: r.stage,
scene_id: r.sceneId,
scene_no: r.sceneId!= null? (sceneNoById.get(r.sceneId)?? null): null,
chapter_no: r.chapterNo,
intent: r.intent,
detail: r.detail,
before_body: r.beforeBody,
created_at: r.createdAt.toISOString(),
})),
work_reviews: await (async () => {
const rows = await db
.select()
.from(schema.novelWorkReviews)
.where(eq(schema.novelWorkReviews.novelId, novel.id))
.orderBy(asc(schema.novelWorkReviews.id));
const out = [];
for (const r of rows) {
let linkedStatus = "";
let linkedIntent = "";
if (r.linkedReviewId != null) {
const lrows = await db.select().from(schema.reviews).where(eq(schema.reviews.id, r.linkedReviewId));
if (lrows[0]) {
linkedStatus = lrows[0].status;
linkedIntent = lrows[0].intent;
}
}
out.push({
id: r.id,
verdict: r.verdict,
feedback: r.feedback,
character_id: r.characterId,
character_name: r.characterName,
scene_id: r.sceneId,
scene_no: r.sceneNo,
linked_review_id: r.linkedReviewId,
linked_review_status: linkedStatus,
linked_review_intent: linkedIntent,
created_at: r.createdAt.toISOString(),
});
}
return out;
})(),
reviewable_characters: await reviewableCharacters(db, novel),
work: work
? {
id: work.id,
kind:
work.kind === "research" && parseJsonObjectSafe(work.payloadJson).phase === "pre_plan"
? "pre_research"
: work.kind,
status: work.status,
// ログイン待ち・制限待ちの理由表示用エンジン（workOut と同じ補完）。
engine:
work.status === "auth_wait" || work.status === "rate_wait"
? waitEngineOf(work.failEngine, work.failDetail) ||
(isReplyEngine(novel.engine) && novel.engine !== "muse"
? novel.engine
: await readReplyAiSettings(db).then((s) => (s.engine === "muse" ? "" : s.engine)))
: "",
created_at: work.createdAt.toISOString(),
scene_nos: (() => {
const payload = parseJsonObjectSafe(work.payloadJson);
return Array.isArray(payload.scene_nos)
? payload.scene_nos.filter((x): x is number => typeof x === "number")
: [];
})(),
resume_at:
work.status === "rate_wait"
? new Date(rateLimitResumeAt(work.failDetail, (work.finishedAt ?? work.createdAt).getTime())).toISOString()
: "",
}
: null,
snapshot: snap
? {
engine_label: replyAiLabel(normalizeReplyAi(snap.engine, snap.model)),
character_names: parseJsonArraySafe<{ name: string}>(snap.settingsJson).map((s) => s.name),
}
: null,
reader_display_mode: readerDisplayMode,
reader_orientation: readerOrientation,
reader_blank_line_mode: readerBlankLineMode,
reader_font: readerFont,
reader_font_size: readerFontSize,
reader_line_height: readerLineHeight,
reader_typography: readerTypography,
};
},
}),

getNovelPlan: defineAction({
description: "小説の構想の指定した版を返します（版の全文表示と、前版との差分の確認用）。差分は項目単位で機械的に計算したものです。",
request: z.object({ novel_id: novelIdArg, version: z.number().int().positive()}),
response: z.object({
plan: z
.object({
id: z.number(),
version: z.number(),
created_at: z.string(),
memo_version_applied: z.number(),
data: planDataShape,
})
.nullable(),
diff_from_previous: z.array(
z.object({ item: z.string(), change: z.string(), before: z.string(), after: z.string()}),
),
}),
async handler(ctx, args) {
const db = getDb(ctx);
await getNovelOrThrow(db, args.novel_id);
const rows = await db
.select()
.from(schema.novelPlans)
.where(and(eq(schema.novelPlans.novelId, args.novel_id), eq(schema.novelPlans.version, args.version)));
const plan = rows[0];
if (!plan) return { plan: null, diff_from_previous: []};
const out = await planOut(db, plan.id);
let diffs: { item: string; change: string; before: string; after: string}[] = [];
if (args.version > 1) {
const prevRows = await db
.select()
.from(schema.novelPlans)
.where(and(eq(schema.novelPlans.novelId, args.novel_id), eq(schema.novelPlans.version, args.version - 1)));
if (prevRows[0]) {
const before = await planDataFromRow(db, prevRows[0]);
const after = await planDataFromRow(db, plan);
diffs = diffPlans(before, after);
}
}
return { plan: out, diff_from_previous: diffs};
},
}),

updateNovelTitle: defineAction({
description: "小説のタイトルを書き直します。書き直したタイトルは、構想の再生成では上書きされません（レビューで明示的に指摘した場合を除く）。",
request: z.object({ novel_id: novelIdArg, title: z.string().trim().min(1).max(200)}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
await getNovelOrThrow(db, args.novel_id);
await updateNovel(db, args.novel_id, { title: args.title, titleEdited: 1});
ctx.invalidateQueries();
return { ok: true};
},
}),

setNovelFavorite: defineAction({
description: "小説のお気に入りを切り替えます。お気に入りの作品は一覧で優先して上に表示され、★が付きます。",
request: z.object({ novel_id: novelIdArg, is_favorite: z.boolean()}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
await getNovelOrThrow(db, args.novel_id);
await updateNovel(db, args.novel_id, { isFavorite: args.is_favorite? 1: 0});
ctx.invalidateQueries();
return { ok: true};
},
}),

markNovelChapterRead: defineAction({
description: "小説の本文ページで開いた章を「最後に読んだ章」として記録し、開いた時刻も記録します。作品ページの本文欄に最後に開いた章の名前を表示するためと、目次ページの「続きから読む」ボタンを一度でも読んだ作品に出すために使います。章の無い作品では chapter_no に null を渡します。position_known=false（横書きやJSON表示で開いた時）は、読み位置が分からないため一覧下部の進捗％を出さないよう記録します（縦書きの復帰位置自体は残します）。",
request: z.object({ novel_id: novelIdArg, chapter_no: z.number().int().positive().nullable(), position_known: z.boolean().optional()}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
let lastReadAnchor = novel.lastReadAnchor;
if (args.position_known === false) {
const anchor = parseNovelReadAnchor(novel.lastReadAnchor);
if (anchor) lastReadAnchor = JSON.stringify({ ...anchor, progress_known: false });
}
await updateNovel(db, args.novel_id, {
lastReadChapterNo: args.chapter_no,
lastReadAt: new Date(),
lastReadAnchor,
});
return { ok: true};
},
}),

saveNovelReadPosition: defineAction({
description: "小説の縦書き本文で見ているページの位置を記録します。ページ数は画面寸法・文字サイズ等で変わるため、ページ先頭の文が本文のどこだったか（snippet=ページ先頭付近の本文の抜粋、item_index / char_offset / global_offset=本文中の大体の位置）を保存し、目次ページの「続きから読む」からその文のあるページへ戻れるようにします。あわせて章内のページ数（page / total_pages）も保存し、一覧下部の「最後に読んだ小説」の進捗％を割り出す材料にします。ページを移動するたびに呼ばれます。最後に読んだ章と開いた時刻もあわせて更新します。横書きのスクロール位置は記録しません。",
request: z.object({
novel_id: novelIdArg,
chapter_no: z.number().int().positive().nullable(),
item_index: z.number().int().min(0).max(100000),
char_offset: z.number().int().min(0).max(1000000),
global_offset: z.number().int().min(0).max(10000000),
snippet: z.string().max(200),
page: z.number().int().positive().max(100000).optional(),
total_pages: z.number().int().positive().max(100000).optional(),
}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
await getNovelOrThrow(db, args.novel_id);
const hasPage =
args.page != null && args.total_pages != null && args.page <= args.total_pages;
const anchor: NovelReadAnchor = {
chapter_no: args.chapter_no,
item_index: args.item_index,
char_offset: args.char_offset,
global_offset: args.global_offset,
snippet: args.snippet,
...(hasPage ? { page: args.page, total_pages: args.total_pages } : {}),
progress_known: hasPage,
};
await updateNovel(db, args.novel_id, {
lastReadChapterNo: args.chapter_no,
lastReadAt: new Date(),
lastReadAnchor: JSON.stringify(anchor),
});
return { ok: true};
},
}),

setNovelReaderDisplayMode: defineAction({
description: "小説の本文ページの表示オプション（normal=通常／detail=シーン見出しつき／json=元データのJSON表示）の選択を、device_key で指定されたデバイス用としてサーバ側に保存し、そのデバイスで次に本文ページを開いた時も同じ表示にします（他のデバイスには影響しません）。",
request: z.object({ mode: z.enum(READER_DISPLAY_MODES), device_key: deviceKeyArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
await setMeta(db, deviceMetaKey(READER_DISPLAY_META_KEY, args.device_key), args.mode);
return { ok: true};
},
}),

setNovelReaderOrientation: defineAction({
description: "小説の本文ページの文字の向き（horizontal=横書き／vertical=縦書き）の選択を、device_key で指定されたデバイス用としてサーバ側に保存し、そのデバイスで次に本文ページを開いた時も同じ向きにします（他のデバイスには影響しません）。",
request: z.object({ orientation: z.enum(READER_ORIENTATIONS), device_key: deviceKeyArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
await setMeta(db, deviceMetaKey(READER_ORIENTATION_META_KEY, args.device_key), args.orientation);
return { ok: true};
},
}),

setNovelReaderBlankLineMode: defineAction({
description: "小説の本文ページの改行の空き（as_is=そのまま／spaced=空行が無い改行に空行を1行入れて一行空ける／compact=1行の空行を詰める。原文で2行以上空いている所はどの選択でもそのまま）の選択を、device_key で指定されたデバイス用としてサーバ側に保存し、そのデバイスで次に本文ページを開いた時も同じ表示にします（横書き・縦書きの両方に効きます。他のデバイスには影響しません。本文データ自体は変えません）。",
request: z.object({ mode: z.enum(READER_BLANK_LINE_MODES), device_key: deviceKeyArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
await setMeta(db, deviceMetaKey(READER_BLANK_LINE_META_KEY, args.device_key), args.mode);
return { ok: true};
},
}),

setNovelReaderFont: defineAction({
description: "小説の本文ページのフォント（shippori_mincho=しっぽり明朝／biz_ud_mincho=BIZ UD明朝／klee_one=クレー One／gothic=ゴシック／maru=丸ゴシック／default=標準）の選択を、device_key で指定されたデバイス・orientation で指定された文字の向き（horizontal=横書き／vertical=縦書き）用としてサーバ側に保存し、そのデバイスで次に本文ページを開いた時も同じ向きでは同じフォントにします（他のデバイス・もう一方の向きには影響しません。orientation を省略すると両向きに同じ値を保存します）。小説の本文ページだけに効く設定です。",
request: z.object({ font: z.enum(READER_FONTS), orientation: readerOrientationArg, device_key: deviceKeyArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
await setReaderTypographyMeta(db, READER_FONT_META_KEY, args.orientation, args.device_key, args.font);
return { ok: true};
},
}),

setNovelReaderFontSize: defineAction({
description: "小説の本文ページの文字サイズ（12〜24px）の選択を、device_key で指定されたデバイス・orientation で指定された文字の向き（horizontal=横書き／vertical=縦書き）用としてサーバ側に保存し、そのデバイスで次に本文ページを開いた時も同じ向きでは同じ大きさにします（他のデバイス・もう一方の向きには影響しません。orientation を省略すると両向きに同じ値を保存します）。小説の本文ページだけに効く設定です。",
request: z.object({ size: z.number().int().min(12).max(24), orientation: readerOrientationArg, device_key: deviceKeyArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
await setReaderTypographyMeta(db, READER_FONT_SIZE_META_KEY, args.orientation, args.device_key, String(args.size));
return { ok: true};
},
}),

setNovelReaderLineHeight: defineAction({
description: "小説の本文ページの行間（1.4〜2.6、文字サイズに対する倍率）の選択を、device_key で指定されたデバイス・orientation で指定された文字の向き（horizontal=横書き／vertical=縦書き）用としてサーバ側に保存し、そのデバイスで次に本文ページを開いた時も同じ向きでは同じ行間にします（他のデバイス・もう一方の向きには影響しません。orientation を省略すると両向きに同じ値を保存します）。小説の本文ページだけに効く設定です。",
request: z.object({ line_height: z.number().min(1.4).max(2.6), orientation: readerOrientationArg, device_key: deviceKeyArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
await setReaderTypographyMeta(db, READER_LINE_HEIGHT_META_KEY, args.orientation, args.device_key, String(Math.round(args.line_height * 10) / 10));
return { ok: true};
},
}),

updateNovelSettings: defineAction({
privileged: [privileged.resolveMediatorPaths],
description:
"小説の作品設定を変更します。推敲開始前は skip_polish で自動推敲の省略を切り替えられます。生成間隔と文体と文体見本と作品ごとのAI指定（engine = antigravity / claude / muse / copilot / codex / gemini、空文字で全体設定に従う。model はそのエンジンのモデルで、選択肢に無いモデル名の自由入力も可。英数字と . _ - / : @ + のみ、100文字まで。空文字で全体設定のそのエンジン用モデル）は変更できます（間隔は次回予定を変更時刻から数え直し、文体と文体見本は次のシーン生成から反映）。文体見本は完成した作品でも変更できます。長さ・テーマ・物語の種・メインキャラの変更はレビュー中のみで、事前リサーチから構想を作り直します。確定前にキャラが削除されて要対応になった作品では、状態によらずメインキャラを外す／差し替えることができ、その場合も事前リサーチから構想を作り直します。",
request: z.object({
novel_id: novelIdArg,
interval_kind: z.enum(["immediate", "minutes", "weekly"]).optional(),
interval_minutes: z.number().int().positive().max(10080).nullable().optional(),
weekly_weekdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
weekly_time: z.string().max(5).optional(),
skip_polish: z.boolean().optional(),
style_preset: z.enum(["objective", "emotional", "subjective", "minimal"]).optional(),
// 文体見本: 構造変更ではないためレビュー中以外でも変更でき、
// 次のシーン生成から反映される。空文字で見本を消せる。
style_sample: z.string().max(20000).optional(),
engine: z.string().max(20).optional(),
model: novelModelSchema.optional(),
length_tier: z.enum(["scene", "short", "medium", "long"]).optional(),
target_chars: z.number().int().positive().max(10000000).nullable().optional(),
theme: z.string().max(50).optional(),
seed: z.string().trim().max(4000).optional(),
character_ids: z.array(z.number().int().positive()).min(1).max(16).optional(),
}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
const work = await unfinishedWork(db, novel.id);
const patch: Partial<NovelRow> = {};
if (args.skip_polish !== undefined && args.skip_polish !== (novel.skipPolish === 1)) {
  if (novel.status === "done" || novel.status === "polishing" || novel.polishStage) {
    throw new Error("推敲の開始後は自動推敲の設定を変更できません。");
  }
  patch.skipPolish = args.skip_polish ? 1 : 0;
}
if (args.interval_kind!== undefined) {
const merged = {
interval_kind: args.interval_kind,
interval_minutes: args.interval_minutes!== undefined? args.interval_minutes: novel.intervalMinutes,
weekly_weekdays: args.weekly_weekdays?? parseJsonArraySafe<number>(novel.weeklyWeekdays),
weekly_time: args.weekly_time?? novel.weeklyTime,
};
validateInterval(merged);
patch.intervalKind = merged.interval_kind;
patch.intervalMinutes = merged.interval_minutes;
patch.weeklyWeekdays = JSON.stringify(merged.weekly_weekdays);
patch.weeklyTime = merged.weekly_time;
// 次回予定は変更時刻から数え直す。手動待ちの作品では自動再試行は再開しない。
if (novel.status === "waiting" && novel.needsAttention === 0) {
const probe = {...novel,...patch} as NovelRow;
const next = computeNextRunAt(probe, Date.now());
patch.nextRunAt = next? new Date(next): null;
if (merged.interval_kind === "immediate") patch.status = "writing";
}
}
if ((args.style_preset !== undefined && args.style_preset !== novel.stylePreset) ||
    (args.style_sample !== undefined && args.style_sample !== novel.styleSample)) patch.styleDesign = "";
if (args.style_preset === "subjective" && !novel.viewpointName && novel.stylePreset !== "subjective") {
  throw new Error("主観的な文体には視点キャラを指定してください");
}
if (args.style_preset!== undefined) patch.stylePreset = args.style_preset;
if (args.style_sample!== undefined) {
// 文体見本は完成した作品でも変更できる。変更は次のシーン生成・再推敲から反映される。
patch.styleSample = args.style_sample;
}
if (args.engine!== undefined || args.model!== undefined) {
const sanitized = sanitizeNovelAi(args.engine?? novel.engine, args.model?? novel.model);
patch.engine = sanitized.engine;
patch.model = sanitized.model;
}
const structuralChange =
args.length_tier!== undefined || args.theme!== undefined || args.seed!== undefined || args.character_ids!== undefined;
if (structuralChange) {
const missing = await missingCharacters(db, novel);
const blockedRecovery = missing.length > 0 && novel.confirmedPlanId == null;
if (novel.status!== "reviewing" &&!blockedRecovery) {
throw new Error("長さ・テーマ・物語の種・メインキャラを変更できるのは、構想のレビュー中だけです");
}
if (work) throw new Error("生成中は変更できません。生成が終わってからお試しください");
if (args.length_tier!== undefined) patch.lengthTier = args.length_tier;
if (args.target_chars!== undefined) patch.targetChars = args.target_chars;
if (args.theme!== undefined) {
if (!(NOVEL_THEMES as readonly string[]).includes(args.theme)) throw new Error("テーマの指定が正しくありません");
patch.theme = args.theme;
}
if (args.seed!== undefined) patch.seed = args.seed;
if (args.character_ids!== undefined) {
for (const id of args.character_ids) {
if (!(await findCharacter(db, id))) throw new Error("選択したキャラクターが見つかりません");
}
await db.delete(schema.novelMainCharacters).where(eq(schema.novelMainCharacters.novelId, novel.id));
for (let i = 0; i < args.character_ids.length; i++) {
await db
.insert(schema.novelMainCharacters)
.values({ novelId: novel.id, characterId: args.character_ids[i]!, sortOrder: i});
}
// 視点キャラがメインキャラから外れたら、既定（先頭）へ戻す。
const first = args.character_ids[0]!;
const firstChar = await findCharacter(db, first);
const currentMains = new Set(args.character_ids);
const viewpointCharExists = [...currentMains].some((id) => id === first);
void viewpointCharExists;
if (firstChar && novel.viewpointName) {
const names = new Map<number, string>();
for (const id of args.character_ids) {
const c = await findCharacter(db, id);
if (c) names.set(id, c.displayName);
}
if (![...names.values()].includes(novel.viewpointName)) {
patch.viewpointName = firstChar.displayName;
}
}
}
// 構想を作り直す。
await cancelUnfinishedWork(db, novel.id);
patch.status = "planning";
patch.currentPlanId = novel.currentPlanId;
await updateNovel(db, novel.id, patch);
await clearNovelFail(db, novel.id);
// 条件変更での作り直しも、構想の前に事前リサーチから始める。
await startPreResearch(db, novel.id);
ctx.invalidateQueries();
// 構想の作り直しも投入時点で仲介を起こす。
await runSignalAll(ctx, db);
return { ok: true};
}
await updateNovel(db, novel.id, patch);
const fresh = await getNovelOrThrow(db, novel.id);
// 構想確定済みの作品でも、作品設定から生成に使うAIを変更したら
// スナップショットのAIも同じ値へ更新し、執筆・推敲の再開から即座に反映させる。
if ((args.engine !== undefined || args.model !== undefined) && fresh.confirmedPlanId != null) {
  const ai = await resolveNovelAi(db, fresh);
  await db
    .update(schema.novelSnapshots)
    .set({ engine: ai.engine, model: ai.model })
    .where(eq(schema.novelSnapshots.novelId, fresh.id));
}
if (fresh.status === "writing" && args.interval_kind === "immediate") {
await kickWriting(db, fresh);
ctx.invalidateQueries();
// 都度生成へ切り替えた直後の続きも投入時点で仲介を起こす。
await runSignalAll(ctx, db);
return { ok: true};
}
ctx.invalidateQueries();
return { ok: true};
},
}),

submitPlanReview: defineAction({
privileged: [privileged.resolveMediatorPaths],
description:
"構想レビュー: 構想への指摘を送り、AIに構想全体を練り直させます。修正の意図と項目単位の変更差分はレビュー履歴に残ります。再生成の実行中は送信できません。",
request: z.object({ novel_id: novelIdArg, feedback: z.string().trim().min(1).max(4000)}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status!== "reviewing") throw new Error("構想のレビューができる状態ではありません");
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です。終わってから指摘してください");
const plan = await getPlanById(db, novel.currentPlanId);
if (!plan) throw new Error("レビューできる構想がありません");
const ins = await db
.insert(schema.novelPlanReviews)
.values({ novelId: novel.id, kind: "review", fromVersion: plan.version, feedback: args.feedback})
.returning({ id: schema.novelPlanReviews.id});
await enqueueNovelWork(db, novel.id, "plan_review", { feedback: args.feedback, review_id: ins[0]!.id});
ctx.invalidateQueries();
await runSignalAll(ctx, db);
return { ok: true};
},
}),

revertPlanVersion: defineAction({
privileged: [privileged.resolveMediatorPaths],
description:
"構想を前の版へ戻します。復帰の操作自体もレビュー履歴に残し、後の版も履歴からは消しません。戻した版の不足情報については再リサーチを行い、作品メモを追従させます。再生成・リサーチの実行中は戻せません。",
request: z.object({ novel_id: novelIdArg, version: z.number().int().positive()}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status!== "reviewing") throw new Error("構想を戻せる状態ではありません");
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です。終わってからお試しください");
const rows = await db
.select()
.from(schema.novelPlans)
.where(and(eq(schema.novelPlans.novelId, novel.id), eq(schema.novelPlans.version, args.version)));
const target = rows[0];
if (!target) throw new Error("指定した版の構想がありません");
const current = await getPlanById(db, novel.currentPlanId);
await db.insert(schema.novelPlanReviews).values({
novelId: novel.id,
kind: "revert",
fromVersion: current?.version?? target.version,
toVersion: target.version,
feedback: "",
intent: `構想を第${target.version}版へ戻した`,
});
const patch: Partial<NovelRow> = { currentPlanId: target.id, autoConfirmDisabled: 1};
if (novel.titleEdited === 0 && target.titleDraft) patch.title = target.titleDraft;
await updateNovel(db, novel.id, patch);
const fresh = await getNovelOrThrow(db, novel.id);
// 戻した版の不足情報について再リサーチし、作品メモを追従させる。
await startResearchOrAdvance(db, fresh, { phase: "revert"});
ctx.invalidateQueries();
// 再リサーチの仕事が入った場合は投入時点で仲介を起こす。
await runSignalAll(ctx, db);
return { ok: true};
},
}),

confirmPlan: defineAction({
privileged: [privileged.resolveMediatorPaths],
description:
"構想を確定します。確定時にキャラクター設定と生成エンジン・モデルをスナップショット保存し、章・シーンを実体化して、初回シーンの生成を直ちに開始します。確定前にメインキャラやAI追加キャラの登録キャラクターが削除されている場合は確定できません。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status!== "reviewing") throw new Error("構想を確定できる状態ではありません");
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です。終わってから確定してください");
const missing = await missingCharacters(db, novel);
if (missing.length) {
throw new Error(
`確定前にキャラクターが削除されています（${missing.map((m) => m.name).join("、")}）。作品の設定から該当キャラを外す／差し替えてください`,
);
}
await confirmPlan(db, novel);
ctx.invalidateQueries();
// 初回シーン等の仕事が入った場合は投入時点で仲介を起こす。
await runSignalAll(ctx, db);
return { ok: true};
},
}),

pauseNovel: defineAction({
description:
"小説の生成を一時停止します。投入済みで未実行の仕事は取り消し、実行中の生成は完走させて保存した後に止まります。推敲中の一時停止では、推敲の進み具合と修正済みシーンを保持します。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (!["waiting", "writing", "polishing"].includes(novel.status)) {
throw new Error("一時停止できる状態ではありません");
}
const work = await unfinishedWork(db, novel.id);
if (work && work.status!== "processing") {
await db
.update(schema.novelWorkItems)
.set({ status: "cancelled", finishedAt: new Date()})
.where(eq(schema.novelWorkItems.id, work.id));
}
await updateNovel(db, novel.id, { status: "paused", pausedFrom: novel.status, nextRunAt: null});
ctx.invalidateQueries();
return { ok: true};
},
}),

resumeNovel: defineAction({
privileged: [privileged.resolveMediatorPaths],
description:
"一時停止した小説を再開します。次回予定は再開時刻から数え直します（都度生成・推敲は直ちに続きを始めます）。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status!== "paused") throw new Error("一時停止中ではありません");
const from = novel.pausedFrom;
const allDoneCheck = await db
.select({ status: schema.novelScenes.status})
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novel.id));
const allDone = allDoneCheck.length > 0 && allDoneCheck.every((s) => s.status === "done");
if (from === "polishing" || allDone) {
// 最終シーンの保存中に停止した場合も、執筆完了時の自動推敲設定を適用する。
await updateNovel(db, novel.id, { status: from === "polishing" ? "polishing" : "writing", pausedFrom: ""});
await kickWriting(db, await getNovelOrThrow(db, novel.id));
} else if (novel.intervalKind === "immediate" || novel.lengthTier === "scene") {
await updateNovel(db, novel.id, { status: "writing", pausedFrom: "", nextRunAt: null});
await kickWriting(db, await getNovelOrThrow(db, novel.id));
} else {
const next = computeNextRunAt(novel, Date.now());
await updateNovel(db, novel.id, {
status: "waiting",
pausedFrom: "",
nextRunAt: next? new Date(next): null,
});
ctx.invalidateQueries();
return { ok: true};
}
ctx.invalidateQueries();
// 直ちに続きを始める再開は、仕事の投入時点で仲介を起こす。
await runSignalAll(ctx, db);
return { ok: true};
},
}),

generateNextSceneNow: defineAction({
privileged: [privileged.resolveMediatorPaths],
description:
"続き（次のまとまり。同じ章の中で最大3シーン）を今すぐ生成します。その作品の未完了の仕事がキューにある間と、一時停止中は実行できません。生成後は、次回予定をその完了時刻から間隔分を数え直します。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status === "paused") throw new Error("一時停止中です。再開してからお試しください");
if (!["waiting", "writing"].includes(novel.status)) throw new Error("執筆中の作品ではありません");
if (novel.needsAttention === 1) throw new Error("要対応の状態です。先に再試行してください");
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です");
await updateNovel(db, novel.id, { status: "writing", nextRunAt: null});
await kickWriting(db, await getNovelOrThrow(db, novel.id));
ctx.invalidateQueries();
await runSignalAll(ctx, db);
return { ok: true};
},
}),

retryNovel: defineAction({
description:
"失敗して手動待ち（要対応）になった小説の工程と、生成をキャンセルして再試行待ちになった工程を再試行します（キャンセルした工程から再開します）。生成の失敗は最大5回まで自動で再生成され、それでも失敗した時だけ要対応になります。試行回数と自動再生成の回数は0に戻します。確定前のキャラ削除による停止は、作品の設定からキャラを外す／差し替えることで復帰します（この再試行では直りません）。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
// 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
privileged: [privileged.resolveMediatorPaths],
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.failStage === "character_deleted") {
throw new Error("削除されたキャラクターが含まれています。作品の設定から該当キャラを外す／差し替えてください");
}
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です");
const stage = novel.failStage;
// 失敗・キャンセルした仕事の材料（指摘内容・章番号・要望文など）を
// 引き継ぐ。JSON形式の修正状態・自動再生成の回数・条件変更の指示は
// 引き継がない（手動の再試行は新規生成から数え直す）。
const lastPayload = async (kind: NovelWorkRow["kind"]): Promise<Record<string, unknown>> => {
const rows = await db
.select()
.from(schema.novelWorkItems)
.where(
and(
eq(schema.novelWorkItems.novelId, novel.id),
eq(schema.novelWorkItems.kind, kind),
inArray(schema.novelWorkItems.status, ["failed", "cancelled"]),
),
)
.orderBy(asc(schema.novelWorkItems.id));
const last = rows[rows.length - 1];
if (!last) return {};
try {
const payload = JSON.parse(last.payloadJson || "{}") as Record<string, unknown>;
delete payload.json_fix;
delete payload.auto_retry;
delete payload.retry_feedback;
delete payload.input_incomplete_streak;
return payload;
} catch {
return {};
}
};
await clearNovelFail(db, novel.id);
if (stage === "plan") {
await updateNovel(db, novel.id, { status: "planning"});
await enqueueNovelWork(db, novel.id, "plan", {});
} else if (stage === "plan_chapter") {
// 章別シーン割りは、キャンセル／失敗した章から再開する（構想全体を
// 作り直さない）。
await updateNovel(db, novel.id, { status: "planning"});
await enqueueNovelWork(db, novel.id, "plan_chapter", await lastPayload("plan_chapter"));
} else if (stage === "research") {
await enqueueNovelWork(db, novel.id, "research", await lastPayload("research"));
} else if (stage === "plan_critique" || stage === "style_design") {
await enqueueNovelWork(db, novel.id, stage, {});
} else if (stage === "plan_review") {
await enqueueNovelWork(db, novel.id, "plan_review", await lastPayload("plan_review"));
} else if (stage === "continuity" || stage === "summary") {
await kickWriting(db, await getNovelOrThrow(db, novel.id));
} else if (stage === "scene" || stage === "material") {
await db
.update(schema.novelScenes)
.set({ attempts: 0})
.where(and(eq(schema.novelScenes.novelId, novel.id), eq(schema.novelScenes.status, "pending")));
await updateNovel(db, novel.id, { status: "writing", nextRunAt: null});
await kickWriting(db, await getNovelOrThrow(db, novel.id));
} else if (stage.startsWith("polish")) {
await updateNovel(db, novel.id, { status: "polishing"});
await kickWriting(db, await getNovelOrThrow(db, novel.id));
} else if (stage === "blurb") {
// 紹介文の作り直し。作品は完成（done）のまま、紹介文の仕事だけ入れ直す。
await enqueueNovelWork(db, novel.id, "blurb", {});
} else if (stage === "cover") {
// 表紙の作り直し。失敗／キャンセルした仕事の要望文を引き継いで入れ直す。
await enqueueNovelWork(db, novel.id, "cover", await lastPayload("cover"));
} else {
throw new Error("再試行できる失敗がありません");
}
ctx.invalidateQueries();
// 再試行の仕事は工程によらず投入時点で仲介を起こす
// （投入だけでは仲介が拾うのが予備の巡回任せになるため）。
await runSignalAll(ctx, db);
return { ok: true};
},
}),

generateBlurb: defineAction({
privileged: [privileged.resolveMediatorPaths],
description:
"完成した作品の紹介文（本の帯・裏表紙のような、売り文句を兼ねた読む前の説明）を生成します。完成時に自動で生成されますが、それより前に完成した作品など、紹介文が未生成の完成作品のために手動で生成を依頼できます。紹介文がある作品・完成していない作品・生成中の作品では実行できません。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status !== "done") throw new Error("完成した作品でだけ紹介文を生成できます");
if (novel.blurb) throw new Error("紹介文は既に生成されています");
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です");
await enqueueNovelWork(db, novel.id, "blurb", {});
ctx.invalidateQueries();
await runSignalAll(ctx, db);
return { ok: true};
},
}),

requestRePolish: defineAction({
description:
"自動推敲を省いた完成作品では、automatic=true で指示も章も指定せずに初回の自動推敲を開始できます。通常は完成した小説について、利用者の指示（直してほしい点）を添えて推敲をもう一度実行します。対象の章（chapter_no）を指定すると、その章だけを推敲の対象にします。指定しない場合は従来通り作品全体が対象です。指示と章の指定は併用でき、どちらか一方だけでも実行できます。作品は推敲中に戻り、推敲の進み具合をリセットして全体チェックからやり直します（シーン級は修正段のみ）。指示は各段の生成に渡され、再推敲の開始・指示・対象の章・各段の結果は推敲履歴に残ります。再推敲が終わると作品は再び完成になり、紹介文も作り直されます。",
request: z.object({
novel_id: novelIdArg,
automatic: z.boolean().optional(),
instruction: z.string().trim().max(2000).default(""),
chapter_no: z.number().int().positive().nullable().default(null),
}),
response: okResponse,
// 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
privileged: [privileged.resolveMediatorPaths],
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status !== "done") throw new Error("完成した作品でだけ再推敲できます");
if (novel.needsAttention === 1) throw new Error("要対応の状態です。先に再試行してください");
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です。終わってからお試しください");
const instruction = args.instruction.trim();
const chapterNo = args.chapter_no ?? null;
if (args.automatic) {
if (instruction || chapterNo != null) throw new Error("自動推敲では指示や章を指定できません");
const [record] = await db.select({ id: schema.novelPolishRecords.id })
.from(schema.novelPolishRecords)
.where(eq(schema.novelPolishRecords.novelId, novel.id)).limit(1);
if (novel.skipPolish !== 1 || record) throw new Error("自動推敲をカットした未推敲の作品でだけ実行できます");
} else if (!instruction && chapterNo == null) throw new Error("直してほしい点を入力するか、対象の章を選んでください");
if (chapterNo != null) {
const chapters = await db
.select()
.from(schema.novelChapters)
.where(eq(schema.novelChapters.novelId, novel.id));
if (!chapters.some((c) => c.chapterNo === chapterNo)) throw new Error("指定された章が見つかりません");
}
const [started] = await db.update(schema.novels).set({
updatedAt: new Date(),
status: "polishing",
polishStage: "",
polishData: JSON.stringify({
problems: [],
research_topics: [],
fix_queue: [],
research_done: false,
user_instruction: instruction,
target_chapter_no: chapterNo ?? 0,
}),
nextRunAt: null,
}).where(and(eq(schema.novels.id, novel.id), eq(schema.novels.status, "done")))
.returning({ id: schema.novels.id });
if (!started) throw new Error("作品の状態が変わりました。再読み込みしてください");
// 再推敲の開始と利用者の指示・対象の章を推敲履歴に残す（stage は履歴
// 表示の分類として全体チェックに寄せる）。
await db.insert(schema.novelPolishRecords).values({
novelId: novel.id,
stage: "overall",
chapterNo,
intent: args.automatic ? "自動推敲の開始" :
chapterNo != null
? instruction
? `再推敲の開始（第${chapterNo}章のみ・利用者の指示）`
: `再推敲の開始（第${chapterNo}章のみ）`
: "再推敲の開始（利用者の指示）",
detail: instruction,
});
await kickWriting(db, await getNovelOrThrow(db, novel.id));
// 再推敲の開始も共通経路で即時に合図する（requestNovelCover と同じ対策。
// 投入だけだと定期 sweep 任せになり、開始が遅れて無反応に見える）。
await runSignalAll(ctx, db);
ctx.invalidateQueries();
return { ok: true};
},
}),

requestPolishRecheck: defineAction({
description:
"推敲中の小説で、入力切り詰め等により全体チェックが未点検になったシーンの再点検を予約します。scene_nos で対象シーンを指定してください。再点検は全体チェックを一巡した後、文体チェックの前に実行され、推敲履歴に「全体チェック（再点検）」として残ります。切り詰め申告が混入した問題点は推敲データから取り除かれ、修正段の材料にはなりません。本文は変更しません。要対応で止まっている作品でも予約でき、その場合は再試行（retryNovel）後に通常の全体チェックへ続いて再点検が実行されます。",
request: z.object({
novel_id: novelIdArg,
scene_nos: z.array(z.number().int().positive()).min(1).max(100),
}),
response: z.object({ ok: z.literal(true), scene_nos: z.array(z.number()) }),
privileged: [privileged.resolveMediatorPaths],
async handler(ctx, args): Promise<{ ok: true; scene_nos: number[] }> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status !== "polishing") throw new Error("推敲中の作品でだけ再点検を予約できます");
const reserved = await reservePolishRecheck(
  db, novel, args.scene_nos, "入力切り詰め等で全体チェックが未点検のため",
);
if (novel.needsAttention !== 1 && !(await unfinishedWork(db, novel.id))) {
  await kickWriting(db, await getNovelOrThrow(db, novel.id));
  await runSignalAll(ctx, db);
}
ctx.invalidateQueries();
return { ok: true, scene_nos: reserved };
},
}),

skipNovelStage: defineAction({
description:
"エラーで要対応になっている小説の工程のうち、スキップしても文章が読めるもの（推敲の全体チェック／文体チェック／修正、整合性検査、要約、執筆用資料、構想批評、文体設計、紹介文、表紙）をスキップして先へ進めます。本文生成・構想生成など成果物そのものの工程はスキップできません。スキップした範囲は推敲履歴・全体ログに記録され、推敲のチェックは後から再点検予約（requestPolishRecheck）や章指定の再推敲でやり直せます。本文は変更しません。",
request: z.object({ novel_id: novelIdArg }),
response: z.object({ ok: z.literal(true), stage: z.string(), detail: z.string() }),
privileged: [privileged.resolveMediatorPaths],
async handler(ctx, args): Promise<{ ok: true; stage: string; detail: string }> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
const result = await skipNovelStage(db, novel);
await runSignalAll(ctx, db);
ctx.invalidateQueries();
return { ok: true, ...result };
},
}),

setNovelCover: defineAction({
description:
"小説の表紙画像を利用者の画像（base64）で設定します。実体は blobs に保存し、以前の表紙があれば実体ごと差し替えます。一覧（Kindle風の表紙グリッド）と作品ページに即時反映されます。",
request: z.object({
novel_id: novelIdArg,
image_base64: z.string().min(1).max(4_000_000),
image_mime: z.string().trim().min(1).max(100),
}),
response: z.object({ cover_url: z.string().nullable()}),
async handler(ctx, args) {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
const allowed = ["image/png", "image/jpeg", "image/webp"];
if (!allowed.includes(args.image_mime)) throw new Error("対応していない画像形式です（PNG / JPEG / WebP のいずれか）");
const bytes = new Uint8Array(Buffer.from(args.image_base64, "base64"));
if (!bytes.length) throw new Error("画像データを読み取れませんでした");
// 途中で切れた壊れた画像は保存しない（表示が崩れる原因になるため）。
if (validImageMime(bytes) !== args.image_mime) throw new Error("画像データが壊れているため保存できませんでした（もう一度選び直してください）");
const key = `novel-cover/${novel.id}-${Date.now()}`;
await ctx.blobs.put(key, bytes, { contentType: args.image_mime});
if (novel.coverBlobKey) await ctx.blobs.delete(novel.coverBlobKey).catch(() => {});
// 縮小版は旧表紙のものなので一緒に消す（新しい表紙の縮小版は画面側が
// 原寸を読み込んだ時に作り直して登録する）。
if (novel.coverThumbBlobKey) await ctx.blobs.delete(novel.coverThumbBlobKey).catch(() => {});
await updateNovel(db, novel.id, { coverBlobKey: key, coverThumbBlobKey: null});
ctx.invalidateQueries();
return { cover_url: await ctx.blobs.getUrl(key)};
},
}),

removeNovelCover: defineAction({
description: "小説の表紙画像と縮小版を外します（実体も削除し、表紙のDB項目を初期化します）。小説本体・章・本文・読み上げ音声は削除されません。一覧では同じ大きさの空の枠に戻ります。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
const coverBlobKey = novel.coverBlobKey;
const coverThumbBlobKey = novel.coverThumbBlobKey;
// 表紙を外す操作で触るのは表紙画像・縮小版とそのDB項目だけ。
// 小説本体・章・本文・読み上げ音声には触れない。
await updateNovel(db, novel.id, { coverBlobKey: null, coverThumbBlobKey: null});
if (coverBlobKey) await ctx.blobs.delete(coverBlobKey).catch(() => {});
if (coverThumbBlobKey) await ctx.blobs.delete(coverThumbBlobKey).catch(() => {});
ctx.invalidateQueries();
return { ok: true};
},
}),

setNovelCoverThumb: defineAction({
description:
"小説の表紙の縮小版（360×540 JPEG、base64）を登録します。一覧と作品ページの表示は原寸ではなく縮小版を使うためのもので、画面が原寸表紙を読み込んだ時に作って送ります。source_cover_url は縮小版を作った元の原寸表紙URLで、現在の表紙と一致しない場合（差し替え済みなど）と、既に縮小版がある場合は何もせず ok=false を返します。",
request: z.object({
novel_id: novelIdArg,
image_base64: z.string().min(1).max(600_000),
source_cover_url: z.string().min(1).max(500),
}),
response: z.object({ ok: z.boolean()}),
async handler(ctx, args) {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (!novel.coverBlobKey || novel.coverThumbBlobKey) return { ok: false};
// 縮小版の元が現在の表紙でなければ登録しない（表紙差し替えと競合した
// 時に、旧表紙の縮小版が新しい表紙に付くのを防ぐ）。
const currentUrl = await ctx.blobs.getUrl(novel.coverBlobKey).catch(() => null);
if (!currentUrl || currentUrl !== args.source_cover_url) return { ok: false};
const bytes = new Uint8Array(Buffer.from(args.image_base64, "base64"));
if (!bytes.length || bytes.length > 400_000) return { ok: false};
if (validImageMime(bytes) !== "image/jpeg") return { ok: false};
const key = `novel-cover-thumb/${novel.id}-${Date.now()}`;
await ctx.blobs.put(key, bytes, { contentType: "image/jpeg"});
await updateNovel(db, novel.id, { coverThumbBlobKey: key});
// 画面の再取得は促さない: 今表示中の原寸を縮小版へ差し替える必要は
// 無く、次に一覧を取得した時から縮小版が使われる。
return { ok: true};
},
}),

requestNovelCover: defineAction({
description:
"小説の表紙画像の生成をリクエストします。自由記述の要望（request_text、空でも可）と作品の概要（あらすじ・テーマ・登場キャラなど）を材料に、既存の小説生成キュー（kind=cover）へ仕事を入れ、仲介が画像生成で表紙（縦横比2:3、タイトル等の文字なし）を作って設定します。生成中（未完了の仕事がある）作品では実行できません。ログイン切れの時は他の生成と同じくログイン待ちとしてキューに残ります。",
request: z.object({ novel_id: novelIdArg, request_text: z.string().trim().max(1000)}),
response: okResponse,
// 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
privileged: [privileged.resolveMediatorPaths],
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (await unfinishedWork(db, novel.id)) throw new Error("生成中です。終わってから依頼してください");
await enqueueNovelWork(db, novel.id, "cover", { request_text: args.request_text});
// 投入しただけでは仲介への合図が予備の巡回任せになり、その
// 通常キックは処理中の仲介タスクへの重複排除で吸収されると、見張りの
// 強制キック（3分経過後）まで pending のまま残ることがある（ある作品の表紙生成では作成から開始まで約5分半かかった）。他の生成開始と同じく
// 共通経路（runSignalAll）で即時に合図し、拾われる機会を増やす。
await runSignalAll(ctx, db);
ctx.invalidateQueries();
return { ok: true};
},
}),

reviveStuckNovelPlans: defineAction({
description:
"仲介の指示文の不具合で構想生成が開始されないまま pending_timeout で失敗確定した小説を一括で復活させます。対象は status=planning・要対応・失敗工程=plan・失敗理由=pending_timeout で、未完了の仕事が無い作品だけに限ります。失敗記録を消して構想生成の仕事を入れ直し、合図（signalAll と同一経路）で仲介を起動します。対象が無ければ何もしません。",
request: z.object({}),
response: z.object({ revived: z.number()}),
// 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
privileged: [privileged.resolveMediatorPaths],
async handler(ctx) {
const db = getDb(ctx);
const rows = await db
.select()
.from(schema.novels)
.where(
and(
eq(schema.novels.status, "planning"),
eq(schema.novels.needsAttention, 1),
eq(schema.novels.failStage, "plan"),
eq(schema.novels.failReason, "pending_timeout"),
),
)
.orderBy(asc(schema.novels.id));
let revived = 0;
for (const novel of rows) {
if (await unfinishedWork(db, novel.id)) continue;
await clearNovelFail(db, novel.id);
await updateNovel(db, novel.id, { status: "planning"});
await enqueueNovelWork(db, novel.id, "plan", {});
revived++;
}
if (revived > 0) {
ctx.invalidateQueries();
await runSignalAll(ctx, db);
}
return { revived};
},
}),

requestReResearch: defineAction({
privileged: [privileged.resolveMediatorPaths],
description:
"作品メモへの指摘として再リサーチを依頼します。AIがWeb検索で調べ直し、作品メモを新しい版に更新します。執筆中の場合は、次のシーンの生成を再リサーチの完了まで待たせます。一時停止中は依頼できません。",
request: z.object({ novel_id: novelIdArg, text: z.string().trim().min(1).max(2000)}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status === "paused") throw new Error("一時停止中は再リサーチを依頼できません。再開してからお試しください");
if (novel.status === "done") throw new Error("完成した作品には再リサーチを依頼できません");
const work = await unfinishedWork(db, novel.id);
if (work && work.status === "processing") throw new Error("生成中です。終わってから依頼してください");
if (work) {
// 未実行の次シーン等の仕事を取り消し、再リサーチを先に入れる。
await db
.update(schema.novelWorkItems)
.set({ status: "cancelled", finishedAt: new Date()})
.where(eq(schema.novelWorkItems.id, work.id));
}
const confirmed = novel.confirmedPlanId!= null;
if (!confirmed) await updateNovel(db, novel.id, { status: "researching"});
await enqueueNovelWork(db, novel.id, "research", {
topics: [args.text],
phase: confirmed? "reresearch": "review_memo",
});
ctx.invalidateQueries();
await runSignalAll(ctx, db);
return { ok: true};
},
}),

editNovelMemo: defineAction({
privileged: [privileged.resolveMediatorPaths],
description:
"作品メモを直接編集します。各項目は本文と出典欄（source）を別々に持ちます。出典欄は作品ページで確認できるだけで、執筆用資料の作成や生成プロンプトなど AI へのインプットには一切含めません。編集内容は作品メモの新しい版として記録され、執筆用資料は次の生成前に作り直されます。見出しが一致する項目は出どころ（リサーチ由来など）を引き継ぎ、新しい見出しは「直接編集」の項目になります。出典欄が送られなかった項目は、見出しが一致する既存項目の出典欄を引き継ぎます。",
request: z.object({
novel_id: novelIdArg,
items: z
.array(
z.object({
heading: z.string().trim().min(1).max(200),
body: z.string().max(4000),
source: z.string().max(4000).optional(),
}),
)
.max(50),
}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (await unfinishedWork(db, novel.id)) {
const work = await unfinishedWork(db, novel.id);
if (work && work.status === "processing") throw new Error("生成中です。終わってから編集してください");
if (work && work.kind === "scene") {
await db
.update(schema.novelWorkItems)
.set({ status: "cancelled", finishedAt: new Date()})
.where(eq(schema.novelWorkItems.id, work.id));
} else if (work) {
throw new Error("生成中です。終わってから編集してください");
}
}
const latest = await getLatestMemo(db, novel.id);
const prev = memoItemsOf(latest);
const items: MemoItem[] = args.items.map((i) => {
const existing = prev.find((p) => p.heading === i.heading);
return {
id: existing?.id?? newMemoItemId(),
heading: i.heading,
body: i.body,
source: i.source!== undefined? i.source: (existing?.source?? ""),
origin: existing && existing.body === i.body && (i.source === undefined || i.source === existing.source) ? existing.origin : "user",
};
});
await createMemoVersion(db, novel.id, items, "user", "ユーザーが作品メモを直接編集した", "直接編集");
const fresh = await getNovelOrThrow(db, novel.id);
if (fresh.confirmedPlanId!= null && (fresh.status === "writing" || fresh.status === "waiting")) {
await kickWriting(db, fresh);
ctx.invalidateQueries();
// 執筆用資料の作り直し等の仕事が入った場合は投入時点で仲介を起こす。
await runSignalAll(ctx, db);
return { ok: true};
}
ctx.invalidateQueries();
return { ok: true};
},
}),

migrateNovelMemoSources: defineAction({
description:
"既存データの移行: 作品メモの各項目について、本文に併記されている出典の記述（「（出典：…）」「（…調査）」や情報源の名称だけの括弧書きなど）を本文から取り除き、出典欄（source）へ移した新しい版を作ります。出典欄は AI へのインプットに含めません。移すものが無ければ何もしません（冪等）。どの作品にも同じ規則で適用できます。",
request: z.object({ novel_id: novelIdArg }),
response: z.object({ migrated: z.boolean(), version: z.number(), items_changed: z.number() }),
async handler(ctx, args) {
const db = getDb(ctx);
await getNovelOrThrow(db, args.novel_id);
const latest = await getLatestMemo(db, args.novel_id);
if (!latest) return { migrated: false, version: 0, items_changed: 0 };
const items = memoItemsOf(latest);
let changed = 0;
const changedHeadings: string[] = [];
const next: MemoItem[] = items.map((i) => {
const split = splitSourceFromBody(i.body);
if (!split.source) return i;
changed++;
changedHeadings.push(i.heading);
const mergedSource = [i.source, split.source]
.filter(Boolean)
.filter((s, idx, arr) => arr.indexOf(s) === idx)
.join("／");
return {...i, body: split.body, source: mergedSource};
});
if (!changed) return { migrated: false, version: latest.version, items_changed: 0 };
const version = await createMemoVersion(
db,
args.novel_id,
next,
"research",
"出典を本文から出典欄へ分離した（既存データの移行）",
changedHeadings.map((h) => `出典を分離: ${h}`).join("／"),
);
ctx.invalidateQueries();
return { migrated: true, version: version ?? latest.version, items_changed: changed };
},
}),

returnToPlan: defineAction({
description:
"執筆開始後の作品を「構想に戻す」操作でレビュー中へ戻します。生成済みのシーン・章と章要約・推敲履歴は破棄記録へ保存してから削除します。作品メモは、確定後メモ（確定後に作られた版）を破棄し、確定時に凍結した確定前メモを作業用メモに戻します（再び確定した時点で、その時点の内容で改めて凍結と複製を行います）。生成条件スナップショットは破棄し、確定し直した時に取り直します。実行中の生成がある間は実行できません。完成した作品は戻せません。スキップ設定の作品でも、戻した後は自動確定しません。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status === "done") throw new Error("完成した作品は構想に戻せません");
if (novel.confirmedPlanId == null) throw new Error("まだ構想が確定していません");
const work = await unfinishedWork(db, novel.id);
if (work && work.status === "processing") throw new Error("生成中は構想に戻せません。生成が終わってからお試しください");
await cancelUnfinishedWork(db, novel.id);
const scenes = await db
.select()
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novel.id))
.orderBy(asc(schema.novelScenes.sceneNo));
const chapters = await db.select().from(schema.novelChapters).where(eq(schema.novelChapters.novelId, novel.id));
const polish = await db.select().from(schema.novelPolishRecords).where(eq(schema.novelPolishRecords.novelId, novel.id));
await db.insert(schema.novelDiscards).values({
novelId: novel.id,
kind: "return_to_plan",
discardedJson: JSON.stringify({ scenes, chapters, polish_records: polish}),
sceneCount: scenes.length,
});
await db.delete(schema.novelScenes).where(eq(schema.novelScenes.novelId, novel.id));
await db.delete(schema.novelChapters).where(eq(schema.novelChapters.novelId, novel.id));
await db.delete(schema.novelPolishRecords).where(eq(schema.novelPolishRecords.novelId, novel.id));
await db.delete(schema.novelSnapshots).where(eq(schema.novelSnapshots.novelId, novel.id));
// 作品メモの分離の巻き戻し: 確定後メモの版（凍結版より
// 大きい版番号）を全て破棄し、凍結を解除する。これで確定前メモが最新版＝
// 作業用メモに戻る。再確定時は confirmPlan が改めて凍結と複製を行う。
if (novel.frozenMemoVersion != null) {
await db
.delete(schema.novelMemos)
.where(and(eq(schema.novelMemos.novelId, novel.id), gt(schema.novelMemos.version, novel.frozenMemoVersion)));
}
await updateNovel(db, novel.id, {
status: "reviewing",
confirmedPlanId: null,
frozenMemoVersion: null,
autoConfirmDisabled: 1,
polishStage: "",
polishData: "{}",
materialText: "",
styleDesign: "",
materialMemoVersion: 0,
nextRunAt: null,
pausedFrom: "",
});
await clearNovelFail(db, novel.id);
ctx.invalidateQueries();
return { ok: true};
},
}),

duplicateNovelForRewrite: defineAction({
description:
"完成した作品を「執筆前に戻して複製」します。元の作品はそのまま残し、同じ作品をもう1つ作って一覧に加えます。複製側には作品設定（テーマ・長さ・視点・文体・文体見本・生成間隔・AI設定・メインキャラ・物語の種）・構想（全ての版と構想レビュー履歴）・作品メモのうち確定前メモ（確定時に凍結した版までの履歴）を引き継ぎ、確定後メモ・本文（章・シーン）・推敲履歴・紹介文・執筆用資料・確定時の生成条件スナップショット・作品レビューは引き継ぎません。複製側の状態は構想レビュー中（reviewing）で、自動確定はしません。複製側で構想を再確定すると、その時点の最新のキャラ設定でスナップショットを取り直して再生成できます。完成した作品だけが複製できます。",
request: z.object({ novel_id: novelIdArg}),
response: z.object({ novel_id: z.number()}),
async handler(ctx, args) {
const db = getDb(ctx);
const src = await getNovelOrThrow(db, args.novel_id);
if (src.status!== "done") throw new Error("完成した作品だけが複製できます");
const ins = await db
.insert(schema.novels)
.values({
title: src.title,
titleEdited: src.titleEdited,
status: "reviewing",
pausedFrom: "",
lengthTier: src.lengthTier,
targetChars: src.targetChars,
theme: src.theme,
seed: src.seed,
stylePreset: src.stylePreset,
styleSample: src.styleSample,
viewpointName: src.viewpointName,
viewpointPerson: src.viewpointPerson,
skipReview: src.skipReview,
skipPolish: src.skipPolish,
everConfirmed: src.everConfirmed,
// 「構想に戻す」と同じく、複製側は自動確定せずレビュー中で止める。
autoConfirmDisabled: 1,
engine: src.engine,
model: src.model,
intervalKind: src.intervalKind,
intervalMinutes: src.intervalMinutes,
weeklyWeekdays: src.weeklyWeekdays,
weeklyTime: src.weeklyTime,
nextRunAt: null,
currentPlanId: null,
confirmedPlanId: null,
// 執筆後の情報は引き継がない: 執筆用資料・紹介文・推敲の進み具合は空にする。
materialText: "",
styleDesign: "",
materialMemoVersion: 0,
blurb: "",
polishStage: "",
polishData: "{}",
})
.returning({ id: schema.novels.id});
const newId = ins[0]!.id;
// メインキャラ（並び順つき）。
const mains = await db
.select()
.from(schema.novelMainCharacters)
.where(eq(schema.novelMainCharacters.novelId, src.id))
.orderBy(asc(schema.novelMainCharacters.sortOrder));
for (const m of mains) {
await db.insert(schema.novelMainCharacters).values({ novelId: newId, characterId: m.characterId, sortOrder: m.sortOrder});
}
// 構想の全ての版（登場キャラつき）。版番号は元のまま引き継ぐ。
const plans = await db
.select()
.from(schema.novelPlans)
.where(eq(schema.novelPlans.novelId, src.id))
.orderBy(asc(schema.novelPlans.version));
const planIdMap = new Map<number, number>();
for (const p of plans) {
const pins = await db
.insert(schema.novelPlans)
.values({
novelId: newId,
version: p.version,
titleDraft: p.titleDraft,
synopsis: p.synopsis,
ending: p.ending,
chaptersJson: p.chaptersJson,
scenesJson: p.scenesJson,
viewpointName: p.viewpointName,
viewpointPerson: p.viewpointPerson,
reasoning: p.reasoning,
disclosuresJson: p.disclosuresJson,
missingInfoJson: p.missingInfoJson,
memoVersionApplied: p.memoVersionApplied,
promptText: p.promptText,
rawResponse: p.rawResponse,
createdAt: p.createdAt,
})
.returning({ id: schema.novelPlans.id});
const newPlanId = pins[0]!.id;
planIdMap.set(p.id, newPlanId);
const pcs = await db
.select()
.from(schema.novelPlanCharacters)
.where(eq(schema.novelPlanCharacters.planId, p.id))
.orderBy(asc(schema.novelPlanCharacters.id));
for (const c of pcs) {
await db.insert(schema.novelPlanCharacters).values({
planId: newPlanId,
kind: c.kind,
characterId: c.characterId,
name: c.name,
role: c.role,
reason: c.reason,
profile: c.profile,
});
}
}
// 構想レビューの履歴（版番号で記録されているため、そのまま引き継げる）。
const planReviews = await db
.select()
.from(schema.novelPlanReviews)
.where(eq(schema.novelPlanReviews.novelId, src.id))
.orderBy(asc(schema.novelPlanReviews.id));
for (const r of planReviews) {
await db.insert(schema.novelPlanReviews).values({
novelId: newId,
kind: r.kind,
fromVersion: r.fromVersion,
toVersion: r.toVersion,
feedback: r.feedback,
intent: r.intent,
diffJson: r.diffJson,
createdAt: r.createdAt,
});
}
// 作品メモは確定前メモだけを引き継ぐ: 凍結した版までの
// 履歴を複製側の（確定前の、編集可能な）作品メモとし、確定後メモは
// 引き継がない。凍結情報が無い作品（移行前のデータ等）では従来通り
// 全ての版を引き継ぐ。
const memos = (
await db
.select()
.from(schema.novelMemos)
.where(eq(schema.novelMemos.novelId, src.id))
.orderBy(asc(schema.novelMemos.version))
).filter((m) => src.frozenMemoVersion == null || m.version <= src.frozenMemoVersion);
for (const m of memos) {
await db.insert(schema.novelMemos).values({
novelId: newId,
version: m.version,
itemsJson: m.itemsJson,
changeKind: m.changeKind,
intent: m.intent,
diffSummary: m.diffSummary,
promptText: m.promptText,
rawResponse: m.rawResponse,
createdAt: m.createdAt,
});
}
// 現在の構想を複製側の対応する版へ付け替える（無ければ最新の版）。
const mappedCurrent = src.currentPlanId!= null? (planIdMap.get(src.currentPlanId)?? null): null;
const lastPlan = plans[plans.length - 1];
const fallbackCurrent = lastPlan? (planIdMap.get(lastPlan.id)?? null): null;
await updateNovel(db, newId, { currentPlanId: mappedCurrent?? fallbackCurrent});
await addAppLog(
db,
"novel",
`小説を複製: 「${src.title || "（タイトル未定）"}」`,
"完成作品を執筆前に戻して複製した。作品設定・構想・作品メモ（確定前メモのみ。確定後メモは引き継がない）は引き継ぎ、本文・推敲履歴・紹介文・執筆用資料・生成条件スナップショットは引き継がず、構想レビュー中の状態にした。元の作品はそのまま残した。",
"novel",
newId,
);
ctx.invalidateQueries();
return { novel_id: newId};
},
}),

exportNovel: defineAction({
description:
"完成した作品（または執筆途中の作品）をファイル出力用のテキストで返します。形式は txt / md で、タイトルと本文、シーン区切りは見出しとして残します。",
request: z.object({ novel_id: novelIdArg, format: z.enum(["txt", "md"])}),
response: z.object({ filename: z.string(), content: z.string()}),
async handler(ctx, args) {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
const chapters = await db
.select()
.from(schema.novelChapters)
.where(eq(schema.novelChapters.novelId, novel.id))
.orderBy(asc(schema.novelChapters.chapterNo));
const scenes = await db
.select()
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novel.id))
.orderBy(asc(schema.novelScenes.sceneNo));
const done = scenes.filter((s) => s.status === "done");
const md = args.format === "md";
const parts: string[] = [];
parts.push(md? `# ${novel.title}`: novel.title);
parts.push("");
const chapterTitle = new Map(chapters.map((c) => [c.id, c]));
let lastChapterId: number | null = null;
for (const s of done) {
if (s.chapterId!= null && s.chapterId!== lastChapterId) {
const ch = chapterTitle.get(s.chapterId);
if (ch) {
parts.push(md? `## 第${ch.chapterNo}章 ${ch.title}`: `第${ch.chapterNo}章 ${ch.title}`);
parts.push("");
}
lastChapterId = s.chapterId;
}
parts.push(md? `### シーン${s.sceneNo}`: ``);
parts.push("");
parts.push(s.body);
parts.push("");
}
const safeTitle = (novel.title || "無題").replace(/[\\/:*?"<>|]/g, "_");
return { filename: `${safeTitle}.${args.format}`, content: parts.join("\n")};
},
}),

exportNovelJson: defineAction({
description:
"完成した作品を、設定・構想・作品メモ（出典欄を含む。確定後メモは memo、確定時に凍結した確定前メモは memo_pre として区別して保持）・紹介文・本文全文（章・シーン構成と本文・要約）をすべて含むJSON（形式識別子 chara-chat-novel/1.0）で返します。ファイル出力用で、importNovelJson でそのまま取り込んで作品を再現できます。完成した作品だけが出力できます。表紙画像の実体はサーバからは読み出せない（blobs に読み取りAPIが無い）ため、表紙が設定されている作品では cover_url（表紙画像のURL）もあわせて返します。画面側はこのURLから画像を取得して base64 化し、JSON の cover フィールド（mime / data_base64）へ埋め込んでから保存します。表紙が無い作品では cover_url は null で、JSON に cover は含まれません。include_development=true の時だけプロンプト・応答と生成履歴を generation に追加します。",
request: z.object({ novel_id: novelIdArg, include_development: z.boolean().optional() }),
response: z.object({ filename: z.string(), content: z.string(), cover_url: z.string().nullable()}),
async handler(ctx, args) {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status!== "done") throw new Error("JSONで出力できるのは完成した作品だけです");
const planId = novel.confirmedPlanId ?? novel.currentPlanId;
const plan = await getPlanById(db, planId);
const planData = plan ? await planDataFromRow(db, plan) : null;
const mains = await novelMainCharacters(db, novel.id);
const mainOut = [];
for (const m of mains) {
const c = await findCharacter(db, m.characterId);
mainOut.push({ character_id: m.characterId, name: c ? c.displayName : "" });
}
const memo = await getLatestMemo(db, novel.id);
const memoItems = memoItemsOf(memo);
// 確定前メモ（凍結版）。未確定の作品では null（書き出しは完成作品のみ
// なので通常は必ず存在する）。
const frozenItems = await frozenMemoItems(db, novel);
const chapterRows = await db
.select()
.from(schema.novelChapters)
.where(eq(schema.novelChapters.novelId, novel.id))
.orderBy(asc(schema.novelChapters.chapterNo));
const chapterNoById = new Map(chapterRows.map((c) => [c.id, c.chapterNo]));
const sceneRows = await db
.select()
.from(schema.novelScenes)
.where(eq(schema.novelScenes.novelId, novel.id))
.orderBy(asc(schema.novelScenes.sceneNo));
const payload = {
format: NOVEL_JSON_FORMAT,
...(args.include_development === true ? { generation: await exportGeneration(db, novel.id, sceneRows) } : {}),
exported_at: new Date().toISOString(),
novel: {
title: novel.title,
length_tier: novel.lengthTier,
target_chars: novel.targetChars,
theme: novel.theme,
seed: novel.seed,
style_preset: novel.stylePreset,
viewpoint_name: novel.viewpointName,
viewpoint_person: novel.viewpointPerson,
skip_review: novel.skipReview === 1,
skip_polish: novel.skipPolish === 1,
engine: novel.engine,
model: novel.model,
interval_kind: novel.intervalKind,
interval_minutes: novel.intervalMinutes,
weekly_weekdays: parseJsonArraySafe<number>(novel.weeklyWeekdays),
weekly_time: novel.weeklyTime,
blurb: novel.blurb,
material_text: novel.materialText,
style_sample: novel.styleSample,
style_design: novel.styleDesign,
finished_at: novel.finishedAt ? novel.finishedAt.toISOString() : null,
},
main_characters: mainOut,
plan: planData
? {
title: planData.title,
synopsis: planData.synopsis,
ending: planData.ending,
chapters: planData.chapters,
scenes: planData.scenes,
characters: planData.characters,
viewpoint: planData.viewpoint,
reasoning: planData.reasoning,
disclosures: planData.disclosures,
missing_info: planData.missing_info,
}
: null,
// memo は確定後メモ（現在の作業用メモ）、memo_pre は確定前メモ
// （確定時に凍結した版）。取り込み側はこの区別を保って復元する。
memo: {
items: memoItems.map((i) => ({ heading: i.heading, body: i.body, source: i.source, origin: i.origin })),
},
memo_pre: frozenItems
? { items: frozenItems.map((i) => ({ heading: i.heading, body: i.body, source: i.source, origin: i.origin }))}
: null,
chapters: chapterRows.map((c) => ({
chapter_no: c.chapterNo,
title: c.title,
design: c.design,
summary: c.summary,
})),
scenes: sceneRows.map((s) => {
const design = parseJsonObjectSafe(s.designJson);
return {
scene_no: s.sceneNo,
chapter_no: s.chapterId != null ? (chapterNoById.get(s.chapterId) ?? null) : null,
purpose: typeof design.purpose === "string" ? design.purpose : "",
characters: Array.isArray(design.characters) ? (design.characters as string[]) : [],
place_time: typeof design.place_time === "string" ? design.place_time : "",
turning_point: typeof design.turning_point === "string" ? design.turning_point : "",
target_chars: typeof design.target_chars === "number" ? design.target_chars : 0,
narrator_belief: typeof design.narrator_belief === "string" ? design.narrator_belief : "",
pending_errand: typeof design.pending_errand === "string" ? design.pending_errand : "",
...(design.timeline ? { timeline: strVal(design.timeline) } : {}),
...(design.source_facts ? { source_facts: strVal(design.source_facts) } : {}),
present_surroundings: typeof design.present_surroundings === "string" ? design.present_surroundings : "",
character_drive: typeof design.character_drive === "string" ? design.character_drive : "",
relationship_shift: typeof design.relationship_shift === "string" ? design.relationship_shift : "",
pace: typeof design.pace === "string" ? design.pace : "",
body: s.body,
summary: s.summary,
status: s.status,
};
}),
};
const safeTitle = (novel.title || "無題").replace(/[\\/:*?"<>|]/g, "_");
return {
filename: `${safeTitle}.json`,
content: JSON.stringify(payload, null, 2),
// 表紙の実体は画面側がこのURLから取得してJSONへ埋め込む（上記の説明参照）。
cover_url: novel.coverBlobKey? await ctx.blobs.getUrl(novel.coverBlobKey).catch(() => null): null,
};
},
}),

importNovelJson: defineAction({
description:
"exportNovelJson が出力した小説JSON（形式識別子 chara-chat-novel/1.0）を取り込み、完成済みの作品として再現します。作品設定・構想・作品メモ（出典欄を含む。確定前メモ memo_pre と確定後メモ memo の区別も保ち、確定前メモは凍結した状態で復元する。区別の無い旧形式では現在のメモを両方に設定する）・紹介文・本文全文（章・シーン構成と本文・要約）を復元し、本文・目次・紹介文・メモまで読める状態にします。JSON に表紙画像（cover: { mime, data_base64 }。data URL形式や base64 / image_mime キーでも可）が含まれていれば、検証を通った場合に表紙もそのまま復元します。表紙データが壊れている場合は表紙なしで取り込みます（作品自体の取り込みは失敗させません）。メインキャラと構想の登場キャラは登録キャラと対応付けます（書き出し時のIDが実在し名前も一致する場合にそのIDで、そうでなければ名前の完全一致で照合）。対応付けられなかった登録キャラは unmatched_characters に名前を返し、その作品限りの登場人物として（登録キャラとは紐付けずに）残します。",
request: z.object({ json: z.string().min(1).max(120_000_000) }),
response: z.object({
novel_id: z.number(),
title: z.string(),
unmatched_characters: z.array(z.string()),
}),
async handler(ctx, args) {
const db = getDb(ctx);
let parsed: unknown;
try {
parsed = JSON.parse(args.json) as unknown;
} catch {
throw new Error("JSONとして読み取れませんでした");
}
const root = objRec(parsed);
const format = strVal(root.format);
if (!format.startsWith("chara-chat-novel/")) {
throw new Error("小説の書き出しJSONではありません（形式が違います）");
}
const n = objRec(root.novel);
const planIn = objRec(root.plan);
const scenesIn = (Array.isArray(root.scenes) ? root.scenes : []).map((v) => objRec(v));
if (scenesIn.length === 0) throw new Error("本文（シーン）が含まれていないため取り込めません");
const chaptersIn = (Array.isArray(root.chapters) ? root.chapters : []).map((v) => objRec(v));
const title = strVal(n.title) || strVal(planIn.title);
// ---- キャラ照合（ID＋名前一致 → 名前完全一致の順。当てはまらない場合は
// 別人のIDへ誤って紐付けないよう、対応付けなしにする）。
const matchCache = new Map<string, number | null>();
const matchCharacter = async (exportedId: unknown, name: string): Promise<number | null> => {
const key = `${typeof exportedId === "number" ? exportedId : ""}|${name}`;
const cached = matchCache.get(key);
if (cached !== undefined) return cached;
let result: number | null = null;
if (typeof exportedId === "number" && Number.isInteger(exportedId) && exportedId > 0) {
const byId = await findCharacter(db, exportedId);
if (byId && byId.displayName === name) result = byId.id;
}
if (result == null && name) {
const rows = await db
.select()
.from(schema.characters)
.where(eq(schema.characters.displayName, name))
.orderBy(asc(schema.characters.id));
if (rows[0]) result = rows[0].id;
}
matchCache.set(key, result);
return result;
};
const unmatched: string[] = [];
const noteUnmatched = (name: string) => {
if (name && !unmatched.includes(name)) unmatched.push(name);
};
// ---- 構想の登場キャラ（照合済みIDで組み直す）
type ImportedChar = {
kind: "main" | "added";
character_id: number | null;
name: string;
role: string;
reason: string;
profile: string;
};
const planCharsIn = (Array.isArray(planIn.characters) ? planIn.characters : []).map((v) => objRec(v));
const planChars: ImportedChar[] = [];
for (const c of planCharsIn) {
const name = strVal(c.name);
if (!name) continue;
const exportedId = c.character_id;
let matched: number | null = null;
if (exportedId != null) {
matched = await matchCharacter(exportedId, name);
if (matched == null) noteUnmatched(name);
}
planChars.push({
kind: c.kind === "added" ? "added" : "main",
character_id: matched,
name,
role: strVal(c.role),
reason: strVal(c.reason),
profile: strVal(c.profile),
});
}
// ---- メインキャラ（照合できたものだけ登録する）
const mainsIn = (Array.isArray(root.main_characters) ? root.main_characters : []).map((v) => objRec(v));
const mainIds: number[] = [];
for (const m of mainsIn) {
const name = strVal(m.name);
const matched = await matchCharacter(m.character_id, name);
if (matched == null) {
noteUnmatched(name);
continue;
}
if (!mainIds.includes(matched)) mainIds.push(matched);
}
// メインキャラがJSONに無い場合は、構想のメインキャラから補う。
if (mainIds.length === 0) {
for (const c of planChars) {
if (c.kind === "main" && c.character_id != null && !mainIds.includes(c.character_id)) {
mainIds.push(c.character_id);
}
}
}
// ---- 作品本体
const lengthTier = (["scene", "short", "medium", "long"] as const).includes(
strVal(n.length_tier) as "scene",
)
? (strVal(n.length_tier) as "scene" | "short" | "medium" | "long")
: "short";
const stylePreset = (Object.keys(STYLE_PRESETS) as string[]).includes(strVal(n.style_preset))
? strVal(n.style_preset)
: "objective";
const viewpointIn = objRec(planIn.viewpoint);
const viewpointPerson =
(strVal(n.viewpoint_person) || strVal(viewpointIn.person)) === "first" ? "first" : "third";
const planPerson = strVal(viewpointIn.person) || viewpointPerson;
const intervalKind = (["immediate", "minutes", "weekly"] as const).includes(
strVal(n.interval_kind) as "immediate",
)
? (strVal(n.interval_kind) as "immediate" | "minutes" | "weekly")
: "immediate";
const weeklyWeekdays = (Array.isArray(n.weekly_weekdays) ? n.weekly_weekdays : []).filter(
(x): x is number => typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 6,
);
const finishedAtRaw = strVal(n.finished_at);
const finishedAt = finishedAtRaw ? new Date(finishedAtRaw) : new Date();
const ins = await db
.insert(schema.novels)
.values({
title,
titleEdited: 1,
status: "done",
lengthTier,
targetChars:
typeof n.target_chars === "number" && Number.isInteger(n.target_chars) && n.target_chars > 0
? n.target_chars
: null,
theme: strVal(n.theme),
seed: strVal(n.seed),
stylePreset,
viewpointName: typeof n.viewpoint_name === "string" ? n.viewpoint_name : strVal(viewpointIn.name),
viewpointPerson,
skipReview: n.skip_review === true ? 1 : 0,
skipPolish: n.skip_polish === true ? 1 : 0,
everConfirmed: 1,
...sanitizeNovelAi(strVal(n.engine), strVal(n.model)),
intervalKind,
intervalMinutes:
typeof n.interval_minutes === "number" && Number.isInteger(n.interval_minutes) && n.interval_minutes > 0
? n.interval_minutes
: null,
weeklyWeekdays: JSON.stringify(weeklyWeekdays),
weeklyTime: strVal(n.weekly_time),
blurb: strVal(n.blurb),
materialText: strVal(n.material_text),
styleSample: strVal(n.style_sample),
styleDesign: strVal(n.style_design),
polishStage: "done",
finishedAt: Number.isNaN(finishedAt.getTime()) ? new Date() : finishedAt,
})
.returning({ id: schema.novels.id });
const novelId = ins[0]!.id;
for (let i = 0; i < mainIds.length; i++) {
await db
.insert(schema.novelMainCharacters)
.values({ novelId, characterId: mainIds[i]!, sortOrder: i });
}
// ---- 作品メモ（出典欄を含む。確定前メモ memo_pre と確定後メモ memo を
// 区別して復元する: 確定前メモを先に版として作って凍結し、確定後メモを
// その次の版＝作業用メモにする。memo_pre が無い旧形式のJSONでは、
// 確定後メモの内容をそのまま確定前メモとしても設定する（両方に設定）。
const toMemoItems = (raw: Record<string, unknown>[]): MemoItem[] =>
raw
.filter((i) => strVal(i.heading) || strVal(i.body))
.map((i) => ({
id: newMemoItemId(),
heading: strVal(i.heading),
body: strVal(i.body),
source: strVal(i.source),
origin: (["plan", "research", "user"] as const).includes(strVal(i.origin) as "plan")
? (strVal(i.origin) as MemoItem["origin"])
: "user",
}));
const memoIn = objRec(root.memo);
const memoItemsIn = toMemoItems((Array.isArray(memoIn.items) ? memoIn.items : []).map((v) => objRec(v)));
const memoPreIn = objRec(root.memo_pre);
const memoPreItemsIn = toMemoItems(
(Array.isArray(memoPreIn.items) ? memoPreIn.items : []).map((v) => objRec(v)),
);
let preMemoVersion = 0;
let memoVersion = 0;
let frozenMemoVersion = 0;
if (memoPreItemsIn.length) {
preMemoVersion =
(await createMemoVersion(db, novelId, memoPreItemsIn, "user", "JSONから取り込んだ（確定前メモ）", "")) ?? 0;
frozenMemoVersion = preMemoVersion;
}
if (memoItemsIn.length) {
memoVersion =
(await createMemoVersion(db, novelId, memoItemsIn, "user", "JSONから取り込んだ", "")) ?? 0;
if (!memoPreItemsIn.length) {
// 旧形式（確定前メモの区別が無い）: 現在のメモを両方に設定する。
preMemoVersion = memoVersion;
frozenMemoVersion = memoVersion;
}
} else if (memoPreItemsIn.length) {
memoVersion = preMemoVersion;
}
// ---- 構想（1版として復元し、現在版かつ確定済みにする）
const planChapters = (Array.isArray(planIn.chapters) ? planIn.chapters : []).map((v) => {
const c = objRec(v);
return { title: strVal(c.title), design: strVal(c.design) };
});
const planScenes = (Array.isArray(planIn.scenes) ? planIn.scenes : []).map((v) => {
const s = objRec(v);
return {
chapter: typeof s.chapter === "number" && Number.isInteger(s.chapter) ? s.chapter : null,
purpose: strVal(s.purpose),
characters: (Array.isArray(s.characters) ? s.characters : []).filter(
(x): x is string => typeof x === "string",
),
place_time: strVal(s.place_time),
turning_point: strVal(s.turning_point),
target_chars: typeof s.target_chars === "number" ? s.target_chars : 0,
narrator_belief: strVal(s.narrator_belief),
pending_errand: strVal(s.pending_errand),
present_surroundings: strVal(s.present_surroundings),
timeline: strVal(s.timeline).trim(),
source_facts: strVal(s.source_facts),
character_drive: strVal(s.character_drive),
relationship_shift: strVal(s.relationship_shift),
pace: strVal(s.pace),
};
});
// 構想がJSONに無い・空の場合は、章・シーンの実体から最小限の構想を補う。
const effChapters =
planChapters.length > 0
? planChapters
: chaptersIn.map((c) => ({ title: strVal(c.title), design: strVal(c.design) }));
const effScenes =
planScenes.length > 0
? planScenes
: scenesIn.map((s) => ({
chapter: typeof s.chapter_no === "number" ? s.chapter_no : null,
purpose: strVal(s.purpose),
characters: (Array.isArray(s.characters) ? s.characters : []).filter(
(x): x is string => typeof x === "string",
),
place_time: strVal(s.place_time),
turning_point: strVal(s.turning_point),
target_chars: typeof s.target_chars === "number" ? s.target_chars : 0,
narrator_belief: strVal(s.narrator_belief),
pending_errand: strVal(s.pending_errand),
present_surroundings: strVal(s.present_surroundings),
timeline: strVal(s.timeline).trim(),
source_facts: strVal(s.source_facts),
character_drive: strVal(s.character_drive),
relationship_shift: strVal(s.relationship_shift),
pace: strVal(s.pace),
}));
let effChars: ImportedChar[] = planChars;
if (effChars.length === 0) {
effChars = [];
for (const id of mainIds) {
const row = await findCharacter(db, id);
effChars.push({
kind: "main",
character_id: id,
name: row ? row.displayName : "",
role: "",
reason: "",
profile: "",
});
}
}
const planIns = await db
.insert(schema.novelPlans)
.values({
novelId,
version: 1,
titleDraft: strVal(planIn.title) || title,
synopsis: strVal(planIn.synopsis),
ending: strVal(planIn.ending),
chaptersJson: JSON.stringify(effChapters),
scenesJson: JSON.stringify(effScenes),
viewpointName: typeof viewpointIn.name === "string" ? viewpointIn.name : strVal(n.viewpoint_name),
viewpointPerson: planPerson === "first" ? "first" : "third",
reasoning: strVal(planIn.reasoning),
disclosuresJson: JSON.stringify(
(Array.isArray(planIn.disclosures) ? planIn.disclosures : [])
.map((v) => {
const d = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
return { topic: strVal(d.topic), known_from: strVal(d.known_from), false_belief: strVal(d.false_belief) };
})
.filter((d) => d.topic),
),
missingInfoJson: JSON.stringify(
(Array.isArray(planIn.missing_info) ? planIn.missing_info : []).filter(
(x): x is string => typeof x === "string",
),
),
// 確定時に適用されたメモの版は、復元した確定前メモの版を指す。
memoVersionApplied: preMemoVersion,
})
.returning({ id: schema.novelPlans.id });
const planId = planIns[0]!.id;
for (const c of effChars) {
await db.insert(schema.novelPlanCharacters).values({
planId,
kind: c.kind,
characterId: c.character_id,
name: c.name,
role: c.role,
reason: c.reason,
profile: c.profile,
});
}
await updateNovel(db, novelId, { currentPlanId: planId, confirmedPlanId: planId, frozenMemoVersion });
// ---- 章・シーンの実体化（本文・要約つき）
const chapterIdByNo = new Map<number, number>();
for (const c of chaptersIn) {
const no = typeof c.chapter_no === "number" && Number.isInteger(c.chapter_no) ? c.chapter_no : chapterIdByNo.size + 1;
const cins = await db
.insert(schema.novelChapters)
.values({
novelId,
planId,
chapterNo: no,
title: strVal(c.title),
design: strVal(c.design),
summary: strVal(c.summary),
})
.returning({ id: schema.novelChapters.id });
chapterIdByNo.set(no, cins[0]!.id);
}
for (let i = 0; i < scenesIn.length; i++) {
const s = scenesIn[i]!;
const sceneNo = typeof s.scene_no === "number" && Number.isInteger(s.scene_no) ? s.scene_no : i + 1;
const chapterNo = typeof s.chapter_no === "number" ? s.chapter_no : null;
const body = strVal(s.body);
const design = {
chapter: chapterNo,
purpose: strVal(s.purpose),
characters: (Array.isArray(s.characters) ? s.characters : []).filter(
(x): x is string => typeof x === "string",
),
place_time: strVal(s.place_time),
turning_point: strVal(s.turning_point),
target_chars: typeof s.target_chars === "number" ? s.target_chars : 0,
narrator_belief: strVal(s.narrator_belief),
pending_errand: strVal(s.pending_errand),
present_surroundings: strVal(s.present_surroundings),
timeline: strVal(s.timeline).trim(),
source_facts: strVal(s.source_facts),
character_drive: strVal(s.character_drive),
relationship_shift: strVal(s.relationship_shift),
pace: strVal(s.pace),
};
await db.insert(schema.novelScenes).values({
novelId,
planId,
sceneNo,
chapterId: chapterNo != null ? (chapterIdByNo.get(chapterNo) ?? null) : null,
designJson: JSON.stringify(design),
body,
summary: strVal(s.summary),
memoVersion,
stylePreset,
status: s.status === "pending" && !body ? "pending" : "done",
generatedAt: body ? new Date() : null,
});
}
// ---- 生成条件スナップショット（確定時と同じ形で取り直す）
const novelRow = await getNovelOrThrow(db, novelId);
const ai = await resolveNovelAi(db, novelRow);
const settings: { character_id: number; name: string; settings_text: string; relation_text: string }[] = [];
const seen = new Set<number>();
for (const c of effChars) {
if (c.character_id == null || seen.has(c.character_id)) continue;
seen.add(c.character_id);
const row = await findCharacter(db, c.character_id);
if (row) {
settings.push({
character_id: row.id,
name: row.displayName,
settings_text: row.settingsText,
relation_text: "", // 関係・呼び方は生成に使わない（旧スナップショットの形だけ残す）
});
}
}
await db.insert(schema.novelSnapshots).values({
novelId,
settingsJson: JSON.stringify(settings),
engine: ai.engine,
model: ai.model,
});
// 生成履歴は参照専用。取り込んだ仕事や指示を実行することはない。
// 開発向け履歴（generation）が含まれている場合だけ保存する。
const importedGeneration = objRec(root.generation);
if (Object.keys(importedGeneration).length > 0) {
await db.insert(schema.novelGeneration).values({
novelId, requestJson: JSON.stringify(importedGeneration), startedAt: new Date(),
});
}
// ---- 表紙画像（JSON の cover フィールドに base64 で含まれていれば復元する。
// 形式が対応外・データが壊れている場合は表紙なしで取り込む）。
let coverRestored = false;
{
const coverIn = objRec(root.cover);
let coverB64 = strVal(coverIn.data_base64) || strVal(coverIn.base64);
let coverMime = strVal(coverIn.mime) || strVal(coverIn.image_mime);
const dataUrl = /^data:([^;,]+);base64,([\s\S]*)$/.exec(coverB64);
if (dataUrl) {
if (!coverMime) coverMime = dataUrl[1]!;
coverB64 = dataUrl[2]!;
}
if (coverB64 && ["image/png", "image/jpeg", "image/webp"].includes(coverMime)) {
const bytes = new Uint8Array(Buffer.from(coverB64, "base64"));
if (bytes.length && validImageMime(bytes) === coverMime) {
const key = `novel-cover/${novelId}-${Date.now()}`;
await ctx.blobs.put(key, bytes, { contentType: coverMime});
await updateNovel(db, novelId, { coverBlobKey: key});
coverRestored = true;
}
}
}
await addAppLog(
db,
"novel",
`小説を取り込み: 「${title || "（タイトル未定）"}」`,
unmatched.length
? `書き出しJSONから完成作品として取り込んだ。対応付けられなかった登録キャラ: ${unmatched.join("、")}（この小説限りの登場人物として残した）${coverRestored? "表紙画像も復元した。": ""}`
: `書き出しJSONから完成作品として取り込んだ。${coverRestored? "表紙画像も復元した。": ""}`,
"novel",
novelId,
);
ctx.invalidateQueries();
return { novel_id: novelId, title, unmatched_characters: unmatched };
},
}),

submitNovelReview: defineAction({
description:
"完成した小説作品へのレビューを登録します。グッド／バッドの二択とレビュー内容（feedback、必須）を受け取ります。あわせて、どのシーンへの指摘か（scene_id、任意）も受け取ります。未選択は作品全体への指摘です。選んだシーンは作品レビュー記録に scene_id / scene_no として残し、履歴表示でも分かるようにします。グッドは作品レビュー履歴に記録するだけです。バッドで登場キャラ（character_id）を選んだ場合は、そのキャラの設定に対する指摘として通常のレビュー（reviews、target_kind=novel）をあわせて登録し、通常のレビューと同じ仕組みで設定の見直しが行われ、差分があれば承認待ちになって利用者の承認後に適用され、キャラ側のレビュー履歴にも残ります。その際、対象シーンの情報（シーン番号・設計・要約・本文）も見直しの材料に含めます。選べるのはその作品に登場する登録キャラだけで、この小説限りの未登録キャラは選べません。バッドでキャラを選ばなかった場合は、作品へのレビューとして作品側の履歴に残るだけで、改善処理は行いません。",
request: z.object({
novel_id: novelIdArg,
verdict: z.enum(["good", "bad"]),
feedback: z.string().trim().min(1).max(2000),
character_id: z.number().int().positive().nullable(),
scene_id: z.number().int().positive().nullable().optional(),
}),
response: z.object({ review_id: z.number(), linked_review_id: z.number().nullable()}),
// 仲介起動時のパス解決（環境変数化）に privileged を使う（他アクションと統一）。
privileged: [privileged.resolveMediatorPaths],
async handler(ctx, args) {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.status!== "done") throw new Error("レビューできるのは完成した作品だけです");
const title = novel.title || "（タイトル未定）";
// キャラ選択はバッドの時だけ意味を持つ。グッドでは選択を保持しない。
const selectedId = args.verdict === "bad"? args.character_id: null;
// シーン選択はグッド／バッド共通。未選択は作品全体への指摘。
let sceneId: number | null = null;
let sceneNo: number | null = null;
let sceneLabel = "";
if (args.scene_id != null) {
const sceneRows = await db
.select()
.from(schema.novelScenes)
.where(and(eq(schema.novelScenes.id, args.scene_id), eq(schema.novelScenes.novelId, novel.id)));
const sceneRow = sceneRows[0];
if (!sceneRow) throw new Error("選べるのは、この作品のシーンだけです");
sceneId = sceneRow.id;
sceneNo = sceneRow.sceneNo;
let purpose = "";
try {
const design = JSON.parse(sceneRow.designJson || "{}") as Record<string, unknown>;
if (typeof design.purpose === "string") purpose = design.purpose;
} catch { /* 設計が読めなくてもシーン番号だけで記録する */ }
sceneLabel = purpose ? `シーン${sceneNo}（${purpose}）` : `シーン${sceneNo}`;
}
let linkedReviewId: number | null = null;
let characterName = "";
if (selectedId != null) {
const reviewable = await reviewableCharacters(db, novel);
const target = reviewable.find((c) => c.character_id === selectedId);
if (!target) {
throw new Error("選べるのは、この作品に登場する登録キャラクターだけです（この小説限りのキャラクターは選べません）");
}
characterName = target.name;
const charRow = await findCharacter(db, selectedId);
if (!charRow) throw new Error("対象のキャラクターが見つかりません");
const ins = await db
.insert(schema.reviews)
.values({
characterId: selectedId,
targetKind: "novel",
targetId: novel.id,
messageId: null,
messageBody: sceneLabel ? `小説「${title}」／${sceneLabel}` : `小説「${title}」`,
feedback: args.feedback,
verdict: "bad",
status: "pending",
})
.returning({ id: schema.reviews.id});
linkedReviewId = ins[0]!.id;
await addAppLog(
db,
"review",
`レビュー登録（バッド・小説）: ${charRow.displayName}`,
`対象作品: 小説「${title}」${sceneLabel ? `\n対象シーン: ${sceneLabel}` : "\n対象シーン: 作品全体"}\n評価: バッド\n指摘: ${args.feedback}`,
"character",
selectedId,
);
}
const ins = await db
.insert(schema.novelWorkReviews)
.values({
novelId: novel.id,
verdict: args.verdict,
feedback: args.feedback,
characterId: selectedId,
characterName,
sceneId,
sceneNo,
linkedReviewId,
})
.returning({ id: schema.novelWorkReviews.id});
if (linkedReviewId == null) {
await addAppLog(
db,
"review",
args.verdict === "good"
? `作品レビュー登録（グッド）: 「${title}」`
: `作品レビュー登録（バッド）: 「${title}」`,
`対象作品: 小説「${title}」${sceneLabel ? `\n対象シーン: ${sceneLabel}` : "\n対象シーン: 作品全体"}\n評価: ${args.verdict === "good"? "グッド": "バッド"}（キャラ未選択のため、改善処理は行いません）\n内容: ${args.feedback}`,
"novel",
novel.id,
);
}
ctx.invalidateQueries();
if (linkedReviewId != null) {
// 設定の見直しの開始も通常レビューと同一の共通経路を通す。
await runSignalAll(ctx, db);
}
return { review_id: ins[0]!.id, linked_review_id: linkedReviewId};
},
}),

deleteNovel: defineAction({
description:
"小説を完全削除します。本文・構想・レビュー履歴・作品メモ・推敲履歴・生成条件スナップショット・破棄記録・表紙画像・読み上げ音声をすべて物理削除し、キュー上の仕事も取り消します。全体ログに残った生成記録は全体ログ側の保持規則に従い、削除では消えません。",
request: z.object({ novel_id: novelIdArg}),
response: okResponse,
async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
const db = getDb(ctx);
const novel = await getNovelOrThrow(db, args.novel_id);
if (novel.coverBlobKey) await ctx.blobs.delete(novel.coverBlobKey).catch(() => {});
if (novel.coverThumbBlobKey) await ctx.blobs.delete(novel.coverThumbBlobKey).catch(() => {});
// 小説の読み上げ音声も作品と一緒に消す。
const novelVoiceAssets = await db.select().from(schema.voiceAssets).where(and(eq(schema.voiceAssets.targetType, "novel"), eq(schema.voiceAssets.targetId, novel.id)));
for (const a of novelVoiceAssets) await ctx.blobs.delete(a.blobKey).catch(() => {});
const plans = await db.select({ id: schema.novelPlans.id}).from(schema.novelPlans).where(eq(schema.novelPlans.novelId, novel.id));
// DBの削除は batch で原子的に行う（blob実体はDB外なので先に消している）。
// 未完了仕事の取り消し（cancelUnfinishedWork 相当）も同じ batch に含める。
const deleteStmts: BatchItem<"sqlite">[] = [
db.delete(schema.voiceAssets).where(and(eq(schema.voiceAssets.targetType, "novel"), eq(schema.voiceAssets.targetId, novel.id))),
db.delete(schema.voiceJobs).where(and(eq(schema.voiceJobs.targetType, "novel"), eq(schema.voiceJobs.targetId, novel.id))),
db.update(schema.novelWorkItems).set({ status: "cancelled", finishedAt: new Date()}).where(and(eq(schema.novelWorkItems.novelId, novel.id), inArray(schema.novelWorkItems.status, ["pending", "processing", "auth_wait", "rate_wait"]))),
...plans.map((plan) => db.delete(schema.novelPlanCharacters).where(eq(schema.novelPlanCharacters.planId, plan.id))),
db.delete(schema.novelPlans).where(eq(schema.novelPlans.novelId, novel.id)),
db.delete(schema.novelPlanReviews).where(eq(schema.novelPlanReviews.novelId, novel.id)),
db.delete(schema.novelWorkReviews).where(eq(schema.novelWorkReviews.novelId, novel.id)),
db.delete(schema.novelMainCharacters).where(eq(schema.novelMainCharacters.novelId, novel.id)),
db.delete(schema.novelChapters).where(eq(schema.novelChapters.novelId, novel.id)),
db.delete(schema.novelScenes).where(eq(schema.novelScenes.novelId, novel.id)),
db.delete(schema.novelMemos).where(eq(schema.novelMemos.novelId, novel.id)),
db.delete(schema.novelPolishRecords).where(eq(schema.novelPolishRecords.novelId, novel.id)),
db.delete(schema.novelDiscards).where(eq(schema.novelDiscards.novelId, novel.id)),
db.delete(schema.novelSnapshots).where(eq(schema.novelSnapshots.novelId, novel.id)),
db.delete(schema.novelGeneration).where(eq(schema.novelGeneration.novelId, novel.id)),
db.delete(schema.novelWorkItems).where(eq(schema.novelWorkItems.novelId, novel.id)),
db.delete(schema.novels).where(eq(schema.novels.id, novel.id)),
];
const [firstDelete, ...restDelete] = deleteStmts;
if (firstDelete) await db.batch([firstDelete, ...restDelete]);
ctx.invalidateQueries();
return { ok: true};
},
}),
};
