import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { normalizeKanaForSearch, sortCharacterLike, sortCharacterOccurrencesByCategory } from "../../server/src/character-list";
import type { CategorySortNode, CharSort } from "../../server/src/character-list";
import { api } from "./api";
import type { ApiResponse } from "./api";
import { TEXTS as T } from "./display-texts";
import { listSnapshotInitialData, usePersistListSnapshot } from "./list-snapshot";


export const FIELDS = actionFields<typeof Actions>();

export type Home = ApiResponse<typeof api, "listHome">;
export type CharacterItem = Home["characters"][number];
/** キャラ設定ウィンドウを開くのに必要な最小限のキャラ情報。
 * 一覧のセル（CharacterItem）だけでなく、チャット画面のアイコン
 * （IDと表示名だけ分かる）からも同じウィンドウを開けるようにする。
 * */
export type CharacterSettingsTarget = { id: number; display_name: string };
export type GroupItem = Home["groups"][number];
export type ChatState = ApiResponse<typeof api, "getChatState">;
export type GroupState = ApiResponse<typeof api, "getGroupState">;
export type RequestInfo = ChatState["request"];
export type GlobalSettings = ApiResponse<typeof api, "getGlobalSettings">;
type ImportStatus = ApiResponse<typeof api, "getImportStatus">;

export type HomeTab = "personal" | "group" | "novel";

export type View =
  // tab は一覧上部のタブ。再読み込み後の復元で個人タブへ戻されないよう、
  // 画面の控えにも含める。
  | { kind: "home"; tab?: HomeTab }
  // unreadFromSeq: 開く直時点での未読の先頭キャラ発言の seq。
  // 一覧（listHome）が計算した値を遷移時に固定して渡し、開いている間に
  // 到着した返信では区切り位置が動かないようにする。未読が無ければ null。
  | { kind: "chat"; characterId: number; unreadFromSeq: number | null }
  | { kind: "group"; groupId: number; unreadFromSeq: number | null }
  // 小説の新規作成画面。入口はホームの小説タブ。
  | { kind: "novel-create" }
  // 小説の作品画面。
  | { kind: "novel"; novelId: number }
  // 小説の目次ページ（第何章から読むか選ぶページ）。一覧で執筆開始済みの
  // 作品を開いた時と、作品画面の「本文を読む」から遷移する。from は
  // 戻り先（一覧／作品画面）の区別。
  | { kind: "novel-toc"; novelId: number; from: "list" | "novel" }
  // 小説の本文ページ（1章分だけを読むページ）。chapterNo は章番号、
  // 章が無い作品では null で全体を1つのまとまりとして読む。
  // resume は目次ページの「続きから読む」や一覧下部の「最後に読んだ
  // 小説」から来た印で、縦書きの時は前回見ていたページ（記録済みの
  // ページ先頭の文の位置）から開く。from が "footer" の時は一覧下部
  // から直接開いた本文で、戻るボタンは目次ではなく一覧ページへ戻す。
  // atLast は縦書きでページ端・スライドで
  // 前の章へ戻った印で、その章の最後のページから開く（前の章ボタンや目次から選んだ時は付けず、章の先頭から開く）。
  // 画面側の状態だけに持たせると章移動で画面が作り直された時に
  // 消えてしまうため、遷移情報にも持たせる。
  | { kind: "novel-read"; novelId: number; chapterNo: number | null; from: "list" | "novel" | "footer"; resume?: boolean; atLast?: boolean }
  // 全体ログ。入口はホーム下部の目立たないリンク。
  | { kind: "logs" }
  // 生成待ちキュー。入口は全体ログ画面のボタン。
  | { kind: "queue" }
  // キャラクターを追加するページ（自動作成／手動作成／取り込み）。
  // 小説の新規作成画面と同じくウィンドウではなく一画面で表示する。
  | { kind: "character-add"; mode?: "auto" | "manual" }
  // グループを作るページ（2ステップ）。同じく一画面で表示する。
  | { kind: "group-create" }
  // プロンプト確認ページ。入口は全体設定の「上級者向け」。
  | { kind: "prompts" };

// デバイス別に保存する設定（小説本文の読み方・テーマカラー）用の
// デバイス識別子。localStorage は埋め込み表示で
// 保持されないため、端末の種類・画面寸法などから作ったハッシュを
// device_key としてサーバへ渡し、サーバ側（meta）でデバイス別に保存する。
// 画面の向きが変わっても同じ値になるよう画面寸法は小さい順に並べる。
// 個人を特定する値は含まない。
let cachedDeviceKey: string | null = null;
export function deviceKey(): string {
  if (cachedDeviceKey) return cachedDeviceKey;
  const screenDims = [window.screen.width, window.screen.height].sort((a, b) => a - b);
  const source = [
    navigator.userAgent,
    navigator.platform,
    navigator.maxTouchPoints,
    screenDims.join("x"),
    Math.round(window.devicePixelRatio * 100),
    window.screen.colorDepth,
  ].join("|");
  // cyrb53 ハッシュ（2系統）で16進文字列にする。
  const hash = (seed: number) => {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < source.length; i++) {
      const ch = source.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
  };
  cachedDeviceKey = hash(0) + hash(1);
  return cachedDeviceKey;
}

// テーマカラーの起動直後のちらつき対策。
// 保存の正はサーバ（デバイス別 meta）で、取得が終わるまでは既定色で
// 描画されてしまうため、最後に確定した値を localStorage にも控え、
// App が外枠 div の data-theme-color の初期値として使う。控えは
// 初期表示専用で、サーバ値と食い違えばサーバ値で上書きする。
export type ThemeColor = GlobalSettings["theme_color"];
const THEME_COLOR_CACHE_KEY = "chara-chat.theme-color";

/** 前回確定したテーマカラーの控えを読む（無ければ null）。 */
export function readCachedThemeColor(): ThemeColor | null {
  try {
    const v = window.localStorage.getItem(THEME_COLOR_CACHE_KEY);
    return v === "default" || v === "light" || v === "light2" || v === "dark" || v === "dark2"
      ? v
      : null;
  } catch {
    return null;
  }
}

/** テーマカラーを次回起動時の初期表示用に控えるだけ（画面へは適用しない）。 */
export function cacheThemeColor(v: ThemeColor): void {
  try {
    window.localStorage.setItem(THEME_COLOR_CACHE_KEY, v);
  } catch {
    // 控えられなくても表示には影響しない。
  }
}

// 画面の控え（生成のたびにアプリが再起動して
// 一覧へ戻ってしまう）。埋め込み表示が再読み込みされた場合にも元の画面へ
// 戻れるよう、現在の画面を sessionStorage とサーバ側（デバイス別 meta。
// recordLastView / getLastView）の両方へ控える。埋め込み表示では
// ブラウザ側ストレージが再読み込みで保持されない場合があり、その時は
// サーバ側の控えから復元する。控えが5分より古い場合は通常の起動として
// 一覧から開く（開き直した時に勝手に前回の会話へ入らないため）。
const VIEW_CACHE_KEY = "chara-chat.view";
export const VIEW_RESTORE_MAX_AGE_MS = 5 * 60 * 1000;

export function cacheView(view: View): void {
  try {
    window.sessionStorage.setItem(VIEW_CACHE_KEY, JSON.stringify({ view, at: Date.now() }));
  } catch {
    // 控えられなくても表示には影響しない。
  }
}

/** 控えの画面値を検証して View にする。不正・復元対象外は一覧。 */
export function parseViewValue(value: unknown): View {
  if (!value || typeof value !== "object") return { kind: "home" };
  const v = value as Partial<View> & Record<string, unknown>;
  const id = (x: unknown): x is number => typeof x === "number" && Number.isInteger(x) && x > 0;
  switch (v.kind) {
    case "home":
      return v.tab === "personal" || v.tab === "group" || v.tab === "novel"
        ? { kind: "home", tab: v.tab }
        : { kind: "home" };
    case "chat":
      // 再起動直後は最新発言が見えるよう、新着区切りは付けずに開く。
      return id(v.characterId) ? { kind: "chat", characterId: v.characterId, unreadFromSeq: null } : { kind: "home" };
    case "group":
      return id(v.groupId) ? { kind: "group", groupId: v.groupId, unreadFromSeq: null } : { kind: "home" };
    case "novel":
      return id(v.novelId) ? { kind: "novel", novelId: v.novelId } : { kind: "home" };
    case "novel-toc":
      return id(v.novelId) && (v.from === "list" || v.from === "novel")
        ? { kind: "novel-toc", novelId: v.novelId, from: v.from }
        : { kind: "home" };
    case "novel-read":
      return id(v.novelId) &&
        (v.chapterNo === null || id(v.chapterNo)) &&
        (v.from === "list" || v.from === "novel" || v.from === "footer")
        ? {
            kind: "novel-read",
            novelId: v.novelId,
            chapterNo: v.chapterNo as number | null,
            from: v.from,
            resume: v.resume === true,
            atLast: v.atLast === true,
          }
        : { kind: "home" };
    case "character-add":
      return {
        kind: "character-add",
        ...(v.mode === "auto" || v.mode === "manual" ? { mode: v.mode } : {}),
      };
    case "novel-create":
      return { kind: "novel-create" };
    case "group-create":
      return { kind: "group-create" };
    case "prompts":
      return { kind: "prompts" };
    default:
      return { kind: "home" };
  }
}

export function readCachedView(): View {
  try {
    const raw = window.sessionStorage.getItem(VIEW_CACHE_KEY);
    if (!raw) return { kind: "home" };
    const parsed = JSON.parse(raw) as { view?: unknown; at?: unknown };
    if (typeof parsed.at !== "number" || Date.now() - parsed.at > VIEW_RESTORE_MAX_AGE_MS) {
      return { kind: "home" };
    }
    return parseViewValue(parsed.view);
  } catch {
    return { kind: "home" };
  }
}

export type SchedulesData = ApiResponse<typeof api, "listSchedules">;
export type ScheduleItem = SchedulesData["schedules"][number];
type AppLogsData = ApiResponse<typeof api, "listAppLogs">;
export type AppLogItem = AppLogsData["logs"][number];
type QueueData = ApiResponse<typeof api, "listQueue">;
export type QueueItem = QueueData["items"][number];

const FAIL_REASONS: Record<string, string> = {
  timeout: T.failReasons.timeout,
  rate_limited: T.failReasons.rateLimited,
  quota_exhausted: T.failReasons.quotaExhausted,
  auth_error: T.failReasons.authError,
  generation_error: T.failReasons.generationError,
  pending_timeout: T.failReasons.pendingTimeout,
};

/** 失敗理由コード→表示文の共通解決（理由マップ→詳細つき文→フォールバック）。 */
export function labelFrom(
  map: Record<string, string>,
  reason: string,
  withDetail: (reason: string) => string,
  fallback: string,
): string {
  return map[reason] ?? (reason ? withDetail(reason) : fallback);
}

export function failReasonLabel(reason: string): string {
  return labelFrom(FAIL_REASONS, reason, T.failReasons.withDetail, T.failReasons.fallback);
}

/** エラーから表示用メッセージを取り出す（Error でなければ fallback を使う）。 */
export function errMsg(e: unknown, fallback: string): string {
  return e instanceof Error ? e.message : fallback;
}

export function formatClock(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
}

// 大声の発言の表示判定: サーバが付けた大声フラグ（is_loud）が
// あっても、本文が10文字を超える発言は通常表示にする（生成側の目安を
// 超えたら通常表示、という利用者指定）。文字数はコードポイント単位で数える。
// 吹き出しの文字サイズ系クラスを返す（通常は text-base、大声は太字・大きめ）。
// text-base と text-xl を併記すると競合するため、ここで一本化して出し分ける。
export function loudBubbleClass(isLoud: boolean, body: string): string {
  return isLoud && [...body].length <= 10 ? "text-xl font-black" : "text-base";
}

// 名前検索の正規化（ひらがな／カタカナを区別しない）は、逐次表示で
// サーバ側の絞り込みと一致させるため共用モジュールが正。ここでは
// 既存の import 先を変えずに済むよう再輸出するだけにする。
export { normalizeKanaForSearch };

// スマホ（タッチ主体の端末）かどうか。PC では Enter で送信するが、スマホでは
// Enter は改行にし、送信は送信ボタンで行う。判定は
// pointer: coarse（主ポインタがタッチ）で行い、タッチ対応 PC でもマウス・
// キーボード主体なら Enter 送信のままになる。
export function isTouchPrimary(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
}

export function formatElapsed(totalSeconds: number): string {
  if (totalSeconds < 60) return T.elapsed.seconds(totalSeconds);
  const m = Math.floor(totalSeconds / 60);
  if (m < 60) return T.elapsed.minutes(m);
  return T.elapsed.hoursMinutes(Math.floor(m / 60), m % 60);
}

/** 現在時刻を一定間隔で更新する（経過時間の表示用）。enabled の間だけ回す。
 *  既定は1秒間隔で、経過秒数の表示が1秒ずつ進む。enabled へ切り替わった
 *  時点でも即座に現在時刻へ合わせ、古い時刻のまま最初の間隔を待たない。 */
export function useNow(enabled: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [enabled, intervalMs]);
  return now;
}

/** ISO日時から現在時刻までの経過秒（負にはならない）。 */
export function elapsedSecondsSince(iso: string | null | undefined, now: number): number {
  if (!iso) return 0;
  return Math.max(0, Math.floor((now - new Date(iso).getTime()) / 1000));
}

/**
 * 一括取り込みの状態まわり（一覧とキャラクターを追加ページで共用）: キック、状態の
 * ポーリング、running→done/failed 遷移時の一覧再取得、取り込み中の
 * 経過表示用の現在時刻、結果表示を閉じる操作。
 * 閉じたことはサーバに記録する（dismissImport）。画面側の状態だけだと
 * 画面を離れて戻る／再読み込みするたびに同じ結果が再表示されてしまう。
 * 閉じた結果は dismissed=true になり、どの画面でも表示しない。
 */
export function useImportStatus() {
  const queryClient = useQueryClient();
  const importKick = useMutation({
    mutationFn: async () => await api.requestImport({}),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["home"] });
      queryClient.invalidateQueries({ queryKey: ["import-status"] });
    },
  });
  // 一括取り込みのステータス: 状態をポーリングし、
  // 取り込み中はバナーを出し、完了・失敗したら一覧を再取得して結果バナーを出す。
  const importStatus = useQuery({
    queryKey: ["import-status"],
    queryFn: () => api.getImportStatus({}),
    refetchInterval: (q) => (q.state.data?.state === "running" ? 5000 : 15000),
    refetchOnWindowFocus: false,
    // 一覧へ戻った時に前回の取り込みバナーを即表示し、裏で取り直す。
    ...listSnapshotInitialData<ImportStatus>(
      "import-status",
      (v) => !!v && typeof v === "object" && typeof (v as ImportStatus).state === "string",
    ),
  });
  usePersistListSnapshot("import-status", importStatus.data);
  const prevImportStateRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const st = importStatus.data?.state;
    if (!st) return;
    const prev = prevImportStateRef.current;
    prevImportStateRef.current = st;
    if ((st === "done" || st === "failed") && prev === "running") {
      queryClient.invalidateQueries({ queryKey: ["home"] });
    }
  }, [importStatus.data?.state, queryClient]);
  // 結果表示を閉じる。押した時点で表示を消し（キャッシュを先に更新）、
  // サーバへ記録する。記録に失敗したら状態を取り直す（その場合は
  // 次の表示で改めて閉じられる。失敗の通知は出さない）。
  const dismissImport = useMutation({
    mutationFn: async (finishedAt: string) =>
      await api.dismissImportStatus({ finished_at: finishedAt }),
    onMutate: (finishedAt) => {
      queryClient.setQueryData(["import-status"], (prev: typeof importStatus.data) =>
        prev && prev.finished_at === finishedAt ? { ...prev, dismissed: true } : prev,
      );
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: ["import-status"] });
    },
  });
  // 取り込み中の経過時間表示用に現在時刻を定期更新する。
  const now = useNow(importStatus.data?.state === "running");
  return { importKick, importStatus, dismissImport, now };
}

/**
 * カテゴリのアバター管理への反映の状態まわり（カテゴリ管理ウィンドウで使用）:
 * キックと状態のポーリング。useImportStatus と同じ形で、反映中は
 * 経過表示用の現在時刻も返す。
 */
export function useCategoryPushStatus() {
  const queryClient = useQueryClient();
  const pushKick = useMutation({
    mutationFn: async () => await api.requestCategoryPush({}),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["category-push-status"] });
    },
  });
  const pushStatus = useQuery({
    queryKey: ["category-push-status"],
    queryFn: () => api.getCategoryPushStatus({}),
    refetchInterval: (q) => (q.state.data?.state === "running" ? 5000 : 15000),
    refetchOnWindowFocus: false,
  });
  const now = useNow(pushStatus.data?.state === "running");
  return { pushKick, pushStatus, now };
}

// チャット画面のレイアウト固定: 対策は次の2つだけに絞る。
// (1) チャット画面表示中は背面のスクロールを止める（このフック）。
// あわせて theme.css の overscroll-behavior: none で引っ張り更新を消す。
// 止めるのは body だけにする。
// スクロール済みの固定スクロール領域の overflow 切り替えは、
// 描画済みタイルの再配置を伴い、表示消失の引き金になり得る。
// (2) 画面の箱は固定配置 flex 列とし、上端はホスト側ヘッダーの下、
// 下端は画面下端に付ける（100dvh の計算は使わない。dvh は
// ブラウザのツールバー出入りで変わり、そのたびに固定画面全体の
// 再配置が走るため）。入力欄は最下段に置き、下余白は端末の
// セーフエリア分だけにする。ホスト側フッター分
// （--host-footer-bottom）は無視する（縦書き本文・一覧フッターと同じ扱い。サイドチャットから
// 開いた時にその分だけ入力欄の下に空きができていたため）。
// キーボード表示時の追従は JS では一切補正せず、index.html の viewport
// メタ（interactive-widget=resizes-content）でブラウザ自身がレイアウト
// ビューポートを縮めるのに任せる。下端固定のため入力欄は
// キーボードの真上に来る。
/** チャット画面最下段（入力欄）の下余白。端末のセーフエリア分だけにし、
 *  ホスト側フッター分は無視する（上の useLockBodyScroll の注記参照）。
 *  個人チャット・グループチャット共通。 */
export const CHAT_BOTTOM_PADDING = "var(--twsa-safe-area-inset-bottom, 0px)";

export function useLockBodyScroll() {
  useEffect(() => {
    const body = document.body;
    const prevOverflow = body.style.overflow;
    const prevOverscroll = body.style.overscrollBehavior;
    body.style.overflow = "hidden";
    body.style.overscrollBehavior = "none";
    return () => {
      body.style.overflow = prevOverflow;
      body.style.overscrollBehavior = prevOverscroll;
    };
  }, []);
}

/** ページの一番上へ戻す。このアプリのスクロールはウィンドウではなく
 * ルート要素（[data-generated-space-root]、position:fixed + overflow:auto）
 * が担うため、window.scrollTo では効かない。ルート要素を先頭へ戻す。 */
export function scrollToPageTop() {
  const root = document.querySelector<HTMLElement>("[data-generated-space-root]");
  if (root) root.scrollTop = 0;
  window.scrollTo(0, 0);
}

/** 画面を開いた時にページの一番上から表示するためのフック。
 * 履歴系の画面（全体ログ・生成待ちキュー・小説の目次など）は、前の画面の
 * スクロール位置を引き継がず、常に先頭から表示する。 */
export function useScrollToTopOnMount() {
  useEffect(() => {
    scrollToPageTop();
  }, []);
}

/** シート内のスクロール領域（overflow-y-auto のパネル）用の ref。
 * 履歴系のシート（レビュー履歴・再生成履歴など）を開いた時に、パネルの
 * スクロール位置を引き継がず一番上から表示するために使う。シートの
 * マウント時に一度だけ先頭へ戻す。 */
export function useTopScrollRef<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = 0;
  }, []);
  return ref;
}
// ------------------------------------------------------------------ home

export type { CharSort };

/** 選択中の並び替えでキャラ配列を並べ替える（一覧とグループ作成で共用）。
 * 規則の実体は共用モジュール（server/src/character-list）の
 * sortCharacterLike が正で、逐次表示のサーバ側の切り分けと同一順になる。
 * ここでは応答の形（display_name 等）を共用モジュールの形へ写して委譲する。 */
export function sortCharactersBy(
  list: CharacterItem[],
  sort: CharSort,
  categories: readonly CategorySortNode[] = [],
): CharacterItem[] {
  return sortCharacterLike(list, sort, characterSortKeys, categories);
}

function characterSortKeys(c: CharacterItem) {
  return {
    id: c.id,
    displayName: c.display_name,
    isFavorite: c.is_favorite,
    lastActivityAt: c.last_activity_at,
    settingsUpdatedAt: c.settings_updated_at,
    categoryIds: c.category_ids,
  };
}

/** カテゴリ順の出現列（区画付き）。複数カテゴリのキャラは各カテゴリの
 * 区画に現れるため、同じキャラが複数回出ることがある。規則の実体は
 * 共用モジュールの sortCharacterOccurrencesByCategory が正で、
 * 逐次表示のサーバ側の切り分けと同一順になる。 */
export function categoryOccurrencesBy(
  list: CharacterItem[],
  categories: readonly CategorySortNode[],
): { item: CharacterItem; sectionId: number | null }[] {
  return sortCharacterOccurrencesByCategory(list, characterSortKeys, categories);
}

/** ファイルのダウンロード（このアプリが生成した内容をブラウザへ保存する）。 */
function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export type SaveFileResult = "shared" | "downloaded" | "cancelled" | "failed";

/**
 * 生成したファイルを端末へ保存する。タッチ操作が主体の端末でファイル共有
 * （Web Share API）に対応している場合は共有シート経由で保存する（iOS の
 * ブラウザでは通常のダウンロードが効かず、押しても保存されないため）。
 * 共有に対応しない環境（PC など）では従来のブラウザダウンロードを使う。
 * 共有シートを閉じた場合は "cancelled"（失敗ではない）、どちらも使えない
 * 場合は "failed" を返し、呼び出し側が本文表示へフォールバックする。
 */
export async function saveFile(blob: Blob, filename: string): Promise<SaveFileResult> {
  const coarsePointer =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches;
  if (coarsePointer && typeof navigator !== "undefined" && typeof navigator.canShare === "function") {
    const file = new File([blob], filename, { type: blob.type || "application/octet-stream" });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        return "shared";
      } catch (e) {
        // 共有シートを自分で閉じた場合は失敗として扱わない。
        if (e instanceof DOMException && e.name === "AbortError") return "cancelled";
        // それ以外の共有失敗はダウンロードへフォールバックする。
      }
    }
  }
  try {
    downloadBlob(blob, filename);
    return "downloaded";
  } catch {
    return "failed";
  }
}

const ZIP_CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function zipCrc32(data: Uint8Array): number {
  let crc = -1;
  for (let i = 0; i < data.length; i++) {
    crc = (crc >>> 8) ^ ZIP_CRC_TABLE[(crc ^ data[i]!) & 0xff]!;
  }
  return (crc ^ -1) >>> 0;
}

/** 無圧縮（stored）で zip を組み立てる。キャラ情報の出力（JSON＋画像）専用。 */
export function buildZipBlob(entries: { name: string; data: Uint8Array }[]): Blob {
  const enc = new TextEncoder();
  const chunks: BlobPart[] = [];
  const central: BlobPart[] = [];
  let offset = 0;
  let centralSize = 0;
  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const crc = zipCrc32(e.data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, 0, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, e.data.length, true);
    local.setUint32(22, e.data.length, true);
    local.setUint16(26, nameBytes.length, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, e.data as BlobPart);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(10, 0, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, e.data.length, true);
    cen.setUint32(24, e.data.length, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes);
    centralSize += 46 + nameBytes.length;
    offset += 30 + nameBytes.length + e.data.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, new Uint8Array(end.buffer)], { type: "application/zip" });
}

/** フォルダ名・ファイル名に使えない文字を除いた表示名（同名が重なったら呼び出し側で連番を付ける）。 */
export function exportFolderName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|]/g, "_").trim();
  return cleaned || "character";
}

export function imageExtFromMime(mime: string): string {
  if (mime.includes("png")) return "png";
  if (mime.includes("webp")) return "webp";
  if (mime.includes("gif")) return "gif";
  return "jpg";
}

/** 書き出しJSONから代表画像のURLを取り出す（サーバ側が直接取得して保存する）。 */
export function extractProfileImageUrl(text: string): string | undefined {
  try {
    const p = JSON.parse(text) as {
      images?: { file?: unknown; url?: unknown; is_primary?: unknown }[];
      image_base?: { image_ref?: unknown };
    };
    const imgs = Array.isArray(p.images) ? p.images : [];
    const primary = imgs.find((i) => i?.is_primary) ?? imgs[0];
    const candidates = [primary?.url, primary?.file, p.image_base?.image_ref];
    for (const c of candidates) {
      if (typeof c === "string" && /^https?:\/\//.test(c)) return c;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
