import { getMetaMany, setMeta } from "./core";
import type { Db } from "./core";

// 全体設定のうち、デバイスによらない項目（生成後の
// 推敲は 追加）。
// いずれも meta に保持する:
// - グループの自動削除: 既定 OFF（"1" の時だけ ON。壊れた値で勝手に
// 消えないようにする）
// - 保持期間: 既定 90日（選択肢は 7 / 30 / 60 / 90 / 180日）
// アバター管理との連携に ON/OFF は無い（2026-12-25 廃止）。連携先
// slug（env-defaults.ts / 環境変数）が設定されていれば、一括
// 取り込み・カテゴリ反映はボタンを押した時に実行でき、受け口
// （importCharactersBulk）も閉じない。旧保存値
// pref_avatar_link_enabled は読まないため、OFF で保存されていた
// 環境でもそのまま取り込める。
export const GROUP_AUTO_DELETE_KEY = "pref_group_auto_delete";
export const GROUP_RETENTION_DAYS_KEY = "pref_group_retention_days";
// 生成後に推敲する: 既定 OFF（"1" の時だけ ON）。
// ON の時は 1対1・グループ返信の生成後に、同じ生成エンジンで推敲パスを
// 1回実行し、補正後の最終文を保存する（actions-mediator.ts の
// completeRequest / getWorkItems 参照）。小説生成は対象外。
export const POLISH_AFTER_GENERATION_KEY = "pref_polish_after_generation";
// 自動削除の掃除を最後に実行した時刻（ms文字列）。signalAll のたびに
// 全グループを走査しないための間引き用で、全体設定で自動削除まわりを
// 変更した時は空に戻して次の signalAll で即座に判定させる。
export const GROUP_RETENTION_LAST_SWEEP_KEY = "group_retention_last_sweep_at";

export const GROUP_RETENTION_DAY_OPTIONS = [7, 30, 60, 90, 180] as const;
export type GroupRetentionDays = (typeof GROUP_RETENTION_DAY_OPTIONS)[number];
export const GROUP_RETENTION_DEFAULT_DAYS: GroupRetentionDays = 90;

export type GlobalPrefs = {
  groupAutoDeleteEnabled: boolean;
  groupRetentionDays: GroupRetentionDays;
  polishAfterGeneration: boolean;
};

/** 保持期間の保存値を選択肢へ正規化する（選択肢外・未保存は既定の90日）。 */
export function normalizeRetentionDays(raw: string | undefined): GroupRetentionDays {
  const n = Number(raw);
  return (GROUP_RETENTION_DAY_OPTIONS as readonly number[]).includes(n)
    ? (n as GroupRetentionDays)
    : GROUP_RETENTION_DEFAULT_DAYS;
}

/** 全体設定をまとめて読む（meta への1クエリ）。 */
export async function readGlobalPrefs(db: Db): Promise<GlobalPrefs> {
  const values = await getMetaMany(db, [
    GROUP_AUTO_DELETE_KEY,
    GROUP_RETENTION_DAYS_KEY,
    POLISH_AFTER_GENERATION_KEY,
  ]);
  return {
    groupAutoDeleteEnabled: values.get(GROUP_AUTO_DELETE_KEY) === "1",
    groupRetentionDays: normalizeRetentionDays(values.get(GROUP_RETENTION_DAYS_KEY)),
    polishAfterGeneration: values.get(POLISH_AFTER_GENERATION_KEY) === "1",
  };
}

/** 生成後に推敲するか（既定 OFF）。 */
export async function isPolishAfterGenerationEnabled(db: Db): Promise<boolean> {
  return (await readGlobalPrefs(db)).polishAfterGeneration;
}

/**
 * 連携キック系アクション（requestImport / kickInitialImport /
 * requestCategoryPush）の共通応答。従来の { ok: true } に、開始したか
 * （started）を追加した形で、連携先が設定されていない時は仲介を
 * 開始せず started=false と理由文を返す。avatar_link_enabled は
 * 連携 ON/OFF 廃止前の呼び出し側との互換用で、常に true。
 * 既存の呼び出し側は ok だけ見ても従来どおり動く。
 */
export type AvatarLinkKickResult = {
  ok: true;
  started: boolean;
  avatar_link_enabled: boolean;
  message: string;
};

export const AVATAR_TOOL_REQUIRED_MESSAGE = "アバター管理ツールが必要です";

/**
 * アバター管理ツール（連携先）がこの実行環境に設定されていない時の
 * 連携キック結果。仲介は開始しない。
 */
export function avatarToolUnavailableResult(): AvatarLinkKickResult {
  return {
    ok: true,
    started: false,
    avatar_link_enabled: true,
    message: AVATAR_TOOL_REQUIRED_MESSAGE,
  };
}

export function avatarLinkStartedResult(): AvatarLinkKickResult {
  return { ok: true, started: true, avatar_link_enabled: true, message: "" };
}

/** 自動削除まわりの設定変更時に、次回 signalAll で即座に判定させる。 */
export async function resetGroupRetentionSweep(db: Db): Promise<void> {
  await setMeta(db, GROUP_RETENTION_LAST_SWEEP_KEY, "");
}
