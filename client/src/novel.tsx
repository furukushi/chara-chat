import { useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { bytesToBase64 } from "@hatch/space-sdk/client";
import { api } from "./api";
import type { ApiResponse } from "./api";
import { TEXTS as T } from "./display-texts";
import { formatDateTime } from "./review";
import { ConfirmSheet, SheetHeader, TopActionBar } from "./sheets";
import { GearIcon } from "./character-menu";
import { charMatchesFilter, CategoryFilterSelect } from "./categories";
import type { CategoryFilter } from "./categories";
import { errMsg, FIELDS, saveFile, scrollToPageTop, sortCharactersBy, useScrollToTopOnMount, type View } from "./shared";
import { CharacterCheckList, PageNav, SelectedCharacterIcons } from "./widgets";
import { ImageCropEditor, type ImageCropHandle } from "./image-edit";


// ------------------------------------------------------------------ 小説（設計書 v0.5）
//
// ホームの小説タブ（作品一覧）・新規作成画面・作品画面。
// 生成はサーバ側のキュー＋仲介が担い、画面は状態を定期再取得して表示する。

type NovelList = ApiResponse<typeof api, "listNovels">;
export type NovelItem = NovelList["novels"][number];
type NovelDetail = ApiResponse<typeof api, "getNovel">;
// 作品ページの段階表示（2026-12-11）: 上部（getNovelHeader）を先に表示し、
// 残り（getNovelDetail）は読み込み次第その下へ表示する。目次・本文ページは
// 従来通り getNovel（本文込み）を使う。
type NovelHeader = ApiResponse<typeof api, "getNovelHeader">;
type NovelPageDetail = ApiResponse<typeof api, "getNovelDetail">;
type PlanOut = NonNullable<NovelPageDetail["current_plan"]>;
type Home = ApiResponse<typeof api, "listHome">;

const THEMES = ["王道", "ファンタジー", "SF", "現代ドラマ", "学園", "恋愛", "ミステリー", "ホラー", "冒険", "コメディ", "歴史・時代物", "日常・ほのぼの"];
const STYLE_KEYS = ["objective", "emotional", "subjective", "minimal"] as const;
type StyleKey = (typeof STYLE_KEYS)[number];

function stylePreset(k: StyleKey): { label: string; desc: string } {
  return T.novel.stylePresets[k] ?? { label: k, desc: "" };
}

export type IntervalValue = {
  kind: "immediate" | "minutes" | "weekly";
  minutes: number | null;
  weekdays: number[];
  time: string;
};

function statusBadge(status: string) {
  const label = T.novel.statusLabels[status] ?? status;
  const style =
    status === "done"
      ? { background: "var(--good-soft)", color: "var(--good)" }
      : status === "paused"
        ? { background: "var(--surface-alt)", color: "var(--dim)" }
        : { background: "var(--accent-soft)", color: "var(--accent)" };
  return (
    <span className="rounded-full px-2.5 py-0.5 text-xs font-bold" style={style}>
      {label}
    </span>
  );
}

/** 確認待ちバッジ: チャット一覧の未読バッジと同じく実色（--danger）の
 *  目立つ表示にする。出すかどうかはサーバ側の awaiting_confirmation が
 *  正（構想が出来上がって確認待ちで、生成中でない作品だけ true）。 */
function awaitingConfirmationBadge() {
  return (
    <span
      className="shrink-0 rounded-full px-2.5 py-0.5 text-xs font-black text-white"
      style={{ background: "var(--danger)" }}
    >
      {T.novel.awaitingConfirmation}
    </span>
  );
}

/** 長さ区分の表示ラベル。完成した作品では区分名の後ろに本文の実文字数を
 *  付ける（例: 中編（12,345文字））。未完成の作品は区分名だけ。 */
function tierLabel(tier: string, status: string, bodyChars: number): string {
  const label = T.novel.lengthTiers[tier] ?? tier;
  return status === "done" && bodyChars > 0 ? T.novel.lengthTierWithChars(label, bodyChars) : label;
}

/** 生成中の仕事の表示ラベル。シーン生成は対象シーンの範囲を添える
 *  （まとまり単位、2026-12-11）。 */
function novelWorkLabel(work: { kind: string; scene_nos: number[] }): string {
  const label = T.novel.workLabels[work.kind] ?? work.kind;
  return work.kind === "scene" ? `${label}${T.novel.sceneRange(work.scene_nos)}` : label;
}

function formatNextRun(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** 表紙が未設定の作品に出す「表紙風」プレースホルダ。
 *  空の枠では淡白になるため、白い紙面に作品タイトルを載せた本の表紙の
 *  見た目にする。白背景はテーマ（ダークモード含む）によらず固定で、
 *  文字は紙面で読める濃い色にする。細い罫の内枠と背表紙風の陰影で
 *  「本の表紙」らしく見せる。呼び出し側が aspect-[2/3] と幅を与える。 */
export function PlaceholderCover({
  title,
  size = "md",
  className = "",
}: {
  title: string;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  // 文字は従来の約3倍の大きさにする（sm: 12px→36px、md: 14px→42px、
  // lg: 18px→54px）。その分、収まりきらないタイトルは行数制限
  // （line-clamp）で「…」省略にする。
  const fontSize = size === "sm" ? 36 : size === "lg" ? 54 : 42;
  const pad = size === "sm" ? "p-1.5" : size === "lg" ? "p-2" : "p-2";
  const clamp = size === "sm" ? 3 : size === "lg" ? 3 : 2;
  return (
    <span
      className={`relative flex aspect-[2/3] items-center justify-center overflow-hidden rounded-md ${pad} ${className}`}
      style={{
        background: "#fdfcf9",
        border: "1px solid #d8d2c4",
        boxShadow: "inset 4px 0 6px -2px rgba(60,45,20,0.18)",
      }}
      aria-hidden="true"
    >
      <span className="flex h-full w-full items-center justify-center p-1" style={{ border: "1px solid #e7e1d0" }}>
        <span
          className="font-display text-center font-black break-words"
          style={{
            color: "#33302a",
            fontSize,
            lineHeight: 1.2,
            display: "-webkit-box",
            WebkitBoxOrient: "vertical",
            WebkitLineClamp: clamp,
            overflow: "hidden",
          }}
        >
          {title || T.novel.untitled}
        </span>
      </span>
    </span>
  );
}



/** 一覧の表紙画像（2026-12-11）。表紙は原寸のまま配信されるため、
 *  読み込みに時間がかかることがある。一覧自体は先に表示してタップ
 *  できるようにし、表紙の枠だけ読み込み中アニメーション（明滅＋
 *  スピナー）を出して、読み込み完了後に画像へフェードインで差し替える。
 *  読み込みに失敗したらタイトル入りのプレースホルダ表紙に落とす。
 *  一度表示できた後は、再取得でURLが変わってもアニメーションを
 *  出し直さない（15秒ごとの一覧再取得でちらつかせないため）。 */
/** 表紙の縮小版の自動登録（2026-12-11、小説タブ高速化）。
 *  生成表紙は原寸が数MBあり、一覧の小さな枠（約110px）へ原寸を読ませる
 *  のがタブ表示の重さの主因だった。サーバに画像縮小の手段が無いため、
 *  原寸を読み込んだ画面が 360×540 の JPEG 縮小版を作って登録し、次回
 *  からの一覧・作品ページ表示は縮小版だけを読む。原寸は端末への保存と
 *  JSON書き出し用にそのまま残る。同じ表紙への登録はセッション内で
 *  1回だけ試みる（失敗しても表示は原寸のまま）。 */
const coverThumbAttempted = new Set<string>();
function maybeRegisterCoverThumb(novelId: number, sourceUrl: string, img: HTMLImageElement) {
  const guardKey = `${novelId}:${sourceUrl}`;
  if (coverThumbAttempted.has(guardKey)) return;
  coverThumbAttempted.add(guardKey);
  try {
    const W = 360;
    const H = 540;
    // 既に縮小版と同程度の大きさなら作る意味が無い。
    if (!img.naturalWidth || img.naturalWidth <= W) return;
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const cx = canvas.getContext("2d");
    if (!cx) return;
    // 表示（object-cover）と同じく 2:3 へ中央切り取りする。
    const srcRatio = img.naturalWidth / img.naturalHeight;
    const dstRatio = W / H;
    let sw = img.naturalWidth;
    let sh = img.naturalHeight;
    let sx = 0;
    let sy = 0;
    if (srcRatio > dstRatio) {
      sw = img.naturalHeight * dstRatio;
      sx = (img.naturalWidth - sw) / 2;
    } else {
      sh = img.naturalWidth / dstRatio;
      sy = (img.naturalHeight - sh) / 2;
    }
    cx.fillStyle = "#ffffff";
    cx.fillRect(0, 0, W, H);
    cx.drawImage(img, sx, sy, sw, sh, 0, 0, W, H);
    const base64 = canvas.toDataURL("image/jpeg", 0.82).split(",")[1] ?? "";
    if (!base64) return;
    void api
      .setNovelCoverThumb({ novel_id: novelId, image_base64: base64, source_cover_url: sourceUrl })
      .catch(() => {});
  } catch {
    // 縮小版が作れなくても表示は原寸のまま（次回セッションで再試行）。
  }
}

function CoverImage({
  src,
  title,
  novelId,
  hasThumb,
}: {
  src: string;
  title: string;
  novelId: number;
  hasThumb: boolean;
}) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  if (failed) return <PlaceholderCover title={title} size="sm" className="w-full" />;
  return (
    <span
      className="relative block aspect-[2/3] w-full overflow-hidden rounded-md"
      style={{ background: "var(--surface-alt)", border: "1px solid var(--border)" }}
    >
      {!loaded && (
        <span className="absolute inset-0 animate-pulse" style={{ background: "var(--surface-alt)" }} aria-hidden="true">
          <span
            className="absolute top-1/2 left-1/2 h-6 w-6 -translate-x-1/2 -translate-y-1/2 animate-spin rounded-full"
            style={{ border: "3px solid var(--border)", borderTopColor: "var(--accent)" }}
          />
        </span>
      )}
      <img
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        onLoad={(e) => {
          setLoaded(true);
          // 縮小版がまだ無い表紙は、今読み込んだ原寸から縮小版を作って
          // 登録する（次回から一覧は縮小版だけを読む）。
          if (!hasThumb) maybeRegisterCoverThumb(novelId, src, e.currentTarget);
        }}
        onError={() => setFailed(true)}
        className="absolute inset-0 h-full w-full object-cover transition-opacity duration-300"
        style={{ opacity: loaded ? 1 : 0 }}
      />
    </span>
  );
}

/** 表紙の拡大表示（2026-12-11、利用者要望）。作品ページの表紙（縮小版）を
 *  タップすると、半透明の黒背景をフェードインさせながら原寸の表紙を
 *  大きく表示する。原寸の読み込み中は、既に表示済みの縮小版を下敷きに
 *  読み込み中表示（スピナー＋文言）を出す。閉じ方は、画像の外側の
 *  クリック／タップ、右上の×ボタン、Escキー。表紙なしの作品では
 *  呼び出し側が出さない。 */
function CoverLightbox({
  src,
  thumbSrc,
  alt,
  onClose,
}: {
  src: string;
  thumbSrc: string | null;
  alt: string;
  onClose: () => void;
}) {
  const [visible, setVisible] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    // マウント直後の1フレームで不透明度を上げ、背景をフェードインさせる。
    const raf = requestAnimationFrame(() => setVisible(true));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    // 表示中は背面のページをスクロールさせない。
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [onClose]);
  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center px-4 motion-safe:transition-opacity motion-safe:duration-300"
      style={{
        background: "rgba(0, 0, 0, 0.78)",
        opacity: visible ? 1 : 0,
        paddingTop: "calc(1rem + var(--header-height, 0px))",
        paddingBottom: "calc(1rem + var(--hatch-space-bottom-padding, 0px))",
      }}
      role="dialog"
      aria-modal="true"
      aria-label={alt}
      onClick={onClose}
    >
      <button
        type="button"
        autoFocus
        aria-label={T.common.close}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        className="absolute right-4 z-10 flex h-11 w-11 items-center justify-center rounded-full text-2xl leading-none text-white"
        style={{ top: "calc(1rem + var(--header-height, 0px))", background: "rgba(0, 0, 0, 0.55)" }}
      >
        ×
      </button>
      {/* 画像そのもののクリックでは閉じない（外側クリックと×だけ）。 */}
      <div
        className="relative aspect-[2/3] overflow-hidden rounded-md"
        style={{
          width: "min(92vw, calc((100dvh - 7rem) * 2 / 3), 34rem)",
          background: "rgba(255, 255, 255, 0.08)",
          boxShadow: "0 12px 40px rgba(0, 0, 0, 0.5)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {thumbSrc && thumbSrc !== src && (
          <img src={thumbSrc} alt="" aria-hidden="true" className="absolute inset-0 h-full w-full object-cover" />
        )}
        {!failed && (
          <img
            src={src}
            alt={alt}
            decoding="async"
            onLoad={() => setLoaded(true)}
            onError={() => setFailed(true)}
            className="absolute inset-0 h-full w-full object-cover motion-safe:transition-opacity motion-safe:duration-300"
            style={{ opacity: loaded ? 1 : 0 }}
          />
        )}
        {!loaded && !failed && (
          <span
            className="absolute inset-0 flex flex-col items-center justify-center gap-3"
            role="status"
            aria-label={T.common.loading}
          >
            <span
              className="h-10 w-10 animate-spin rounded-full"
              style={{ border: "4px solid rgba(255, 255, 255, 0.35)", borderTopColor: "#ffffff" }}
              aria-hidden="true"
            />
            <span
              className="rounded-full px-3 py-1 text-sm font-bold text-white"
              style={{ background: "rgba(0, 0, 0, 0.55)" }}
            >
              {T.common.loading}
            </span>
          </span>
        )}
        {failed && (
          <span className="absolute inset-0 flex items-center justify-center px-4 text-center text-sm font-bold text-white" role="alert">
            {T.novel.coverExpandLoadFailed}
          </span>
        )}
      </div>
    </div>
  );
}

/** 生成間隔の入力（作成画面と作品設定で共用）。
 * disabled の時は全ての入力を選べなくする（完成済み作品の設定固定用）。 */
export function IntervalEditor({
  value,
  onChange,
  tier,
  disabled = false,
}: {
  value: IntervalValue;
  onChange: (v: IntervalValue) => void;
  tier: string;
  disabled?: boolean;
}) {
  if (tier === "scene") {
    return <p className="text-sm" style={{ color: "var(--dim)" }}>{T.novel.intervalNotNeeded}</p>;
  }
  return (
    <div className="flex flex-col gap-2">
      <label className="flex items-center gap-2 text-sm font-bold" style={{ color: "var(--text)" }}>
        <input
          type="radio"
          name="interval-kind"
          checked={value.kind === "immediate"}
          disabled={disabled}
          onChange={() => onChange({ ...value, kind: "immediate" })}
          className="h-5 w-5"
        />
        {T.novel.intervalImmediate}
      </label>
      <label className="flex items-center gap-2 text-sm font-bold" style={{ color: "var(--text)" }}>
        <input
          type="radio"
          name="interval-kind"
          checked={value.kind === "minutes"}
          disabled={disabled}
          onChange={() => onChange({ ...value, kind: "minutes", minutes: value.minutes ?? 60 })}
          className="h-5 w-5"
        />
        {T.novel.intervalMinutes}
        <select
          aria-label={T.novel.intervalMinutes}
          value={String(value.minutes ?? 60)}
          disabled={disabled || value.kind !== "minutes"}
          onChange={(e) => onChange({ ...value, kind: "minutes", minutes: Number(e.target.value) })}
          className="rounded-full px-3 py-1.5 text-sm font-bold"
          style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
        >
          {Object.entries(T.novel.intervalMinutesOptions).map(([v, label]) => (
            <option key={v} value={v}>{label}</option>
          ))}
        </select>
      </label>
      <label className="flex items-center gap-2 text-sm font-bold" style={{ color: "var(--text)" }}>
        <input
          type="radio"
          name="interval-kind"
          checked={value.kind === "weekly"}
          disabled={disabled}
          onChange={() => onChange({ ...value, kind: "weekly" })}
          className="h-5 w-5"
        />
        {T.novel.intervalWeekly}
      </label>
      {value.kind === "weekly" && (
        <div className="ml-7 flex flex-col gap-2">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={T.novel.intervalWeekly}>
            {T.novel.weekdays.map((w, i) => {
              const on = value.weekdays.includes(i);
              return (
                <button
                  key={w}
                  type="button"
                  aria-pressed={on}
                  aria-label={`${w}曜日`}
                  disabled={disabled}
                  onClick={() =>
                    onChange({ ...value, weekdays: on ? value.weekdays.filter((d) => d !== i) : [...value.weekdays, i].sort() })
                  }
                  className="flex h-9 w-9 items-center justify-center rounded-full text-sm font-bold disabled:opacity-50"
                  style={
                    on
                      ? { background: "var(--accent)", color: "#fff" }
                      : { background: "var(--surface)", color: "var(--dim)", border: "1px solid var(--border)" }
                  }
                >
                  {w}
                </button>
              );
            })}
          </div>
          <input
            type="time"
            aria-label="時刻"
            value={value.time}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, time: e.target.value })}
            className="w-36 rounded-full px-3 py-1.5 text-sm font-bold"
            style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
          />
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ 作品一覧（ホームの小説タブ）

// 小説一覧の1ページの作品数（2026-12-11、利用者要望）。並び替えを
// 適用した後の列をこの数ごとにページ分けする。ページ位置は画面遷移で
// 失われないようセッション内に保持する（グループ一覧と同じ扱い）。
const NOVEL_PAGE_SIZE = 30;
let sessionNovelPage = 0;

export function NovelListSection({ go }: { go: (v: View) => void }) {
  // 一覧へ戻ってきた時は、スクロール位置を引き継がず先頭から表示する
  // （2026-12-08 利用者要望）。作品ページなどで下までスクロールして
  // 戻ると、共有のルート要素のスクロール位置がそのまま残って一覧の
  // 途中から表示されてしまうため、マウント時に先頭へ戻す。
  useScrollToTopOnMount();
  const [sort, setSort] = useState<"created" | "viewed" | "name">("created");
  // 並び順の向き（2026-12-08、利用者要望）: キャラ一覧と同じく、選んだ
  // 並び替えの通常順（asc）かその逆順（desc）かを選べる。
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  // 30作品/ページのページ位置。並び替えを変えた時は先頭ページへ戻す。
  const [novelPage, setNovelPage] = useState(sessionNovelPage);
  const changeNovelPage = (p: number) => {
    sessionNovelPage = p;
    setNovelPage(p);
    // 1ページが長いため、移動したら先頭へ戻す。
    scrollToPageTop();
  };
  const resetNovelPage = () => {
    sessionNovelPage = 0;
    setNovelPage(0);
  };
  const [showImport, setShowImport] = useState(false);
  const novels = useQuery({
    queryKey: ["novels", sort, sortDir],
    queryFn: () => api.listNovels({ sort, sort_dir: sortDir }),
    // タブを開くたびの再取得を避ける（2026-12-11）: 先読み済み・直前に
    // 取得済みの一覧はそのまま表示し、15秒経ってから裏で取り直す。
    staleTime: 15000,
    // 定期再取得は、状態が変わり得る作品（生成中・執筆待ち・再試行待ち
    // など）がある間だけ行う。全作品が完成／一時停止／確認待ちで止まって
    // いる間は取り直しても何も変わらないため止める。
    refetchInterval: (q) => {
      const list = q.state.data?.novels;
      if (!list) return 15000;
      const active = list.some(
        (n) =>
          n.work_status !== "" ||
          n.retry_wait ||
          ["planning", "researching", "waiting", "writing", "polishing"].includes(n.status),
      );
      return active ? 15000 : false;
    },
    // 並び替えを変えた時も、取得が終わるまで今の一覧を表示し続ける
    // （空欄になって「開くのが遅い」と感じるのを防ぐ）。
    placeholderData: keepPreviousData,
  });
  const items: NovelItem[] = novels.data?.novels ?? [];
  const novelPageCount = Math.max(1, Math.ceil(items.length / NOVEL_PAGE_SIZE));
  const safeNovelPage = Math.min(novelPage, novelPageCount - 1);
  const pageItems = items.slice(safeNovelPage * NOVEL_PAGE_SIZE, safeNovelPage * NOVEL_PAGE_SIZE + NOVEL_PAGE_SIZE);
  return (
    <section aria-label={T.novel.sectionAria}>
      <div className="mt-4 flex items-center justify-between">
        <h2 className="font-display text-xl font-black" style={{ color: "var(--text)" }}>{T.novel.heading}</h2>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowImport(true)}
            className="rounded-full px-4 py-2 text-sm font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {T.novel.importButton}
          </button>
          <button
            type="button"
            onClick={() => go({ kind: "novel-create" })}
            className="rounded-full px-4 py-2 text-sm font-bold text-white"
            style={{ background: "var(--accent)" }}
          >
            {T.novel.createButton}
          </button>
        </div>
      </div>
      {showImport && <NovelImportSheet onClose={() => setShowImport(false)} />}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <label className="text-sm font-bold" style={{ color: "var(--dim)" }} htmlFor="novel-sort">{T.novel.sortLabel}</label>
        <select
          id="novel-sort"
          value={sort}
          onChange={(e) => { setSort(e.target.value as "created" | "viewed" | "name"); resetNovelPage(); }}
          className="rounded-full px-3 py-1.5 text-sm font-bold"
          style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
        >
          <option value="created">{T.novel.sortCreated}</option>
          <option value="viewed">{T.novel.sortViewed}</option>
          <option value="name">{T.novel.sortName}</option>
        </select>
        <label className="sr-only" htmlFor="novel-sort-dir">{T.novel.sortDirLabel}</label>
        <select
          id="novel-sort-dir"
          value={sortDir}
          onChange={(e) => { setSortDir(e.target.value as "asc" | "desc"); resetNovelPage(); }}
          className="rounded-full px-3 py-1.5 text-sm font-bold"
          style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
        >
          <option value="asc">{T.novel.sortAsc}</option>
          <option value="desc">{T.novel.sortDesc}</option>
        </select>
      </div>
      {novels.isError && (
        <p className="mt-4 text-sm font-bold" style={{ color: "var(--danger)" }}>{T.novel.listLoadFailed}</p>
      )}
      {novels.data && items.length === 0 && (
        <p className="mt-6 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.empty}</p>
      )}
      {/* 初回読み込み中は、表紙グリッドの骨格を明滅アニメーションで
          出す（2026-12-11）。空欄のままだとタブが開いていないように
          見えるため。見出し・ボタン・並び替えは先に操作できる。 */}
      {!novels.data && !novels.isError && (
        <div className="mt-3 grid grid-cols-3 gap-x-3 gap-y-5" role="status" aria-label={T.common.loading}>
          {Array.from({ length: 6 }, (_, i) => (
            <span key={i} className="block animate-pulse" aria-hidden="true">
              <span
                className="block aspect-[2/3] w-full rounded-md"
                style={{ background: "var(--surface-alt)", border: "1px solid var(--border)" }}
              />
              <span className="mt-2 block h-3.5 w-4/5 rounded" style={{ background: "var(--surface-alt)" }} />
              <span className="mt-1.5 block h-3 w-3/5 rounded" style={{ background: "var(--surface-alt)" }} />
            </span>
          ))}
        </div>
      )}
      {/* 一覧は Kindle のライブラリのように、縦長（2:3）の表紙を
          3列グリッドで並べる。表紙が無い作品は、白背景にタイトルを
          載せた表紙風プレースホルダ（PlaceholderCover）を同じ大きさで
          置く。タイトルと状態は表紙の下にも出して判別できるようにする。 */}
      <div className="mt-3 grid grid-cols-3 gap-x-3 gap-y-5">
        {pageItems.map((n) => (
          <button
            key={n.id}
            type="button"
            onClick={() =>
              // 一覧からタップした時は、執筆が始まった作品でも本文へ
              // 直行せず、必ず作品ページを開く（2026-12-08 利用者要望）。
              go({ kind: "novel", novelId: n.id })
            }
            className="relative min-w-0 text-left"
            aria-label={T.novel.openNovelAria(n.title || T.novel.untitled, n.awaiting_confirmation)}
          >
            <span className="relative block">
              {n.cover_url ? (
                <CoverImage src={n.cover_url} title={n.title || T.novel.untitled} novelId={n.id} hasThumb={n.cover_has_thumb} />
              ) : (
                <PlaceholderCover title={n.title || T.novel.untitled} size="sm" className="w-full" />
              )}
              {n.is_favorite && (
                <span
                  className="absolute top-1 right-1.5 text-base"
                  style={{ color: "var(--gold)", textShadow: "0 1px 3px rgba(0,0,0,0.45)" }}
                  aria-hidden="true"
                >
                  ★
                </span>
              )}
            </span>
            <span className="mt-1.5 block truncate text-sm font-bold" style={{ color: "var(--text)" }}>
              {n.title || T.novel.untitled}
            </span>
            <span className="mt-1 flex flex-wrap items-center gap-1">
              {statusBadge(n.status)}
              {n.awaiting_confirmation && awaitingConfirmationBadge()}
            </span>
            <span className="mt-1 block truncate text-xs" style={{ color: "var(--dim)" }}>
              {tierLabel(n.length_tier, n.status, n.body_chars)}
              {n.total_scenes > 0 && (
                <>／{n.status === "done" ? T.novel.progressDone(n.total_scenes) : T.novel.progress(n.done_scenes, n.total_scenes)}</>
              )}
            </span>
            {n.main_character_names.length > 0 && (
              <span className="block truncate text-xs" style={{ color: "var(--dim)" }}>
                {n.main_character_names.join("、")}
              </span>
            )}
            {n.next_run_at && n.status !== "done" && (
              <span className="block truncate text-xs" style={{ color: "var(--dim)" }}>
                {T.novel.nextRun(formatNextRun(n.next_run_at))}
              </span>
            )}
            {n.work_status === "auth_wait" && (
              <span className="block text-xs font-bold" style={{ color: "var(--accent)" }}>ログイン待ち</span>
            )}
            {n.work_status === "rate_wait" && (
              <span className="block text-xs font-bold" style={{ color: "var(--gold)" }}>
                {n.work_resume_at ? T.novel.rateWaitList(formatNextRun(n.work_resume_at)) : "制限待ち"}
              </span>
            )}
            {n.needs_attention && (
              <span className="mt-0.5 inline-block rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--danger-soft)", color: "var(--danger)" }}>
                {T.novel.needsAttention}
              </span>
            )}
            {!n.needs_attention && n.retry_wait && (
              <span className="mt-0.5 inline-block rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>
                {T.novel.retryWait}
              </span>
            )}
          </button>
        ))}
      </div>
      <PageNav page={safeNovelPage} pageCount={novelPageCount} total={items.length} onChange={changeNovelPage} />
    </section>
  );
}

// ------------------------------------------------------------------ 小説JSONの取り込みシート
//
// 完成作品の書き出しJSON（形式: chara-chat-novel/1.0）をファイル選択または
// 貼り付けで取り込み、完成済みの作品として再現する。取り込みが完了したら
// シートは自動で閉じ、取り込んだ作品が一覧に反映された状態になる。

function NovelImportSheet({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [json, setJson] = useState("");
  const [error, setError] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const importM = useMutation({
    mutationFn: async (text: string) => await api.importNovelJson({ json: text }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["novels"] });
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.novel.importFailed)),
  });
  const importFromFile = async (file: File) => {
    setError("");
    try {
      const text = await file.text();
      if (!text.trim()) {
        setError(T.novel.importRequired);
        return;
      }
      importM.mutate(text);
    } catch {
      setError(T.novel.importFileReadFailed);
    }
  };
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.novel.importTitle}>
      <div className="max-h-full w-full max-w-md overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.novel.importTitle} closeAria={T.common.close} onClose={onClose} />
        <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.novel.importDesc}
        </p>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          aria-label={T.novel.importFileButton}
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void importFromFile(f);
          }}
        />
        <button
          type="button"
          disabled={importM.isPending}
          onClick={() => fileInputRef.current?.click()}
          className="mt-4 w-full rounded-full px-4 py-2.5 font-bold disabled:opacity-50"
          style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
        >
          {T.novel.importFileButton}
        </button>
        <label className="mt-5 block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="novel-import-json">
          {T.novel.importJsonLabel}
        </label>
        <textarea
          id="novel-import-json"
          {...FIELDS.importNovelJson.json}
          value={json}
          onChange={(e) => { setJson(e.target.value); setError(""); }}
          rows={8}
          placeholder={T.novel.importJsonPlaceholder}
          className="mt-1 w-full rounded-2xl p-3 text-xs"
          style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
        />
        {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
        <div className="mt-4 flex gap-3">
          <button type="button" onClick={onClose} className="flex-1 rounded-full px-4 py-2.5 font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
            {T.common.close}
          </button>
          <button
            type="button"
            disabled={importM.isPending}
            onClick={() => {
              if (!json.trim()) { setError(T.novel.importRequired); return; }
              importM.mutate(json);
            }}
            className="flex-1 rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
            style={{ background: "var(--accent)" }}
          >
            {importM.isPending ? T.novel.importImporting : T.novel.importSubmit}
          </button>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ 新規作成

export function NovelCreateView({ go, back }: { go: (v: View) => void; back: () => void }) {
  const queryClient = useQueryClient();
  const home = useQuery({ queryKey: ["home"], queryFn: () => api.listHome({}) });
  const characters: Home["characters"] = home.data?.characters ?? [];
  const categories: Home["categories"] = home.data?.categories ?? [];
  const [selected, setSelected] = useState<number[]>([]);
  const [search, setSearch] = useState("");
  // カテゴリ絞り込み（グループ作成など他のキャラ選択と同じ方式）: "all" = 全員 /
  // "none" = 未分類のみ / 数値 = そのカテゴリ（子孫カテゴリを含む）。
  const [catFilter, setCatFilter] = useState<CategoryFilter>("all");
  const [tier, setTier] = useState<"scene" | "short" | "medium" | "long">("short");
  const [targetChars, setTargetChars] = useState("");
  const [theme, setTheme] = useState("");
  const [seed, setSeed] = useState("");
  const [styleSample, setStyleSample] = useState("");
  const [style, setStyle] = useState<StyleKey>("objective");
  const [viewpointId, setViewpointId] = useState<number | null>(null);
  const [person, setPerson] = useState<"first" | "third">("third");
  const [interval, setInterval] = useState<IntervalValue>({ kind: "immediate", minutes: 60, weekdays: [], time: "" });
  const [intervalTouched, setIntervalTouched] = useState(false);
  const [skipReview, setSkipReview] = useState(false);
  const [engine, setEngine] = useState("");
  const [model, setModel] = useState("");
  const [error, setError] = useState("");
  const [step, setStep] = useState<1 | 2>(1);

  // ページ切り替え時はスクロールを一番上へ戻す（2026-12-08、利用者要望）。
  // 2ページ目へ進んだ時も、1ページ目へ戻った時も同じ。
  useEffect(() => {
    scrollToPageTop();
  }, [step]);

  const filtered = useMemo(() => {
    const q = search.trim();
    const byCategory = characters.filter((c) => charMatchesFilter(c, categories, catFilter));
    const bySearch = q ? byCategory.filter((c) => c.display_name.includes(q)) : byCategory;
    // 他のキャラ選択と同じく、絞り込み時は五十音順で並べる。
    return sortCharactersBy(bySearch, "gojuon");
  }, [characters, categories, catFilter, search]);

  const toggle = (id: number) => {
    setSelected((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 16) return prev;
      return [...prev, id];
    });
  };

  const create = useMutation({
    mutationFn: async () => {
      const viewpointChar = viewpointId != null ? characters.find((c) => c.id === viewpointId) : undefined;
      return await api.createNovel({
        character_ids: selected,
        length_tier: tier,
        target_chars: targetChars.trim() ? Number(targetChars) : null,
        theme,
        seed,
        style_sample: styleSample,
        style_preset: style,
        viewpoint_name: viewpointChar ? viewpointChar.display_name : "",
        viewpoint_person: person,
        skip_review: skipReview,
        engine,
        model,
        interval_kind: tier === "scene" ? "immediate" : interval.kind,
        interval_minutes: interval.kind === "minutes" ? interval.minutes : null,
        weekly_weekdays: interval.kind === "weekly" ? interval.weekdays : [],
        weekly_time: interval.kind === "weekly" ? interval.time : "",
      });
    },
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["novels"] });
      go({ kind: "novel", novelId: res.novel_id });
    },
    onError: (e) => setError(errMsg(e, T.novel.createFailed)),
  });

  const submit = () => {
    setError("");
    if (!selected.length) { setStep(1); return setError(T.novel.errNoCharacter); }
    if (selected.length > 16) return setError(T.novel.errTooManyCharacters);
    if (skipReview && tier !== "scene" && !intervalTouched) return setError(T.novel.errIntervalRequired);
    if (tier !== "scene" && interval.kind === "weekly" && (!interval.weekdays.length || !interval.time)) {
      return setError(T.novel.errWeekly);
    }
    create.mutate();
  };

  const goNext = () => {
    setError("");
    if (!selected.length) return setError(T.novel.errNoCharacter);
    if (selected.length > 16) return setError(T.novel.errTooManyCharacters);
    setStep(2);
  };

  const fieldLabel = (text: string) => (
    <h3 className="font-display text-base font-black" style={{ color: "var(--text)" }}>{text}</h3>
  );

  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-10">
      <div className="sticky top-0 z-30 -mx-4 mt-0 overflow-hidden" style={{ background: "var(--bg)" }}>
        <div className="mx-4 mt-3 overflow-hidden rounded-3xl" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
          {step === 1 ? (
            <TopActionBar
              title={T.novel.createTitle}
              stepLabel={`${T.common.stepIndicator(1, 2)} ${T.common.stepCharacters}`}
              leftLabel={T.common.back}
              leftAriaLabel={T.novel.backToList}
              onLeft={back}
              rightLabel={T.common.next}
              onRight={goNext}
              rightDisabled={selected.length < 1}
            />
          ) : (
            <TopActionBar
              title={T.novel.createTitle}
              stepLabel={`${T.common.stepIndicator(2, 2)} ${T.common.stepSettings}`}
              leftLabel={T.common.back}
              onLeft={() => setStep(1)}
              rightLabel={create.isPending ? T.novel.creating : T.novel.createSubmit}
              onRight={submit}
              rightDisabled={create.isPending}
            />
          )}
        </div>
      </div>

      <div className="mt-5 flex flex-col gap-6">
        {step === 1 ? (
        <section>
          {fieldLabel(T.novel.mainCharacters)}
          <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.mainCharactersDesc}</p>
          <SelectedCharacterIcons
            characters={selected
              .map((id) => characters.find((c) => c.id === id))
              .filter((c): c is Home["characters"][number] => c != null)}
          />
          <label className="sr-only" htmlFor="novel-char-search">{T.novel.searchCharacters}</label>
          <input
            id="novel-char-search"
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={T.novel.searchCharacters}
            className="mt-2 w-full rounded-full px-4 py-2 text-sm"
            style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
          />
          {categories.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <CategoryFilterSelect id="novel-create-category-filter" categories={categories} value={catFilter} onChange={setCatFilter} />
            </div>
          )}
          <p className="mt-2 text-xs font-bold" style={{ color: "var(--dim)" }}>{T.novel.selectedCount(selected.length)}</p>
          {characters.length === 0 ? (
            <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.novel.mainCharactersEmpty}</p>
          ) : (
            <CharacterCheckList characters={filtered} selected={selected} onToggle={toggle} ariaLabel={(c) => c.display_name} />
          )}
          {error && (
            <p className="mt-3 text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{error}</p>
          )}
        </section>
        ) : (
        <>
        <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.common.stepCharacters}</p>
        <div className="-mt-4">
          <SelectedCharacterIcons
            characters={selected
              .map((id) => characters.find((c) => c.id === id))
              .filter((c): c is Home["characters"][number] => c != null)}
          />
        </div>
        <section>
          {fieldLabel(T.novel.length)}
          <div className="mt-2 flex flex-col gap-2">
            {(Object.keys(T.novel.lengthTiers) as ("scene" | "short" | "medium" | "long")[]).map((k) => (
              <label key={k} className="flex items-center gap-2 text-sm font-bold" style={{ color: "var(--text)" }}>
                <input type="radio" name="novel-tier" checked={tier === k} onChange={() => setTier(k)} className="h-5 w-5" />
                {T.novel.lengthTiers[k]}
                <span className="text-xs font-bold" style={{ color: "var(--dim)" }}>（{T.novel.lengthTierTargets[k]}）</span>
              </label>
            ))}
          </div>
          <label className="mt-3 block text-sm font-bold" style={{ color: "var(--dim)" }} htmlFor="novel-target-chars">
            {T.novel.targetChars}
          </label>
          <input
            id="novel-target-chars"
            {...FIELDS.createNovel.target_chars}
            inputMode="numeric"
            value={targetChars}
            onChange={(e) => setTargetChars(e.target.value)}
            placeholder={T.novel.targetCharsPlaceholder}
            className="mt-1 w-44 rounded-full px-4 py-2 text-sm"
            style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
          />
        </section>

        <section>
          {fieldLabel(T.novel.theme)}
          <select
            aria-label={T.novel.theme}
            value={theme}
            onChange={(e) => setTheme(e.target.value)}
            className="mt-2 rounded-full px-3 py-2 text-sm font-bold"
            style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
          >
            <option value="">{T.novel.themeUnspecified}</option>
            {THEMES.map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
          </select>
        </section>

        <section>
          {fieldLabel(T.novel.seed)}
          <textarea
            aria-label={T.novel.seed}
            {...FIELDS.createNovel.seed}
            value={seed}
            onChange={(e) => setSeed(e.target.value)}
            placeholder={T.novel.seedPlaceholder}
            rows={4}
            className="mt-2 w-full rounded-3xl px-4 py-3 text-sm leading-relaxed"
            style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
          />
        </section>

        <section>
          {fieldLabel(T.novel.style)}
          <div className="mt-2 flex flex-col gap-2">
            {STYLE_KEYS.map((k) => (
              <label
                key={k}
                className="flex cursor-pointer items-start gap-2 rounded-3xl px-3 py-2.5"
                style={{ background: style === k ? "var(--accent-soft)" : "var(--surface)", border: "1px solid var(--border)" }}
              >
                <input type="radio" name="novel-style" checked={style === k} onChange={() => setStyle(k)} className="mt-0.5 h-5 w-5 shrink-0" />
                <span>
                  <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>{stylePreset(k).label}</span>
                  <span className="mt-0.5 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{stylePreset(k).desc}</span>
                </span>
              </label>
            ))}
          </div>
        </section>

        <section>
          {fieldLabel(T.novel.styleSample)}
          <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.styleSampleDesc}</p>
          <textarea
            aria-label={T.novel.styleSample}
            {...FIELDS.createNovel.style_sample}
            value={styleSample}
            onChange={(e) => setStyleSample(e.target.value)}
            rows={5}
            placeholder={T.novel.styleSamplePlaceholder}
            className="mt-2 w-full rounded-3xl px-4 py-3 text-sm leading-relaxed"
            style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
          />
        </section>

        <section>
          {fieldLabel(T.novel.viewpoint)}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <select
              aria-label={T.novel.viewpointCharacter}
              value={viewpointId == null ? "" : String(viewpointId)}
              onChange={(e) => setViewpointId(e.target.value ? Number(e.target.value) : null)}
              className="rounded-full px-3 py-2 text-sm font-bold"
              style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
            >
              <option value="">{T.novel.viewpointUnspecified}</option>
              {characters
                .filter((c) => selected.includes(c.id))
                .map((c) => (
                  <option key={c.id} value={String(c.id)}>{c.display_name}</option>
                ))}
            </select>
            <label className="flex items-center gap-1.5 text-sm font-bold" style={{ color: "var(--text)" }}>
              <input type="radio" name="novel-person" checked={person === "third"} onChange={() => setPerson("third")} className="h-5 w-5" />
              {T.novel.personThird}
            </label>
            <label className="flex items-center gap-1.5 text-sm font-bold" style={{ color: "var(--text)" }}>
              <input type="radio" name="novel-person" checked={person === "first"} onChange={() => setPerson("first")} className="h-5 w-5" />
              {T.novel.personFirst}
            </label>
          </div>
          <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>{T.novel.viewpointDefaultNote}</p>
        </section>

        <section>
          {fieldLabel(T.novel.interval)}
          <div className="mt-2" onChange={() => setIntervalTouched(true)}>
            <IntervalEditor value={interval} onChange={(v) => { setInterval(v); setIntervalTouched(true); }} tier={tier} />
          </div>
        </section>

        <section>
          <label className="flex cursor-pointer items-start gap-2">
            <input type="checkbox" checked={skipReview} onChange={(e) => setSkipReview(e.target.checked)} className="mt-0.5 h-5 w-5 shrink-0" />
            <span>
              <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>{T.novel.skipReview}</span>
              <span className="mt-0.5 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.skipReviewDesc}</span>
            </span>
          </label>
        </section>

        <section>
          {fieldLabel(T.novel.aiSetting)}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <select
              aria-label={T.novel.aiSetting}
              value={engine}
              onChange={(e) => setEngine(e.target.value)}
              className="rounded-full px-3 py-2 text-sm font-bold"
              style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
            >
              <option value="">{T.novel.aiFollowGlobal}</option>
              <option value="claude">{T.novel.aiClaude}</option>
              <option value="muse">{T.novel.aiMuse}</option>
            </select>
            {engine === "claude" && (
              <select
                aria-label="モデル"
                value={model || "sonnet"}
                onChange={(e) => setModel(e.target.value)}
                className="rounded-full px-3 py-2 text-sm font-bold"
                style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
              >
                <option value="sonnet">Sonnet</option>
                <option value="opus">Opus</option>
                <option value="haiku">Haiku</option>
                <option value="auto">自動</option>
              </select>
            )}
          </div>
        </section>

        {error && (
          <p className="text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{error}</p>
        )}
        </>
        )}
      </div>
    </main>
  );
}

// ------------------------------------------------------------------ 構想の表示

/** 構想の中の開閉項目（2026-12-08、利用者要望）。構想は特に長くなる
 *  ため、「タイトル案～登場キャラ一覧」「章立て」「シーン割り」の
 *  3項目に分け、それぞれ開閉できるようにする。初期状態は原則として
 *  最初の項目だけ開くが、構想確定前（構想レビュー中）は全項目を開く
 *  （PlanDisplay の subSectionsOpen 参照）。作品画面の
 *  CollapsibleSection より一段小さい見出しで、構想カードの中に収める。 */
function PlanSubSection({
  title,
  defaultOpen,
  children,
}: {
  title: string;
  defaultOpen: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={T.novel.sectionToggleAria(title, open)}
        className="flex w-full items-center justify-between gap-2 py-0.5 text-left"
      >
        <span className="font-display text-base font-black" style={{ color: "var(--text)" }}>{title}</span>
        <span
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          aria-hidden="true"
        >
          {open ? "▾" : "▸"}
        </span>
      </button>
      {open && <div className="mt-1.5">{children}</div>}
    </div>
  );
}

/** 構想の内容表示。subSectionsOpen は構想確定前（構想レビュー中）の
 *  間だけ true: その間は「章立て」「シーン割り」も初期状態で開いて
 *  おき、確定を判断する材料を一目で見られるようにする（2026-12-08、
 *  利用者要望）。確定後は従来通り「概要」だけが開いた状態で始まる。 */
function PlanDisplay({ plan, subSectionsOpen }: { plan: PlanOut; subSectionsOpen: boolean }) {
  const d = plan.data;
  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>
        {T.novel.planVersion(plan.version, formatDateTime(plan.created_at))}
      </p>
      <PlanSubSection title={T.novel.planOverviewHeading} defaultOpen>
        <div className="flex flex-col gap-3">
          <div>
            <h4 className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.novel.planTitleDraft}</h4>
            <p className="mt-0.5 font-display text-base font-black" style={{ color: "var(--text)" }}>{d.title || T.novel.untitled}</p>
          </div>
          <div>
            <h4 className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.novel.synopsis}</h4>
            <p className="mt-0.5 text-sm leading-relaxed whitespace-pre-wrap" style={{ color: "var(--text)" }}>{d.synopsis}</p>
          </div>
          <div>
            <h4 className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.novel.ending}</h4>
            <p className="mt-0.5 text-sm leading-relaxed whitespace-pre-wrap" style={{ color: "var(--text)" }}>{d.ending}</p>
          </div>
          <p className="text-sm" style={{ color: "var(--text)" }}>
            <span className="font-bold" style={{ color: "var(--dim)" }}>{T.novel.viewpointLabel}: </span>
            {d.viewpoint.name
              ? `${d.viewpoint.name}（${d.viewpoint.person === "first" ? T.novel.personFirst : T.novel.personThird}）`
              : T.novel.personThird}
          </p>
          <div>
            <h4 className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.novel.planCharacters}</h4>
            <ul className="mt-1 flex flex-col gap-1.5">
              {d.characters.map((c, i) => (
                <li key={i} className="rounded-2xl px-3 py-2 text-sm" style={{ background: "var(--surface-alt)" }}>
                  <span className="font-bold" style={{ color: "var(--text)" }}>{c.name}</span>
                  <span
                    className="ml-2 rounded-full px-2 py-0.5 text-xs font-bold"
                    style={
                      c.kind === "main"
                        ? { background: "var(--surface)", color: "var(--dim)" }
                        : { background: "var(--accent-soft)", color: "var(--accent)" }
                    }
                  >
                    {c.kind === "main" ? T.novel.charMain : T.novel.charAdded}
                  </span>
                  {!c.exists && <span className="ml-1 text-xs font-bold" style={{ color: "var(--danger)" }}>{T.novel.charDeleted}</span>}
                  {c.role && <span className="block text-xs" style={{ color: "var(--dim)" }}>{c.role}</span>}
                  {c.reason && <span className="block text-xs" style={{ color: "var(--dim)" }}>{T.novel.charReason(c.reason)}</span>}
                  {c.profile && <span className="mt-0.5 block text-xs whitespace-pre-wrap" style={{ color: "var(--dim)" }}>{c.profile}</span>}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </PlanSubSection>
      {d.chapters.length > 0 && (
        <PlanSubSection title={T.novel.chaptersHeading} defaultOpen={subSectionsOpen}>
          <ul className="flex flex-col gap-1.5">
            {d.chapters.map((c, i) => (
              <li key={i} className="rounded-2xl px-3 py-2 text-sm" style={{ background: "var(--surface-alt)" }}>
                <span className="font-bold" style={{ color: "var(--text)" }}>{T.novel.chapterDesign(i + 1, c.title)}</span>
                <span className="block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{c.design}</span>
              </li>
            ))}
          </ul>
        </PlanSubSection>
      )}
      {d.disclosures.length > 0 && (
        <PlanSubSection title={T.novel.planDisclosuresHeading} defaultOpen={subSectionsOpen}>
          <ul className="flex flex-col gap-1.5">
            {d.disclosures.map((x, i) => (
              <li key={i} className="rounded-2xl px-3 py-2 text-sm" style={{ background: "var(--surface-alt)" }}>
                <span className="font-bold" style={{ color: "var(--text)" }}>{x.topic}</span>
                <span className="block text-xs" style={{ color: "var(--dim)" }}>{T.novel.disclosureKnownFrom(x.known_from)}</span>
                <span className="block text-xs" style={{ color: "var(--dim)" }}>{T.novel.disclosureFalseBelief(x.false_belief)}</span>
              </li>
            ))}
          </ul>
        </PlanSubSection>
      )}
      {/* なぜこの話にしたか（2026-12-10）: 構想とは別の枠で出す表示専用の欄。
          生成プロンプトには渡されない。 */}
      {d.reasoning && (
        <PlanSubSection title={T.novel.planReasoningHeading} defaultOpen>
          <p className="text-sm leading-relaxed whitespace-pre-wrap" style={{ color: "var(--text)" }}>{d.reasoning}</p>
        </PlanSubSection>
      )}
      <PlanSubSection title={T.novel.scenesHeading} defaultOpen={subSectionsOpen}>
        <ul className="flex flex-col gap-1.5">
          {d.scenes.map((s, i) => (
            <li key={i} className="rounded-2xl px-3 py-2 text-sm" style={{ background: "var(--surface-alt)" }}>
              <span className="font-bold" style={{ color: "var(--text)" }}>
                {T.novel.sceneDesign(i + 1)}{s.chapter != null ? `（第${s.chapter}章）` : ""}
              </span>
              <span className="block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.scenePurpose(s.purpose)}</span>
              <span className="block text-xs" style={{ color: "var(--dim)" }}>{s.characters.join("、")}</span>
              <span className="block text-xs" style={{ color: "var(--dim)" }}>{T.novel.scenePlaceTime(s.place_time)}</span>
              <span className="block text-xs" style={{ color: "var(--dim)" }}>{T.novel.sceneTurning(s.turning_point)}</span>
              <span className="block text-xs" style={{ color: "var(--dim)" }}>{T.novel.sceneTargetChars(s.target_chars)}</span>
              {s.narrator_belief && <span className="block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.sceneBelief(s.narrator_belief)}</span>}
              {s.pending_errand && <span className="block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.sceneErrand(s.pending_errand)}</span>}
              {s.present_surroundings && <span className="block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.sceneSurroundings(s.present_surroundings)}</span>}
            </li>
          ))}
        </ul>
      </PlanSubSection>
      {d.missing_info.length > 0 && (
        <div>
          <h4 className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.novel.missingInfo}</h4>
          <ul className="mt-1 list-disc pl-5 text-sm" style={{ color: "var(--text)" }}>
            {d.missing_info.map((m, i) => (
              <li key={i}>{m}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function DiffList({ diff }: { diff: { item: string; change: string; before: string; after: string }[] }) {
  if (!diff.length) return <p className="text-sm" style={{ color: "var(--dim)" }}>{T.novel.diffEmpty}</p>;
  return (
    <ul className="flex flex-col gap-2">
      {diff.map((d, i) => (
        <li key={i} className="rounded-2xl px-3 py-2 text-sm" style={{ background: "var(--surface-alt)" }}>
          <span className="font-bold" style={{ color: "var(--text)" }}>{d.item}</span>
          <span
            className="ml-2 rounded-full px-2 py-0.5 text-xs font-bold"
            style={
              d.change === "追加"
                ? { background: "var(--good-soft)", color: "var(--good)" }
                : d.change === "削除"
                  ? { background: "var(--danger-soft)", color: "var(--danger)" }
                  : { background: "var(--info-soft)", color: "var(--info)" }
            }
          >
            {d.change}
          </span>
          {d.before && (
            <span className="mt-1 block text-xs leading-relaxed whitespace-pre-wrap" style={{ color: "var(--dim)" }}>
              前: {d.before}
            </span>
          )}
          {d.after && (
            <span className="mt-0.5 block text-xs leading-relaxed whitespace-pre-wrap" style={{ color: "var(--text)" }}>
              後: {d.after}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

// ------------------------------------------------------------------ 作品画面

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-6">
      <h3 className="font-display text-lg font-black" style={{ color: "var(--text)" }}>{title}</h3>
      <div className="mt-2">{children}</div>
    </section>
  );
}

/** 折り畳みできる情報セクション。見出しをタップすると開閉する。
 *  初期状態は defaultOpen で決める（作品画面側が状態に応じて渡す:
 *  レビュー段階では開く、完成後は閉じる）。
 *  scrollTopOnOpen が有効なセクション（構想・構想レビュー・推敲の履歴系）は、
 *  タップで開いた時にセクションの先頭が表示領域の一番上に来るよう
 *  スクロールする（履歴を先頭から読めるようにする。初期表示で開いている
 *  場合や閉じる操作ではスクロールしない）。スクロールは scrollIntoView
 *  ではなくルート要素の scrollTop を直接動かす（文書側まで動かして画面
 *  全体がずれるのを避けるため、チャット画面の寄せ方と同じ計算にする）。 */
function CollapsibleSection({
  title,
  defaultOpen,
  scrollTopOnOpen = false,
  children,
}: {
  title: string;
  defaultOpen: boolean;
  scrollTopOnOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const sectionRef = useRef<HTMLElement | null>(null);
  const openedByTapRef = useRef(false);
  useEffect(() => {
    if (!scrollTopOnOpen || !open || !openedByTapRef.current) return;
    openedByTapRef.current = false;
    const el = sectionRef.current;
    const root = document.querySelector<HTMLElement>("[data-generated-space-root]");
    if (!el || !root) return;
    root.scrollTop += el.getBoundingClientRect().top - root.getBoundingClientRect().top;
  }, [open, scrollTopOnOpen]);
  return (
    <section className="mt-6" ref={sectionRef}>
      <button
        type="button"
        onClick={() => {
          if (!open) openedByTapRef.current = true;
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        aria-label={T.novel.sectionToggleAria(title, open)}
        className="flex w-full items-center justify-between gap-2 rounded-2xl px-1 py-1 text-left"
      >
        <span className="font-display text-lg font-black" style={{ color: "var(--text)" }}>{title}</span>
        <span
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-base font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          aria-hidden="true"
        >
          {open ? "▾" : "▸"}
        </span>
      </button>
      {open && <div className="mt-2">{children}</div>}
    </section>
  );
}

/** 完成作品へのレビュー枠（作品レビュー）。
 * 他の情報セクションと同じ折り畳み表示で、初期状態は閉じる。
 * チャットのレビューと同じくグッド／バッドの二択＋内容入力を持つ。
 * グッドは記録のみ。バッドでは登場キャラ（登録キャラだけ。この小説
 * 限りの未登録キャラはサーバ側の reviewable_characters に含まれない）
 * を任意で選べ、選んだ場合はそのキャラの設定への指摘として通常の
 * レビューと同じ見直しが走る。選ばない場合は作品へのレビューとして
 * 履歴に残るだけで改善は行わない。あわせて、どのシーンへの指摘かも
 * 任意で選べる（未選択＝作品全体）。選んだシーンは記録に残り、履歴でも
 * 分かる。キャラを選んだ場合、対象シーンの情報も見直しの材料に含める。
 * 下に作品レビューの履歴も並べる。 */
function NovelWorkReviewSection({
  novelId,
  reviews,
  characters,
  scenes,
  onChanged,
}: {
  novelId: number;
  reviews: NovelPageDetail["work_reviews"];
  characters: NovelPageDetail["reviewable_characters"];
  scenes: NovelPageDetail["scenes"];
  onChanged: () => void;
}) {
  const [verdict, setVerdict] = useState<"good" | "bad" | null>(null);
  const [feedback, setFeedback] = useState("");
  const [characterId, setCharacterId] = useState("");
  const [sceneId, setSceneId] = useState("");
  const [localError, setLocalError] = useState("");
  const [notice, setNotice] = useState("");
  const submitM = useMutation({
    mutationFn: async () =>
      await api.submitNovelReview({
        novel_id: novelId,
        verdict: verdict!,
        feedback: feedback.trim(),
        character_id: verdict === "bad" && characterId ? Number(characterId) : null,
        scene_id: sceneId ? Number(sceneId) : null,
      }),
    onSuccess: (res) => {
      setNotice(res.linked_review_id != null ? T.novel.workReviewRegisteredChar : T.novel.workReviewRegistered);
      setVerdict(null);
      setFeedback("");
      setCharacterId("");
      setSceneId("");
      setLocalError("");
      onChanged();
    },
    onError: (e) => setLocalError(errMsg(e, T.novel.actionFailed)),
  });
  const verdictButtonStyle = (kind: "good" | "bad", selected: boolean) =>
    kind === "good"
      ? {
          background: selected ? "var(--good)" : "var(--good-soft)",
          color: selected ? "#fff" : "var(--good)",
          border: `1px solid ${selected ? "var(--good)" : "var(--border)"}`,
        }
      : {
          background: selected ? "var(--danger)" : "var(--danger-soft)",
          color: selected ? "#fff" : "var(--danger)",
          border: `1px solid ${selected ? "var(--danger)" : "var(--border)"}`,
        };
  const selectedChar = characterId ? characters.find((c) => String(c.character_id) === characterId) : undefined;
  const feedbackLabel =
    verdict === "good"
      ? T.novel.workReviewFeedbackGoodLabel
      : selectedChar
        ? T.novel.workReviewFeedbackBadCharLabel
        : T.novel.workReviewFeedbackBadWorkLabel;
  return (
    <CollapsibleSection title={T.novel.workReviewHeading} defaultOpen={false}>
      <div className="rounded-3xl px-4 py-3" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
        <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.workReviewDesc}</p>
        <p className="mt-3 text-sm font-bold" style={{ color: "var(--text)" }}>{T.novel.workReviewVerdictPrompt}</p>
        <div className="mt-2 flex gap-2" role="group" aria-label={T.novel.workReviewVerdictPrompt}>
          <button
            type="button"
            aria-pressed={verdict === "good"}
            aria-label={T.novel.workReviewGoodButtonAria}
            onClick={() => { setVerdict("good"); setLocalError(""); setNotice(""); }}
            className="flex-1 rounded-full px-4 py-2.5 text-sm font-bold"
            style={verdictButtonStyle("good", verdict === "good")}
          >
            {T.novel.workReviewGoodButton}
          </button>
          <button
            type="button"
            aria-pressed={verdict === "bad"}
            aria-label={T.novel.workReviewBadButtonAria}
            onClick={() => { setVerdict("bad"); setLocalError(""); setNotice(""); }}
            className="flex-1 rounded-full px-4 py-2.5 text-sm font-bold"
            style={verdictButtonStyle("bad", verdict === "bad")}
          >
            {T.novel.workReviewBadButton}
          </button>
        </div>
        {verdict !== null && scenes.length > 0 && (
          <div className="mt-3">
            <label className="block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="novel-work-review-scene">
              {T.novel.workReviewSceneLabel}
            </label>
            <select
              id="novel-work-review-scene"
              value={sceneId}
              onChange={(e) => { setSceneId(e.target.value); setLocalError(""); }}
              className="mt-1 w-full rounded-2xl px-3 py-2.5 text-sm"
              style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
            >
              <option value="">{T.novel.workReviewSceneNone}</option>
              {scenes.map((s) => (
                <option key={s.id} value={String(s.id)}>
                  {T.novel.workReviewSceneOption(s.scene_no, s.purpose)}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.novel.workReviewSceneNote}
            </p>
          </div>
        )}
        {verdict === "bad" && (
          <div className="mt-3">
            <label className="block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="novel-work-review-character">
              {T.novel.workReviewCharacterLabel}
            </label>
            <select
              id="novel-work-review-character"
              value={characterId}
              onChange={(e) => { setCharacterId(e.target.value); setLocalError(""); }}
              className="mt-1 w-full rounded-2xl px-3 py-2.5 text-sm"
              style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
            >
              <option value="">{T.novel.workReviewCharacterNone}</option>
              {characters.map((c) => (
                <option key={c.character_id} value={String(c.character_id)}>
                  {c.name}（{c.kind === "main" ? T.novel.charMain : T.novel.charAdded}）
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.novel.workReviewCharacterNote} {T.novel.workReviewNovelOnlyNote}
            </p>
          </div>
        )}
        {verdict !== null && (
          <div className="mt-3">
            <label className="block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="novel-work-review-feedback">
              {feedbackLabel}
            </label>
            <textarea
              id="novel-work-review-feedback"
              {...FIELDS.submitNovelReview.feedback}
              value={feedback}
              onChange={(e) => { setFeedback(e.target.value); setLocalError(""); }}
              rows={3}
              placeholder={selectedChar ? T.novel.workReviewFeedbackCharPlaceholder : T.novel.workReviewFeedbackPlaceholder}
              className="mt-1 w-full rounded-2xl px-3 py-2.5 text-sm leading-relaxed"
              style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
            />
          </div>
        )}
        {localError && <p className="mt-2 text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{localError}</p>}
        {notice && <p className="mt-2 text-sm" role="status" style={{ color: "var(--text)" }}>{notice}</p>}
        {verdict !== null && (
          <button
            type="button"
            disabled={submitM.isPending}
            onClick={() => {
              if (!feedback.trim()) { setLocalError(T.novel.workReviewFeedbackRequired); return; }
              submitM.mutate();
            }}
            className="mt-3 rounded-full px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
            style={{ background: "var(--accent)" }}
          >
            {submitM.isPending ? T.novel.workReviewSubmitting : T.novel.workReviewSubmit}
          </button>
        )}
      </div>
      <h4 className="mt-4 text-sm font-bold" style={{ color: "var(--text)" }}>{T.novel.workReviewHistoryHeading}</h4>
      {reviews.length === 0 ? (
        <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.novel.workReviewEmpty}</p>
      ) : (
        <ul className="mt-2 flex flex-col gap-2">
          {[...reviews].reverse().map((r) => (
            <li key={r.id} className="rounded-3xl px-4 py-3" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
              <p className="flex flex-wrap items-center gap-2 text-xs font-bold" style={{ color: "var(--dim)" }}>
                <span
                  className="rounded-full px-2 py-0.5"
                  style={
                    r.verdict === "good"
                      ? { background: "var(--good-soft)", color: "var(--good)" }
                      : { background: "var(--danger-soft)", color: "var(--danger)" }
                  }
                >
                  {r.verdict === "good" ? T.novel.workReviewGoodButton : T.novel.workReviewBadButton}
                </span>
                {r.character_name && <span style={{ color: "var(--text)" }}>{r.character_name}</span>}
                <span
                  className="rounded-full px-2 py-0.5"
                  style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                >
                  {r.scene_no != null ? T.novel.workReviewSceneHistory(r.scene_no) : T.novel.workReviewSceneWhole}
                </span>
                <span>{formatDateTime(r.created_at)}</span>
              </p>
              <p className="mt-1 text-sm whitespace-pre-wrap" style={{ color: "var(--text)" }}>{r.feedback}</p>
              <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
                {r.linked_review_id != null
                  ? T.novel.workReviewLinkedNote(T.review.statusLabels[r.linked_review_status] ?? r.linked_review_status)
                  : T.novel.workReviewRecordOnlyNote}
              </p>
              {r.linked_review_intent && (
                <p className="mt-1 text-xs leading-relaxed whitespace-pre-wrap" style={{ color: "var(--dim)" }}>
                  {T.novel.reviewIntent}: {r.linked_review_intent}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </CollapsibleSection>
  );
}

/** 作品ページの表紙枠（2026-12-11、段階表示）。枠（2:3・w-48）は画像の
 *  読み込み前から確保し、読み込み中は明滅＋スピナーを出して、完了したら
 *  フェードインで差し替える。タップで原寸の拡大表示を開く。読み込みに
 *  失敗したらタイトル入りのプレースホルダ表紙に落とす。 */
function NovelCoverFrame({
  novelId,
  title,
  coverUrl,
  thumbUrl,
  onExpand,
}: {
  novelId: number;
  title: string;
  coverUrl: string;
  thumbUrl: string | null;
  onExpand: () => void;
}) {
  const src = thumbUrl ?? coverUrl;
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  if (failed) return <PlaceholderCover title={title} size="lg" className="w-48 shrink-0" />;
  return (
    <button
      type="button"
      aria-label={T.novel.coverExpandAria(title)}
      onClick={onExpand}
      className="relative block aspect-[2/3] w-48 shrink-0 cursor-zoom-in overflow-hidden rounded-md"
      style={{ background: "var(--surface-alt)", border: "1px solid var(--border)" }}
    >
      {!loaded && (
        <span className="absolute inset-0 animate-pulse" style={{ background: "var(--surface-alt)" }} aria-hidden="true">
          <span
            className="absolute top-1/2 left-1/2 h-8 w-8 -translate-x-1/2 -translate-y-1/2 animate-spin rounded-full"
            style={{ border: "3px solid var(--border)", borderTopColor: "var(--accent)" }}
          />
        </span>
      )}
      <img
        src={src}
        alt={T.novel.coverAlt(title)}
        decoding="async"
        onLoad={(e) => {
          setLoaded(true);
          // 縮小版が無い表紙は、読み込んだ原寸から作って登録する。
          if (!thumbUrl) maybeRegisterCoverThumb(novelId, coverUrl, e.currentTarget);
        }}
        onError={() => setFailed(true)}
        className="absolute inset-0 h-full w-full object-cover transition-opacity duration-300"
        style={{ opacity: loaded ? 1 : 0 }}
      />
    </button>
  );
}

/** 作品ページ上部の読み込み中の骨格。戻るボタンだけ先に操作できるようにし、
 *  本文欄と表紙枠の場所を確保して、表示が決まった時のずれを抑える。 */
function NovelHeaderSkeleton({ back }: { back: () => void }) {
  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-10" aria-busy="true">
      <div className="sticky top-0 z-30 -mx-4 flex items-center gap-3 px-4 pt-4 pb-2" style={{ background: "var(--bg)" }}>
        <button
          type="button"
          onClick={back}
          aria-label={T.novel.backToList}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xl"
          style={{ background: "var(--surface)", color: "var(--text)" }}
        >
          ←
        </button>
        <span className="h-6 w-2/5 animate-pulse rounded" style={{ background: "var(--surface-alt)" }} aria-hidden="true" />
      </div>
      <div role="status" aria-label={T.common.loading}>
        <span className="mt-2 block h-4 w-3/5 animate-pulse rounded" style={{ background: "var(--surface-alt)" }} aria-hidden="true" />
        <span className="mt-1.5 block h-4 w-2/5 animate-pulse rounded" style={{ background: "var(--surface-alt)" }} aria-hidden="true" />
        <Section title={T.novel.bodyHeading}>
          <div className="animate-pulse rounded-3xl px-4 py-4" style={{ background: "var(--surface)", border: "1px solid var(--border)" }} aria-hidden="true">
            <span className="block h-4 w-1/3 rounded" style={{ background: "var(--surface-alt)" }} />
            <span className="mt-2 block h-4 w-1/2 rounded" style={{ background: "var(--surface-alt)" }} />
            <span className="mt-3 block h-12 w-full rounded-full" style={{ background: "var(--surface-alt)" }} />
            <span className="mt-2 block h-10 w-full rounded-full" style={{ background: "var(--surface-alt)" }} />
          </div>
        </Section>
        <Section title={T.novel.coverHeading}>
          <div
            className="flex flex-col items-center gap-4 rounded-3xl px-4 py-4 sm:flex-row sm:items-start"
            style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
            aria-hidden="true"
          >
            <span className="block aspect-[2/3] w-48 shrink-0 animate-pulse rounded-md" style={{ background: "var(--surface-alt)", border: "1px solid var(--border)" }} />
            <span className="w-full min-w-0 sm:flex-1">
              <span className="mx-auto block h-4 w-4/5 animate-pulse rounded sm:mx-0" style={{ background: "var(--surface-alt)" }} />
              <span className="mx-auto mt-2 block h-4 w-3/5 animate-pulse rounded sm:mx-0" style={{ background: "var(--surface-alt)" }} />
              <span className="mx-auto mt-3 block h-9 w-28 animate-pulse rounded-full sm:mx-0" style={{ background: "var(--surface-alt)" }} />
            </span>
          </div>
        </Section>
      </div>
    </main>
  );
}

/** 作品ページの残り（紹介文・構想・作品メモなど）の読み込み中の骨格。
 *  上部の下にセクション見出しと場所を確保しておき、読み込みが終わったら
 *  そのまま実物へ差し替える（上部の表示はずれない）。 */
function NovelDetailSkeleton({ status }: { status: string }) {
  const headings = [
    ...(status === "done" ? [T.novel.blurbHeading] : []),
    T.novel.planHeading,
    T.novel.memoHeading,
    T.novel.styleSampleHeading,
    T.novel.polishHeading,
    ...(status === "done" ? [T.novel.workReviewHeading] : []),
    T.novel.settingsHeading,
  ];
  return (
    <div role="status" aria-label={T.novel.detailSectionsLoading} aria-busy="true">
      {headings.map((title) => (
        <section key={title} className="mt-6" aria-hidden="true">
          <h3 className="font-display text-lg font-black" style={{ color: "var(--text)" }}>
            {title}
          </h3>
          <div className="mt-2 animate-pulse rounded-3xl px-4 py-4" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
            <span className="block h-4 w-3/4 rounded" style={{ background: "var(--surface-alt)" }} />
            <span className="mt-2 block h-4 w-1/2 rounded" style={{ background: "var(--surface-alt)" }} />
          </div>
        </section>
      ))}
    </div>
  );
}

/** 推敲履歴の「修正前の本文」。開いた時だけ取得する（作品ページの
 *  読み込みでは本文を読まないため、2026-12-11）。 */
function PolishBeforeBody({ novelId, recordId }: { novelId: number; recordId: number }) {
  const query = useQuery({
    queryKey: ["novel-polish-before", novelId, recordId],
    queryFn: () => api.getNovelPolishBeforeBody({ novel_id: novelId, record_id: recordId }),
    staleTime: Infinity,
  });
  if (query.isError) {
    return (
      <p className="mt-2 text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>
        {T.common.loadFailed}
      </p>
    );
  }
  if (!query.data) {
    return (
      <p className="mt-2 text-sm" role="status" style={{ color: "var(--dim)" }}>
        {T.common.loading}
      </p>
    );
  }
  return (
    <p className="mt-2 text-sm leading-relaxed whitespace-pre-wrap" style={{ color: "var(--dim)" }}>
      {query.data.before_body}
    </p>
  );
}

export function NovelView({ novelId, back, go }: { novelId: number; back: () => void; go: (v: View) => void }) {
  const queryClient = useQueryClient();
  // 段階表示（2026-12-11、利用者要望）: 上部（タイトル・本文への導線・
  // 表紙の枠）を軽い取得で先に表示して操作できるようにし、残り（構想・
  // 作品メモ・推敲・レビューなど）は並行して取得し、読み込み次第その下へ
  // 表示する。表紙画像自体も枠の中で後からフェードインする。
  const header = useQuery({
    queryKey: ["novel-header", novelId],
    queryFn: () => api.getNovelHeader({ novel_id: novelId }),
    // 生成中は短く、執筆待ちなど状態が変わり得る間は15秒ごと。完成して
    // 生成中の仕事も無い間は取り直しても変わらないため止める。
    refetchInterval: (q) => {
      const h = q.state.data;
      if (!h) return 15000;
      if (h.work_kind) return 5000;
      return h.novel.status === "done" ? false : 15000;
    },
  });
  const detail = useQuery({
    queryKey: ["novel-detail", novelId],
    queryFn: () => api.getNovelDetail({ novel_id: novelId }),
    refetchInterval: (q) => {
      const d = q.state.data;
      if (!d) return 15000;
      if (d.work) return 5000;
      return d.novel.status === "done" ? false : 15000;
    },
  });
  const head = header.data?.novel;
  const data = detail.data;
  const novel = data?.novel;
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["novel-header", novelId] });
    queryClient.invalidateQueries({ queryKey: ["novel-detail", novelId] });
    // 目次・本文ページ（getNovel）のキャッシュも古くならないようにする。
    queryClient.invalidateQueries({ queryKey: ["novel", novelId] });
    queryClient.invalidateQueries({ queryKey: ["novels"] });
  };
  // 目次ページ・本文ページから作品ページへ戻った時も、章移動の時と
  // 同じく表示位置をページの一番上へ戻す（作品ページを開いた時点で
  // 先頭へ戻すことで、どの経路で戻っても先頭から表示される）。
  useEffect(() => {
    scrollToPageTop();
  }, [novelId]);
  const [actionError, setActionError] = useState("");
  const mutationOpts = {
    onSuccess: () => {
      setActionError("");
      invalidate();
    },
    onError: (e: unknown) => setActionError(errMsg(e, T.novel.actionFailed)),
  };
  const confirmPlanM = useMutation({ mutationFn: async () => await api.confirmPlan({ novel_id: novelId }), ...mutationOpts });
  const pauseM = useMutation({ mutationFn: async () => await api.pauseNovel({ novel_id: novelId }), ...mutationOpts });
  const resumeM = useMutation({ mutationFn: async () => await api.resumeNovel({ novel_id: novelId }), ...mutationOpts });
  const generateNowM = useMutation({ mutationFn: async () => await api.generateNextSceneNow({ novel_id: novelId }), ...mutationOpts });
  const retryM = useMutation({ mutationFn: async () => await api.retryNovel({ novel_id: novelId }), ...mutationOpts });
  const favoriteM = useMutation({
    mutationFn: async (fav: boolean) => await api.setNovelFavorite({ novel_id: novelId, is_favorite: fav }),
    ...mutationOpts,
  });
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const titleM = useMutation({
    mutationFn: async () => await api.updateNovelTitle({ novel_id: novelId, title: titleDraft }),
    onSuccess: () => {
      setEditingTitle(false);
      mutationOpts.onSuccess();
    },
    onError: mutationOpts.onError,
  });
  const [feedback, setFeedback] = useState("");
  const reviewM = useMutation({
    mutationFn: async () => await api.submitPlanReview({ novel_id: novelId, feedback }),
    onSuccess: () => {
      setFeedback("");
      mutationOpts.onSuccess();
    },
    onError: mutationOpts.onError,
  });
  const [memoText, setMemoText] = useState("");
  const reResearchM = useMutation({
    mutationFn: async () => await api.requestReResearch({ novel_id: novelId, text: memoText }),
    onSuccess: () => {
      setMemoText("");
      mutationOpts.onSuccess();
    },
    onError: mutationOpts.onError,
  });
  const [viewVersion, setViewVersion] = useState<number | null>(null);
  const planQuery = useQuery({
    queryKey: ["novel-plan", novelId, viewVersion],
    queryFn: () => api.getNovelPlan({ novel_id: novelId, version: viewVersion! }),
    enabled: viewVersion != null && data != null && viewVersion !== data.current_plan?.version,
  });
  const [confirmRevert, setConfirmRevert] = useState<number | null>(null);
  const revertM = useMutation({
    mutationFn: async (version: number) => await api.revertPlanVersion({ novel_id: novelId, version }),
    onSuccess: () => {
      setConfirmRevert(null);
      setViewVersion(null);
      mutationOpts.onSuccess();
    },
    onError: mutationOpts.onError,
  });
  const [showMemoEdit, setShowMemoEdit] = useState(false);
  // 作品メモの表示切り替え（2026-12-08、利用者要望）: 確定前メモ（凍結版）が
  // ある作品ではプルダウンで確定後／確定前を選んで片方だけ表示する。
  // 既定は確定後。確定前メモが無い作品ではプルダウン自体を出さない。
  const [memoView, setMemoView] = useState<"after" | "before">("after");
  const [showSettings, setShowSettings] = useState(false);
  const [showGenSettings, setShowGenSettings] = useState(false);
  const [showCover, setShowCover] = useState(false);
  // 表紙の拡大表示（原寸）。表紙がある作品でだけ開く。
  const [showCoverFull, setShowCoverFull] = useState(false);
  const [confirmReturn, setConfirmReturn] = useState(false);
  const returnM = useMutation({
    mutationFn: async () => await api.returnToPlan({ novel_id: novelId }),
    onSuccess: () => {
      setConfirmReturn(false);
      mutationOpts.onSuccess();
    },
    onError: mutationOpts.onError,
  });
  const [confirmDuplicate, setConfirmDuplicate] = useState(false);
  const duplicateM = useMutation({
    mutationFn: async () => await api.duplicateNovelForRewrite({ novel_id: novelId }),
    onSuccess: (res) => {
      setConfirmDuplicate(false);
      queryClient.invalidateQueries({ queryKey: ["novels"] });
      go({ kind: "novel", novelId: res.novel_id });
    },
    onError: mutationOpts.onError,
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const deleteM = useMutation({
    mutationFn: async () => await api.deleteNovel({ novel_id: novelId }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["novels"] });
      back();
    },
    onError: mutationOpts.onError,
  });
  const exportM = useMutation({
    mutationFn: async (format: "txt" | "md") => await api.exportNovel({ novel_id: novelId, format }),
    onSuccess: async (res) => {
      await saveFile(new Blob([res.content], { type: "text/plain;charset=utf-8" }), res.filename);
    },
    onError: mutationOpts.onError,
  });
  const exportJsonM = useMutation({
    // 表紙が設定されている作品では、サーバが返した cover_url から画像を
    // 取得して base64 化し、JSON の cover フィールドへ埋め込んでから
    // 保存する（サーバ側の blobs には読み取りAPIが無いため、キャラ情報
    // 出力と同じく画面側で画像実体を取得する）。表紙の取得に失敗したら
    // 表紙なしで保存せず、エラーとして知らせる。埋め込むかどうかは
    // 「JSONに表紙画像を埋め込む」チェックで選べる。
    mutationFn: async (includeCover: boolean) => {
      const res = await api.exportNovelJson({ novel_id: novelId });
      let content = res.content;
      if (includeCover && res.cover_url) {
        const r = await fetch(res.cover_url);
        if (!r.ok) throw new Error(T.novel.coverExportFailed);
        const mime = (r.headers.get("content-type") ?? "").split(";")[0]?.trim() || "image/jpeg";
        const bytes = new Uint8Array(await r.arrayBuffer());
        if (!bytes.length) throw new Error(T.novel.coverExportFailed);
        const parsed = JSON.parse(content) as Record<string, unknown>;
        parsed.cover = { mime, data_base64: bytesToBase64(bytes) };
        content = JSON.stringify(parsed, null, 2);
      }
      return { filename: res.filename, content };
    },
    onSuccess: async (res) => {
      await saveFile(new Blob([res.content], { type: "application/json" }), res.filename);
    },
    onError: mutationOpts.onError,
  });
  const blurbM = useMutation({ mutationFn: async () => await api.generateBlurb({ novel_id: novelId }), ...mutationOpts });
  const [rePolishText, setRePolishText] = useState("");
  // 再推敲の対象章（0 は作品全体）。章を選ぶとその章だけを推敲する。
  const [rePolishChapter, setRePolishChapter] = useState(0);
  // 再推敲のエラーはページ上部（actionError）ではなく、再推敲フォームの
  // 中に表示する（2026-12-06 修正: 上部だけだと押しても無反応に見えた）。
  const [rePolishError, setRePolishError] = useState("");
  const rePolishM = useMutation({
    mutationFn: async () =>
      await api.requestRePolish({
        novel_id: novelId,
        instruction: rePolishText,
        chapter_no: rePolishChapter > 0 ? rePolishChapter : null,
      }),
    onSuccess: () => {
      setRePolishText("");
      setRePolishChapter(0);
      setRePolishError("");
      mutationOpts.onSuccess();
    },
    onError: (e: unknown) => setRePolishError(errMsg(e, T.novel.actionFailed)),
  });
  const [openPolishBefore, setOpenPolishBefore] = useState<number | null>(null);
  const [openReviewDiff, setOpenReviewDiff] = useState<number | null>(null);
  // JSON出力で表紙画像を埋め込むかどうか。
  const [includeCover, setIncludeCover] = useState(true);

  // 上部が取れなければ作品ページ自体が出せない。残りの取得失敗は、上部を
  // 表示したまま下部にエラーと再読み込みを出す（下の detail.isError）。
  if (header.isError && !head) {
    return (
      <main className="mx-auto w-full max-w-2xl px-4 pb-10">
        <div className="sticky top-0 z-30 -mx-4 flex items-center gap-3 px-4 pt-4 pb-2" style={{ background: "var(--bg)" }}>
          <button type="button" onClick={back} aria-label={T.novel.backToList} className="flex h-10 w-10 items-center justify-center rounded-full text-xl" style={{ background: "var(--surface)", color: "var(--text)" }}>←</button>
        </div>
        <p className="mt-6 text-sm font-bold" style={{ color: "var(--danger)" }}>{T.novel.detailLoadFailed}</p>
        <button
          type="button"
          onClick={() => void header.refetch()}
          className="mt-3 rounded-full px-4 py-2 text-sm font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
        >
          {T.common.reload}
        </button>
      </main>
    );
  }
  if (!head) {
    return <NovelHeaderSkeleton back={back} />;
  }

  const locked = data?.work != null || head.status === "researching" || head.status === "planning";
  const isReviewing = head.status === "reviewing";
  // 情報セクション（構想・作品メモ・執筆用資料・推敲など）の初期開閉:
  // レビュー段階（構想の確認・レビュー中）では最初から開いて表示し、
  // 完成後（done）は閉じた状態から始めてタップで任意に開けるようにする。
  // それ以外の段階は従来通り開いた状態を初期値とする。
  const infoDefaultOpen = head.status !== "done";
  // 作品メモの編集ボタンは確定後も表示する（2026-12-08、メモの確定前／
  // 確定後分離に伴う変更）: 確定後は表示・編集の対象が確定後メモになり、
  // 執筆中のメモの書き換えがそのまま生成に使われる。確定前メモは凍結
  // されて別枠（確定時のメモ）で読み取り専用表示するため、編集しても
  // 凍結側は書き変わらない。2026-12-05 の「執筆開始後は編集ボタンを
  // 表示しない」という扱いは、この分離により不要になった。
  const displayedPlan =
    data && viewVersion != null && viewVersion !== data.current_plan?.version
      ? planQuery.data?.plan
      : data?.current_plan;
  const doneScenes = head.done_scenes;
  // 本文欄に出す「最後に読んだ章」は上部の取得で解決済み（記録が無い・
  // 記録の章がもう無い場合は第1章、章の無い作品は「全体」）。
  const lastReadChapterLabel = head.last_read_chapter
    ? T.novel.chapterDesign(head.last_read_chapter.chapter_no, head.last_read_chapter.title)
    : T.novel.tocWholeTitle;
  // 本文欄の説明文は、長さ区分（完成時は文字数つき）だけにする
  // （2026-12-08 利用者要望の追加分）: シーン数・登場キャラは上の段
  // （状態行・キャラ名行）と重複するため、本文欄には残さない。本文欄に
  // 出すのはこの文字数の記載と「最後に読んだ章」だけ。
  const bodyDesc = tierLabel(head.length_tier, head.status, head.body_chars);

  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-10">
      {/* 戻るボタン＋作品タイトルは固定ヘッダー（2026-12-08、利用者要望）:
          作品ページは長くスクロールするため、戻る操作とタイトルを常に
          表示する。地の色はページ背景（--bg）で、下を通過する内容を隠す。 */}
      <div className="sticky top-0 z-30 -mx-4 flex items-center gap-3 px-4 pt-4 pb-2" style={{ background: "var(--bg)" }}>
        <button type="button" onClick={back} aria-label={T.novel.backToList} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xl" style={{ background: "var(--surface)", color: "var(--text)" }}>
          ←
        </button>
        {editingTitle ? (
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <input
              aria-label={T.novel.titleEditAria}
              {...FIELDS.updateNovelTitle.title}
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              className="min-w-0 flex-1 rounded-full px-3 py-1.5 font-display text-lg font-black"
              style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
            />
            <button type="button" onClick={() => titleM.mutate()} disabled={!titleDraft.trim() || titleM.isPending} className="shrink-0 rounded-full px-3 py-1.5 text-sm font-bold text-white disabled:opacity-50" style={{ background: "var(--accent)" }}>
              {T.novel.titleSave}
            </button>
            <button type="button" onClick={() => setEditingTitle(false)} className="shrink-0 rounded-full px-3 py-1.5 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
              {T.novel.titleCancel}
            </button>
          </span>
        ) : (
          <h2 className="min-w-0 flex-1 truncate font-display text-lg font-black" style={{ color: "var(--text)" }}>
            {head.title || T.novel.untitled}
          </h2>
        )}
        {!editingTitle && (
          <button
            type="button"
            aria-label={T.novel.titleEditAria}
            onClick={() => {
              setTitleDraft(head.title);
              setEditingTitle(true);
            }}
            className="shrink-0 rounded-full px-3 py-1.5 text-sm font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            ✎
          </button>
        )}
        <button
          type="button"
          aria-label={T.novel.favoriteAria(head.title || T.novel.untitled, head.is_favorite)}
          aria-pressed={head.is_favorite}
          onClick={() => favoriteM.mutate(!head.is_favorite)}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xl"
          style={{ background: "var(--surface)", color: head.is_favorite ? "var(--gold)" : "var(--dim)" }}
        >
          ★
        </button>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        {statusBadge(head.status)}
        <span className="text-xs" style={{ color: "var(--dim)" }}>
          {T.novel.metaLine(tierLabel(head.length_tier, head.status, head.body_chars), head.theme || T.novel.themeUnspecifiedShort, head.style_label)}
        </span>
        {head.total_scenes > 0 && (
          <span className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.novel.progress(doneScenes, head.total_scenes)}</span>
        )}
        {head.next_run_at && head.status === "waiting" && (
          <span className="text-xs" style={{ color: "var(--dim)" }}>{T.novel.nextRun(formatNextRun(head.next_run_at))}</span>
        )}
      </div>
      <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
        {(header.data?.main_character_names ?? []).join("、")}
        {head.skip_review ? "／構想レビュー: スキップ" : ""}
      </p>

      {doneScenes > 0 && (
        <Section title={T.novel.bodyHeading}>
          <div className="rounded-3xl px-4 py-4" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
            <p className="text-sm" style={{ color: "var(--dim)" }}>
              {bodyDesc}
            </p>
            <p className="mt-1 text-sm font-bold" style={{ color: "var(--text)" }}>
              {T.novel.lastReadChapter(lastReadChapterLabel)}
            </p>
            <button
              type="button"
              onClick={() => go({ kind: "novel-toc", novelId, from: "novel" })}
              className="mt-3 w-full rounded-full px-6 py-3 font-display text-base font-black text-white"
              style={{ background: "var(--accent)" }}
            >
              {T.novel.readBodyButton}
            </button>
            <button
              type="button"
              onClick={() => setShowGenSettings(true)}
              disabled={!data}
              className="mt-2 w-full rounded-full px-6 py-2.5 text-sm font-bold disabled:opacity-50"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              {T.novel.genSettingsButton}
            </button>
          </div>
        </Section>
      )}

      <Section title={T.novel.coverHeading}>
        {/* 作品ページの表紙は一覧より大きく見せる（2026-12-11 利用者要望）。
            枠は従来 w-24（96×144）の縦幅2倍で、2:3 を保つため幅も2倍の
            w-48（192×288）にする。スマホ幅で横並びにすると説明文の列が
            狭くなりすぎるため、狭い画面では表紙を中央に置いて縦並びにし、
            sm 以上では従来通り横並びにする。一覧グリッドの表紙は変えない。 */}
        <div className="flex flex-col items-center gap-4 rounded-3xl px-4 py-4 sm:flex-row sm:items-start" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
          {head.cover_url ? (
            // 枠は先に確保し、画像は読み込み次第フェードインする。
            // タップで原寸の拡大表示を開く（2026-12-11、利用者要望）。
            <NovelCoverFrame
              key={head.cover_thumb_url ?? head.cover_url}
              novelId={head.id}
              title={head.title || T.novel.untitled}
              coverUrl={head.cover_url}
              thumbUrl={head.cover_thumb_url}
              onExpand={() => setShowCoverFull(true)}
            />
          ) : (
            <PlaceholderCover title={head.title || T.novel.untitled} size="lg" className="w-48 shrink-0" />
          )}
          <div className="w-full min-w-0 text-center sm:w-auto sm:flex-1 sm:text-left">
            <p className="text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
              {header.data?.work_kind === "cover" || data?.work?.kind === "cover" ? T.novel.coverGenerating : T.novel.coverSheetDesc}
            </p>
            <button
              type="button"
              onClick={() => setShowCover(true)}
              disabled={!data}
              className="mt-2 rounded-full px-4 py-2 text-sm font-bold disabled:opacity-50"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              {T.novel.coverSetButton}
            </button>
          </div>
        </div>
      </Section>

      {/* 残り（紹介文・構想・作品メモ・推敲・レビュー・設定）は読み込み
          次第、上部の下へそのまま表示する。読み込み中は見出しと場所を
          確保した骨格を出し、上部の表示がずれないようにする。 */}
      {data && novel ? (
        <>
      {novel.status === "done" && (
        <Section title={T.novel.blurbHeading}>
          <div className="rounded-3xl px-4 py-4" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
            {novel.blurb ? (
              <p className="whitespace-pre-wrap text-sm leading-relaxed" style={{ color: "var(--text)" }}>
                {novel.blurb}
              </p>
            ) : (
              <>
                <p className="text-sm" style={{ color: "var(--dim)" }}>{T.novel.blurbEmpty}</p>
                {!data.work && (
                  <button
                    type="button"
                    onClick={() => blurbM.mutate()}
                    disabled={blurbM.isPending}
                    className="mt-3 rounded-full px-5 py-2.5 text-sm font-bold text-white disabled:opacity-50"
                    style={{ background: "var(--accent)" }}
                  >
                    {T.novel.blurbGenerateButton}
                  </button>
                )}
              </>
            )}
          </div>
        </Section>
      )}

      {data.work && (
        <p className="mt-3 rounded-2xl px-4 py-2.5 text-sm font-bold" style={{ background: "var(--info-soft)", color: "var(--info)" }} role="status">
          {data.work.status === "auth_wait"
            ? T.novel.workAuthWait(novelWorkLabel(data.work))
            : data.work.status === "rate_wait"
              ? T.novel.workRateWait(novelWorkLabel(data.work), data.work.resume_at ? formatNextRun(data.work.resume_at) : "")
              : data.work.status === "processing"
                ? T.novel.workStatus(novelWorkLabel(data.work))
                : T.novel.workPending(novelWorkLabel(data.work))}
        </p>
      )}
      {novel.needs_attention && (
        <div className="mt-3 rounded-2xl px-4 py-3" style={{ background: "var(--danger-soft)" }} role="alert">
          <p className="text-sm font-bold" style={{ color: "var(--danger)" }}>
            {T.novel.needsAttention}: {T.novel.failBanner(novel.fail_target || novel.fail_stage, novel.fail_detail || novel.fail_reason)}
          </p>
          {novel.fail_stage !== "character_deleted" && (
            <button type="button" onClick={() => retryM.mutate()} disabled={retryM.isPending} className="mt-2 rounded-full px-4 py-2 text-sm font-bold text-white disabled:opacity-50" style={{ background: "var(--danger)" }}>
              {T.novel.retryButton}
            </button>
          )}
        </div>
      )}
      {!novel.needs_attention && novel.retry_wait && (
        <p className="mt-3 rounded-2xl px-4 py-2.5 text-sm font-bold" style={{ background: "var(--accent-soft)", color: "var(--accent)" }} role="status">
          {T.novel.retryWait}: {novel.fail_target}
          {novel.next_run_at ? `（${formatNextRun(novel.next_run_at)}）` : ""}
        </p>
      )}
      {data.missing_characters.length > 0 && (
        <div className="mt-3 rounded-2xl px-4 py-3" style={{ background: "var(--danger-soft)" }} role="alert">
          <p className="text-sm font-bold" style={{ color: "var(--danger)" }}>{T.novel.missingCharactersTitle}</p>
          <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--text)" }}>
            {data.missing_characters.map((m) => `${m.name}（${m.kind === "main" ? "メイン" : "AI追加"}）`).join("、")}
          </p>
          <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.missingCharactersBody}</p>
        </div>
      )}
      {actionError && (
        <p className="mt-3 text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{actionError}</p>
      )}

      <div className="mt-4 flex flex-wrap gap-2">
        {isReviewing && (
          <button type="button" onClick={() => confirmPlanM.mutate()} disabled={locked || confirmPlanM.isPending} className="rounded-full px-5 py-2.5 font-bold text-white disabled:opacity-50" style={{ background: "var(--accent)" }}>
            {confirmPlanM.isPending ? T.novel.confirming : T.novel.confirmPlanButton}
          </button>
        )}
        {(novel.status === "waiting" || novel.status === "writing") && (
          <>
            <button type="button" onClick={() => generateNowM.mutate()} disabled={!!data.work || generateNowM.isPending} className="rounded-full px-4 py-2 text-sm font-bold text-white disabled:opacity-50" style={{ background: "var(--accent)" }}>
              {T.novel.generateNowButton}
            </button>
            <button type="button" onClick={() => pauseM.mutate()} disabled={pauseM.isPending} className="rounded-full px-4 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
              {T.novel.pauseButton}
            </button>
          </>
        )}
        {novel.status === "polishing" && (
          <button type="button" onClick={() => pauseM.mutate()} disabled={pauseM.isPending} className="rounded-full px-4 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
            {T.novel.pauseButton}
          </button>
        )}
        {novel.status === "paused" && (
          <button type="button" onClick={() => resumeM.mutate()} disabled={resumeM.isPending} className="rounded-full px-4 py-2 text-sm font-bold text-white" style={{ background: "var(--accent)" }}>
            {T.novel.resumeButton}
          </button>
        )}
      </div>

      <CollapsibleSection title={T.novel.planHeading} defaultOpen={infoDefaultOpen} scrollTopOnOpen>
        {data.plan_versions.length > 1 && (
          <div className="mb-3 flex items-center gap-2">
            <label className="text-sm font-bold" style={{ color: "var(--dim)" }} htmlFor="plan-version-select">{T.novel.planVersionsLabel}</label>
            <select
              id="plan-version-select"
              value={String(viewVersion ?? data.current_plan?.version ?? "")}
              onChange={(e) => setViewVersion(Number(e.target.value))}
              className="rounded-full px-3 py-1.5 text-sm font-bold"
              style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
            >
              {data.plan_versions.map((v) => (
                <option key={v.version} value={String(v.version)}>
                  第{v.version}版{v.version === data.current_plan?.version ? `（${T.novel.currentVersionBadge}）` : ""}
                </option>
              ))}
            </select>
            {displayedPlan && displayedPlan.version !== data.current_plan?.version && isReviewing && !locked && (
              <button type="button" onClick={() => setConfirmRevert(displayedPlan.version)} className="rounded-full px-3 py-1.5 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
                {T.novel.revertButton}
              </button>
            )}
          </div>
        )}
        {displayedPlan ? (
          <div className="rounded-3xl px-4 py-3" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
            <PlanDisplay plan={displayedPlan} subSectionsOpen={isReviewing} />
          </div>
        ) : (
          <p className="text-sm" style={{ color: "var(--dim)" }}>構想はまだありません。</p>
        )}
        {viewVersion != null && viewVersion !== data.current_plan?.version && planQuery.data && (
          <div className="mt-3">
            <h4 className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.novel.diffHeading}</h4>
            <div className="mt-1.5">
              <DiffList diff={planQuery.data.diff_from_previous} />
            </div>
          </div>
        )}
      </CollapsibleSection>

      {(isReviewing || data.reviews.length > 0) && (
        <CollapsibleSection title={T.novel.reviewHeading} defaultOpen={infoDefaultOpen} scrollTopOnOpen>
          {isReviewing && (
            <>
              <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.reviewDesc}</p>
              <textarea
                aria-label={T.novel.reviewHeading}
                {...FIELDS.submitPlanReview.feedback}
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                placeholder={T.novel.reviewPlaceholder}
                rows={3}
                disabled={locked}
                className="mt-2 w-full rounded-3xl px-4 py-3 text-sm leading-relaxed disabled:opacity-50"
                style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
              />
              <button
                type="button"
                onClick={() => reviewM.mutate()}
                disabled={locked || !feedback.trim() || reviewM.isPending}
                className="mt-2 rounded-full px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
                style={{ background: "var(--accent)" }}
              >
                {locked ? T.novel.reviewLocked : T.novel.reviewSubmit}
              </button>
            </>
          )}
          {data.reviews.length > 0 && (
            <>
              <h4 className="mt-4 text-sm font-bold" style={{ color: "var(--text)" }}>{T.novel.reviewHistoryHeading}</h4>
              <ul className="mt-2 flex flex-col gap-2">
                {[...data.reviews].reverse().map((r) => (
                  <li key={r.id} className="rounded-3xl px-4 py-3" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
                    <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>
                      {r.kind === "revert" ? T.novel.reviewKindRevert : T.novel.reviewKindReview}／第{r.from_version}版
                      {r.to_version != null ? ` → ${T.novel.reviewToVersion(r.to_version)}` : r.kind === "review" ? `（${T.novel.reviewFailed}）` : ""}
                      ／{formatDateTime(r.created_at)}
                    </p>
                    {r.feedback && <p className="mt-1 text-sm whitespace-pre-wrap" style={{ color: "var(--text)" }}>{r.feedback}</p>}
                    {r.intent && (
                      <p className="mt-1 text-xs leading-relaxed whitespace-pre-wrap" style={{ color: "var(--dim)" }}>
                        {T.novel.reviewIntent}: {r.intent}
                      </p>
                    )}
                    {r.diff.length > 0 && (
                      <>
                        <button
                          type="button"
                          onClick={() => setOpenReviewDiff(openReviewDiff === r.id ? null : r.id)}
                          aria-expanded={openReviewDiff === r.id}
                          className="mt-1.5 rounded-full px-3 py-1 text-xs font-bold"
                          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                        >
                          {T.novel.diffHeading}
                        </button>
                        {openReviewDiff === r.id && (
                          <div className="mt-2">
                            <DiffList diff={r.diff} />
                          </div>
                        )}
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </CollapsibleSection>
      )}

      <CollapsibleSection title={T.novel.memoHeading} defaultOpen={infoDefaultOpen}>
        {data.frozen_memo && (
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <label className="text-sm font-bold" style={{ color: "var(--dim)" }} htmlFor="novel-memo-view">{T.novel.memoViewLabel}</label>
            <select
              id="novel-memo-view"
              value={memoView}
              onChange={(e) => setMemoView(e.target.value as "after" | "before")}
              className="rounded-full px-3 py-1.5 text-sm font-bold"
              style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
            >
              <option value="after">{T.novel.memoViewAfter}</option>
              <option value="before">{T.novel.memoViewBefore}</option>
            </select>
          </div>
        )}
        {(!data.frozen_memo || memoView === "after") ? (
        <>
        <p className="text-xs" style={{ color: "var(--dim)" }}>
          {data.memo.version > 0 ? `${T.novel.memoVersion(data.memo.version)}／` : ""}
          {T.novel.memoTotalChars(data.memo.total_chars)}
        </p>
        {data.memo.items.length ? (
          <ul className="mt-2 flex flex-col gap-2">
            {data.memo.items.map((i) => (
              <li key={i.id} className="rounded-3xl px-4 py-3" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
                <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
                  {i.heading}
                  <span className="ml-2 rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface-alt)", color: "var(--dim)" }}>
                    {T.novel.memoOriginLabels[i.origin] ?? i.origin}
                  </span>
                </p>
                <p className="mt-1 text-sm leading-relaxed whitespace-pre-wrap" style={{ color: "var(--text)" }}>{i.body}</p>
                {i.source ? (
                  <div className="mt-2 rounded-2xl px-3 py-2" style={{ background: "var(--surface-alt)" }}>
                    <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.novel.memoSourceLabel}</p>
                    {/^https?:\/\/\S+$/.test(i.source.trim()) ? (
                      /* 出典がURL単体の時は、枠幅で「…」省略し、タップで開けるリンクにする。
                         長いURLをそのまま出すと枠からはみ出して画面全体が横に広がるため。 */
                      <a
                        href={i.source.trim()}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-0.5 block truncate text-xs leading-relaxed underline"
                        style={{ color: "var(--dim)" }}
                      >
                        {i.source.trim()}
                      </a>
                    ) : (
                      <p className="mt-0.5 text-xs leading-relaxed whitespace-pre-wrap" style={{ color: "var(--dim)" }}>{i.source}</p>
                    )}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.novel.memoEmpty}</p>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" onClick={() => setShowMemoEdit(true)} className="rounded-full px-4 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
            {T.novel.memoEditButton}
          </button>
        </div>
        {novel.status !== "done" && (
          <div className="mt-4 rounded-3xl px-4 py-3" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
            <h4 className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.novel.memoReviewHeading}</h4>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.memoReviewDesc}</p>
            <textarea
              aria-label={T.novel.memoReviewHeading}
              {...FIELDS.requestReResearch.text}
              value={memoText}
              onChange={(e) => setMemoText(e.target.value)}
              placeholder={T.novel.memoReviewPlaceholder}
              rows={2}
              disabled={novel.status === "paused"}
              className="mt-2 w-full rounded-3xl px-4 py-3 text-sm leading-relaxed disabled:opacity-50"
              style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
            />
            <button
              type="button"
              onClick={() => reResearchM.mutate()}
              disabled={!memoText.trim() || reResearchM.isPending || novel.status === "paused"}
              className="mt-2 rounded-full px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
              style={{ background: "var(--accent)" }}
            >
              {T.novel.memoReviewSubmit}
            </button>
          </div>
        )}
        {data.memo_history.length > 0 && (
          <>
            <h4 className="mt-4 text-sm font-bold" style={{ color: "var(--text)" }}>{T.novel.memoHistoryHeading}</h4>
            <ul className="mt-1.5 flex flex-col gap-1">
              {[...data.memo_history].reverse().map((m) => (
                <li key={m.version} className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
                  {T.novel.memoVersion(m.version)}（{T.novel.memoChangeKinds[m.change_kind] ?? m.change_kind}）{m.intent}
                  {m.diff_summary ? `／${m.diff_summary}` : ""}／{formatDateTime(m.created_at)}
                </li>
              ))}
            </ul>
          </>
        )}
        </>
        ) : (
          <>
            {/* 確定前メモ（確定時の凍結版）: プルダウンで「確定前」を選んだ
                時だけ表示する。読み取り専用で、生成にも使われない。 */}
            <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.frozenMemoDesc}</p>
            <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
              {data.frozen_memo.version > 0 ? `${T.novel.memoVersion(data.frozen_memo.version)}／` : ""}
              {T.novel.memoTotalChars(data.frozen_memo.total_chars)}
            </p>
            {data.frozen_memo.items.length ? (
              <ul className="mt-2 flex flex-col gap-2">
                {data.frozen_memo.items.map((i) => (
                  <li key={i.id} className="rounded-3xl px-4 py-3" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
                    <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
                      {i.heading}
                      <span className="ml-2 rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface-alt)", color: "var(--dim)" }}>
                        {T.novel.memoOriginLabels[i.origin] ?? i.origin}
                      </span>
                    </p>
                    <p className="mt-1 text-sm leading-relaxed whitespace-pre-wrap" style={{ color: "var(--text)" }}>{i.body}</p>
                    {i.source ? (
                      <div className="mt-2 rounded-2xl px-3 py-2" style={{ background: "var(--surface-alt)" }}>
                        <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.novel.memoSourceLabel}</p>
                        {/^https?:\/\/\S+$/.test(i.source.trim()) ? (
                          <a
                            href={i.source.trim()}
                            target="_blank"
                            rel="noreferrer"
                            className="mt-0.5 block truncate text-xs leading-relaxed underline"
                            style={{ color: "var(--dim)" }}
                          >
                            {i.source.trim()}
                          </a>
                        ) : (
                          <p className="mt-0.5 text-xs leading-relaxed whitespace-pre-wrap" style={{ color: "var(--dim)" }}>{i.source}</p>
                        )}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.novel.frozenMemoEmpty}</p>
            )}
          </>
        )}
      </CollapsibleSection>

      {novel.material_text && (
        <CollapsibleSection title={T.novel.materialHeading} defaultOpen={infoDefaultOpen}>
          <p className="rounded-3xl px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
            {novel.material_text}
          </p>
        </CollapsibleSection>
      )}

      {/* 文体見本は未設定でも常時表示する（2026-12-08、利用者要望）。
          見本で何を参考にして本文がどう変化するかと、目安の文字数を
          説明として併記する。編集は「作品の設定」から行い、完成後は
          変更できない。 */}
      <CollapsibleSection title={T.novel.styleSampleHeading} defaultOpen={infoDefaultOpen}>
        <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.styleSampleDesc}</p>
        {novel.style_sample ? (
          <p className="mt-2 rounded-3xl px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
            {novel.style_sample}
          </p>
        ) : (
          <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.novel.styleSampleEmpty}</p>
        )}
      </CollapsibleSection>

      <CollapsibleSection title={T.novel.polishHeading} defaultOpen={infoDefaultOpen} scrollTopOnOpen>
        {novel.polish_stage && novel.status !== "done" && (
          <p className="text-sm font-bold" style={{ color: "var(--dim)" }}>
            {T.novel.polishStageNow(T.novel.polishStageLabels[novel.polish_stage] ?? novel.polish_stage)}
          </p>
        )}
        {data.polish_records.length === 0 ? (
          <p className="text-sm" style={{ color: "var(--dim)" }}>{T.novel.polishEmpty}</p>
        ) : (
          <ul className="mt-1 flex flex-col gap-2">
            {data.polish_records.map((r) => (
              <li key={r.id} className="rounded-3xl px-4 py-3" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
                <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>
                  {T.novel.polishStageLabels[r.stage] ?? r.stage}
                  {r.scene_no != null ? `／${T.novel.polishScene(r.scene_no)}` : ""}
                  {r.chapter_no != null ? `／${T.novel.polishChapter(r.chapter_no)}` : ""}／{formatDateTime(r.created_at)}
                </p>
                {r.intent && (
                  <p className="mt-1 text-sm whitespace-pre-wrap" style={{ color: "var(--text)" }}>
                    {T.novel.polishIntent}: {r.intent}
                  </p>
                )}
                {r.detail && (
                  <p className="mt-0.5 text-xs leading-relaxed whitespace-pre-wrap" style={{ color: "var(--dim)" }}>
                    {T.novel.polishDetail}: {r.detail}
                  </p>
                )}
                {r.has_before_body && (
                  <>
                    <button
                      type="button"
                      onClick={() => setOpenPolishBefore(openPolishBefore === r.id ? null : r.id)}
                      aria-expanded={openPolishBefore === r.id}
                      className="mt-1.5 rounded-full px-3 py-1 text-xs font-bold"
                      style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                    >
                      {T.novel.polishBeforeBody}
                    </button>
                    {openPolishBefore === r.id && <PolishBeforeBody novelId={novelId} recordId={r.id} />}
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
        {novel.status === "done" && (
          <div className="mt-3 rounded-3xl px-4 py-3" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
            <h4 className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.novel.rePolishHeading}</h4>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.rePolishDesc}</p>
            {data.chapters.length >= 2 && (
              <div className="mt-2 flex items-center gap-2">
                <label className="shrink-0 text-sm font-bold" style={{ color: "var(--dim)" }} htmlFor="repolish-chapter-select">
                  {T.novel.rePolishChapterLabel}
                </label>
                <select
                  id="repolish-chapter-select"
                  value={String(rePolishChapter)}
                  onChange={(e) => {
                    setRePolishChapter(Number(e.target.value));
                    setRePolishError("");
                  }}
                  className="min-w-0 flex-1 rounded-full px-3 py-1.5 text-sm font-bold"
                  style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                >
                  <option value="0">{T.novel.rePolishChapterAll}</option>
                  {data.chapters.map((c) => (
                    <option key={c.id} value={String(c.chapter_no)}>
                      {T.novel.rePolishChapterOption(c.chapter_no, c.title)}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <textarea
              aria-label={T.novel.rePolishHeading}
              {...FIELDS.requestRePolish.instruction}
              value={rePolishText}
              onChange={(e) => {
                setRePolishText(e.target.value);
                setRePolishError("");
              }}
              placeholder={T.novel.rePolishPlaceholder}
              rows={3}
              className="mt-2 w-full rounded-3xl px-4 py-3 text-sm leading-relaxed"
              style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
            />
            {data.work && (
              <p className="mt-2 text-xs leading-relaxed font-bold" role="status" style={{ color: "var(--info)" }}>
                {data.work.status === "auth_wait"
                  ? T.novel.rePolishBlockedAuthWait(novelWorkLabel(data.work))
                  : data.work.status === "rate_wait"
                    ? T.novel.rePolishBlockedRateWait(novelWorkLabel(data.work), data.work.resume_at ? formatNextRun(data.work.resume_at) : "")
                    : T.novel.rePolishBlocked(novelWorkLabel(data.work))}
              </p>
            )}
            <button
              type="button"
              onClick={() => {
                setRePolishError("");
                rePolishM.mutate();
              }}
              disabled={(!rePolishText.trim() && rePolishChapter === 0) || rePolishM.isPending || data.work != null}
              className="mt-2 rounded-full px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
              style={{ background: "var(--accent)" }}
            >
              {rePolishChapter > 0 && !rePolishText.trim() ? T.novel.rePolishSubmitChapterOnly : T.novel.rePolishSubmit}
            </button>
            {rePolishError && (
              <p className="mt-2 text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{rePolishError}</p>
            )}
          </div>
        )}
      </CollapsibleSection>

      {novel.status === "done" && (
        <NovelWorkReviewSection
          novelId={novelId}
          reviews={data.work_reviews}
          characters={data.reviewable_characters}
          scenes={data.scenes}
          onChanged={invalidate}
        />
      )}

      <Section title={T.novel.settingsHeading}>
        <div className="flex flex-col gap-2">
          <button type="button" onClick={() => setShowSettings(true)} className="self-start rounded-full px-4 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
            {T.novel.settingsEditButton}
          </button>
          {data.snapshot && (
            <p className="text-xs" style={{ color: "var(--dim)" }}>
              {T.novel.snapshotLabel(data.snapshot.engine_label, data.snapshot.character_names.join("、"))}
            </p>
          )}
          {doneScenes > 0 && (
            <div>
              <h4 className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.novel.exportHeading}</h4>
              <div className="mt-1.5 flex flex-wrap gap-2">
                <button type="button" onClick={() => exportM.mutate("txt")} disabled={exportM.isPending} className="rounded-full px-4 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
                  {T.novel.exportTxt}
                </button>
                <button type="button" onClick={() => exportM.mutate("md")} disabled={exportM.isPending} className="rounded-full px-4 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
                  {T.novel.exportMd}
                </button>
                {novel.status === "done" && (
                  <button type="button" onClick={() => exportJsonM.mutate(includeCover)} disabled={exportJsonM.isPending} className="rounded-full px-4 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
                    {T.novel.exportJson}
                  </button>
                )}
              </div>
              {novel.status === "done" && (
                <>
                  <label className="mt-2 flex cursor-pointer items-center gap-2 text-sm font-bold" style={{ color: "var(--text)" }}>
                    <input
                      type="checkbox"
                      checked={includeCover}
                      onChange={(e) => setIncludeCover(e.target.checked)}
                      className="h-5 w-5 shrink-0"
                      style={{ accentColor: "var(--accent)" }}
                    />
                    {T.novel.exportJsonIncludeCover}
                  </label>
                  <p className="mt-1.5 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.exportJsonDesc}</p>
                </>
              )}
            </div>
          )}
          {novel.ever_confirmed && novel.status !== "done" && (
            <button type="button" onClick={() => setConfirmReturn(true)} className="self-start rounded-full px-4 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--accent)" }}>
              {T.novel.returnToPlanButton}
            </button>
          )}
          {novel.status === "done" && (
            <button type="button" onClick={() => setConfirmDuplicate(true)} className="self-start rounded-full px-4 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--accent)" }}>
              {T.novel.duplicateForRewriteButton}
            </button>
          )}
          <button type="button" onClick={() => setConfirmDelete(true)} className="self-start rounded-full px-4 py-2 text-sm font-bold" style={{ background: "var(--danger-soft)", color: "var(--danger)" }}>
            {T.novel.deleteButton}
          </button>
        </div>
      </Section>

        </>
      ) : detail.isError ? (
        <div className="mt-6">
          <p className="text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>
            {T.novel.detailSectionsLoadFailed}
          </p>
          <button
            type="button"
            onClick={() => void detail.refetch()}
            className="mt-3 rounded-full px-4 py-2 text-sm font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {T.common.reload}
          </button>
        </div>
      ) : (
        <NovelDetailSkeleton status={head.status} />
      )}

      {confirmRevert != null && (
        <ConfirmSheet
          title={T.novel.revertConfirmTitle}
          body={T.novel.revertConfirmBody}
          confirmLabel={T.novel.revertButton}
          busy={revertM.isPending}
          onCancel={() => setConfirmRevert(null)}
          onConfirm={() => revertM.mutate(confirmRevert)}
        />
      )}
      {confirmReturn && (
        <ConfirmSheet
          title={T.novel.returnToPlanTitle}
          body={T.novel.returnToPlanBody}
          confirmLabel={T.novel.returnToPlanButton}
          busy={returnM.isPending}
          onCancel={() => setConfirmReturn(false)}
          onConfirm={() => returnM.mutate()}
        />
      )}
      {confirmDuplicate && (
        <ConfirmSheet
          title={T.novel.duplicateForRewriteTitle}
          body={T.novel.duplicateForRewriteBody}
          confirmLabel={T.novel.duplicateForRewriteButton}
          busy={duplicateM.isPending}
          onCancel={() => setConfirmDuplicate(false)}
          onConfirm={() => duplicateM.mutate()}
        />
      )}
      {confirmDelete && (
        <ConfirmSheet
          title={T.novel.deleteTitle}
          body={T.novel.deleteBody}
          confirmLabel={T.common.deleteConfirm}
          busy={deleteM.isPending}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => deleteM.mutate()}
        />
      )}
      {data && showMemoEdit && (
        <MemoEditSheet
          novelId={novelId}
          items={data.memo.items}
          onClose={() => setShowMemoEdit(false)}
          onSaved={() => {
            setShowMemoEdit(false);
            invalidate();
          }}
        />
      )}
      {data && showSettings && (
        <NovelSettingsSheet
          data={data}
          onClose={() => setShowSettings(false)}
          onSaved={() => {
            setShowSettings(false);
            invalidate();
          }}
        />
      )}
      {data && showGenSettings && (
        <NovelGenSettingsSheet
          data={data}
          onClose={() => setShowGenSettings(false)}
          onSaved={() => {
            setShowGenSettings(false);
            invalidate();
          }}
        />
      )}
      {data && showCover && (
        <NovelCoverSheet
          data={data}
          onClose={() => setShowCover(false)}
          onSaved={() => {
            setShowCover(false);
            invalidate();
          }}
        />
      )}
      {showCoverFull && head.cover_url && (
        <CoverLightbox
          src={head.cover_url}
          thumbSrc={head.cover_thumb_url}
          alt={T.novel.coverAlt(head.title || T.novel.untitled)}
          onClose={() => setShowCoverFull(false)}
        />
      )}
    </main>
  );
}

// ------------------------------------------------------------------ 目次ページ・本文ページ
//
// 本文を読む導線は目次ページと本文ページに分かれる。
// 目次ページ: 第何章から読むか選ぶページ。各章の項目には章の要約を出す
//   （章の要約がまだ無い章は、生成済みシーンの要約で代用する）。要約は
//   初期状態では1行だけ表示し、要約行の一番右にある「…」を押した時だけ
//   全文に開く。要約の他の部分をタップすると章の本文ページへ進む。
//   章が無い作品（シーン級など）は全体を1つのまとまりとして扱う。
// 本文ページ: 選んだ1章分の生成済み本文だけを読むページ。要約・他の章の
//   情報は出さず、シーン本文を繋げて表示する。固定ヘッダー右上の設定
//   ボタンから開く設定ダイアログの「表示オプション」で表示方法を選べる
//   （2026-12-11 利用者要望）: 通常（従来通り）／詳細（シーンの区切り目に
//   「シーンN」の見出しを表示）／JSON（表示中の章の元データをJSON形式の
//   まま表示）。選択はサーバ側（meta）に保存され、次に本文ページを開いた
//   時も同じ表示になる。
//   本文の上部と下部の両方で「前の章に戻る」「次の章に進む」を選べ、
//   「作品ページに移動」は下部だけに出す（2026-12-08）。開いた章は
//   「最後に読んだ章」としてサーバへ記録する。
// 固定ヘッダー（2026-12-08、利用者要望）: 3ページとも、戻るボタン＋
//   タイトル（本文ページは章タイトル、目次・作品ページは作品タイトル）の
//   行を sticky にして、スクロールしても常時表示する。
//   次の章（または次のシーン）がまだ出来ていない時は「次の章に進む」の
//   代わりに「次のシーンを生成する」ボタンを出し、押すと生成間隔の
//   設定に関わらずその場で次を生成する（手動生成）。

type ReadUnit = {
  chapterNo: number | null;
  title: string;
  summary: string;
  scenes: NovelDetail["scenes"];
};

/** 本文ページの表示オプション（通常／詳細／JSON）。 */
type ReaderDisplayMode = NovelDetail["reader_display_mode"];

/** 読む単位（章の並び）を作る。章が無い作品は全体で1単位にする。 */
function buildReadUnits(data: NovelDetail): ReadUnit[] {
  if (data.chapters.length === 0) {
    const summary = data.scenes
      .filter((s) => s.status === "done" && s.summary)
      .map((s) => s.summary)
      .join(" ");
    return [{ chapterNo: null, title: T.novel.tocWholeTitle, summary, scenes: data.scenes }];
  }
  return data.chapters.map((ch) => {
    const scenes = data.scenes.filter((s) => s.chapter_id === ch.id);
    const fallbackSummary = scenes
      .filter((s) => s.status === "done" && s.summary)
      .map((s) => s.summary)
      .join(" ");
    return {
      chapterNo: ch.chapter_no,
      title: T.novel.chapterDesign(ch.chapter_no, ch.title),
      summary: ch.summary || fallbackSummary,
      scenes,
    };
  });
}

function unitDoneCount(u: ReadUnit): number {
  return u.scenes.filter((s) => s.status === "done").length;
}

export function NovelTocView({
  novelId,
  from,
  back,
  backLabel,
  go,
}: {
  novelId: number;
  from: "list" | "novel";
  back: () => void;
  backLabel: string;
  go: (v: View) => void;
}) {
  const detail = useQuery({
    queryKey: ["novel", novelId],
    queryFn: () => api.getNovel({ novel_id: novelId }),
    refetchInterval: (q) => (q.state.data?.work ? 5000 : 15000),
  });
  const data = detail.data;
  const novel = data?.novel;
  // 目次を開いた時は、前の画面のスクロール位置を引き継がず先頭から表示する
  // （作品ページ・本文ページと同じ扱い）。
  useEffect(() => {
    scrollToPageTop();
  }, [novelId]);
  // 目次の要約は初期状態では1行だけ表示し、「…」ボタンで全文に開く。
  // 開いている章のキー（章番号、章が無い作品は "whole"）の集合で持つ。
  const [expandedSummaries, setExpandedSummaries] = useState<ReadonlySet<string>>(new Set());
  const toggleSummary = (key: string) =>
    setExpandedSummaries((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  if (detail.isError) {
    return (
      <main className="mx-auto w-full max-w-2xl px-4 pb-10">
        <div className="sticky top-0 z-30 -mx-4 flex items-center gap-3 px-4 pt-4 pb-2" style={{ background: "var(--bg)" }}>
          <button type="button" onClick={back} aria-label={backLabel} className="flex h-10 w-10 items-center justify-center rounded-full text-xl" style={{ background: "var(--surface)", color: "var(--text)" }}>←</button>
          <h2 className="font-display text-lg font-black" style={{ color: "var(--text)" }}>{T.novel.tocHeading}</h2>
        </div>
        <p className="mt-6 text-sm font-bold" style={{ color: "var(--danger)" }}>{T.novel.detailLoadFailed}</p>
      </main>
    );
  }
  if (!data || !novel) {
    return (
      <main className="mx-auto w-full max-w-2xl px-4 pb-10">
        <p className="mt-10 text-center text-sm" style={{ color: "var(--dim)" }}>読み込み中…</p>
      </main>
    );
  }

  const units = buildReadUnits(data);
  const doneTotal = data.scenes.filter((s) => s.status === "done").length;

  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-10">
      {/* 戻るボタン＋作品タイトルは固定ヘッダー（2026-12-08、利用者要望）。 */}
      <div className="sticky top-0 z-30 -mx-4 flex items-center gap-3 px-4 pt-4 pb-2" style={{ background: "var(--bg)" }}>
        <button type="button" onClick={back} aria-label={backLabel} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xl" style={{ background: "var(--surface)", color: "var(--text)" }}>
          ←
        </button>
        <h2 className="min-w-0 flex-1 truncate font-display text-lg font-black" style={{ color: "var(--text)" }}>
          {novel.title || T.novel.untitled}
        </h2>
        {statusBadge(novel.status)}
      </div>
      <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
        {T.novel.tocHeading}／{T.novel.progress(doneTotal, data.scenes.length)}
      </p>

      {data.work && (
        <p className="mt-3 rounded-2xl px-4 py-2.5 text-sm font-bold" style={{ background: "var(--info-soft)", color: "var(--info)" }} role="status">
          {data.work.status === "auth_wait"
            ? T.novel.workAuthWait(novelWorkLabel(data.work))
            : data.work.status === "rate_wait"
              ? T.novel.workRateWait(novelWorkLabel(data.work), data.work.resume_at ? formatNextRun(data.work.resume_at) : "")
              : data.work.status === "processing"
                ? T.novel.workStatus(novelWorkLabel(data.work))
                : T.novel.workPending(novelWorkLabel(data.work))}
        </p>
      )}

      <div className="mt-4 flex flex-col gap-2">
        {units.map((u) => {
          const done = unitDoneCount(u);
          const readable = done > 0;
          const key = String(u.chapterNo ?? "whole");
          const titleLabel = u.chapterNo != null ? u.title : T.novel.tocWholeTitle;
          const expanded = expandedSummaries.has(key);
          // 要約の開閉は行の一番右にある「…」ボタンだけが担う。要約の
          // テキスト部分は章を開く導線の一部で、タップすると本文ページへ
          // 進む（未生成の章ではテキストはただの表示）。
          const summaryText = (
            <>
              {/* block と line-clamp-1 を同じ要素に付けると display が
                  競合して折りたたみが効かないため、開閉で付け替える。 */}
              <span
                className={`text-xs leading-relaxed ${expanded ? "block" : "line-clamp-1"}`}
                style={{ color: "var(--dim)" }}
              >
                {u.summary}
              </span>
            </>
          );
          const summaryToggle = u.summary ? (
            <button
              type="button"
              aria-expanded={expanded}
              aria-label={T.novel.tocSummaryToggleAria(expanded)}
              onClick={() => toggleSummary(key)}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-base font-black leading-none"
              style={{ color: "var(--dim)" }}
            >
              …
            </button>
          ) : null;
          const summaryRow = u.summary ? (
            <span className="mt-1 flex items-start gap-1">
              {readable ? (
                <button
                  type="button"
                  aria-label={T.novel.tocOpenChapterAria(titleLabel)}
                  onClick={() => go({ kind: "novel-read", novelId, chapterNo: u.chapterNo, from })}
                  className="block min-w-0 flex-1 text-left"
                >
                  {summaryText}
                </button>
              ) : (
                <span className="block min-w-0 flex-1">{summaryText}</span>
              )}
              {summaryToggle}
            </span>
          ) : null;
          const titleRow = (
            <span className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-display text-base font-black" style={{ color: "var(--text)" }}>
                {titleLabel}
              </span>
              {!readable && (
                <span className="shrink-0 rounded-full px-2.5 py-0.5 text-xs font-bold" style={{ background: "var(--surface-alt)", color: "var(--dim)" }}>
                  {T.novel.tocNotGenerated}
                </span>
              )}
            </span>
          );
          const progressRow = (
            <span className="mt-1 block text-xs" style={{ color: "var(--dim)" }}>
              {T.novel.tocChapterProgress(done, u.scenes.length)}
            </span>
          );
          const cls = "w-full rounded-3xl px-4 py-3 text-left";
          const style = { background: "var(--surface)", border: "1px solid var(--border)", opacity: readable ? 1 : 0.65 } as const;
          return readable ? (
            <div key={key} className={cls} style={style}>
              <button
                type="button"
                aria-label={T.novel.tocOpenChapterAria(titleLabel)}
                onClick={() => go({ kind: "novel-read", novelId, chapterNo: u.chapterNo, from })}
                className="block w-full text-left"
              >
                {titleRow}
              </button>
              {summaryRow}
              {progressRow}
            </div>
          ) : (
            <div key={key} className={cls} style={style} aria-disabled="true">
              {titleRow}
              {summaryRow}
              {progressRow}
            </div>
          );
        })}
      </div>

      {/* 「作品ページに移動」ボタンは置かない（2026-12-08 利用者要望）:
          一覧からは必ず作品ページを開くようになったため、目次へは作品
          ページからだけ入り、戻るボタンで作品ページへ戻れる。 */}
    </main>
  );
}

export function NovelReaderView({
  novelId,
  chapterNo,
  from,
  back,
  go,
}: {
  novelId: number;
  chapterNo: number | null;
  from: "list" | "novel";
  back: () => void;
  go: (v: View) => void;
}) {
  const queryClient = useQueryClient();
  const detail = useQuery({
    queryKey: ["novel", novelId],
    queryFn: () => api.getNovel({ novel_id: novelId }),
    refetchInterval: (q) => (q.state.data?.work ? 5000 : 15000),
  });
  const data = detail.data;
  const novel = data?.novel;
  const [actionError, setActionError] = useState("");
  const generateM = useMutation({
    mutationFn: async () => await api.generateNextSceneNow({ novel_id: novelId }),
    onSuccess: () => {
      setActionError("");
      queryClient.invalidateQueries({ queryKey: ["novel", novelId] });
    },
    onError: (e) => setActionError(errMsg(e, T.novel.actionFailed)),
  });
  // 設定ダイアログ（表示オプション）。選択の正はサーバ保存値
  // （data.reader_display_mode）で、変更した直後だけ手元の上書きで即座に
  // 反映する。保存に失敗したら上書きを外して保存済みの表示へ戻す。
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [displayOverride, setDisplayOverride] = useState<ReaderDisplayMode | null>(null);
  const [displayError, setDisplayError] = useState("");
  const setDisplayM = useMutation({
    mutationFn: async (mode: ReaderDisplayMode) => await api.setNovelReaderDisplayMode({ mode }),
    onSuccess: (_res, mode) => {
      setDisplayError("");
      // キャッシュ側の保存済み選択も合わせておく（目次へ戻って開き直した
      // 時に、再取得が終わるまで古い表示にならないように）。
      queryClient.setQueryData<NovelDetail>(["novel", novelId], (prev) =>
        prev ? { ...prev, reader_display_mode: mode } : prev,
      );
    },
    onError: () => {
      setDisplayOverride(null);
      setDisplayError(T.novel.readerDisplaySaveFailed);
    },
  });
  const changeDisplayMode = (mode: ReaderDisplayMode) => {
    setDisplayOverride(mode);
    setDisplayError("");
    setDisplayM.mutate(mode);
  };

  // 章を移動したら先頭から読む（目次から開いた直後も含む）。
  useEffect(() => {
    scrollToPageTop();
  }, [novelId, chapterNo]);

  // 開いた章を「最後に読んだ章」として記録する（作品ページの本文欄に
  // 表示するため）。同じ作品・同じ章では再送しない。記録に失敗したら
  // 印を戻し、次の再取得のタイミングで送り直す。
  // 記録できたら詳細クエリを無効化して取り直す（2026-12-08 修正）:
  // 以前は記録してもキャッシュが古いまま残り、目次から章を選んで
  // すぐ作品ページへ戻ると、定期再取得（15秒）が効くまで作品ページの
  // 「最後に読んだ章」が前の章のままだった（前後の章移動では本文
  // ページに長く留まるため再取得が間に合い、問題が見えなかった）。
  const recordedChapterRef = useRef("");
  useEffect(() => {
    if (!data) return;
    const key = `${novelId}:${chapterNo ?? "whole"}`;
    if (recordedChapterRef.current === key) return;
    recordedChapterRef.current = key;
    api
      .markNovelChapterRead({ novel_id: novelId, chapter_no: chapterNo })
      .then(() => {
        queryClient.invalidateQueries({ queryKey: ["novel", novelId] });
        // 作品ページ上部の「最後に読んだ章」も取り直す。
        queryClient.invalidateQueries({ queryKey: ["novel-header", novelId] });
      })
      .catch(() => {
        recordedChapterRef.current = "";
      });
  }, [data, novelId, chapterNo, queryClient]);

  if (detail.isError) {
    return (
      <main className="mx-auto w-full max-w-2xl px-4 pb-10">
        <div className="sticky top-0 z-30 -mx-4 flex items-center gap-3 px-4 pt-4 pb-2" style={{ background: "var(--bg)" }}>
          <button type="button" onClick={back} aria-label={T.novel.tocBackToToc} className="flex h-10 w-10 items-center justify-center rounded-full text-xl" style={{ background: "var(--surface)", color: "var(--text)" }}>←</button>
          <h2 className="font-display text-lg font-black" style={{ color: "var(--text)" }}>{T.novel.bodyHeading}</h2>
        </div>
        <p className="mt-6 text-sm font-bold" style={{ color: "var(--danger)" }}>{T.novel.detailLoadFailed}</p>
      </main>
    );
  }
  if (!data || !novel) {
    return (
      <main className="mx-auto w-full max-w-2xl px-4 pb-10">
        <p className="mt-10 text-center text-sm" style={{ color: "var(--dim)" }}>読み込み中…</p>
      </main>
    );
  }

  const units = buildReadUnits(data);
  const foundIdx = units.findIndex((u) => u.chapterNo === chapterNo);
  const idx = foundIdx >= 0 ? foundIdx : 0;
  const unit = units[idx]!;
  const doneScenes = unit.scenes.filter((s) => s.status === "done");
  const body = doneScenes.map((s) => s.body).join("\n\n");
  const prev = idx > 0 ? units[idx - 1] : undefined;
  const next = idx < units.length - 1 ? units[idx + 1] : undefined;
  const nextReadable = next != null && unitDoneCount(next) > 0;
  const hasPendingScenes = data.scenes.some((s) => s.status !== "done");
  // 次の章／シーンがまだ出来ていない時だけ生成ボタンを出す。一時停止中・
  // 要対応・推敲中・完成時は出さない（生成は作品ページ側の操作に任せる）。
  const showGenerate =
    !nextReadable &&
    hasPendingScenes &&
    (novel.status === "waiting" || novel.status === "writing") &&
    !novel.needs_attention;
  const heading = unit.chapterNo != null ? unit.title : novel.title || T.novel.untitled;
  const displayMode: ReaderDisplayMode = displayOverride ?? data.reader_display_mode;
  // JSON表示の元データ: 表示中の章（章が無い作品は全体）の章情報と、その
  // 範囲のシーン全件（未生成シーンも含む）を、取得したままの形で出す。
  const rawJson =
    displayMode === "json"
      ? JSON.stringify(
          {
            novel_id: novel.id,
            chapter:
              unit.chapterNo != null
                ? (data.chapters.find((c) => c.chapter_no === unit.chapterNo) ?? null)
                : null,
            scenes: unit.scenes,
          },
          null,
          2,
        )
      : "";

  // 章の移動ボタン一式。本文の上と下の両方に出す。並びと色は上下で
  // 違う: 上の「次の章に進む」は強調せず通常のボタンの色にし、下は
  // 「次の章に進む」をオレンジで強調する。次章が未生成の時は
  // 「次の章に進む」が「次のシーンを生成する」に切り替わる挙動は
  // 上下で同じにする。「作品ページに移動」ボタンは置かない
  // （2026-12-08 利用者要望）: 戻るボタンで目次へ戻り、さらに戻れば
  // 作品ページへ戻れるため。
  const chapterNav = (className: string, position: "top" | "bottom") => {
    return (
      <div className={`${className} flex flex-col gap-2`}>
        {actionError && (
          <p className="text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{actionError}</p>
        )}
        {(prev || nextReadable || showGenerate) && (
          <div className="flex gap-2">
            {prev && (
              <button
                type="button"
                onClick={() => go({ kind: "novel-read", novelId, chapterNo: prev.chapterNo, from })}
                className="flex-1 rounded-full px-4 py-3 text-sm font-bold"
                style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              >
                {T.novel.prevChapterButton}
              </button>
            )}
            {nextReadable && next && (
              <button
                type="button"
                onClick={() => go({ kind: "novel-read", novelId, chapterNo: next.chapterNo, from })}
                className={
                  position === "top"
                    ? "flex-1 rounded-full px-4 py-3 text-sm font-bold"
                    : "flex-1 rounded-full px-4 py-3 text-sm font-bold text-white"
                }
                style={
                  position === "top"
                    ? { background: "var(--surface-alt)", color: "var(--text)" }
                    : { background: "var(--accent)" }
                }
              >
                {T.novel.nextChapterButton}
              </button>
            )}
            {showGenerate && (
              <button
                type="button"
                onClick={() => generateM.mutate()}
                disabled={!!data.work || generateM.isPending}
                className="flex-1 rounded-full px-4 py-3 text-sm font-bold text-white disabled:opacity-50"
                style={{ background: "var(--accent)" }}
              >
                {data.work ? T.novel.generatingScene : T.novel.generateNextSceneButton}
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-10">
      {/* 戻るボタン＋章タイトルは固定ヘッダー（2026-12-08、利用者要望）。
          右上に設定ボタン（2026-12-11、利用者要望）。 */}
      <div className="sticky top-0 z-30 -mx-4 flex items-center gap-3 px-4 pt-4 pb-2" style={{ background: "var(--bg)" }}>
        <button type="button" onClick={back} aria-label={T.novel.tocBackToToc} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xl" style={{ background: "var(--surface)", color: "var(--text)" }}>
          ←
        </button>
        <h2 className="min-w-0 flex-1 truncate font-display text-lg font-black" style={{ color: "var(--text)" }}>
          {heading}
        </h2>
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          aria-label={T.novel.readerSettingsButton}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full"
          style={{ background: "var(--surface)", color: "var(--text)" }}
        >
          <GearIcon />
        </button>
      </div>

      {chapterNav("mt-4", "top")}

      {displayMode === "json" ? (
        <article className="mt-5 rounded-3xl px-4 py-4" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
          <pre className="font-mono text-xs leading-relaxed whitespace-pre-wrap" style={{ color: "var(--text)" }}>{rawJson}</pre>
        </article>
      ) : doneScenes.length === 0 ? (
        <p className="mt-6 text-sm" style={{ color: "var(--dim)" }}>{T.novel.bodyEmpty}</p>
      ) : displayMode === "detail" ? (
        <article className="mt-5 rounded-3xl px-4 py-4" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
          {doneScenes.map((s, i) => (
            <section key={s.id} className={i > 0 ? "mt-8" : undefined}>
              <h3 className="font-display text-sm font-black" style={{ color: "var(--dim)" }}>
                {T.novel.readerSceneHeading(s.scene_no)}
              </h3>
              <p className="mt-2 text-base leading-loose whitespace-pre-wrap" style={{ color: "var(--text)" }}>{s.body}</p>
            </section>
          ))}
        </article>
      ) : (
        <article className="mt-5 rounded-3xl px-4 py-4" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
          <p className="text-base leading-loose whitespace-pre-wrap" style={{ color: "var(--text)" }}>{body}</p>
        </article>
      )}

      {chapterNav("mt-8", "bottom")}

      {settingsOpen && (
        <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.novel.readerSettingsTitle}>
          <div className="flex max-h-full w-full max-w-md flex-col rounded-3xl p-5" style={{ background: "var(--surface)" }}>
            <SheetHeader title={T.novel.readerSettingsTitle} closeAria={T.common.close} onClose={() => setSettingsOpen(false)} />
            <div className="mt-4 flex items-center justify-between gap-3">
              <label htmlFor="novel-reader-display-mode" className="font-display text-sm font-black" style={{ color: "var(--text)" }}>
                {T.novel.readerDisplayOption}
              </label>
              <select
                id="novel-reader-display-mode"
                aria-label={T.novel.readerDisplayOption}
                value={displayMode}
                disabled={setDisplayM.isPending}
                onChange={(e) => changeDisplayMode(e.target.value as ReaderDisplayMode)}
                className="rounded-full px-3 py-2 text-sm font-bold disabled:opacity-50"
                style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
              >
                <option value="normal">{T.novel.readerDisplayNormal}</option>
                <option value="detail">{T.novel.readerDisplayDetail}</option>
                <option value="json">{T.novel.readerDisplayJson}</option>
              </select>
            </div>
            {displayError && (
              <p className="mt-3 text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{displayError}</p>
            )}
          </div>
        </div>
      )}
    </main>
  );
}

// ------------------------------------------------------------------ 作品メモ編集シート

function MemoEditSheet({
  novelId,
  items,
  onClose,
  onSaved,
}: {
  novelId: number;
  items: { id: string; heading: string; body: string; source: string; origin: string }[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [rows, setRows] = useState(items.map((i) => ({ heading: i.heading, body: i.body, source: i.source })));
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: async () => await api.editNovelMemo({ novel_id: novelId, items: rows.filter((r) => r.heading.trim()) }),
    onSuccess: onSaved,
    onError: (e) => setError(errMsg(e, T.novel.actionFailed)),
  });
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.novel.memoEditTitle}>
      <div className="flex max-h-full w-full max-w-md flex-col rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.novel.memoEditTitle} closeAria={T.common.close} onClose={onClose} />
        <p className="mt-2 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.memoEditDesc}</p>
        <div className="mt-3 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
          {rows.map((r, i) => (
            <div key={i} className="rounded-3xl px-3 py-2.5" style={{ background: "var(--surface-alt)" }}>
              <input
                aria-label={T.novel.memoItemHeading}
                value={r.heading}
                onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, heading: e.target.value } : x)))}
                placeholder={T.novel.memoItemHeading}
                className="w-full rounded-full px-3 py-1.5 text-sm font-bold"
                style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
              />
              <textarea
                aria-label={T.novel.memoItemBody}
                value={r.body}
                onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, body: e.target.value } : x)))}
                rows={3}
                className="mt-2 w-full rounded-2xl px-3 py-2 text-sm leading-relaxed"
                style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
              />
              <textarea
                aria-label={T.novel.memoItemSource}
                value={r.source}
                onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, source: e.target.value } : x)))}
                placeholder={T.novel.memoItemSourcePlaceholder}
                rows={2}
                className="mt-2 w-full rounded-2xl px-3 py-2 text-xs leading-relaxed"
                style={{ background: "var(--surface)", color: "var(--dim)", border: "1px solid var(--border)" }}
              />
              <button
                type="button"
                onClick={() => setRows(rows.filter((_, j) => j !== i))}
                className="mt-1 rounded-full px-3 py-1 text-xs font-bold"
                style={{ color: "var(--danger)" }}
              >
                {T.novel.memoItemDelete}
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() => setRows([...rows, { heading: "", body: "", source: "" }])}
            className="self-start rounded-full px-4 py-2 text-sm font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {T.novel.memoItemAdd}
          </button>
        </div>
        {error && <p className="mt-2 text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{error}</p>}
        <button
          type="button"
          onClick={() => save.mutate()}
          disabled={save.isPending}
          className="mt-4 rounded-full px-6 py-3 font-bold text-white disabled:opacity-50"
          style={{ background: "var(--accent)" }}
        >
          {T.novel.saveSettings}
        </button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ 作品設定シート

function NovelSettingsSheet({
  data,
  onClose,
  onSaved,
}: {
  data: NovelPageDetail;
  onClose: () => void;
  onSaved: () => void;
}) {
  const novel = data.novel;
  const home = useQuery({ queryKey: ["home"], queryFn: () => api.listHome({}) });
  const characters: Home["characters"] = home.data?.characters ?? [];
  const [interval, setInterval] = useState<IntervalValue>({
    kind: novel.interval_kind as IntervalValue["kind"],
    minutes: novel.interval_minutes ?? 60,
    weekdays: novel.weekly_weekdays,
    time: novel.weekly_time,
  });
  const [style, setStyle] = useState<StyleKey>(novel.style_preset as StyleKey);
  const [styleSample, setStyleSample] = useState(novel.style_sample);
  const [engine, setEngine] = useState(novel.engine);
  const [model, setModel] = useState(novel.model);
  const [tier, setTier] = useState(novel.length_tier as "scene" | "short" | "medium" | "long");
  const [targetChars, setTargetChars] = useState(novel.target_chars ? String(novel.target_chars) : "");
  const [theme, setTheme] = useState(novel.theme);
  const [seed, setSeed] = useState(novel.seed);
  const [selected, setSelected] = useState<number[]>(data.main_characters.map((c) => c.character_id));
  const [error, setError] = useState("");
  const structuralEditable = novel.status === "reviewing" || data.missing_characters.length > 0;
  const [step, setStep] = useState<1 | 2>(structuralEditable ? 1 : 2);
  // 完成済みの作品では生成間隔・文体・生成に使うAIを変更できない。
  const completed = novel.status === "done";
  const save = useMutation({
    mutationFn: async () =>
      await api.updateNovelSettings({
        novel_id: novel.id,
        interval_kind: interval.kind,
        interval_minutes: interval.kind === "minutes" ? interval.minutes : null,
        weekly_weekdays: interval.kind === "weekly" ? interval.weekdays : [],
        weekly_time: interval.kind === "weekly" ? interval.time : "",
        style_preset: style,
        style_sample: styleSample,
        engine,
        model,
        ...(structuralEditable
          ? {
              length_tier: tier,
              target_chars: targetChars.trim() ? Number(targetChars) : null,
              theme,
              seed,
              character_ids: selected,
            }
          : {}),
      }),
    onSuccess: onSaved,
    onError: (e) => setError(errMsg(e, T.novel.actionFailed)),
  });
  const toggle = (id: number) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : prev.length >= 16 ? prev : [...prev, id]));
  const label = (text: string) => (
    <h4 className="font-display text-sm font-black" style={{ color: "var(--text)" }}>{text}</h4>
  );
  const goNextSettings = () => {
    if (structuralEditable && !selected.length) { setError(T.novel.errNoCharacter); return; }
    setError("");
    setStep(2);
  };
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.novel.settingsTitle}>
      <div className="flex max-h-full w-full max-w-md flex-col overflow-hidden rounded-3xl" style={{ background: "var(--surface)" }}>
        {structuralEditable && step === 1 ? (
          <TopActionBar
            title={T.novel.settingsTitle}
            stepLabel={`${T.common.stepIndicator(1, 2)} ${T.common.stepCharacters}`}
            leftLabel={T.common.cancel}
            onLeft={onClose}
            rightLabel={T.common.next}
            onRight={goNextSettings}
            rightDisabled={selected.length < 1}
          />
        ) : (
          <TopActionBar
            title={T.novel.settingsTitle}
            stepLabel={structuralEditable ? `${T.common.stepIndicator(2, 2)} ${T.common.stepSettings}` : T.common.stepSettings}
            leftLabel={structuralEditable ? T.common.back : T.common.cancel}
            onLeft={structuralEditable ? () => setStep(1) : onClose}
            rightLabel={T.novel.saveSettings}
            onRight={() => save.mutate()}
            rightDisabled={save.isPending || (structuralEditable && !selected.length)}
          />
        )}
        {structuralEditable && step === 2 && (
          <p className="shrink-0 px-5 pt-3 text-sm font-bold" style={{ color: "var(--danger)" }}>{T.novel.settingsRebuildPlanNote}</p>
        )}
        {completed && (
          <p className="shrink-0 px-5 pt-2 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.completedSettingsNote}</p>
        )}
        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4">
          {structuralEditable && step === 1 ? (
            <section>
              {label(T.novel.mainCharacters)}
              <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.settingsStructuralNote}</p>
              <SelectedCharacterIcons
                characters={selected
                  .map((id) => characters.find((c) => c.id === id))
                  .filter((c): c is Home["characters"][number] => c != null)}
              />
              <CharacterCheckList characters={characters} selected={selected} onToggle={toggle} ariaLabel={(c) => c.display_name} />
              {error && <p className="mt-2 text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{error}</p>}
            </section>
          ) : (
          <>
          <section>
            {label(T.novel.interval)}
            <div className="mt-2">
              <IntervalEditor value={interval} onChange={setInterval} tier={novel.length_tier} disabled={completed} />
            </div>
          </section>
          <section>
            {label(T.novel.style)}
            <select
              aria-label={T.novel.style}
              value={style}
              disabled={completed}
              onChange={(e) => setStyle(e.target.value as StyleKey)}
              className="mt-2 rounded-full px-3 py-2 text-sm font-bold disabled:opacity-50"
              style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
            >
              {STYLE_KEYS.map((k) => (
                <option key={k} value={k}>{stylePreset(k).label}</option>
              ))}
            </select>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{stylePreset(style).desc}</p>
          </section>
          <section>
            {label(T.novel.styleSample)}
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.styleSampleDesc}</p>
            <textarea
              aria-label={T.novel.styleSample}
              {...FIELDS.updateNovelSettings.style_sample}
              value={styleSample}
              onChange={(e) => setStyleSample(e.target.value)}
              rows={5}
              placeholder={T.novel.styleSamplePlaceholder}
              className="mt-2 w-full rounded-3xl px-4 py-3 text-sm leading-relaxed disabled:opacity-50"
              style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
            />
          </section>
          <section>
            {label(T.novel.aiSetting)}
            <div className="mt-2 flex flex-wrap gap-2">
              <select
                aria-label={T.novel.aiSetting}
                value={engine}
                disabled={completed}
                onChange={(e) => setEngine(e.target.value)}
                className="rounded-full px-3 py-2 text-sm font-bold disabled:opacity-50"
                style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
              >
                <option value="">{T.novel.aiFollowGlobal}</option>
                <option value="claude">{T.novel.aiClaude}</option>
                <option value="muse">{T.novel.aiMuse}</option>
              </select>
              {engine === "claude" && (
                <select
                  aria-label="モデル"
                  value={model || "sonnet"}
                  disabled={completed}
                  onChange={(e) => setModel(e.target.value)}
                  className="rounded-full px-3 py-2 text-sm font-bold disabled:opacity-50"
                  style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                >
                  <option value="sonnet">Sonnet</option>
                  <option value="opus">Opus</option>
                  <option value="haiku">Haiku</option>
                  <option value="auto">自動</option>
                </select>
              )}
            </div>
          </section>
          <section>
            {label(`${T.novel.length}・${T.novel.theme}・${T.novel.seed}`)}
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.settingsStructuralNote}</p>
            {structuralEditable && (
              <SelectedCharacterIcons
                characters={selected
                  .map((id) => characters.find((c) => c.id === id))
                  .filter((c): c is Home["characters"][number] => c != null)}
              />
            )}
            <fieldset disabled={!structuralEditable} className="mt-2 disabled:opacity-50">
              <div className="flex flex-col gap-2">
                {(Object.keys(T.novel.lengthTiers) as ("scene" | "short" | "medium" | "long")[]).map((k) => (
                  <label key={k} className="flex items-center gap-2 text-sm font-bold" style={{ color: "var(--text)" }}>
                    <input type="radio" name="settings-tier" checked={tier === k} onChange={() => setTier(k)} className="h-5 w-5" />
                    {T.novel.lengthTiers[k]}
                  </label>
                ))}
              </div>
              <input
                aria-label={T.novel.targetChars}
                {...FIELDS.updateNovelSettings.target_chars}
                inputMode="numeric"
                value={targetChars}
                onChange={(e) => setTargetChars(e.target.value)}
                placeholder={T.novel.targetChars}
                className="mt-2 w-44 rounded-full px-4 py-2 text-sm"
                style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
              />
              <select
                aria-label={T.novel.theme}
                value={theme}
                onChange={(e) => setTheme(e.target.value)}
                className="mt-2 block rounded-full px-3 py-2 text-sm font-bold"
                style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
              >
                <option value="">{T.novel.themeUnspecified}</option>
                {THEMES.map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
              <textarea
                aria-label={T.novel.seed}
                {...FIELDS.updateNovelSettings.seed}
                value={seed}
                onChange={(e) => setSeed(e.target.value)}
                rows={3}
                className="mt-2 w-full rounded-3xl px-4 py-3 text-sm leading-relaxed"
                style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
              />
            </fieldset>
          </section>
          {error && <p className="text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{error}</p>}
          </>
          )}
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ 生成設定シート
//
// 生成間隔と生成に使うAIだけを後から変更するシート。作品画面の
// 「本文を読む」ボタンの下の「生成設定」ボタンから開く。保存は
// updateNovelSettings に間隔とAIの項目だけを渡す（作品設定シートの
// 構造変更とは混ぜない）。間隔の変更は次回予定を変更時刻から
// 数え直し、AIの変更とあわせて次の生成から反映される。

function NovelGenSettingsSheet({
  data,
  onClose,
  onSaved,
}: {
  data: NovelPageDetail;
  onClose: () => void;
  onSaved: () => void;
}) {
  const novel = data.novel;
  const [interval, setInterval] = useState<IntervalValue>({
    kind: novel.interval_kind as IntervalValue["kind"],
    minutes: novel.interval_minutes ?? 60,
    weekdays: novel.weekly_weekdays,
    time: novel.weekly_time,
  });
  const [engine, setEngine] = useState(novel.engine);
  const [model, setModel] = useState(novel.model);
  const [error, setError] = useState("");
  // 完成済みの作品では生成間隔・生成に使うAIを変更できない。
  const completed = novel.status === "done";
  const save = useMutation({
    mutationFn: async () =>
      await api.updateNovelSettings({
        novel_id: novel.id,
        interval_kind: interval.kind,
        interval_minutes: interval.kind === "minutes" ? interval.minutes : null,
        weekly_weekdays: interval.kind === "weekly" ? interval.weekdays : [],
        weekly_time: interval.kind === "weekly" ? interval.time : "",
        engine,
        model,
      }),
    onSuccess: onSaved,
    onError: (e) => setError(errMsg(e, T.novel.actionFailed)),
  });
  const submit = () => {
    if (interval.kind === "weekly" && (!interval.weekdays.length || !interval.time)) {
      setError(T.novel.errWeekly);
      return;
    }
    setError("");
    save.mutate();
  };
  const label = (text: string) => (
    <h4 className="font-display text-sm font-black" style={{ color: "var(--text)" }}>{text}</h4>
  );
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.novel.genSettingsTitle}>
      <div className="flex max-h-full w-full max-w-md flex-col rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.novel.genSettingsTitle} closeAria={T.common.close} onClose={onClose} />
        <p className="mt-2 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {completed ? T.novel.completedSettingsNote : T.novel.genSettingsDesc}
        </p>
        <div className="mt-3 flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto pr-1">
          <section>
            {label(T.novel.interval)}
            <div className="mt-2">
              <IntervalEditor value={interval} onChange={setInterval} tier={novel.length_tier} disabled={completed} />
            </div>
          </section>
          <section>
            {label(T.novel.aiSetting)}
            <div className="mt-2 flex flex-wrap gap-2">
              <select
                aria-label={T.novel.aiSetting}
                value={engine}
                disabled={completed}
                onChange={(e) => setEngine(e.target.value)}
                className="rounded-full px-3 py-2 text-sm font-bold disabled:opacity-50"
                style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
              >
                <option value="">{T.novel.aiFollowGlobal}</option>
                <option value="claude">{T.novel.aiClaude}</option>
                <option value="muse">{T.novel.aiMuse}</option>
              </select>
              {engine === "claude" && (
                <select
                  aria-label="モデル"
                  value={model || "sonnet"}
                  disabled={completed}
                  onChange={(e) => setModel(e.target.value)}
                  className="rounded-full px-3 py-2 text-sm font-bold disabled:opacity-50"
                  style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                >
                  <option value="sonnet">Sonnet</option>
                  <option value="opus">Opus</option>
                  <option value="haiku">Haiku</option>
                  <option value="auto">自動</option>
                </select>
              )}
            </div>
          </section>
        </div>
        {error && <p className="mt-2 text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{error}</p>}
        <button
          type="button"
          onClick={submit}
          disabled={save.isPending}
          className="mt-4 rounded-full px-6 py-3 font-bold text-white disabled:opacity-50"
          style={{ background: "var(--accent)" }}
        >
          {T.novel.saveSettings}
        </button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ 表紙設定シート
//
// 作品ページから表紙画像を設定するシート。2つの方法を用意する:
// (1) 自分の画像を選んで設定する: 選んだ画像は、キャラ画像の変更と
//     同じトリミング画面（共通部品 ImageCropEditor、縦横比2:3固定）で
//     切り取る範囲を指定してから、800×1200 の JPEG にして送る。
// (2) 生成をリクエストする: 「どういう画像にしたいか」の自由記述
//     （空でも可）を添えて表紙生成の仕事を依頼する。生成は既存の
//     小説生成キューに載り、作品の概要も材料として送られる。画像に
//     タイトルなどの文字は入らない。生成が終わると表紙は自動で
//     差し替わる。
// 設定済みの表紙は「表紙を外す」で未設定に戻せる。

function NovelCoverSheet({
  data,
  onClose,
  onSaved,
}: {
  data: NovelPageDetail;
  onClose: () => void;
  onSaved: () => void;
}) {
  const novel = data.novel;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [requestText, setRequestText] = useState("");
  const [error, setError] = useState("");
  const [savingCover, setSavingCover] = useState(false);
  // 自分の画像を選んだ直後はすぐには送らず、トリミング画面で範囲を
  // 指定してから設定する。coverImg が読み込み済みの画像、cropRef が
  // トリミング部品への参照（確定時に cropToBase64 で切り取る）。
  const [coverImg, setCoverImg] = useState<HTMLImageElement | null>(null);
  const coverCropRef = useRef<ImageCropHandle | null>(null);
  const uploadM = useMutation({
    mutationFn: async (img: { base64: string; mime: string }) =>
      await api.setNovelCover({ novel_id: novel.id, image_base64: img.base64, image_mime: img.mime }),
    onSuccess: onSaved,
    onError: (e) => setError(errMsg(e, T.novel.actionFailed)),
  });
  const removeM = useMutation({
    mutationFn: async () => await api.removeNovelCover({ novel_id: novel.id }),
    onSuccess: onSaved,
    onError: (e) => setError(errMsg(e, T.novel.actionFailed)),
  });
  const generateM = useMutation({
    mutationFn: async () => await api.requestNovelCover({ novel_id: novel.id, request_text: requestText.trim() }),
    onSuccess: onSaved,
    onError: (e) => setError(errMsg(e, T.novel.actionFailed)),
  });
  const coverGenerating = data.work?.kind === "cover";
  const busy = uploadM.isPending || removeM.isPending || generateM.isPending;

  // 設定中の表紙画像を端末へ保存する。実体は cover_url から取得し、
  // 保存は既存の仕組み（saveFile: 共有シート／ダウンロード）に合わせる。
  const handleSaveCover = async () => {
    if (!novel.cover_url || savingCover) return;
    setError("");
    setSavingCover(true);
    try {
      const r = await fetch(novel.cover_url);
      if (!r.ok) throw new Error("fetch failed");
      const blob = await r.blob();
      if (!blob.size) throw new Error("empty image");
      const ext = blob.type.includes("png") ? "png" : blob.type.includes("webp") ? "webp" : "jpg";
      const base = (novel.title || T.novel.untitled).replace(/[\\/:*?"<>|]/g, "_");
      await saveFile(blob, `${base}-cover.${ext}`);
    } catch {
      setError(T.novel.coverSaveFailed);
    } finally {
      setSavingCover(false);
    }
  };

  // 画像を選んだら、まずトリミング画面（coverImg）へ載せる。オブジェクト
  // URL はトリミング部品が表示に使うため、画像が差し替わる・シートが
  // 閉じられるまで破棄しない（キャラ画像の変更と同じ扱い）。
  const handleFile = (file: File) => {
    setError("");
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => setCoverImg(img);
    img.onerror = () => {
      URL.revokeObjectURL(url);
      setError(T.novel.coverLoadFailed);
    };
    img.src = url;
  };

  // トリミング画面で指定した範囲を切り取って、表紙として送信する。
  const confirmCoverCrop = () => {
    const base64 = coverCropRef.current?.cropToBase64();
    if (!base64) {
      setError(T.imageEdit.processFailed);
      return;
    }
    uploadM.mutate({ base64, mime: "image/jpeg" });
  };

  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.novel.coverSheetTitle}>
      <div className="flex max-h-full w-full max-w-md flex-col rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.novel.coverSheetTitle} closeAria={T.common.close} onClose={onClose} />
        <div className="mt-3 flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto pr-1">
          <div className="flex justify-center">
            {novel.cover_url ? (
              <img
                src={novel.cover_thumb_url ?? novel.cover_url}
                alt={T.novel.coverAlt(novel.title || T.novel.untitled)}
                className="aspect-[2/3] w-36 rounded-md object-cover"
                style={{ border: "1px solid var(--border)" }}
                onLoad={(e) => {
                  if (!novel.cover_thumb_url && novel.cover_url) {
                    maybeRegisterCoverThumb(novel.id, novel.cover_url, e.currentTarget);
                  }
                }}
              />
            ) : (
              <PlaceholderCover title={novel.title || T.novel.untitled} size="lg" className="w-36" />
            )}
          </div>

          <section>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              aria-label={T.novel.coverUploadButton}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) handleFile(f);
              }}
            />
            {coverImg ? (
              <>
                <ImageCropEditor
                  ref={coverCropRef}
                  img={coverImg}
                  frameW={240}
                  frameH={360}
                  outW={800}
                  outH={1200}
                />
                <div className="mt-4 flex gap-3">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => fileInputRef.current?.click()}
                    className="flex-1 rounded-full px-4 py-2.5 font-bold disabled:opacity-50"
                    style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                  >
                    {T.imageEdit.chooseAnother}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={confirmCoverCrop}
                    className="flex-1 rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
                    style={{ background: "var(--accent)" }}
                  >
                    {uploadM.isPending ? T.novel.coverUploading : T.novel.coverCropConfirm}
                  </button>
                </div>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => fileInputRef.current?.click()}
                  className="w-full rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
                  style={{ background: "var(--accent)" }}
                >
                  {T.novel.coverUploadButton}
                </button>
                <p className="mt-1.5 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.coverUploadNote}</p>
                {novel.cover_url && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={busy || savingCover}
                      onClick={() => void handleSaveCover()}
                      className="rounded-full px-4 py-2 text-sm font-bold disabled:opacity-50"
                      style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
                    >
                      {savingCover ? T.novel.coverSaving : T.novel.coverSaveButton}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => removeM.mutate()}
                      className="rounded-full px-4 py-2 text-sm font-bold disabled:opacity-50"
                      style={{ background: "var(--danger-soft)", color: "var(--danger)" }}
                    >
                      {T.novel.coverRemoveButton}
                    </button>
                  </div>
                )}
              </>
            )}
          </section>

          <section>
            <h4 className="font-display text-sm font-black" style={{ color: "var(--text)" }}>{T.novel.coverGenerateHeading}</h4>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.coverGenerateDesc}</p>
            {coverGenerating ? (
              <p className="mt-2 text-sm font-bold" role="status" style={{ color: "var(--info)" }}>{T.novel.coverGenerating}</p>
            ) : (
              <>
                <label className="mt-2 block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="novel-cover-request">
                  {T.novel.coverRequestLabel}
                </label>
                <textarea
                  id="novel-cover-request"
                  {...FIELDS.requestNovelCover.request_text}
                  value={requestText}
                  onChange={(e) => { setRequestText(e.target.value); setError(""); }}
                  rows={3}
                  placeholder={T.novel.coverRequestPlaceholder}
                  className="mt-1 w-full rounded-2xl px-3 py-2.5 text-sm leading-relaxed"
                  style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
                />
                <button
                  type="button"
                  disabled={busy || data.work != null}
                  onClick={() => generateM.mutate()}
                  className="mt-2 rounded-full px-4 py-2.5 text-sm font-bold text-white disabled:opacity-50"
                  style={{ background: "var(--accent)" }}
                >
                  {T.novel.coverGenerateButton}
                </button>
                {data.work != null && (
                  <p className="mt-1.5 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
                    {T.novel.workPending(novelWorkLabel(data.work))}
                  </p>
                )}
              </>
            )}
          </section>
        </div>
        {error && <p className="mt-2 text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{error}</p>}
      </div>
    </div>
  );
}
