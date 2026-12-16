import type { Ctx } from "@hatch/space-sdk";
import { asc, eq } from "drizzle-orm";
import * as schema from "./schema";
import { categoryDescendantIds } from "./category-tree";
import { addAppLog } from "./app-log";
import { parseJsonStringArray, parseJsonIntArray, JST_OFFSET_MS, jstParts, pad2 } from "./core";
import type { ScheduleRow, Db, CharacterRow } from "./core";
import { parseFlavors } from "./flavor-history";
import { rollGaugeLevel } from "./friendliness";
import { isRegenLocked } from "./regen";
import { activeRequest } from "./requests";
import { allCategoryRows, categoryIdsByCharacter } from "./state-builders";
import { isTopicPending, kickTopic } from "./topics";

const SLOT_FIRE_WINDOW_MS = 30 * 60 * 1000;

/**
 * スケジュールの「最新の未処理スロット」を返す。候補は過去7日分までの
 * （頻度・曜日・時刻）の組み合わせで作り、現在時刻以前のもののうち最も新しい
 * スロットだけを対象にする。それより古いスロットは破棄する（ログにも残さない）。
 * last_fired_slot 以前（処理済み）のスロットは対象にしない。
 */
function latestUnprocessedSlot(s: ScheduleRow, nowMs: number): { key: string; atMs: number } | null {
  const times = parseJsonStringArray(s.times);
  if (!times.length) return null;
  const weekdays = parseJsonIntArray(s.weekdays);
  const jstNow = new Date(nowMs + JST_OFFSET_MS);
  const todayStart = Date.UTC(jstNow.getUTCFullYear(), jstNow.getUTCMonth(), jstNow.getUTCDate());
  let best: { key: string; atMs: number } | null = null;
  for (let back = 0; back < 8; back++) {
    const dayStart = todayStart - back * 86_400_000;
    const day = new Date(dayStart);
    if (s.frequency === "weekly" && !weekdays.includes(day.getUTCDay())) continue;
    for (const t of times) {
      const [h = 0, m = 0] = t.split(":").map(Number);
      const atMs = dayStart + (h * 60 + m) * 60_000 - JST_OFFSET_MS;
      if (atMs > nowMs) continue;
      const kp = jstParts(atMs);
      const key = `${kp.year}-${pad2(kp.month)}-${pad2(kp.day)} ${t}`;
      if (s.lastFiredSlot && key <= s.lastFiredSlot) continue;
      if (!best || atMs > best.atMs) best = { key, atMs };
    }
  }
  return best;
}

async function markSlotFired(db: Db, s: ScheduleRow, key: string) {
  await db
    .update(schema.schedules)
    .set({ lastFiredSlot: key, updatedAt: new Date() })
    .where(eq(schema.schedules.id, s.id));
}

/** 既存グループ対象の発火。発火できたら対象表示名、スキップしたら null を返す（理由は自動生成ログへ残す）。 */
async function fireExistingSchedule(ctx: Ctx, db: Db, s: ScheduleRow, slotKey: string): Promise<string | null> {
  const skip = async (reason: string): Promise<null> => {
    await addAppLog(db, "auto", `自動生成をスキップ: ${s.name}`, reason, "schedule", s.id);
    return null;
  };
  if (s.targetGroupId == null) {
    return skip("対象グループが設定されていないため、この回は生成しませんでした。");
  }
  const grows = await db.select().from(schema.groups).where(eq(schema.groups.id, s.targetGroupId));
  const g = grows[0];
  if (!g || g.status !== "active") {
    // 対象グループが削除・解散されていたら、スケジュールを自動で無効化する。
    await db.update(schema.schedules).set({ enabled: 0, updatedAt: new Date() }).where(eq(schema.schedules.id, s.id));
    await addAppLog(
      db,
      "auto",
      `スケジュールを無効化: ${s.name}`,
      "対象のグループチャットが削除・解散されていたため、スケジュールを自動で無効化しました。",
      "schedule",
      s.id,
    );
    return null;
  }
  if (g.roleplayCharacterId != null) {
    return skip(`グループ「${g.name}」になりきり設定が有効なため、この回は生成しませんでした。`);
  }
  // 選び直しの適用ロック中は自動生成しない（再生成機能 設計書 v0.2: ロックは
  // スケジューラの自動生成も従う）。
  if (await isRegenLocked(db, "group", g.id)) {
    return skip(`グループ「${g.name}」で再生成の選び直しを適用中のため、この回は生成しませんでした。`);
  }
  const active = await activeRequest(db, "group", g.id);
  if (active) {
    return skip(`グループ「${g.name}」に返信待ち・生成中のリクエストがあるため、この回は生成しませんでした。`);
  }
  if (s.autoTopicStart === 1) {
    // 冒頭に議題を自動投稿（PR #6 取り込み）: 通常の冒頭生成の代わりに、
    // 「自動」ボタンが押されたときと同じ議題の処理（kickTopic → 仲介が
    // 議題を生成・投稿 → postTopic が返信生成を開始）を行う。通常の冒頭
    // 生成は重ねて行わない。議題の準備中は投下できないため、この回は
    // スキップする（既存の混雑時の扱いに揃え、割り込まない）。
    // フレーバーはグループ側の設定を getTopicContext が読むため、議題文は
    // グループのフレーバーにそのまま従う。
    if (await isTopicPending(db, "group", g.id)) {
      return skip(`グループ「${g.name}」で議題を準備中のため、この回は生成しませんでした。`);
    }
    await kickTopic(ctx, db, "group", g.id, false, {
      scheduleId: s.id,
      unrelatedFrequency: s.autoTopicUnrelated,
      requestText: s.autoTopicRequest,
    });
    await addAppLog(
      db,
      "auto",
      `議題の自動投稿を開始: ${s.name}`,
      `スケジュール「${s.name}」（${slotKey} JST）が発火し、グループ「${g.name}」で冒頭に議題を自動投稿します。議題が投稿されると、そこから掛け合いが始まります。`,
      "schedule",
      s.id,
    );
    return null;
  }
  await db.insert(schema.replyRequests).values({
    targetKind: "group",
    targetId: g.id,
    uptoSeq: Math.max(0, g.nextSeq - 1),
    status: "pending",
    origin: "auto",
    scheduleId: s.id,
  });
  await addAppLog(
    db,
    "auto",
    `自動生成を開始: ${s.name}`,
    `スケジュール「${s.name}」（${slotKey} JST）が発火し、グループ「${g.name}」で自動生成を開始しました。`,
    "schedule",
    s.id,
  );
  return `${g.name}（自動生成）`;
}

/**
 * ランダム抽選でグループを作成する共通経路。
 * スケジュールの新規チャット型（fireNewSchedule）と
 * createRandomGroupNow アクション（画面のボタンは2026-12-17に撤去）が共用する。母集団から
 * minMembers〜maxMembers の人数をランダムに決めて抽選し、グループと参加者を
 * 保存する。生成（返信リクエストの作成）は含まない — 必要な呼び出し側が
 * 別途行う。母集団が minMembers 未満なら null を返す。
 * name が null の時は参加キャラ名の連結で自動命名する（createGroup と同じ）。
 */
export async function createRandomGroup(
  db: Db,
  opts: {
    population: CharacterRow[];
    minMembers: number;
    maxMembers: number;
    allowGuests: number;
    allowMobs: number;
    allowNarration: number;
    // Web検索（2026-12-13）: 作成するグループの web_search_enabled。
    // 未指定の呼び出しは従来どおりオフ（0）。
    webSearchEnabled?: number;
    // 友好度（2026-12-07 追加要望）: 作成するグループ全体の友好度レベル。
    // 未指定の呼び出しは従来どおり既定 3（ふつう）。
    friendlinessLevel?: number;
    // トーン（2026-12-07）: 作成するグループ全体のトーンレベル。友好度とは
    // 独立。未指定の呼び出しは従来どおり既定 3（ふつう）。
    toneLevel?: number;
    flavors: string[];
    name: string | null;
  },
): Promise<{ groupId: number; name: string; picked: CharacterRow[] } | null> {
  if (opts.population.length < opts.minMembers) return null;
  const span = Math.max(0, opts.maxMembers - opts.minMembers);
  const count = Math.min(opts.population.length, opts.minMembers + Math.floor(Math.random() * (span + 1)));
  const shuffled = [...opts.population];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = shuffled[i]!;
    shuffled[i] = shuffled[j]!;
    shuffled[j] = tmp;
  }
  const picked = shuffled.slice(0, count);
  const name = (opts.name ?? picked.map((c) => c.displayName).join("・")).slice(0, 60);
  const ins = await db
    .insert(schema.groups)
    .values({
      name,
      status: "active",
      allowGuests: opts.allowGuests,
      allowMobs: opts.allowMobs,
      allowNarration: opts.allowNarration,
      webSearchEnabled: opts.webSearchEnabled ?? 0,
      friendlinessLevel: opts.friendlinessLevel ?? 3,
      toneLevel: opts.toneLevel ?? 3,
      flavors: JSON.stringify(opts.flavors),
    })
    .returning({ id: schema.groups.id });
  const gid = ins[0]!.id;
  for (const c of picked) {
    await db.insert(schema.groupMembers).values({ groupId: gid, characterId: c.id });
  }
  return { groupId: gid, name, picked };
}

/** 新規チャット対象の発火。カテゴリの母集団からランダム抽選してグループを作る。
 * カテゴリ未指定（category_ids が空）の
 * 場合は全登録キャラを母集団とする。カテゴリが指定されている場合は従来どおり
 * 選択カテゴリ（子孫展開）の和集合に属するキャラだけが母集団（未分類は含まない）。 */
async function fireNewSchedule(ctx: Ctx, db: Db, s: ScheduleRow, slotKey: string, nowMs: number): Promise<string | null> {
  const categoryIds = parseJsonIntArray(s.categoryIds);
  const allChars = await db.select().from(schema.characters).orderBy(asc(schema.characters.id));
  let population: typeof allChars;
  if (categoryIds.length === 0) {
    // カテゴリ未指定＝全キャラ対象。
    population = allChars;
  } else {
    const catRows = await allCategoryRows(db);
    const expanded = new Set<number>();
    for (const cid of categoryIds) {
      for (const d of categoryDescendantIds(catRows, cid)) expanded.add(d);
    }
    const catMap = await categoryIdsByCharacter(db);
    population = allChars.filter((c) => (catMap.get(c.id) ?? []).some((cid) => expanded.has(cid)));
  }
  if (population.length < s.minMembers) {
    await addAppLog(
      db,
      "auto",
      `自動生成をスキップ: ${s.name}`,
      `抽選対象のキャラクターが${population.length}人で、最小人数${s.minMembers}人に満たないため、この回は生成しませんでした。`,
      "schedule",
      s.id,
    );
    return null;
  }
  const jp = jstParts(nowMs);
  const stamp = `${jp.month}/${jp.day} ${pad2(jp.hours)}:${pad2(jp.minutes)}`;
  // ゲージのランダム設定（2026-12-07 変更）: スケジュールにランダム設定が
  // 保存されているゲージは、発火のたびにこの回用に 1〜5 を振り直す。
  // ランダムでないゲージは保存されている固定値をそのまま使う。
  const firedFriendliness = s.friendlinessRandom === 1 ? rollGaugeLevel() : s.friendlinessLevel;
  const firedTone = s.toneRandom === 1 ? rollGaugeLevel() : s.toneLevel;
  // 作成そのものは createRandomGroupNow と共通の経路（createRandomGroup）に寄せる。
  // 生成キック（返信リクエストの作成）はスケジュール側だけの処理としてここに残す。
  const created = await createRandomGroup(db, {
    population,
    minMembers: s.minMembers,
    maxMembers: s.maxMembers,
    allowGuests: s.allowGuests,
    allowMobs: s.allowMobs,
    allowNarration: s.allowNarration,
    // Web検索: スケジュール側の設定を作成されるグループへ引き継ぐ。
    webSearchEnabled: s.webSearchEnabled,
    // 友好度: スケジュールに設定した全体レベル（ランダム設定時はこの回に
    // 振り直した値）を、作成されるグループへ引き継ぐ。グループ側には
    // 決まった具体値だけが保存される。
    friendlinessLevel: firedFriendliness,
    // トーン: 友好度とは独立に、同じ規則で引き継ぐ。
    toneLevel: firedTone,
    flavors: parseFlavors(s.flavors),
    name: `${s.name} ${stamp}`,
  });
  if (!created) return null;
  const { groupId: gid, name, picked } = created;
  if (s.autoTopicStart === 1) {
    // 冒頭に議題を自動投稿（PR #6 取り込み）: 通常の冒頭生成の代わりに、
    // 作成したグループへ「自動」ボタンと同じ議題の処理（kickTopic）を
    // 行う。通常の冒頭生成は重ねて行わない。フレーバーは
    // createRandomGroup がスケジュール側の指定をグループへ引き継ぎ済みで、
    // getTopicContext がグループ側を読むため、議題文はそのフレーバーに
    // 従う。作られたばかりのグループには返信待ち・生成中・議題準備中は
    // あり得ないため、混雑時のスキップ判定は不要。
    // last_group_id の記録: 通常（オフ）発火では生成完了時に
    // closeOutAutoRequest が記録するが、議題経路では投稿後の返信リクエストが
    // 通常（manual）扱いでスケジュールIDを持たないため、その記録が走らない。
    // そのため、グループを作成したこの時点でオフ発火と同じく記録する。
    await db
      .update(schema.schedules)
      .set({ lastGroupId: gid, updatedAt: new Date() })
      .where(eq(schema.schedules.id, s.id));
    await kickTopic(ctx, db, "group", gid, false, {
      scheduleId: s.id,
      unrelatedFrequency: s.autoTopicUnrelated,
      requestText: s.autoTopicRequest,
    });
    await addAppLog(
      db,
      "auto",
      `議題の自動投稿を開始: ${s.name}`,
      `スケジュール「${s.name}」（${slotKey} JST）が発火し、新しいグループ「${name}」を作成して冒頭に議題を自動投稿します。議題が投稿されると、そこから掛け合いが始まります。抽選結果: ${picked.map((c) => c.displayName).join("・")}／この回のゲージ: 友好度 ${firedFriendliness}・トーン ${firedTone}`,
      "schedule",
      s.id,
    );
    return null;
  }
  await db.insert(schema.replyRequests).values({
    targetKind: "group",
    targetId: gid,
    uptoSeq: 0,
    status: "pending",
    origin: "auto",
    scheduleId: s.id,
  });
  await addAppLog(
    db,
    "auto",
    `自動生成を開始: ${s.name}`,
    `スケジュール「${s.name}」（${slotKey} JST）が発火し、新しいグループ「${name}」を作成して自動生成を開始しました。抽選結果: ${picked.map((c) => c.displayName).join("・")}／この回のゲージ: 友好度 ${firedFriendliness}・トーン ${firedTone}`,
    "schedule",
    s.id,
  );
  return `${name}（自動生成）`;
}

/**
 * 全ての有効なスケジュールの発火判定を行う。発火した対象の表示名一覧を返す。
 * 最新スロットが予定時刻から30分以内なら遅延実行し、30分を超えていたら
 * スキップとして自動生成ログへ残す。理由を問わず、発火・スキップが確定した
 * 時点で last_fired_slot へ記録し、同一スロットの処理は1回だけにする。
 */
export async function evaluateSchedules(ctx: Ctx, db: Db): Promise<string[]> {
  const nowMs = Date.now();
  const fired: string[] = [];
  const rows = await db
    .select()
    .from(schema.schedules)
    .where(eq(schema.schedules.enabled, 1))
    .orderBy(asc(schema.schedules.id));
  for (const s of rows) {
    const slot = latestUnprocessedSlot(s, nowMs);
    if (!slot) continue;
    // 発火・スキップの確定と同時にスロットを記録し、二重発火を防ぐ。
    await markSlotFired(db, s, slot.key);
    if (nowMs - slot.atMs > SLOT_FIRE_WINDOW_MS) {
      await addAppLog(
        db,
        "auto",
        `自動生成をスキップ: ${s.name}`,
        `予定時刻（${slot.key} JST）から30分以上経過していたため、この回は生成しませんでした。`,
        "schedule",
        s.id,
      );
      continue;
    }
    const name =
      s.targetType === "existing"
        ? await fireExistingSchedule(ctx, db, s, slot.key)
        : await fireNewSchedule(ctx, db, s, slot.key, nowMs);
    if (name) fired.push(name);
  }
  return fired;
}
