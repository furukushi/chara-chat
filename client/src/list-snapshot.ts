import { useEffect } from "react";

// 一覧の「前回表示した内容」の控え。
// 一覧へ戻った時、再取得の完了を待たず前回の一覧を即表示し、
// 裏で取り直して差し替えるために使う（読み込み中表示は
// widgets.tsx の ListRefreshOverlay）。
//
// 控えは2段構えにする:
// - セッション内メモリ（モジュール変数）: 画面遷移で一覧が
//   アンマウントされても残る。長時間放置して接続やサーバ側が
//   冷えていても、同じアプリ表示の中では必ず即表示できる。
// - localStorage: アプリ自体が再読み込みされた場合の控え。
//   埋め込み表示では保持されないことがあるため、読めなければ
//   無いものとして従来通り読み込み表示から始める（テーマカラーの
//   控えと同じ扱い）。保存の正はあくまでサーバで、控えは
//   初期表示専用。再取得が終われば必ずサーバ値へ差し替わる。
//
// 応答の形が変わる変更では、キー側の版（呼び出し側が付ける
// "personal-page50" 等）か下の PREFIX の版を上げて、古い形の
// 控えを読み捨てること。読み出し側でも最低限の形検証をする。

const LEGACY_PREFIX = "chara-chat.list-snapshot.v1.";
const PREFIX = "chara-chat.list-snapshot.v2.";
const MAX_PERSIST_CHARS = 512_000;
const TTL = 24 * 60 * 60 * 1000;
const memory = new Map<string, { at: number; data: unknown }>();

// 承認・下書き・予定などはセッション内だけに保持する。
function canPersist(key: string) {
  return /^(personal|group|novel)-page[0-9]+$/.test(key);
}

function removeStored(key: string) {
  try {
    window.localStorage.removeItem(PREFIX + key);
  } catch { /* 保存領域が使えない環境 */ }
}

export function clearListSnapshot(key: string) {
  memory.delete(key);
  removeStored(key);
}

export function clearHomeSnapshots() {
  for (const key of ["personal-page50", "group-page10", "pending-review-approvals",
    "pending-imports", "character-create-drafts", "schedules"]) clearListSnapshot(key);
}

/** 控えを保存形式（版・時刻つき）にする。上限を超えたら null。 */
export function serializeListSnapshot(data: unknown): string | null {
  try {
    const raw = JSON.stringify({ v: 1, at: Date.now(), data }, (k, value) => {
      if (k === "last_message_preview" || k === "last_message_speaker") return "";
      if (k === "source_image_url") return null;
      return value;
    });
    return raw.length <= MAX_PERSIST_CHARS ? raw : null;
  } catch {
    return null;
  }
}

/** 保存形式から中身を取り出す。壊れていれば null。 */
function parseEntry(raw: string | null) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; at?: unknown; data?: unknown };
    if (parsed.v !== 1 || parsed.data === undefined || typeof parsed.at !== "number") return null;
    const age = Date.now() - parsed.at;
    if (age < 0 || age >= TTL) return null;
    return { at: parsed.at, data: parsed.data };
  } catch {
    return null;
  }
}

export function parseListSnapshot(raw: string | null): unknown | null {
  return parseEntry(raw)?.data ?? null;
}

// 一覧を開かなくても旧版の承認内容と期限切れの控えを起動時に削除する。
export function pruneListSnapshots() {
  try {
    const store = window.localStorage;
    for (let i = store.length - 1; i >= 0; i--) {
      const key = store.key(i);
      if (key && (key.startsWith(LEGACY_PREFIX) ||
        (key.startsWith(PREFIX) && (!canPersist(key.slice(PREFIX.length)) || !parseEntry(store.getItem(key)))))) {
        store.removeItem(key);
      }
    }
  } catch { /* 保存領域が使えない環境 */ }
}
pruneListSnapshots();

export function readListSnapshot<T>(
  key: string,
  isValid?: (value: unknown) => boolean,
): T | null {
  let entry = memory.get(key);
  if (!entry && canPersist(key)) {
    try {
      entry = parseEntry(window.localStorage.getItem(PREFIX + key)) ?? undefined;
      if (entry) memory.set(key, entry);
    } catch { return null; }
  }
  if (!entry || Date.now() - entry.at >= TTL || (isValid && !isValid(entry.data))) {
    clearListSnapshot(key);
    return null;
  }
  return entry.data as T;
}

export function writeListSnapshot(key: string, data: unknown): void {
  if (memory.get(key)?.data === data) return;
  memory.set(key, { at: Date.now(), data });
  if (!canPersist(key)) return;
  try {
    const raw = serializeListSnapshot(data);
    if (raw === null) return removeStored(key);
    window.localStorage.setItem(PREFIX + key, raw);
  } catch {
    removeStored(key);
  }
}

/**
 * クエリの初期値として控えを渡すための小道具。
 * initialDataUpdatedAt: 0 で「古い」扱いにし、マウント時に
 * 必ず裏で再取得させる（控えを表示したまま最新へ差し替わる）。
 */
export function listSnapshotInitialData<T>(
  key: string,
  isValid?: (value: unknown) => boolean,
): { initialData: () => T | undefined; initialDataUpdatedAt: 0 } {
  return {
    initialData: () => readListSnapshot<T>(key, isValid) ?? undefined,
    initialDataUpdatedAt: 0,
  };
}

/** 取得できた一覧を控えへ反映し続ける（空になった場合も含む）。 */
export function usePersistListSnapshot(
  key: string,
  data: unknown,
  enabled: boolean = true,
): void {
  useEffect(() => {
    if (enabled && data !== undefined) writeListSnapshot(key, data);
  }, [key, data, enabled]);
}
