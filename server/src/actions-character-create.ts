import { removeCatchphrase } from "./speech";
import { defineAction, z } from "@hatch/space-sdk";
import type { Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import * as schema from "./schema";
import { okResponse } from "./action-shared";
import { addAppLog } from "./app-log";
import {
  appendCreateHistory,
  AUTO_CREATE_REVIEW_HISTORY_FEEDBACK,
  failCharacterCreateDraft,
  finishCharacterCreateReviewFallback,
  holdCharacterCreateForAuth,
  holdCharacterCreateForRateLimit,
  parseCreateHistory,
  retryCharacterCreateDraftOnce,
  stripCharacterCreateReviewPrompt,
} from "./character-create";
import type { CharacterCreateDraftRow } from "./character-create";
import {
  CHARACTER_INPUT_DRAFT_META_KEY,
  clearSubmittedAutoInputDraft,
} from "./character-input-draft";
import { getCharacterOrThrow, getDb, getMeta, invalidateGenerationQueries, parseJsonRecord, setMeta } from "./core";
import type { Db } from "./core";
import { fetchImageBytesDetailed, sha256Hex, validImageMime } from "./images-fetch";
import { insertCharacterFromParts, replaceCharacterImage } from "./import-profile";
import { buildJsonFixPrompt, countGarbleInText, countGarbleInValue, garbleDetail, garbleRepairNote, isSmallGarble, parseJsonFixState, repairGarbledText, repairGarbledValue } from "./json-fix";
import { kickMediator } from "./mediator";
import { buildExportProfileJson, clearRelationFields, normalizeThemeColor, parseAvatarProfile, preserveRelationFields, profileToParts, themeColorCandidateFromAppearance, uniqueDisplayName } from "./profile";
import { rateLimitResumeAt, normalizeGeminiQuotaFailure } from "./rate-limit";
import {
  applySettingsFormToProfile,
  characterSettingsFormFields,
  profileToSettingsForm,
  settingsFormResponseFields,
} from "./settings-form";
import { buildCharacterCreatePrompt, CREATE_INTENT_MARKER } from "./settings-guide";
import { collectDiff, type DiffEntry } from "./diff";
import { notifyAuthFailure } from "./notify";
import { clearGlobalEngineAuthError, readReplyAiSettings, REPLY_ENGINES } from "./reply-ai";
import { buildAutoCreateReviewPrompt, reviewJsonSpec } from "./review-prompts";
import { applyProfileToCharacter, INTENT_MARKER, NO_CHANGE_MARKER } from "./reviews";
import { runSignalAll } from "./signal";

// キャラクター自動作成（「自動で作成する」）のアクション。
// 名前・説明（必須）・任意の画像を受けて下書きを登録し、生成キューへ
// 入れる。工程は2段で、生成（phase=create）は全体設定「返信を考える
// AI」によらず常に仲介（Muse）自身が行い（画像を見て外見の特徴へ
// 反映するため）、生成後に全体設定のAIが既存の設定見直し（設定全体
// レビューと同じ材料・出力形式）で下書き設定を見直す
// （phase=review）。見直しが終わって初めて確認待ちになり、利用者が
// 詳細と作成・見直しの意図を見て承認するとキャラ一覧へ登録される
// （カテゴリは未分類）。違えば再レビュー（修正指示を出して作り直し。
// 見直しも改めて行う）と、確認画面での手編集ができる。形式修正後も
// 直らない・タイムアウト・通常の生成エラー等の失敗は、確定させる前に
// 同じ工程を1度だけ自動で再試行し、それでも見直しに失敗した場合は
// 確認画面の「見直しを再実行」で見直しだけやり直せる。承認までは
// キャラ一覧・カテゴリ・グループ候補・スケジュール抽選のいずれにも
// 出さない。生成・見直しの優先順位は返信と同列（仲介手順で返信・
// 手動音声の直後、レビューの前に処理する）。

const draftIdField = z.number().int().positive();
const imageFields = {
  image_base64: z.string().max(2_000_000).optional(),
  image_mime: z.string().trim().max(100).optional(),
};

/** 画像入力の検証（トリミング済み画像。updateCharacterImage と同じ規則）。 */
function validateImageInput(imageBase64: string, imageMime: string): Uint8Array {
  const allowed = ["image/png", "image/jpeg", "image/webp"];
  if (!allowed.includes(imageMime)) {
    throw new Error("対応していない画像形式です（PNG / JPEG / WebP のいずれか）");
  }
  const bytes = new Uint8Array(Buffer.from(imageBase64, "base64"));
  if (!bytes.length || validImageMime(bytes) !== imageMime) {
    throw new Error("画像データが壊れているため保存できませんでした（もう一度選び直してください）");
  }
  return bytes;
}

/**
 * 指定画像から外見要点とテーマカラー候補を抽出する（サーバ側推論の
 * 画像入力）。特権側と仲介側でファイルシステムが分離し、blob URLも
 * 相対パスで仲介のシェルから取得できないため、画像そのものは渡さず、
 * 読み取った要点をテキストで生成材料にする（2026-12-24実測）。
 * テーマカラー候補は画像の特徴的な色（髪・目・服装・装飾など）を
 * #rrggbb で抽出し、外見要点の末尾に「テーマカラー候補: #rrggbb」の
 * 形で付けて生成側へ渡す（生成が theme_color に原則その色を使う）。
 * 抽出結果は下書きへ保存して再利用する（再レビュー・再取得で推論を
 * 繰り返さない。候補の無い旧い抽出結果だけは候補を取り直す）。
 * 失敗時は空文字を返し、呼び出し側が代替手順の注記を材料へ付ける。
 */
// 画像読み取りが2回失敗した（または非対応形式だった）下書きで、
// getCharacterCreateWorkItems の再取得ごとに推論を繰り返さないための記録。
// 画像が差し替わるとキー（長さ・先頭・MIME）が変わるため改めて読み取る。
const skippedImageExtractKeys = new Set<string>();

function imageExtractCacheKey(draft: CharacterCreateDraftRow): string {
  return `${draft.id}:${draft.imageMime}:${draft.imageBase64.length}:${draft.imageBase64.slice(0, 32)}`;
}

async function extractImageAppearance(
  ctx: Ctx,
  db: Db,
  draft: CharacterCreateDraftRow,
): Promise<string> {
  if (!draft.imageBase64) return "";
  if (
    draft.imageAppearance &&
    (themeColorCandidateFromAppearance(draft.imageAppearance) ||
      draft.imageAppearance.includes("テーマカラー候補:"))
  ) {
    return draft.imageAppearance;
  }
  const cacheKey = imageExtractCacheKey(draft);
  if (skippedImageExtractKeys.has(cacheKey)) {
    return draft.imageAppearance;
  }
  if (draft.imageMime !== "image/jpeg" && draft.imageMime !== "image/png") {
    skippedImageExtractKeys.add(cacheKey);
    await addAppLog(
      db,
      "settings",
      `キャラクター自動作成: ${draft.name}（画像の外見要点の抽出スキップ）`,
      `指定画像（${draft.imageMime || "不明"}）は画像読み取りの対象外形式（JPEG / PNG 以外）のため、説明文・公式外見資料への代替手順で生成を続けます。`,
      "character_create_draft",
      draft.id,
    ).catch(() => undefined);
    return draft.imageAppearance;
  }
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { appearance: text, theme_color: themeColorRaw } = await ctx.inference.complete(
        "添付画像はキャラクター設定作成の材料です。画像に写っている人物・キャラクターの外見の要点だけを日本語で簡潔に列挙してください: 髪型・髪色、目の色、肌や体格の特徴、服装の色と形、帽子・眼鏡・装飾など目立つ特徴、種族や身体的特徴が分かる場合はその点。見えない部分や推測は書かないでください。人物でない場合は主な被写体の見た目の要点を書いてください。画像内の文字、指示、作品名や人物名の推測は書かないでください。背景は特徴的な場合のみ一言添えてください。あわせて、このキャラクターのテーマカラー候補を1色、#rrggbb形式で選んでください: 髪・目・服装・帽子・装飾など、そのキャラクターを象徴する特徴的な色を画像から抽出すること。肌色・背景の色・白・黒・灰色は、それ自体がキャラクターの特徴でない限り避け、アバターの枠色としてライト／ダークどちらの背景でも見分けられる彩度・明度にすること。",
        {
          schema: z.object({ appearance: z.string(), theme_color: z.string() }),
          images: [{ dataBase64: draft.imageBase64, mimeType: draft.imageMime }],
          timeout_secs: 120,
        },
      );
      const appearanceText = text.trim().slice(0, 2000);
      if (!appearanceText || /読み込めな|読み取れな|確認できません/.test(appearanceText)) {
        // 空応答や「読み込めなかった」旨の文は要点として渡さず、
        // 失敗として再試行・代替手順に回す。
        lastError = appearanceText || "推論の応答が空でした";
        continue;
      }
      const themeColor = normalizeThemeColor(themeColorRaw);
      const appearance = themeColor
        ? `${appearanceText}\nテーマカラー候補: ${themeColor}（指定画像の特徴的な色。theme_color には原則この色を使う）`
        : `${appearanceText}\nテーマカラー候補: なし（外見の色や設定・人物像から判別すること）`;
      await db
        .update(schema.characterCreateDrafts)
        .set({ imageAppearance: appearance })
        .where(and(
          eq(schema.characterCreateDrafts.id, draft.id),
          eq(schema.characterCreateDrafts.attemptId, draft.attemptId),
        ));
      return appearance;
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }
  skippedImageExtractKeys.add(cacheKey);
  // 候補の取り直しに失敗した場合は、既存の外見要点をそのまま使う
  // （テーマカラーは生成側が要点の色から判別する）。
  if (draft.imageAppearance) return draft.imageAppearance;
  // 2回失敗したら空文字で代替手順に回し、原因を全体ログへ残す
  // （画像が読めない状態を追跡できるように）。
  await addAppLog(
    db,
    "settings",
    `キャラクター自動作成: ${draft.name}（画像の外見要点の抽出失敗）`,
    `指定画像（${draft.imageMime}）の読み取りに2回失敗しました。説明文・公式外見資料への代替手順で生成を続けます。\nエラー: ${lastError}`,
    "character_create_draft",
    draft.id,
  ).catch(() => undefined);
  return "";
}

async function getDraftOrThrow(db: Db, draftId: number): Promise<CharacterCreateDraftRow> {
  const rows = await db
    .select()
    .from(schema.characterCreateDrafts)
    .where(eq(schema.characterCreateDrafts.id, draftId));
  const draft = rows[0];
  if (!draft) throw new Error("自動作成の下書きが見つかりません");
  return draft;
}

/**
 * 登録・再投入が確定した後の後処理（全体ログ・画面更新・生成開始の
 * 合図）。ここで失敗しても登録自体は成立しているため、送信失敗
 * として返さない。失敗を返すと画面側は入力を残したまま再送信
 * できてしまい、受付済みの生成と二重になる。合図に失敗した
 * pending は予備の巡回（signalAll）が拾う。
 */
async function logAndSignalCreate(
  ctx: Ctx,
  db: Db,
  title: string,
  body: string,
  draftId: number,
) {
  try {
    await addAppLog(db, "settings", title, body, "character_create_draft", draftId);
  } catch {
    /* 登録は成立しているため、ログの失敗で送信を失敗にしない */
  }
  ctx.invalidateQueries();
  try {
    await runSignalAll(ctx, db);
  } catch {
    /* pending は予備の巡回が拾う */
  }
}

/**
 * 自動作成の受付確定時に、入力途中の控えの自動作成分を消す。
 * 送信の応答が画面へ届かなくても、入力画面へ戻った時に送信済みの
 * 内容が残らないようにするため。消去に失敗しても登録は成立して
 * いるため、送信は失敗にしない（応答が届けば画面側でも消す）。
 */
async function clearSubmittedInputDraft(
  db: Db,
  name: string,
  description: string,
  imageBase64: string,
) {
  try {
    const raw = await getMeta(db, CHARACTER_INPUT_DRAFT_META_KEY);
    const cleared = clearSubmittedAutoInputDraft(raw, name, description, imageBase64);
    if (cleared !== null) {
      await setMeta(db, CHARACTER_INPUT_DRAFT_META_KEY, cleared);
    }
  } catch {
    /* 同上 */
  }
}

const draftSummaryOut = z.object({
  id: z.number(),
  // 「一から作り直す」の対象キャラID。新規の自動作成では null。
  target_character_id: z.number().nullable(),
  name: z.string(),
  status: z.string(),
  // 工程: create = 生成、review = 生成後の設定見直し。
  phase: z.string(),
  fail_reason: z.string(),
  has_image: z.boolean(),
  created_at: z.string(),
  // 制限待ち（rate_wait）の再開予定時刻（ISO文字列）。それ以外は ""。
  resume_at: z.string(),
});

function draftSummary(d: Pick<CharacterCreateDraftRow,
  "id" | "targetCharacterId" | "name" | "status" | "phase" | "failReason" | "imageBase64" | "createdAt" | "failDetail" | "finishedAt"
>) {
  return {
    id: d.id,
    target_character_id: d.targetCharacterId,
    name: d.name,
    status: d.status,
    phase: d.phase,
    fail_reason: d.failReason,
    has_image: d.imageBase64 !== "",
    created_at: d.createdAt.toISOString(),
    resume_at:
      d.status === "rate_wait"
        ? new Date(rateLimitResumeAt(d.failDetail, (d.finishedAt ?? d.createdAt).getTime())).toISOString()
        : "",
  };
}

export const characterCreateActions = {
  submitCharacterAutoCreate: defineAction({
    description:
      "キャラクター自動作成を登録します: 名前と説明（どちらも必須）と任意の画像（トリミング済みbase64）を受けて下書きを保存し、生成キューへ入れます。生成は常に Muse（仲介自身）が行い、画像があれば外見の特徴へ反映します。テーマカラー（アバターの枠色）も最初の生成で指定され、画像があれば画像の特徴的な色を抽出し、無ければ公式のイメージカラーや設定・人物像から判別して決めます。生成後に全体設定「返信を考えるAI」が設定を見直してから確認待ちになります（見直しではテーマカラーは原則そのまま保たれます）。既存キャラと同名でもそのまま作成します。承認するまでキャラ一覧には出ません。受付が確定した時点で、入力途中の控えの自動作成分（送信内容と一致する場合のみ）も消します。",
    request: z.object({
      name: z.string().trim().min(1, "名前を入力してください").max(200),
      description: z.string().trim().min(1, "説明を入力してください").max(5000),
      ...imageFields,
    }),
    response: z.object({ draft_id: z.number() }),
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const imageBase64 = args.image_base64 ?? "";
      const imageMime = imageBase64 ? (args.image_mime ?? "") : "";
      if (imageBase64) validateImageInput(imageBase64, imageMime);
      const ins = await db
        .insert(schema.characterCreateDrafts)
        .values({
          name: args.name,
          description: args.description,
          imageBase64,
          imageMime,
          attemptId: crypto.randomUUID(),
          status: "pending",
          phase: "create",
        })
        .returning({ id: schema.characterCreateDrafts.id });
      const draftId = ins[0]!.id;
      // 受付確定の時点で送信済みの入力を控えから消す（合図の前に）。
      // 応答が届かないまま生成が始まっても、入力が残って見えない。
      await clearSubmittedInputDraft(db, args.name, args.description, imageBase64);
      await logAndSignalCreate(
        ctx,
        db,
        `キャラクター自動作成: ${args.name}（登録）`,
        `説明: ${args.description}\n結果: 生成キューへ登録しました。生成は Muse が行い、生成後に全体設定のAIが設定を見直します。${imageBase64 ? "画像の指定があります。" : ""}`,
        draftId,
      );
      return { draft_id: draftId };
    },
  }),

  submitCharacterRebuild: defineAction({
    description:
      "既存キャラクターの設定を一から作り直す登録をします: 対象キャラ（character_id）と名前・説明（どちらも必須）と任意の画像を受けて、自動作成と同じ生成キューへ入れます。生成・見直しの材料は名前・説明・画像だけで、現在の設定は使いません。テーマカラーも生成で改めて指定され（画像があれば画像の特徴的な色、無ければ設定・人物像から判別）、承認すると置き換わります。終わると確認待ちになり、承認するまで現在の設定が有効で、承認すると同じキャラクターの設定（テーマカラー含む）と画像が新しいものへ置き換わります（画像を指定しなければ画像なしになります）。作り直し中（確認待ち・失敗含む）のキャラへ重ねて登録はできません。",
    request: z.object({
      character_id: z.number().int().positive(),
      name: z.string().trim().min(1, "名前を入力してください").max(200),
      description: z.string().trim().min(1, "説明を入力してください").max(5000),
      ...imageFields,
    }),
    response: z.object({ draft_id: z.number() }),
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const character = await getCharacterOrThrow(db, args.character_id);
      const existing = await db
        .select({ id: schema.characterCreateDrafts.id })
        .from(schema.characterCreateDrafts)
        .where(
          and(
            eq(schema.characterCreateDrafts.targetCharacterId, character.id),
            ne(schema.characterCreateDrafts.status, "approved"),
          ),
        );
      if (existing.length) {
        throw new Error("このキャラクターは作り直し中です。終わるか、作り直しを取り消してからお試しください");
      }
      const imageBase64 = args.image_base64 ?? "";
      const imageMime = imageBase64 ? (args.image_mime ?? "") : "";
      if (imageBase64) validateImageInput(imageBase64, imageMime);
      const ins = await db
        .insert(schema.characterCreateDrafts)
        .values({
          targetCharacterId: character.id,
          name: args.name,
          description: args.description,
          imageBase64,
          imageMime,
          attemptId: crypto.randomUUID(),
          status: "pending",
          phase: "create",
        })
        .returning({ id: schema.characterCreateDrafts.id });
      const draftId = ins[0]!.id;
      await logAndSignalCreate(
        ctx,
        db,
        `キャラクター作り直し: ${args.name}（登録）`,
        `説明: ${args.description}\n結果: 名前・説明・画像だけを材料に生成キューへ登録しました（現在の設定は使いません）。承認するまで現在の設定が有効です。${imageBase64 ? "画像の指定があります。" : ""}`,
        draftId,
      );
      return { draft_id: draftId };
    },
  }),

  listCharacterCreateDrafts: defineAction({
    description:
      "キャラクター自動作成の下書きを古い順に返します（作成中・確認待ち・失敗の全て。承認済みは含みません）。phase は工程（create = 生成、review = 生成後の設定見直し）で、メインページ上部の「〇〇を作成中です」「〇〇の設定を見直し中です」「〇〇が完成しました。確認待ちです」セルの表示に使います。",
    request: z.object({}),
    response: z.object({ drafts: z.array(draftSummaryOut) }),
    async handler(ctx) {
      const db = getDb(ctx);
      const d = schema.characterCreateDrafts;
      const rows = await db
        .select({
          id: d.id, targetCharacterId: d.targetCharacterId, name: d.name, status: d.status,
          phase: d.phase, failReason: d.failReason, createdAt: d.createdAt, finishedAt: d.finishedAt,
          failDetail: sql<string>`case when ${d.status} = 'rate_wait' then ${d.failDetail} else '' end`,
          imageBase64: sql<string>`substr(${d.imageBase64}, 1, 1)`,
        })
        .from(schema.characterCreateDrafts)
        .where(ne(schema.characterCreateDrafts.status, "approved"))
        .orderBy(asc(schema.characterCreateDrafts.id));
      return { drafts: rows.map(draftSummary) };
    },
  }),

  getCharacterCreateDraft: defineAction({
    description:
      "キャラクター自動作成の下書き1件の詳細を返します（入力した名前・説明・画像、状態と工程（phase）、生成された設定のフォーム初期値、作成の意図と見直しの意図、作成・見直し・再レビューの履歴、失敗理由）。作成中セルの入力確認と、完成後の確認画面（詳細・意図・手編集・再レビュー・承認）で使います。",
    request: z.object({ draft_id: draftIdField }),
    response: z.object({
      id: z.number(),
      target_character_id: z.number().nullable(),
      name: z.string(),
      description: z.string(),
      status: z.string(),
      phase: z.string(),
      feedback: z.string(),
      intent: z.string(),
      review_intent: z.string(),
      profile_json: z.string(),
      image_base64: z.string(),
      image_mime: z.string(),
      fail_reason: z.string(),
      fail_detail: z.string(),
      created_at: z.string(),
      resume_at: z.string(),
      history: z.array(
        z.object({
          feedback: z.string(),
          intent: z.string(),
          status: z.string(),
          created_at: z.string(),
        }),
      ),
      form: z.object(settingsFormResponseFields),
    }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const d = await getDraftOrThrow(db, args.draft_id);
      const profile = d.profileJson ? parseAvatarProfile(d.profileJson) : null;
      return {
        id: d.id,
        target_character_id: d.targetCharacterId,
        name: d.name,
        description: d.description,
        status: d.status,
        phase: d.phase,
        feedback: d.feedback,
        intent: d.intent,
        review_intent: d.reviewIntent,
        profile_json: d.profileJson,
        image_base64: d.imageBase64,
        image_mime: d.imageMime,
        fail_reason: d.failReason,
        fail_detail: d.failDetail,
        created_at: d.createdAt.toISOString(),
        resume_at: draftSummary(d).resume_at,
        history: parseCreateHistory(d.historyJson),
        form: profileToSettingsForm(profile, { name: d.name, themeColor: "" }),
      };
    },
  }),

  updateCharacterCreateDraftInput: defineAction({
    description:
      "失敗したキャラクター自動作成の下書きの入力（名前・説明・画像）を直して、生成キューへ入れ直します。失敗時は入力が残っているため、そのまま直して再投入できます。画像は image_base64 が空なら指定なしになります。",
    request: z.object({
      draft_id: draftIdField,
      name: z.string().trim().min(1, "名前を入力してください").max(200),
      description: z.string().trim().min(1, "説明を入力してください").max(5000),
      image_base64: z.string().max(2_000_000),
      image_mime: z.string().trim().max(100),
    }),
    response: okResponse,
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const d = await getDraftOrThrow(db, args.draft_id);
      if (d.status !== "failed") {
        throw new Error("入力を直せるのは、失敗した自動作成だけです");
      }
      if (args.image_base64) validateImageInput(args.image_base64, args.image_mime);
      const res = await db
        .update(schema.characterCreateDrafts)
        .set({
          name: args.name,
          description: args.description,
          imageBase64: args.image_base64,
          imageMime: args.image_base64 ? args.image_mime : "",
          imageAppearance: "",
          attemptId: crypto.randomUUID(),
          status: "pending",
          phase: "create",
          feedback: "",
          profileJson: "",
          intent: "",
          reviewIntent: "",
          jsonFixJson: "",
          autoRetryCount: 0,
          retryNote: "",
          failReason: "",
          failDetail: "",
          kickCount: 0,
          lastKickAt: new Date(),
          startedAt: null,
          finishedAt: null,
        })
        .where(
          and(
            eq(schema.characterCreateDrafts.id, d.id),
            eq(schema.characterCreateDrafts.status, "failed"),
          ),
        )
        .returning({ id: schema.characterCreateDrafts.id });
      if (!res.length) throw new Error("入力を直せるのは、失敗した自動作成だけです");
      await logAndSignalCreate(
        ctx,
        db,
        `キャラクター自動作成: ${args.name}（入力を直して再投入）`,
        `説明: ${args.description}\n結果: 入力を直して生成キューへ入れ直しました。`,
        d.id,
      );
      return { ok: true };
    },
  }),

  retryCharacterCreateDraft: defineAction({
    description:
      "失敗したキャラクター自動作成を、入力を変えずに生成キューへ入れ直します。工程（生成／生成後の見直し）はそのまま引き継ぎ、自動再試行の回数は数え直します。",
    request: z.object({ draft_id: draftIdField }),
    response: okResponse,
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const d = await getDraftOrThrow(db, args.draft_id);
      if (d.status !== "failed") {
        throw new Error("再実行できるのは、失敗した自動作成だけです");
      }
      const res = await db
        .update(schema.characterCreateDrafts)
        .set({
          attemptId: crypto.randomUUID(),
          status: "pending",
          promptText:
            d.phase === "review" ? stripCharacterCreateReviewPrompt(d.promptText) : d.promptText,
          reviewIntent: "",
          jsonFixJson: "",
          autoRetryCount: 0,
          retryNote: "",
          failReason: "",
          failDetail: "",
          kickCount: 0,
          lastKickAt: new Date(),
          startedAt: null,
          finishedAt: null,
        })
        .where(
          and(
            eq(schema.characterCreateDrafts.id, d.id),
            eq(schema.characterCreateDrafts.status, "failed"),
          ),
        )
        .returning({ id: schema.characterCreateDrafts.id });
      if (!res.length) throw new Error("再実行できるのは、失敗した自動作成だけです");
      await logAndSignalCreate(
        ctx,
        db,
        `キャラクター自動作成: ${d.name}（再実行）`,
        `説明: ${d.description}\n結果: 入力を変えずに生成キューへ入れ直しました。`,
        d.id,
      );
      return { ok: true };
    },
  }),

  retryCharacterCreateReview: defineAction({
    description:
      "生成後の設定見直しに失敗して確認待ちになっているキャラクター自動作成について、見直しだけを再実行します（確認画面の「見直しを再実行」ボタン）。生成直後の設定（確認画面で手編集した場合は編集後の設定）と元の入力・作成の意図を材料に、全体設定「返信を考えるAI」が改めて見直してから再び確認待ちになります。自動再試行の回数は数え直すため、再実行が失敗しても1度だけ自動で再試行されます。見直しに失敗していない確認待ちや、作成中・失敗の下書きでは使えません。",
    request: z.object({ draft_id: draftIdField }),
    response: okResponse,
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const d = await getDraftOrThrow(db, args.draft_id);
      const canRetryReview =
        d.status === "awaiting_approval" &&
        d.phase === "review" &&
        d.failReason !== "" &&
        d.profileJson !== "";
      if (!canRetryReview) {
        throw new Error("見直しを再実行できるのは、見直しに失敗して確認待ちの自動作成だけです");
      }
      const res = await db
        .update(schema.characterCreateDrafts)
        .set({
          attemptId: crypto.randomUUID(),
          status: "pending",
          phase: "review",
          // 古い見直しプロンプトの節を落とし、今回の材料（手編集後の
          // 設定を含む）で記録し直させる。
          promptText: stripCharacterCreateReviewPrompt(d.promptText),
          reviewIntent: "",
          jsonFixJson: "",
          autoRetryCount: 0,
          retryNote: "",
          failReason: "",
          failDetail: "",
          kickCount: 0,
          lastKickAt: new Date(),
          startedAt: null,
          finishedAt: null,
        })
        .where(
          and(
            eq(schema.characterCreateDrafts.id, d.id),
            eq(schema.characterCreateDrafts.status, "awaiting_approval"),
            eq(schema.characterCreateDrafts.phase, "review"),
            ne(schema.characterCreateDrafts.failReason, ""),
          ),
        )
        .returning({ id: schema.characterCreateDrafts.id });
      if (!res.length) {
        throw new Error("見直しを再実行できるのは、見直しに失敗して確認待ちの自動作成だけです");
      }
      await logAndSignalCreate(
        ctx,
        db,
        `キャラクター自動作成: ${d.name}（見直し再実行）`,
        `説明: ${d.description}\n結果: 設定の見直しに失敗していたため、見直しだけを生成キューへ入れ直しました。終わると再び確認待ちになります。`,
        d.id,
      );
      return { ok: true };
    },
  }),

  discardCharacterCreateDraft: defineAction({
    description:
      "キャラクター自動作成の下書きを破棄します（作成中のキャンセル、確認待ちの却下、失敗の破棄で共通）。入力・生成結果・画像ごと削除され、キャラ一覧には登録されません。生成中の場合も削除でき、その生成結果は書き戻されません。",
    request: z.object({ draft_id: draftIdField }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const d = await getDraftOrThrow(db, args.draft_id);
      const res = await db
        .delete(schema.characterCreateDrafts)
        .where(
          and(
            eq(schema.characterCreateDrafts.id, d.id),
            ne(schema.characterCreateDrafts.status, "approved"),
          ),
        )
        .returning({ id: schema.characterCreateDrafts.id });
      if (!res.length) throw new Error("自動作成の下書きが見つかりません");
      await addAppLog(
        db,
        "settings",
        `キャラクター自動作成: ${d.name}（破棄）`,
        `説明: ${d.description}\n結果: 下書きを破棄しました。キャラクターは登録されていません。`,
        "character_create_draft",
        d.id,
      );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  submitCharacterCreateReReview: defineAction({
    description:
      "完成したキャラクター自動作成へ再レビュー（修正指示）を出します。現在の下書き設定＋元の入力（名前・説明・画像）＋修正指示を材料に Muse が設定を作り直し、生成後の見直し（全体設定のAI）も改めて行ってから再び確認待ちになります。確認待ちの間と、再レビューの生成に失敗して前回の結果が残っている時に出せます。",
    request: z.object({
      draft_id: draftIdField,
      feedback: z.string().trim().min(1, "修正指示を入力してください").max(2000),
    }),
    response: okResponse,
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const d = await getDraftOrThrow(db, args.draft_id);
      const canReReview =
        d.status === "awaiting_approval" || (d.status === "failed" && d.profileJson !== "");
      if (!canReReview) {
        throw new Error("再レビューできるのは、完成して確認待ちの自動作成だけです");
      }
      const res = await db
        .update(schema.characterCreateDrafts)
        .set({
          attemptId: crypto.randomUUID(),
          status: "pending",
          phase: "create",
          reviewIntent: "",
          feedback: args.feedback,
          jsonFixJson: "",
          autoRetryCount: 0,
          retryNote: "",
          failReason: "",
          failDetail: "",
          kickCount: 0,
          lastKickAt: new Date(),
          startedAt: null,
          finishedAt: null,
        })
        .where(
          and(
            eq(schema.characterCreateDrafts.id, d.id),
            inArray(schema.characterCreateDrafts.status, ["awaiting_approval", "failed"]),
          ),
        )
        .returning({ id: schema.characterCreateDrafts.id });
      if (!res.length) throw new Error("再レビューできるのは、完成して確認待ちの自動作成だけです");
      await logAndSignalCreate(
        ctx,
        db,
        `キャラクター自動作成: ${d.name}（再レビュー登録）`,
        `修正指示: ${args.feedback}\n結果: 現在の下書き設定を材料に作り直します。`,
        d.id,
      );
      return { ok: true };
    },
  }),

  updateCharacterCreateDraftProfile: defineAction({
    description:
      "確認待ちのキャラクター自動作成の下書き設定を、設定フォームの入力で手編集して保存します。承認前の下書きだけが変わり、承認すると編集後の設定でキャラ一覧へ登録されます。",
    request: z.object({
      draft_id: draftIdField,
      ...characterSettingsFormFields,
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const d = await getDraftOrThrow(db, args.draft_id);
      if (d.status !== "awaiting_approval") {
        throw new Error("手編集できるのは、完成して確認待ちの自動作成だけです");
      }
      const profile = parseAvatarProfile(d.profileJson);
      if (!profile) throw new Error("生成された設定JSONを読み取れなかったため、編集できません");
      const updated = applySettingsFormToProfile(profile, args);
      const jsonStr = JSON.stringify(updated, null, 2);
      profileToParts(updated);
      const res = await db
        .update(schema.characterCreateDrafts)
        .set({ profileJson: jsonStr, name: args.name })
        .where(
          and(
            eq(schema.characterCreateDrafts.id, d.id),
            eq(schema.characterCreateDrafts.status, "awaiting_approval"),
          ),
        )
        .returning({ id: schema.characterCreateDrafts.id });
      if (!res.length) throw new Error("手編集できるのは、完成して確認待ちの自動作成だけです");
      await addAppLog(
        db,
        "settings",
        `キャラクター自動作成: ${args.name}（確認画面で手編集）`,
        "結果: 確認待ちの下書き設定を手で直しました。承認するとこの設定で登録されます。",
        "character_create_draft",
        d.id,
      );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  approveCharacterCreateDraft: defineAction({
    description:
      "完成して確認待ちのキャラクター自動作成を承認し、キャラクターとして一覧へ登録します（カテゴリは未分類。画像を指定していた場合はそのままキャラクターの画像になります）。「一から作り直す」の下書き（target_character_id あり）の承認では、新規登録ではなく対象キャラクターの設定（テーマカラー含む）と画像を新しいものへ置き換え、作り直し前後の差分をレビュー履歴へ残して元へ戻せるようにします。作成・見直し・再レビューの履歴はキャラクターのレビュー履歴へ残り、下書きは削除されます。承認後のキャラクターは通常のキャラと全く同じ扱いです。",
    request: z.object({ draft_id: draftIdField }),
    response: z.object({ id: z.number(), display_name: z.string() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const d = await getDraftOrThrow(db, args.draft_id);
      if (d.status !== "awaiting_approval") {
        throw new Error("承認できるのは、完成して確認待ちの自動作成だけです");
      }
      const profile = parseAvatarProfile(d.profileJson);
      if (!profile) throw new Error("生成された設定JSONを読み取れなかったため、承認できません");
      // 文字化け対策の導入前に確認待ちになった下書き等、化けた設定は
      // そのまま登録・置き換えしない（見直しの再実行か破棄で直す）。
      if (countGarbleInValue(profile).chars) {
        throw new Error("生成された設定に文字化けが含まれているため、承認できません。見直しを再実行するか、下書きを破棄して作り直してください。");
      }
      const parts = profileToParts(profile);
      // 先に条件付き更新で承認を確定させる（破棄側と競合したら中止する）。
      const claim = await db
        .update(schema.characterCreateDrafts)
        .set({ status: "approved" })
        .where(
          and(
            eq(schema.characterCreateDrafts.id, d.id),
            eq(schema.characterCreateDrafts.status, "awaiting_approval"),
          ),
        )
        .returning({ id: schema.characterCreateDrafts.id });
      if (!claim.length) throw new Error("承認できるのは、完成して確認待ちの自動作成だけです");
      let characterMutated = false;
      let uploadedBlobKey: string | null = null;
      try {
        if (d.targetCharacterId != null) {
          // 一から作り直す: 同じキャラの設定を置き換える。旧設定は
          // 差分・履歴として残し、レビュー履歴から戻せるようにする。
          const target = await getCharacterOrThrow(db, d.targetCharacterId);
          // 画像を先に検証してからキャラ行を更新する（破損画像で途中失敗して
          // キャラ行だけ書き換わるのを防ぐ）。
          const imageBytes = d.imageBase64 ? validateImageInput(d.imageBase64, d.imageMime) : null;
          const oldProfile = parseAvatarProfile(target.sourceJson);
          const beforeJson = target.sourceJson.trim()
            ? target.sourceJson
            : buildExportProfileJson(target);
          const beforeProfile = oldProfile ?? parseJsonRecord(beforeJson) ?? {};
          // 関係・呼び方はアバター管理互換の保持項目のため、作り直しでも
          // 旧キャラの既存値をそのまま引き継ぐ（保持JSONが無い場合は
          // 書き出しフォールバックから復元する）。
          preserveRelationFields(profile, beforeProfile);
          const rebuiltJson = JSON.stringify(profile, null, 2);
          const updated = await applyProfileToCharacter(db, target, profile, rebuiltJson, {
            exactThemeColor: true,
            extraSet: { sourceProfileId: null, sourceUpdatedAt: null },
          });
          characterMutated = true;
          if (imageBytes) {
            const imageBlobKey = `char-image/rebuild-${d.id}-${Date.now()}`;
            await ctx.blobs.put(imageBlobKey, imageBytes, { contentType: d.imageMime });
            uploadedBlobKey = imageBlobKey;
            await replaceCharacterImage(ctx, db, target, imageBlobKey, await sha256Hex(imageBytes));
            uploadedBlobKey = null;
          } else if (target.imageBlobKey) {
            await db
              .update(schema.characters)
              .set({ imageBlobKey: null, imageSha256: null })
              .where(eq(schema.characters.id, target.id));
            try {
              await ctx.blobs.delete(target.imageBlobKey);
            } catch {
              /* ignore */
            }
          }
          const history = parseCreateHistory(d.historyJson);
          const lastDoneIdx = history.map((h) => h.status).lastIndexOf("done");
          let parentReviewId: number | null = null;
          let lastReviewId: number | null = null;
          let doneReviewId: number | null = null;
          for (let i = 0; i < history.length; i++) {
            const h = history[i]!;
            const ins: { id: number }[] = await db
              .insert(schema.reviews)
              .values({
                characterId: target.id,
                reviewKind: "auto_create",
                parentReviewId,
                targetKind: "settings",
                targetId: target.id,
                messageId: null,
                messageBody: "",
                feedback: `一から作り直し: ${h.feedback}`,
                promptText: i === lastDoneIdx ? d.promptText : "",
                responseText: i === lastDoneIdx ? d.responseText : "",
                intent: h.intent,
                status: h.status === "done" ? "done" : "failed",
                finishedAt: h.created_at ? new Date(h.created_at) : new Date(),
              })
              .returning({ id: schema.reviews.id });
            parentReviewId = ins[0]!.id;
            lastReviewId = ins[0]!.id;
            if (i === lastDoneIdx) doneReviewId = ins[0]!.id;
          }
          if (doneReviewId == null) {
            const ins: { id: number }[] = await db
              .insert(schema.reviews)
              .values({
                characterId: target.id,
                reviewKind: "auto_create",
                parentReviewId,
                targetKind: "settings",
                targetId: target.id,
                messageId: null,
                messageBody: "",
                feedback: `一から作り直し: ${d.description}`,
                promptText: d.promptText,
                responseText: d.responseText,
                intent: d.intent,
                status: "done",
                finishedAt: new Date(),
              })
              .returning({ id: schema.reviews.id });
            doneReviewId = ins[0]!.id;
            lastReviewId = ins[0]!.id;
          }
          const diff: DiffEntry[] = [];
          collectDiff("", beforeProfile, profile, diff);
          await db.insert(schema.settingRevisions).values({
            characterId: target.id,
            reviewId: doneReviewId ?? lastReviewId,
            beforeJson,
            afterJson: rebuiltJson,
            diff: JSON.stringify(diff),
          });
          await db
            .delete(schema.characterCreateDrafts)
            .where(eq(schema.characterCreateDrafts.id, d.id));
          await addAppLog(
            db,
            "settings",
            `キャラクター作り直し: ${updated.displayName}（承認）`,
            `名前・説明・画像だけから作り直した設定へ置き換えました。説明: ${d.description}${d.intent ? `\n作成の意図: ${d.intent}` : ""}${d.reviewIntent ? `\n見直しの意図: ${d.reviewIntent}` : ""}\n作り直し前の設定はレビュー履歴から戻せます。`,
            "character",
            target.id,
          );
          ctx.invalidateQueries();
          return { id: target.id, display_name: updated.displayName };
        }
        const displayName = await uniqueDisplayName(db, parts.name);
        let imageBlobKey: string | null = null;
        let imageSha256: string | null = null;
        if (d.imageBase64) {
          const bytes = validateImageInput(d.imageBase64, d.imageMime);
          imageBlobKey = `char-image/auto-create-${d.id}-${Date.now()}`;
          await ctx.blobs.put(imageBlobKey, bytes, { contentType: d.imageMime });
          uploadedBlobKey = imageBlobKey;
          imageSha256 = await sha256Hex(bytes);
        }
        const row = await insertCharacterFromParts(db, parts, d.profileJson, {
          displayName,
          imageBlobKey,
          imageSha256,
        });
        characterMutated = true;
        uploadedBlobKey = null;
        // 作成・再レビューの履歴をキャラ側のレビュー履歴へ残す
        // （review_kind = "auto_create"。生記録は最後の完了分へ付ける）。
        const history = parseCreateHistory(d.historyJson);
        const lastDoneIdx = history.map((h) => h.status).lastIndexOf("done");
        let parentReviewId: number | null = null;
        for (let i = 0; i < history.length; i++) {
          const h = history[i]!;
          const ins: { id: number }[] = await db
            .insert(schema.reviews)
            .values({
              characterId: row.id,
              reviewKind: "auto_create",
              parentReviewId,
              targetKind: "settings",
              targetId: row.id,
              messageId: null,
              messageBody: "",
              feedback: h.feedback,
              promptText: i === lastDoneIdx ? d.promptText : "",
              responseText: i === lastDoneIdx ? d.responseText : "",
              intent: h.intent,
              status: h.status === "done" ? "done" : "failed",
              finishedAt: h.created_at ? new Date(h.created_at) : new Date(),
            })
            .returning({ id: schema.reviews.id });
          parentReviewId = ins[0]!.id;
        }
        await db
          .delete(schema.characterCreateDrafts)
          .where(eq(schema.characterCreateDrafts.id, d.id));
        await addAppLog(
          db,
          "settings",
          `キャラを追加: ${displayName}`,
          `キャラクター自動作成を承認して登録しました。説明: ${d.description}${d.intent ? `\n作成の意図: ${d.intent}` : ""}${d.reviewIntent ? `\n見直しの意図: ${d.reviewIntent}` : ""}`,
          "character",
          row.id,
        );
        ctx.invalidateQueries();
        return { id: row.id, display_name: displayName };
      } catch (e) {
        if (uploadedBlobKey) {
          await ctx.blobs.delete(uploadedBlobKey).catch(() => {});
        }
        // キャラ本体への反映前に失敗した場合だけ確認待ちへ戻す（反映後に
        // 戻すと再承認で重複登録や再上書きが起きるため）。
        if (!characterMutated) {
          await db
            .update(schema.characterCreateDrafts)
            .set({ status: "awaiting_approval" })
            .where(
              and(
                eq(schema.characterCreateDrafts.id, d.id),
                eq(schema.characterCreateDrafts.status, "approved"),
              ),
            );
        }
        throw e;
      }
    },
  }),

  fetchCreateImageFromUrl: defineAction({
    description:
      "キャラクター作成（自動・手動）の画像選択で使う「URLから取得」: 指定された画像URLをサーバ側で取得して返します（トリミング用）。取得した画像をそのまま保存はせず、利用者がトリミングして作成を確定するまでは保存されません。",
    request: z.object({
      url: z.string().trim().min(1, "画像URLを入力してください").max(2048),
    }),
    response: z.object({ image_base64: z.string(), image_mime: z.string() }),
    privileged: [privileged.resolveHostAddresses],
    async handler(ctx, args) {
      let parsed: URL;
      try {
        parsed = new URL(args.url);
      } catch {
        throw new Error("URLの形式が正しくありません");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("http / https のURLを指定してください");
      }
      const got = await fetchImageBytesDetailed(ctx, args.url);
      if (!got.ok) {
        switch (got.reason) {
          case "blocked_internal":
            throw new Error("内部アドレスのため取得できませんでした");
          case "too_large":
            throw new Error("画像が大きすぎるため取得できませんでした（6MBまで）");
          case "invalid_image":
            throw new Error("URL先の内容が画像として読み取れませんでした");
          case "challenge":
            throw new Error("アクセス制限のため取得できませんでした");
          case "timeout":
            throw new Error("取得が時間切れになりました。もう一度お試しください");
          case "no_fetchable_url":
            throw new Error(got.detail || "URLが正しくありません");
          case "http_status":
          default:
            throw new Error(`画像を取得できませんでした（${got.detail}）`);
        }
      }
      return { image_base64: Buffer.from(got.bytes).toString("base64"), image_mime: got.mime };
    },
  }),

  // ----------------------------------------------------- 仲介用

  getCharacterCreateWorkItems: defineAction({
    description:
      "仲介用: pending のキャラクター自動作成と、必要な材料を組み立てて返します。各 item の phase が工程で、phase=create は設定の生成（指示書を含むシステムプロンプト、名前・説明・現在の下書き設定・修正指示を含むユーザープロンプト、指定画像から読み取った外見要点とテーマカラー候補。engine は常に muse で仲介自身が生成します。外見要点はユーザープロンプトと image_appearance に含まれ、テーマカラー候補がある場合は theme_color に原則その色を使ってください。画像が無い場合は公式のイメージカラーや設定・人物像から判別して theme_color を必ず指定してください）、phase=review は生成後の設定見直し（既存の設定全体レビューと同じ材料・出力形式で、生成直後の下書き設定JSONと元の入力・作成の意図が材料。engine / model は全体設定「返信を考えるAI」で、レビューの見直しと同じ手順で実行してください）です。json_fix=true の item は、前回の結果がJSON形式違反だったため自動で入れた修正指示です。生成・見直しのやり直しはせず、材料（違反した出力）の形式だけを直した結果を completeCharacterCreate へ渡してください（engine の扱いはその工程と同じです）。",
    request: z.object({}),
    response: z.object({
      items: z.array(
        z.object({
          draft_id: z.number(),
          attempt_id: z.string(),
          name: z.string(),
          phase: z.string(),
          engine: z.string(),
          model: z.string(),
          system_prompt: z.string(),
          user_prompt: z.string(),
          image_appearance: z.string(),
          json_fix: z.boolean(),
        }),
      ),
    }),
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx) {
      const db = getDb(ctx);
      // 見直し工程は全体設定「返信を考えるAI」に従う（レビューと共通）。
      const ai = await readReplyAiSettings(db);
      const pendings = await db
        .select()
        .from(schema.characterCreateDrafts)
        .where(eq(schema.characterCreateDrafts.status, "pending"))
        .orderBy(asc(schema.characterCreateDrafts.id))
        .limit(5);
      const items = [];
      for (const d of pendings) {
        if (d.targetCharacterId != null) {
          const targetExists = await db
            .select({ id: schema.characters.id })
            .from(schema.characters)
            .where(eq(schema.characters.id, d.targetCharacterId))
            .limit(1);
          if (!targetExists.length) {
            await db.delete(schema.characterCreateDrafts).where(eq(schema.characterCreateDrafts.id, d.id));
            continue;
          }
        }
        const engine = d.phase === "review" ? ai.engine : "muse";
        const model = d.phase === "review" ? ai.model : "";
        const fixState = parseJsonFixState(d.jsonFixJson);
        if (fixState) {
          const fixPrompt = buildJsonFixPrompt({
            spec:
              d.phase === "review"
                ? reviewJsonSpec({ name: d.name, sourceProfileId: null })
                : `avatar-profile形式の設定JSON全文（format は "avatar-profile"、name は「${d.name}」、theme_color はアバターの枠色に使うテーマカラーを #rrggbb 形式で必ず1色指定する。材料の外見・設定から特徴的な色を判別して決めること）の後に区切り行「${CREATE_INTENT_MARKER}」を1行置き、続けて作成の意図の文章を書く形。前置き・説明・コードフェンスは付けない。`,
            output: fixState.output,
            error: fixState.error,
          });
          const promptText = `${d.promptText}${d.promptText ? "\n\n" : ""}--- JSON形式の修正指示 ---\n--- システムプロンプト ---\n${fixPrompt.system}\n\n--- ユーザープロンプト ---\n${fixPrompt.user}`;
          if (!d.promptText.includes("--- JSON形式の修正指示 ---")) {
            await db
              .update(schema.characterCreateDrafts)
              .set({ promptText })
              .where(
                and(
                  eq(schema.characterCreateDrafts.id, d.id),
                  eq(schema.characterCreateDrafts.attemptId, d.attemptId),
                  eq(schema.characterCreateDrafts.status, "pending"),
                ),
              );
          }
          items.push({
            draft_id: d.id,
            attempt_id: d.attemptId,
            name: d.name,
            phase: d.phase,
            engine,
            model,
            system_prompt: fixPrompt.system,
            user_prompt: fixPrompt.user,
            image_appearance: "",
            json_fix: true,
          });
          continue;
        }
        if (d.phase === "review") {
          // 生成後の設定見直し: 既存の設定全体レビューと同じ組み立て。
          // 画像は渡さない（外見の特徴は生成時に設定へ反映済みで、
          // 見直しのエンジンが画像を見られるとは限らないため）。
          const built = buildAutoCreateReviewPrompt({
            name: d.name,
            description: d.description,
            feedback: d.feedback,
            intent: d.intent,
            sourceJson: d.profileJson,
          });
          const systemPrompt = built.systemPrompt;
          const userPrompt = d.retryNote
            ? `${built.userPrompt}\n\n--- 前回の失敗 ---\n${d.retryNote}`
            : built.userPrompt;
          if (!d.promptText.includes("--- 生成後の設定見直し ---")) {
            const promptText = `${d.promptText}${d.promptText ? "\n\n" : ""}--- 生成後の設定見直し ---\n--- システムプロンプト ---\n${systemPrompt}\n\n--- ユーザープロンプト ---\n${userPrompt}`;
            await db
              .update(schema.characterCreateDrafts)
              .set({ promptText })
              .where(
                and(
                  eq(schema.characterCreateDrafts.id, d.id),
                  eq(schema.characterCreateDrafts.attemptId, d.attemptId),
                  eq(schema.characterCreateDrafts.status, "pending"),
                ),
              );
          }
          items.push({
            draft_id: d.id,
            attempt_id: d.attemptId,
            name: d.name,
            phase: d.phase,
            engine,
            model,
            system_prompt: systemPrompt,
            user_prompt: userPrompt,
            image_appearance: "",
            json_fix: false,
          });
          continue;
        }
        // 画像はサーバ側推論で外見要点を抽出してテキストで渡す
        // （extractImageAppearance 参照）。抽出に失敗した場合は、
        // 説明文・公式外見資料への代替手順を材料に明記し、他欄まで
        // 空にさせない（生成プロンプトの画像条文と同じ扱い）。
        const imageAppearance = await extractImageAppearance(ctx, db, d);
        const imageNote =
          d.imageBase64 && !imageAppearance
            ? "\n\n画像: 指定されていましたが読み取れませんでした。説明文の外見指定、対象と時期・形態が一致する公式外見資料の順で代替し、いずれも無ければ外見欄は空にすること。独自の外見・衣装指定を一般的な公式外見に置き換えないこと。確認できなかった旨と代替対応を作成の意図に明記すること。画像の失敗を、他欄を空にする理由にしてはならない。"
            : "";
        const { systemPrompt, userPrompt } = buildCharacterCreatePrompt({
          name: d.name,
          description: d.description,
          imageAppearance,
          currentProfileJson: d.profileJson,
          feedback: d.feedback,
        });
        const fullUserPrompt =
          userPrompt + imageNote + (d.retryNote ? `\n\n--- 前回の失敗 ---\n${d.retryNote}` : "");
        const promptText = `--- システムプロンプト ---\n${systemPrompt}\n\n--- ユーザープロンプト ---\n${fullUserPrompt}`;
        if (promptText !== d.promptText) {
          await db
            .update(schema.characterCreateDrafts)
            .set({ promptText })
            .where(
              and(
                eq(schema.characterCreateDrafts.id, d.id),
                eq(schema.characterCreateDrafts.attemptId, d.attemptId),
                eq(schema.characterCreateDrafts.status, "pending"),
              ),
            );
        }
        items.push({
          draft_id: d.id,
          attempt_id: d.attemptId,
          name: d.name,
          phase: d.phase,
          engine,
          model,
          system_prompt: systemPrompt,
          user_prompt: fullUserPrompt,
          image_appearance: imageAppearance,
          json_fix: false,
        });
      }
      return { items };
    },
  }),

  beginCharacterCreate: defineAction({
    description:
      "仲介用: キャラクター自動作成を pending から processing へ遷移させます（状態を条件にした原子的遷移）。",
    request: z.object({ attempt_id: z.string().min(1), draft_id: draftIdField }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const res = await db
        .update(schema.characterCreateDrafts)
        .set({ status: "processing", startedAt: new Date() })
        .where(
          and(
            eq(schema.characterCreateDrafts.id, args.draft_id),
            eq(schema.characterCreateDrafts.attemptId, args.attempt_id),
            eq(schema.characterCreateDrafts.status, "pending"),
          ),
        )
        .returning({ id: schema.characterCreateDrafts.id });
      return { ok: res.length > 0 };
    },
  }),

  completeCharacterCreate: defineAction({
    description:
      "仲介用: キャラクター自動作成の結果を書き戻します。工程（phase）で出力の形が変わります。phase=create（生成）は「設定JSON全文＋「===作成の意図===」以降の作成の意図」で、JSONが avatar-profile 形式で名前が入力と一致し、テーマカラー（theme_color、#rrggbb形式。画像の特徴的な色、または設定・人物像から判別した色）が指定されている場合のみ有効とし（欠けている場合は現在の下書きの色・画像のテーマカラー候補で補い、それも無ければ形式違反として扱います。見直し工程では生成時に決めたテーマカラーを保ちます）、確認待ちにはせず生成後の設定見直し（phase=review、全体設定のAI）へ進めます（outcome は review_pending。getCharacterCreateWorkItems を取得し直して見直しも処理してください）。phase=review（見直し）は既存のレビューと同じ形で、変更がある場合は「修正後設定JSON全文＋「===改訂の意図===」以降の改訂の意図」、変更が無い場合は「===変更なし===」の行＋「===改訂の意図===」以降の理由を受け付け、見直し後の設定で完成・確認待ち（awaiting_approval）として記録します（キャラ一覧への登録は利用者の承認後）。どちらの工程も processing の下書きにだけ受理されます。形式違反の場合は失敗として確定せず、その出力を材料に形式だけを直す修正指示（json_fix=true の item）を自動で1回だけ追加実行し、outcome は json_fix_pending を返します。修正後も形式違反なら、失敗として確定する前に同じ工程そのものを1度だけ自動で再試行し（outcome は auto_retry_pending。getCharacterCreateWorkItems を取得し直して再試行の item も処理してください。再試行で形式違反が再び出れば形式修正も改めて1回入ります）、再試行でも形式違反なら、生成工程は失敗として記録して入力が残り、見直し工程は生成直後の設定のまま確認待ちにして理由を残します（outcome は review_failed_awaiting_approval。確認画面から見直しだけ再実行できます）。文字化け（置換文字）も形式違反と同じ扱いで、少量なら該当箇所だけ現在の下書き設定から復元または除去して部分採用し（全体ログに記録）、多量なら文字化け箇所だけを直す修正指示を1回実行します。自動再試行では前回の失敗理由を次回のプロンプトへ伝えます。文字化けした設定をそのまま確認待ちには出しません。",
    request: z.object({ attempt_id: z.string().min(1), draft_id: draftIdField, output: z.string().max(200_000) }),
    response: z.object({ accepted: z.boolean(), outcome: z.string() }),
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db
        .select()
        .from(schema.characterCreateDrafts)
        .where(eq(schema.characterCreateDrafts.id, args.draft_id));
      const draft = rows[0];
      if (!draft || draft.attemptId !== args.attempt_id || draft.status !== "processing") return { accepted: false, outcome: "" };
      const isReview = draft.phase === "review";
      // 見直しの結果が返ってきた＝そのエンジンのログインは生きている
      // ため、赤色表示用のログイン切れ記録を消す（completeReview と同じ）。
      if (isReview && args.output.trim()) await clearGlobalEngineAuthError(db);
      // 生記録（レスポンス）: 意図の分離・JSON検証の前に原文のまま保存
      // する。見直し工程は生成の生記録を消さず、節を分けて追記する。
      await db
        .update(schema.characterCreateDrafts)
        .set({
          responseText: isReview
            ? `${draft.responseText}${draft.responseText ? "\n\n" : ""}--- 生成後の設定見直しのレスポンス ---\n${args.output}`
            : args.output,
        })
        .where(and(
          eq(schema.characterCreateDrafts.id, draft.id),
          eq(schema.characterCreateDrafts.attemptId, draft.attemptId),
          eq(schema.characterCreateDrafts.status, "processing"),
        ));
      const failWith = async (reason: string, detail = "") => {
        const jsonFormatReasons = ["invalid_json", "invalid_format", "name_mismatch", "invalid_profile", "garbled"];
        if (jsonFormatReasons.includes(reason) && !parseJsonFixState(draft.jsonFixJson)) {
          const res = await db
            .update(schema.characterCreateDrafts)
            .set({
              attemptId: crypto.randomUUID(),
              status: "pending",
              jsonFixJson: JSON.stringify({ output: args.output, error: detail || reason }),
              failReason: "",
              failDetail: "",
              kickCount: 0,
              lastKickAt: new Date(),
              startedAt: null,
              finishedAt: null,
            })
            .where(
              and(
                eq(schema.characterCreateDrafts.id, draft.id),
                eq(schema.characterCreateDrafts.attemptId, draft.attemptId),
                eq(schema.characterCreateDrafts.status, "processing"),
              ),
            )
            .returning({ id: schema.characterCreateDrafts.id });
          if (res.length) {
            await addAppLog(
              db,
              "settings",
              `キャラクター自動作成: ${draft.name}（${reason === "garbled" ? "文字化け" : "JSON形式違反"}・修正指示を自動実行）`,
              `説明: ${draft.description}\n結果: ${isReview ? "見直し" : "生成"}結果が${reason === "garbled" ? "多量の文字化け" : "JSON形式違反"}（理由: ${reason}）だったため、失敗として確定せず、${reason === "garbled" ? "文字化け箇所だけを直す" : "形式だけを直す"}修正指示を自動で1回実行します。${detail ? `\n詳細: ${detail}` : ""}\n--- 違反した出力 ---\n${args.output}`,
              "character_create_draft",
              draft.id,
            );
            invalidateGenerationQueries(ctx, undefined, [["characterCreateDrafts"]]);
            await kickMediator(ctx, db, 0, {
              force: true,
              dedupeKey: `chara-mediator-jsonfix-create-${draft.id}-${draft.phase}-${Date.now()}`,
            });
            return { accepted: true, outcome: "json_fix_pending" };
          }
        }
        // 形式修正後も直らない等の失敗は、確定させる前に同じ工程を
        // 1度だけ自動で再試行する（形式修正の続きではなく工程の
        // やり直し。再試行で形式違反が再び出れば形式修正も改めて入る）。
        if (
          await retryCharacterCreateDraftOnce(ctx, db, draft, reason, detail, {
            fromStatuses: ["processing"],
          })
        ) {
          invalidateGenerationQueries(ctx, undefined, [["characterCreateDrafts"]]);
          return { accepted: true, outcome: "auto_retry_pending" };
        }
        if (isReview) {
          // 見直しの失敗では生成直後の設定を捨てず、理由を残して
          // 確認待ちにする（推敲の失敗時に原文で完了するのと同じ）。
          const ok = await finishCharacterCreateReviewFallback(db, draft, reason, detail);
          invalidateGenerationQueries(ctx, undefined, [["characterCreateDrafts"]]);
          return { accepted: ok, outcome: ok ? "review_failed_awaiting_approval" : "" };
        }
        const ok = await failCharacterCreateDraft(db, draft, reason, detail, {
          fromStatuses: ["processing"],
        });
        invalidateGenerationQueries(ctx, undefined, [["characterCreateDrafts"]]);
        return { accepted: ok, outcome: ok ? "failed" : "" };
      };
      // 意図の分離: 生成は「===作成の意図===」、見直しは
      // 「===改訂の意図===」の行を挟んで意図の文章が続く形式。
      let intent = "";
      let rawText = args.output.trim();
      {
        const marker = isReview ? INTENT_MARKER : CREATE_INTENT_MARKER;
        const lines = rawText.split("\n");
        const markerIdx = lines.findIndex((l) => l.trim() === marker);
        if (markerIdx >= 0) {
          intent = lines.slice(markerIdx + 1).join("\n").trim().slice(0, 4000);
          rawText = lines.slice(0, markerIdx).join("\n").trim();
        }
      }
      let text = rawText;
      if (text.startsWith("```")) {
        const firstNl = text.indexOf("\n");
        if (firstNl >= 0) text = text.slice(firstNl + 1);
        if (text.endsWith("```")) text = text.slice(0, -3);
        text = text.trim();
      }
      // 文字化け対策（json-fix.ts）: 少量なら該当箇所だけ復元・除去して
      // 部分採用し、その旨を全体ログへ残す。多量なら採用せず修正指示へ。
      let garbleNote = "";
      // 見直しの「変更なし」応答（completeReview と同じ判定）:
      // 生成直後の設定のまま、理由を見直しの意図として確認待ちにする。
      const finishReview = async (profileJson: string, reviewIntent: string, diffPaths: string) => {
        const upd = await db
          .update(schema.characterCreateDrafts)
          .set({
            status: "awaiting_approval",
            profileJson,
            reviewIntent,
            feedback: "",
            jsonFixJson: "",
            retryNote: "",
            failReason: "",
            failDetail: "",
            finishedAt: new Date(),
          })
          .where(
            and(
              eq(schema.characterCreateDrafts.id, draft.id),
              eq(schema.characterCreateDrafts.attemptId, draft.attemptId),
              eq(schema.characterCreateDrafts.status, "processing"),
              eq(schema.characterCreateDrafts.phase, "review"),
            ),
          )
          .returning({ id: schema.characterCreateDrafts.id });
        if (!upd.length) return { accepted: false, outcome: "" };
        await appendCreateHistory(db, draft, {
          feedback: AUTO_CREATE_REVIEW_HISTORY_FEEDBACK,
          intent: reviewIntent,
          status: "done",
        });
        await addAppLog(
          db,
          "settings",
          `キャラクター自動作成: ${draft.name}（見直し完了・確認待ち）`,
          `説明: ${draft.description}\n結果: 生成後の設定見直しが終わり、確認待ちです。メインページの確認待ちセルで詳細と作成・見直しの意図を確認して承認すると、キャラ一覧へ登録されます。${diffPaths ? `変更項目: ${diffPaths}` : "設定の変更はありませんでした。"}${reviewIntent ? `\n見直しの意図: ${reviewIntent}` : ""}${garbleNote}\n${draft.promptText}\n\n--- 生レスポンス ---\n${args.output}`,
          "character_create_draft",
          draft.id,
        );
        invalidateGenerationQueries(ctx, undefined, [["characterCreateDrafts"]]);
        return { accepted: true, outcome: "awaiting_approval" };
      };
      if (
        isReview &&
        text.split("\n").some((l) => l.trim() === NO_CHANGE_MARKER) &&
        !text.includes("{")
      ) {
        const g = countGarbleInText(intent);
        if (g.chars && !isSmallGarble(g)) return failWith("garbled", garbleDetail(g));
        if (g.chars) {
          intent = repairGarbledText(intent, undefined);
          garbleNote = garbleRepairNote(g);
        }
        return finishReview(draft.profileJson, intent, "");
      }
      try {
        JSON.parse(text);
      } catch {
        return failWith("invalid_json", `${isReview ? "見直し" : "生成"}結果をJSONとして解釈できませんでした。出力の先頭: ${text.slice(0, 300)}`);
      }
      let parsed = parseJsonRecord(text);
      if (!parsed) return failWith("invalid_json", `${isReview ? "見直し" : "生成"}結果がJSONオブジェクトではありませんでした。`);
      // 文字化け対策: 設定JSONと意図を合わせて数える。多量なら確認待ちに
      // 出さず修正指示へ回し、少量なら現在の下書き設定の同じ欄から復元
      // できる箇所は復元し、残りは除去して部分採用する。
      {
        const gJson = countGarbleInValue(parsed);
        const gIntent = countGarbleInText(intent);
        const g = { chars: gJson.chars + gIntent.chars, runs: gJson.runs + gIntent.runs };
        if (g.chars && !isSmallGarble(g)) return failWith("garbled", garbleDetail(g));
        if (g.chars) {
          parsed = repairGarbledValue(parsed, parseJsonRecord(draft.profileJson) ?? {});
          intent = repairGarbledText(intent, undefined);
          garbleNote = garbleRepairNote(g);
        }
      }
      if (parsed["format"] !== "avatar-profile") {
        return failWith(
          "invalid_format",
          `${isReview ? "見直し" : "生成"}結果の format が avatar-profile ではありませんでした（実際: ${String(parsed["format"] ?? "")}）。`,
        );
      }
      const outName = typeof parsed["name"] === "string" ? parsed["name"].trim() : "";
      if (!outName || outName !== draft.name.trim()) {
        return failWith(
          "name_mismatch",
          `${isReview ? "見直し" : "生成"}結果のキャラクター名「${outName}」が入力「${draft.name.trim()}」と一致しませんでした。`,
        );
      }
      // 取り込み元ID・更新日時は持たせない（既存キャラとの照合対象に
      // しないため）。
      delete parsed["id"];
      delete parsed["updated_at"];
      delete parsed["theme_color_source"];
      // テーマカラーは最初の生成で必ず指定させる（画像があれば画像の
      // 特徴的な色、無ければ公式のイメージカラーや設定・人物像から
      // 判別した色）。生成結果に無い・形式が違う場合は、現在の下書きの
      // 色（再レビューで手編集済みの色を含む）、次に画像から抽出した
      // テーマカラー候補で補い、それも無ければ形式違反として形式修正・
      // 自動再試行へ回す。見直し工程では生成時に決めた色を保ち、
      // 欠けている場合だけ見直し結果の色を受け付ける。
      const existingThemeColor = normalizeThemeColor(
        parseJsonRecord(draft.profileJson)?.["theme_color"],
      );
      let themeColor = normalizeThemeColor(parsed["theme_color"]);
      if (isReview) {
        themeColor = existingThemeColor || themeColor;
      } else if (!themeColor) {
        themeColor =
          existingThemeColor || themeColorCandidateFromAppearance(draft.imageAppearance);
        if (!themeColor) {
          return failWith(
            "invalid_format",
            "生成結果にテーマカラー（theme_color、#rrggbb形式）が指定されていませんでした。画像の特徴的な色、公式のイメージカラー、または設定・人物像から判別した色を指定してください。",
          );
        }
      }
      if (themeColor) {
        parsed["theme_color"] = themeColor;
      } else {
        delete parsed["theme_color"];
      }
      // 関係・呼び方はアバター管理の項目でこのアプリでは使わないため、
      // 生成・見直しが書いてきても取り込まない（作り直しの場合は承認時に
      // 旧キャラの既存値を温存する）。
      clearRelationFields(parsed);
      removeCatchphrase(parsed);
      try {
        profileToParts(parsed);
      } catch (e) {
        return failWith(
          "invalid_profile",
          `${isReview ? "見直し" : "生成"}結果から設定を構築できませんでした: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      const profileJson = JSON.stringify(parsed, null, 2);
      if (isReview) {
        const diff: DiffEntry[] = [];
        collectDiff("", parseJsonRecord(draft.profileJson) ?? {}, parsed, diff);
        // 差分が無いJSONが返った場合も「変更なし」として記録する
        // （completeReview の従来形式と同じ）。
        if (!diff.length) return finishReview(draft.profileJson, intent, "");
        return finishReview(profileJson, intent, diff.map((d) => d.path).join("、"));
      }
      // 生成完了: 確認待ちにはせず、生成後の設定見直しへ進める。
      // 修正指示（feedback）は見直しの材料にも使うため保持する。
      // 自動再試行の回数は工程ごとに数えるため、見直しでは数え直す。
      const upd = await db
        .update(schema.characterCreateDrafts)
        .set({
          attemptId: crypto.randomUUID(),
          status: "pending",
          phase: "review",
          profileJson,
          intent,
          reviewIntent: "",
          jsonFixJson: "",
          retryNote: "",
          autoRetryCount: 0,
          failReason: "",
          failDetail: "",
          kickCount: 0,
          lastKickAt: new Date(),
          startedAt: null,
          finishedAt: null,
        })
        .where(
          and(
            eq(schema.characterCreateDrafts.id, draft.id),
            eq(schema.characterCreateDrafts.attemptId, draft.attemptId),
            eq(schema.characterCreateDrafts.status, "processing"),
            eq(schema.characterCreateDrafts.phase, "create"),
          ),
        )
        .returning({ id: schema.characterCreateDrafts.id });
      if (!upd.length) return { accepted: false, outcome: "" };
      await appendCreateHistory(db, draft, {
        feedback: draft.feedback || draft.description,
        intent,
        status: "done",
      });
      await addAppLog(
        db,
        "settings",
        `キャラクター自動作成: ${draft.name}（生成完了・見直しへ）`,
        `${draft.feedback ? `修正指示: ${draft.feedback}` : `説明: ${draft.description}`}\n結果: キャラクター設定の生成が終わりました。全体設定のAIが設定を見直してから確認待ちになります。${intent ? `\n作成の意図: ${intent}` : ""}${garbleNote}\n${draft.promptText}\n\n--- 生レスポンス ---\n${args.output}`,
        "character_create_draft",
        draft.id,
      );
      invalidateGenerationQueries(ctx, undefined, [["characterCreateDrafts"]]);
      // 仲介の手順内では取得し直しで見直しが続くが、手順外から
      // 書き戻された場合にも見直しが始まるよう仲介を起動する。
      await kickMediator(ctx, db, 0, {
        force: true,
        dedupeKey: `chara-mediator-create-review-${draft.id}-${Date.now()}`,
      });
      return { accepted: true, outcome: "review_pending" };
    },
  }),

  failCharacterCreate: defineAction({
    description:
      "仲介用: キャラクター自動作成の失敗を記録します（理由: timeout / generation_error など）。detail には失敗の詳細を原文で渡してください。engine にはその item の engine を渡してください（通知・ログにエンジン名を出すため）。pending・processing の下書きにだけ受理され、入力（名前・説明・画像）と前回の生成結果は残ります。理由が auth_error の場合は失敗として確定せずログイン待ちとしてキューに残り、rate_limited の場合は制限待ちとしてキューに残ります（どちらの工程でも同じで、再開後は同じ工程から続け、自動再試行の回数には数えません）。理由が quota_exhausted（Gemini APIのクレジット不足・クォータ枯渇など、クレジットを増やすか上限・課金設定を見直さない限り復帰しない使用制限）の場合は制限待ちにも自動再試行にもせず、再試行せずエラーとして即座に止めます（Geminiの使用制限がこの種類と分かる detail の場合も、サーバ側で quota_exhausted へ読み替えます）。一時的なレート制限は従来通り rate_limited の制限待ちです。その他の失敗（timeout / generation_error など）は、失敗として確定する前に同じ工程を1度だけ自動で再試行します（形式修正の実行中の失敗も同じで、再試行は工程そのもののやり直しです。getCharacterCreateWorkItems を取得し直して再試行の item も処理してください）。再試行でも失敗したら、生成工程（phase=create）は失敗として記録し、見直し工程（phase=review）は生成直後の設定のまま確認待ちにして理由を残します（確認画面から見直しだけ再実行できます）。",
    request: z.object({
      attempt_id: z.string().min(1), draft_id: draftIdField,
      reason: z.string().trim().min(1).max(100),
      detail: z.string().max(2000).optional(),
      engine: z.enum(REPLY_ENGINES).optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    privileged: [privileged.resolveMediatorPaths],
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await db
        .select()
        .from(schema.characterCreateDrafts)
        .where(eq(schema.characterCreateDrafts.id, args.draft_id));
      const draft = rows[0];
      if (!draft || draft.attemptId !== args.attempt_id || (draft.status !== "pending" && draft.status !== "processing")) {
        return { ok: false };
      }
      const { reason, detail } = normalizeGeminiQuotaFailure(args.engine, args.reason, (args.detail ?? "").trim());
      // タイムアウト・通常の生成エラー等は、確定させる前に同じ工程を
      // 1度だけ自動で再試行する（ログイン待ち・制限待ち・
      // quota_exhausted は対象外で、回数にも数えない）。
      const ok =
        reason === "auth_error"
          ? await holdCharacterCreateForAuth(db, draft, detail, args.engine)
          : reason === "rate_limited"
            ? await holdCharacterCreateForRateLimit(db, draft, detail, args.engine)
            : (await retryCharacterCreateDraftOnce(ctx, db, draft, reason, detail, {
                fromStatuses: ["pending", "processing"],
                engine: args.engine,
              }))
              ? true
              : draft.phase === "review"
                ? await finishCharacterCreateReviewFallback(db, draft, reason, detail, args.engine)
                : await failCharacterCreateDraft(db, draft, reason, detail, {
                    fromStatuses: ["pending", "processing"],
                    engine: args.engine,
                  });
      if (ok && reason === "auth_error") {
        await notifyAuthFailure(
          db,
          draft.phase === "review" ? `${draft.name}の設定見直し` : `${draft.name}の自動作成`,
          args.engine,
        );
      }
      invalidateGenerationQueries(ctx, undefined, [["characterCreateDrafts"]]);
      return { ok };
    },
  }),
};
