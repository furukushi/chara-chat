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

const PREFIX = "chara-chat.list-snapshot.v1.";
// localStorage へ残す上限（文字数）。承認セルなど大きな応答は
// メモリ控えだけにし、容量超過で他の控えまで壊さない。
const MAX_PERSIST_CHARS = 512_000;

const memory = new Map<string, unknown>();

/** 控えを保存形式（版・時刻つき）にする。上限を超えたら null。 */
export function serializeListSnapshot(data: unknown): string | null {
  try {
    const raw = JSON.stringify({ v: 1, at: Date.now(), data });
    return raw.length <= MAX_PERSIST_CHARS ? raw : null;
  } catch {
    return null;
  }
}

/** 保存形式から中身を取り出す。壊れていれば null。 */
export function parseListSnapshot(raw: string | null): unknown | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; data?: unknown };
    if (parsed.v !== 1 || parsed.data === undefined) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

/**
 * 前回表示した一覧の控えを読む。無ければ null。
 * isValid で最低限の形（配列の有無など）を確認し、
 * 合わなければ控えを捨てて null を返す。
 */
export function readListSnapshot<T>(
  key: string,
  isValid?: (value: unknown) => boolean,
): T | null {
  let data = memory.get(key);
  if (data === undefined) {
    try {
      data =
        parseListSnapshot(window.localStorage.getItem(PREFIX + key)) ??
        undefined;
    } catch {
      data = undefined;
    }
    if (data !== undefined) memory.set(key, data);
  }
  if (data === undefined) return null;
  if (isValid && !isValid(data)) {
    memory.delete(key);
    try {
      window.localStorage.removeItem(PREFIX + key);
    } catch {
      // 消せなくても表示には影響しない。
    }
    return null;
  }
  return data as T;
}

/** 表示中の一覧を次回の初期表示用に控える。 */
export function writeListSnapshot(key: string, data: unknown): void {
  memory.set(key, data);
  try {
    const raw = serializeListSnapshot(data);
    if (raw === null) {
      // 大きすぎて残せない時は、古い控えが残って次回起動時に
      // 古い一覧を出さないよう消しておく（メモリ控えは残る）。
      window.localStorage.removeItem(PREFIX + key);
      return;
    }
    window.localStorage.setItem(PREFIX + key, raw);
  } catch {
    // 控えられなくても表示には影響しない（メモリ控えは残る）。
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
