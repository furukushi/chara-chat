import { NovelStyles } from "./novel-styles";
import { loadNovelCharacters } from "./novel-character-pages";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { bytesToBase64 } from "@hatch/space-sdk/client";
import { api } from "./api";
import type { ApiResponse } from "./api";
import { TEXTS as T } from "./display-texts";
import { adjustedBlankBefore, type ReaderBlankLineMode } from "./reader-blank-lines";
import {
  hasNovelCompletionNotice,
  withoutNovelCompletionNotice,
  type NovelCompletionNoticesData,
} from "./completion-notice";
import {
  styleAfterViewpointChange,
  emptyNovelInputDraft,
  novelInputDraftHasContent,
  parseNovelInputDraft,
  serializeNovelInputDraft,
} from "./novel-input-draft";
import type { NovelInputDraft } from "./novel-input-draft";
import { EngineWarning, ModelPicker, isValidModelName } from "./engine-picker";
import { formatDateTime } from "./review";
import { ConfirmSheet, SendingOverlay, SheetHeader, TopActionBar, useBackdropClose } from "./sheets";
import { charMatchesFilter, CategoryFilterSelect } from "./categories";
import type { CategoryFilter } from "./categories";
import { deviceKey as readerDeviceKey, errMsg, FIELDS, saveFile, scrollToPageTop, sortCharactersBy, useScrollToTopOnMount, type View } from "./shared";
import { CharacterCheckList, PageNav, SelectedCharacterIcons, LoadingIndicator, ListRefreshOverlay, useLoadingFadeOut } from "./widgets";
import { clearListSnapshot, listSnapshotInitialData, readListSnapshot, usePersistListSnapshot, writeListSnapshot } from "./list-snapshot";
import { ImageCropEditor, type ImageCropHandle } from "./image-edit";
import {
NovelVoiceControls,
NovelVoiceSheet,
novelVoiceEnabled,
setNovelChapterMoveHandler,
setNovelNowPlayingSuppressed,
useNovelVoiceState,
useVoiceItemProgress,
useVoicePlayer,
type NovelVoiceState,
} from "./voice";


// ------------------------------------------------------------------ 小説
//
// ホームの小説タブ（作品一覧）・新規作成画面・作品画面。
// 生成はサーバ側のキュー＋仲介が担い、画面は状態を定期再取得して表示する。

type NovelList = ApiResponse<typeof api, "listNovels">;
export type NovelItem = NovelList["novels"][number];
type LastReadNovel = ApiResponse<typeof api, "getLastReadNovel">;
type NovelDetail = ApiResponse<typeof api, "getNovel">;
// 作品ページの段階表示: 上部（getNovelHeader）を先に表示し、
// 残り（getNovelDetail）は読み込み次第その下へ表示する。目次・本文ページは
// 従来通り getNovel（本文込み）を使う。
type NovelPageDetail = ApiResponse<typeof api, "getNovelDetail">;
type PlanOut = NonNullable<NovelPageDetail["current_plan"]>;
type Home = ApiResponse<typeof api, "listHome">;

const THEMES = ["王道", "ファンタジー", "SF", "現代ドラマ", "学園", "恋愛", "ミステリー", "ホラー", "冒険", "コメディ", "歴史・時代物", "日常・ほのぼの"];
const STYLE_KEYS = ["objective", "emotional", "subjective", "minimal"] as const;
type StyleKey = (typeof STYLE_KEYS)[number];

function stylePreset(k: StyleKey, viewpoint: string): { label: string; desc: string } {
  if (viewpoint && k === "objective") return { label: "観察的", desc: "視点キャラの目に映る行動や状況を中心に描きます。" };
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

/** 生成中の仕事の表示ラベル。シーン生成は対象シーンの範囲を添える。
 * */
function novelWorkLabel(work: { kind: string; scene_nos: number[] }): string {
  const label = T.novel.workLabels[work.kind] ?? work.kind;
  return work.kind === "scene" || work.kind === "continuity" ? `${label}${T.novel.sceneRange(work.scene_nos)}` : label;
}

/** ログイン待ち・制限待ちの理由表示に使うエンジン名（分からなければ空）。 */
function waitEngineName(engine: string): string {
  return T.enginePicker.engineNames[engine] ?? "";
}

/** 小説の生成に使うAIの選択肢（新規作成・作品設定・生成設定で共用）。
 *  並びは全体設定と同じ: 全体設定に従う／Muse が先で、他は表示名の
 *  アルファベット順（Antigravity CLI / Claude / Codex CLI / Gemini /
 *  GitHub Copilot）。選択肢をここ1か所に集約し、エンジン追加時に
 *  一部の画面だけ欠けることがないようにする。 */
function NovelAiEngineOptions() {
  return (
    <>
      <option value="">{T.novel.aiFollowGlobal}</option>
      <option value="muse">{T.novel.aiMuse}</option>
      <option value="antigravity">{T.novel.aiAntigravity}</option>
      <option value="claude">{T.novel.aiClaude}</option>
      <option value="codex">{T.novel.aiCodex}</option>
      <option value="gemini">{T.novel.aiGemini}</option>
      <option value="copilot">{T.novel.aiCopilot}</option>
    </>
  );
}

function formatNextRun(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** 表紙が未設定の作品に出す代替表紙。
 *  小説家になろう出版ページの表紙なし表示のように、本の形に白字で
 *  タイトルを載せる。立体感は付けず、平面的な線画・枠線だけの本の形
 *  （単色の地に細い内枠と背表紙の線1本）にして主張を抑える。
 *  角は大きめに丸めて馴染みやすくし、タイトルは少し透明度のある白で
 *  小さめに載せる。タイトルが長いほど文字を小さくして枠内に収める。
 *  呼び出し側が aspect-[2/3] と幅を与える。
 *  xs は一覧下部の「最後に読んだ小説」セル専用で、枠の大きさはそのまま
 *  タイトルの文字だけを sm の1/3ほどにする。 */
export type PlaceholderCoverSize = "xs" | "sm" | "md" | "lg";
export function PlaceholderCover({
  title,
  size = "md",
  className = "",
}: {
  title: string;
  size?: PlaceholderCoverSize;
  className?: string;
}) {
  const text = title || T.novel.untitled;
  // 基準の文字サイズ（sm は一覧の小さい枠、lg は作品ページの大きい枠）。
  // タイトルが長い場合は段階的に縮め、行数制限と合わせて枠内に収める。
  const base = size === "xs" ? 17 / 3 : size === "sm" ? 17 : size === "lg" ? 25 : 20;
  const len = [...text].length;
  const scale = len <= 6 ? 1 : len <= 12 ? 0.78 : len <= 20 ? 0.6 : len <= 32 ? 0.48 : 0.4;
  // xs は下限も sm の1/3（9px→3px）にし、丸めで大きくならないよう
  // 小数のまま使う。
  const fontSize =
    size === "xs" ? Math.max(3, base * scale) : Math.max(9, Math.round(base * scale));
  return (
    <span
      className={`relative flex aspect-[2/3] overflow-hidden ${className}`}
      style={{
        background: "#3d4a63",
        border: "1px solid #323e55",
        // 枠の大きさによらず同じ丸みになるよう、幅に対する割合で丸める。
        borderRadius: "13% / 9%",
      }}
      aria-hidden="true"
    >
      {/* 背表紙の線（左端の細い縦線1本だけ。丸めた角に掛からないよう上下を空ける） */}
      <span
        className="absolute"
        style={{ left: "8%", top: "7%", bottom: "7%", width: 1, background: "rgba(255,255,255,0.28)" }}
      />
      {/* 表紙面の内枠と白字タイトル（内枠も丸める） */}
      <span
        className={`relative m-[7%] ml-[15%] flex flex-1 items-center justify-center ${size === "xs" ? "p-0.5" : "p-1.5"}`}
        style={{ border: "1px solid rgba(255,255,255,0.28)", borderRadius: "10% / 7%" }}
      >
        <span
          className="font-display text-center font-bold break-words"
          style={{
            color: "rgba(255,255,255,0.82)",
            fontSize,
            lineHeight: 1.35,
            display: "-webkit-box",
            WebkitBoxOrient: "vertical",
            WebkitLineClamp: 5,
            overflow: "hidden",
          }}
        >
          {text}
        </span>
      </span>
    </span>
  );
}



/** 一覧の表紙画像。表紙は原寸のまま配信されるため、
 *  読み込みに時間がかかることがある。一覧自体は先に表示してタップ
 *  できるようにし、表紙の枠だけ読み込み中アニメーション（明滅＋
 *  スピナー）を出して、読み込み完了後に画像へフェードインで差し替える。
 *  読み込みに失敗したらタイトル入りのプレースホルダ表紙に落とす。
 *  一度表示できた後は、再取得でURLが変わってもアニメーションを
 *  出し直さない（15秒ごとの一覧再取得でちらつかせないため）。 */
/** 表紙の縮小版の自動登録（小説タブ高速化）。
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
  placeholderSize = "sm",
}: {
  src: string;
  title: string;
  novelId: number;
  hasThumb: boolean;
  // 読み込み失敗時の代替表紙の文字サイズ（一覧下部のセルでは xs）。
  placeholderSize?: PlaceholderCoverSize;
}) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  if (failed) return <PlaceholderCover title={title} size={placeholderSize} className="w-full" />;
  return (
    <span
      className="relative block aspect-[2/3] w-full overflow-hidden rounded-md"
      style={{ background: "var(--surface-alt)", border: "1px solid var(--border)" }}
    >
      {!loaded && (
        <span className="absolute inset-0" style={{ background: "var(--surface-alt)" }} aria-hidden="true" />
      )}
      <img
        src={src}
        alt=""
        draggable={false}
        loading="lazy"
        decoding="async"
        onLoad={(e) => {
          setLoaded(true);
          // 縮小版がまだ無い表紙は、今読み込んだ原寸から縮小版を作って
          // 登録する（次回から一覧は縮小版だけを読む）。
          if (!hasThumb) maybeRegisterCoverThumb(novelId, src, e.currentTarget);
        }}
        onError={() => setFailed(true)}
        className="absolute inset-0 h-full w-full object-cover"
        style={{ opacity: loaded ? 1 : 0 }}
      />
    </span>
  );
}

/** 一覧ページ下部の「最後に読んだ小説」セル。
 *  Kindle のように画面下部へ浮かせ、左に表紙、右にタイトルと最後に
 *  読んだ章を出す。章タイトルの横には、縦書きで最後に見ていた
 *  ページから割り出した作品全体の進捗％を出す（横書き等で
 *  位置が分からず割り出せない時は％を出さない。割り出しはサーバ側）。
 *  タップでその章の本文へ直接移動し（縦書きでは
 *  前回見ていたページから。戻るボタンは目次ではなく一覧ページへ
 *  戻す）、右端の×で閉じると再度小説の本文を開くまで出ない
 *  （閉じた記録はサーバ側）。一覧ページ（HomeView）でのみ描画する
 *  ため、チャットや小説ページへ潜ると表示されない。
 *  背景は少し透明にして背面の一覧が透ける浮いた層として見せ、裏の
 *  画面に馴染みすぎないようにする。
 *  下端は端末のセーフエリア分だけ空け、ホスト側フッター
 *  （--host-footer-bottom に含まれる Muse のフッター分）は
 *  無視する。サイドチャットから開いた時にその分だけ位置が凄く高く
 *  なっていたため（縦書き本文の下余白と同じ
 *  扱い）。セルが一覧の末尾を覆わないよう同じ高さの空きを流れの
 *  中にも置く。 */
export function LastReadNovelFooter({ go }: { go: (v: View) => void }) {
  const queryClient = useQueryClient();
  const lastRead = useQuery({
    queryKey: ["last-read-novel"],
    // device_key は、ページ数を記録する前の旧い読み位置で進捗％を
    // 割り出せるか（この端末の向き設定が縦書きか）の判定用。
    queryFn: () => api.getLastReadNovel({ device_key: readerDeviceKey() }),
    staleTime: 60000,
    refetchOnWindowFocus: false,
    // 一覧へ戻った時に前回のセルを即表示し、裏で取り直す。
    ...listSnapshotInitialData<LastReadNovel>(
      "last-read-novel",
      (v) =>
        !!v &&
        typeof v === "object" &&
        ((v as LastReadNovel).novel === null ||
          (typeof (v as LastReadNovel).novel?.id === "number" &&
            typeof (v as LastReadNovel).novel?.title === "string")),
    ),
  });
  usePersistListSnapshot("last-read-novel", lastRead.data);
  const dismiss = useMutation({
    mutationFn: async (novelId: number) => await api.dismissLastReadNovel({ novel_id: novelId }),
    onMutate: () => {
      queryClient.setQueryData(["last-read-novel"], { novel: null });
      writeListSnapshot("last-read-novel", { novel: null });
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: ["last-read-novel"] });
    },
  });
  // 音声再生フッターと同じ押下アニメーション: ボタンを押している間は
  // セル全体が少し大きくなり、離すと戻る（×ボタン自体も大きくなる）。
  const [cellPressed, setCellPressed] = useState(false);
  useEffect(() => {
    if (!cellPressed) return;
    const reset = () => setCellPressed(false);
    window.addEventListener("pointerup", reset);
    window.addEventListener("pointercancel", reset);
    return () => {
      window.removeEventListener("pointerup", reset);
      window.removeEventListener("pointercancel", reset);
    };
  }, [cellPressed]);
  const novel = lastRead.data?.novel;
  if (!novel) return null;
  const title = novel.title || T.novel.untitled;
  const chapterLabel =
    novel.last_read_chapter_no != null
      ? novel.last_read_chapter_title?.trim()
        ? T.novel.chapterDesign(novel.last_read_chapter_no, novel.last_read_chapter_title)
        : T.novel.readerChapterHeading(novel.last_read_chapter_no)
      : T.novel.tocWholeTitle;
  const chapterAriaLabel =
    novel.progress_percent != null
      ? T.novel.lastReadNovelChapterWithProgress(chapterLabel, novel.progress_percent)
      : chapterLabel;
  const openNovel = () =>
    go({
      kind: "novel-read",
      novelId: novel.id,
      chapterNo: novel.last_read_chapter_no,
      // フッターから直接開いた印。戻るボタンは目次ではなく
      // 一覧ページまで戻す（App.tsx）。
      from: "footer",
      resume: true,
    });
  return (
    <>
      <div aria-hidden="true" className="h-[5.5rem]" />
      <div
        className="pointer-events-none fixed inset-x-0 z-40 px-3"
        style={{
          // Muse のフッター分は無視し、端末のセーフエリア分だけ空ける
          // （上の注記参照）。
          bottom: "calc(var(--twsa-safe-area-inset-bottom, 0px) + 0.75rem)",
        }}
      >
        <div
          className="now-playing-cell now-playing-press-scale pointer-events-auto mx-auto flex w-full max-w-2xl items-center gap-3 rounded-[1.75rem] py-2 pr-2 pl-3"
          style={{
            // すりガラス調の半透明にして、背面の一覧が透けつつ文字の
            // 可読性を保つ。面の不透明度は40%、ぼかしは6px。
            background: "color-mix(in srgb, var(--surface) 40%, transparent)",
            backdropFilter: "blur(6px)",
            WebkitBackdropFilter: "blur(6px)",
            border: "1px solid color-mix(in srgb, var(--border) 60%, var(--dim))",
            boxShadow: "0 8px 24px rgba(0, 0, 0, 0.24)",
            transformOrigin: "center",
            transform: cellPressed ? "scale(1.015)" : "scale(1)",
            // 音声再生セルと同じく、セル全体（余白含む）が
            // クリック範囲で、カーソルも手の形にする。
            cursor: "pointer",
          }}
          onPointerDownCapture={(e) => {
            if ((e.target as HTMLElement).closest("button")) setCellPressed(true);
          }}
          onClick={(e) => {
            // 閉じるボタン以外の部分で本文へ移動する。
            if ((e.target as HTMLElement).closest("button")) return;
            openNovel();
          }}
        >
          <button
            type="button"
            aria-label={T.novel.lastReadNovelOpenAria(title, chapterAriaLabel)}
            onClick={(e) => {
              e.stopPropagation();
              openNovel();
            }}
            className="no-press flex min-w-0 flex-1 items-center gap-3 text-left"
            // 音声再生セルと同じく、マウスオーバーで矩形の
            // 背景色が付かないよう透明に固定する。
            style={{ background: "transparent" }}
          >
            <span className="block w-9 shrink-0">
              {novel.cover_url ? (
                <CoverImage
                  src={novel.cover_url}
                  title={title}
                  novelId={novel.id}
                  hasThumb={novel.cover_has_thumb}
                  placeholderSize="xs"
                />
              ) : (
                <PlaceholderCover title={title} size="xs" className="w-full" />
              )}
            </span>
            <span className="min-w-0 flex-1">
              <span
                className="font-display block truncate text-base leading-6 font-black"
                style={{ color: "var(--text)" }}
              >
                {title}
              </span>
              <span
                className="flex min-w-0 items-baseline gap-1 text-xs leading-5"
                style={{ color: "var(--dim)" }}
              >
                <span className="min-w-0 truncate">{chapterLabel}</span>
                {novel.progress_percent != null && (
                  <span className="shrink-0">
                    {T.novel.lastReadNovelProgress(novel.progress_percent)}
                  </span>
                )}
              </span>
            </span>
          </button>
          <button
            type="button"
            aria-label={T.novel.lastReadNovelDismissAria}
            disabled={dismiss.isPending}
            onClick={() => dismiss.mutate(novel.id)}
            // 音声再生セルの閉じるボタンと同じホバー表示
            // （薄い青地＋青い×、少し大きくなる）。
            className="now-playing-btn now-playing-control-btn now-playing-control-btn-dim flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-lg leading-none disabled:opacity-50"
          >
            ×
          </button>
        </div>
      </div>
    </>
  );
}

/** 表紙の拡大表示。作品ページの表紙（縮小版）を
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
  const backdropClose = useBackdropClose(onClose);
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
      className="fixed inset-0 z-[60] flex items-center justify-center px-4 motion-safe:transition-opacity motion-safe:duration-200 motion-safe:ease-out"
      style={{
        background: "rgba(0, 0, 0, 0.78)",
        opacity: visible ? 1 : 0,
        paddingTop: "calc(1rem + var(--header-height, 0px))",
        paddingBottom: "calc(1rem + var(--host-footer-bottom, 0px))",
      }}
      role="dialog"
      aria-modal="true"
      aria-label={alt}
      {...backdropClose}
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
          <img src={thumbSrc} alt="" aria-hidden="true" draggable={false} className="absolute inset-0 h-full w-full object-cover" />
        )}
        {!failed && (
          <img
            src={src}
            alt={alt}
            draggable={false}
            decoding="async"
            onLoad={() => setLoaded(true)}
            onError={() => setFailed(true)}
            className="absolute inset-0 h-full w-full object-cover motion-safe:transition-opacity motion-safe:duration-200 motion-safe:ease-out"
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
                      ? { background: "var(--accent-bg)", color: "#fff" }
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

/** 作品ページ・目次・本文を開いた時に、その作品の完成通知を消す。
 *  サーバ側の印は各ページの取得（getNovelHeader / getNovel）でも
 *  消えるが、取得結果がキャッシュで済むと消去自体が走らず、画面側の
 *  通知一覧キャッシュも古いまま残るため、一覧へ戻った直後に通知が
 *  まだ出て、その後の移動でようやく消える形になっていた。開いた
 *  時点でキャッシュから除去し、通知があった場合だけサーバ側の消去も
 *  明示的に呼んで、戻った一覧に残らないようにする。 */
function useClearNovelCompletionNotice(novelId: number) {
  const queryClient = useQueryClient();
  useEffect(() => {
    const prev =
      queryClient.getQueryData<NovelCompletionNoticesData>([
        "novelCompletionNotices",
      ]) ??
      readListSnapshot<NovelCompletionNoticesData>("novel-completion-notices") ??
      undefined;
    if (!hasNovelCompletionNotice(prev, novelId)) return;
    queryClient.setQueryData<NovelCompletionNoticesData>(
      ["novelCompletionNotices"],
      (data) => withoutNovelCompletionNotice(data ?? prev, novelId),
    );
    // 控えからも消し、一覧へ戻った時に古い通知が一瞬出ないようにする。
    writeListSnapshot(
      "novel-completion-notices",
      withoutNovelCompletionNotice(prev, novelId) ?? { notices: [] },
    );
    // 消去の完了後に取り直す。消去より先に一覧へ戻って取り直しが
    // 走ると古い通知が一度戻るため、完了時点で改めて無効化する。
    // 消去に失敗した場合も取り直し、残っている通知を再表示する。
    const invalidate = () => {
      void queryClient.invalidateQueries({ queryKey: ["novelCompletionNotices"] });
    };
    void api
      .dismissNovelCompletionNotices({ novel_ids: [novelId] })
      .then(invalidate, invalidate);
  }, [queryClient, novelId]);
}

/** メインページのタブ下に出す、小説の完成通知セル。完成した小説ごとに「小説「名前」が完成しました！」
 *  と表示し、押すとその小説へ遷移する。通知は、その小説を開く
 *  （通知セルからでも一覧などからでも）か、右端の×ボタンを押すまで
 *  表示し続ける（小説タブを開いただけでは消えない）。完成通知が
 *  無ければ何も表示しない。レビュー結果の確認待ちセルと同じ形で、
 *  右端に「開く」ボタンと×ボタンも出す。 */
export function NovelCompletionNotices({ go }: { go: (v: View) => void }) {
  const queryClient = useQueryClient();
  const noticesQuery = useQuery({
    queryKey: ["novelCompletionNotices"],
    queryFn: () => api.listNovelCompletionNotices({}),
    // 一覧へ戻るたびに取り直す。既定の鮮度（30秒）のままだと、
    // 作品を開いて通知が消えた後でも、戻った直後は古いキャッシュが
    // そのまま表示されてしまう。
    staleTime: 0,
    refetchInterval: 10000,
    refetchOnWindowFocus: false,
    // 一覧へ戻った時に前回の通知セルを即表示し、裏で取り直す。
    ...listSnapshotInitialData<NovelCompletionNoticesData>(
      "novel-completion-notices",
      (v) =>
        !!v &&
        typeof v === "object" &&
        Array.isArray((v as NovelCompletionNoticesData).notices),
    ),
  });
  usePersistListSnapshot("novel-completion-notices", noticesQuery.data);
  const notices = noticesQuery.data?.notices ?? [];
  const dismiss = useMutation({
    mutationFn: async (novelId: number) =>
      await api.dismissNovelCompletionNotices({ novel_ids: [novelId] }),
    onMutate: (novelId) => {
      // 押した直後にセルを消す。消去に失敗したら取り直して再表示し、
      // 開く／×を押すまで通知が残る形を保つ。
      queryClient.setQueryData<NovelCompletionNoticesData>(
        ["novelCompletionNotices"],
        (prev) => withoutNovelCompletionNotice(prev, novelId),
      );
      const prev = queryClient.getQueryData<NovelCompletionNoticesData>([
        "novelCompletionNotices",
      ]);
      if (prev) writeListSnapshot("novel-completion-notices", prev);
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: ["novelCompletionNotices"] });
    },
  });
  if (!notices.length) return null;
  const openNovel = (novelId: number) => {
    dismiss.mutate(novelId);
    go({ kind: "novel", novelId });
  };
  return (
    <div className="mt-3 flex flex-col gap-2">
      {notices.map((n) => {
        const title = n.title || T.novel.untitled;
        return (
          <div
            key={n.novel_id}
            className="flex w-full items-center gap-2 rounded-2xl py-3 pr-2 pl-4"
            style={{ background: "var(--good-soft)", border: "1px solid var(--good)" }}
          >
            <button
              type="button"
              aria-label={T.novelCompletion.cellAria(title)}
              onClick={() => openNovel(n.novel_id)}
              className="min-w-0 flex-1 text-left text-sm font-bold"
              style={{ color: "var(--good)" }}
            >
              {T.novelCompletion.cellText(title)}
            </button>
            <button
              type="button"
              onClick={() => openNovel(n.novel_id)}
              className="shrink-0 rounded-full px-4 py-1.5 text-sm font-bold"
              style={{ background: "var(--surface)", color: "var(--good)", border: "1px solid var(--good)" }}
            >
              {T.novelCompletion.cellButton}
            </button>
            <button
              type="button"
              aria-label={T.novelCompletion.dismissAria(title)}
              onClick={() => dismiss.mutate(n.novel_id)}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-lg leading-none font-bold"
              style={{ color: "var(--dim)" }}
            >
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------ 作品一覧（ホームの小説タブ）

// 小説一覧の1ページの作品数。並び替えを
// 適用した後の列をこの数ごとにページ分けする。ページ位置は画面遷移で
// 失われないようセッション内に保持する（グループ一覧と同じ扱い）。
const NOVEL_PAGE_SIZE = 30;
let sessionNovelPage: number | null = null;

// 一覧へ戻った時の即表示用の控え。並び替えは戻った時に
// 「新しい順」へ戻るため、その条件で表示し終えたページだけを残す。
const NOVEL_SNAPSHOT_KEY = `novel-page${NOVEL_PAGE_SIZE}`;
type NovelSnapshot = { page: number; data: NovelList };

function isNovelSnapshot(v: unknown): boolean {
  if (!v || typeof v !== "object") return false;
  const s = v as Partial<NovelSnapshot>;
  return (
    typeof s.page === "number" &&
    !!s.data &&
    Array.isArray(s.data.novels) &&
    s.data.novels.length <= NOVEL_PAGE_SIZE &&
    s.data.novels.every(
      (n) =>
        n != null &&
        typeof n.id === "number" &&
        typeof n.title === "string" &&
        Array.isArray(n.main_character_names),
    ) &&
    typeof s.data.total === "number"
  );
}

// hasCharacters はキャラが居るか（読み込み中で不明な間は null）。
// キャラが居ない間と不明な間は、グループタブの「追加」と同様に
// 「新規作成」をグレーアウトする。
export function NovelListSection({ go, hasCharacters }: { go: (v: View) => void; hasCharacters: boolean | null }) {
  // 一覧へ戻ってきた時は、スクロール位置を引き継がず先頭から表示する。
  // 作品ページなどで下までスクロールして
  // 戻ると、共有のルート要素のスクロール位置がそのまま残って一覧の
  // 途中から表示されてしまうため、マウント時に先頭へ戻す。
  useScrollToTopOnMount();
  const queryClient = useQueryClient();
  // 並び替えはこの4項目だけ（昇順／降順の向きは持たない）。
  // 既定は新しい順（従来の作成順・昇順と同じ）。
  const [sort, setSort] = useState<"newest" | "oldest" | "recently_read" | "gojuon">("newest");
  // 30作品/ページのページ位置。並び替えを変えた時は先頭ページへ戻す。
  // 前回表示した一覧の控え（新しい順・同じページ）があれば、
  // それを即表示して裏で取り直す。控えがある時は最初から
  // ページ分（30件）をまとめて取り、届いた時点で一度に差し替える
  // （6件だけ先に出して一覧が縮む見え方をしない）。
  const [initialNovelList] = useState(() => {
    const snap = readListSnapshot<NovelSnapshot>(NOVEL_SNAPSHOT_KEY, isNovelSnapshot);
    // 再起動直後（セッション内未設定）は控えのページを引き継ぐ。
    const snapshot =
      snap && (sessionNovelPage === null || snap.page === sessionNovelPage) ? snap : null;
    const initialPage = sessionNovelPage ?? snapshot?.page ?? 0;
    // ページ分を取り終えたキャッシュが残っていれば、それも前回表示として使う。
    const cachedState = queryClient.getQueryState<NovelList>([
      "novels",
      "newest",
      initialPage,
      NOVEL_PAGE_SIZE,
    ]);
    const cached = cachedState?.data;
    return {
      page: initialPage,
      snapshot,
      cached,
      refreshing:
        snapshot !== null ||
        (!!cached &&
          (!!cachedState?.isInvalidated ||
            Date.now() - (cachedState?.dataUpdatedAt ?? 0) > 15000)),
    };
  });
  const initialSnapshot = initialNovelList.snapshot;
  const [novelPage, setNovelPage] = useState(initialNovelList.page);
  const [showImport, setShowImport] = useState(false);
  const [expanded, setExpanded] = useState(
    initialSnapshot || initialNovelList.cached ? `newest/${initialNovelList.page}` : "",
  );
  const pageKey = `${sort}/${novelPage}`;
  const take = expanded === pageKey ? NOVEL_PAGE_SIZE : 6;
  // 前回の一覧の上に重ねる「読み込み中」表示。控えで開いた時、
  // キャッシュが古くて取り直す時、並び替え・ページ送りの時に出す。
  // 定期再取得では出さない（静かに差し替える）。
  const [novelRefreshing, setNovelRefreshing] = useState(initialNovelList.refreshing);
  const changeNovelPage = (p: number) => {
    sessionNovelPage = p;
    setNovelPage(p);
    setNovelRefreshing(true);
    // 1ページが長いため、移動したら先頭へ戻す。
    scrollToPageTop();
  };
  const resetNovelPage = () => {
    sessionNovelPage = 0;
    setNovelPage(0);
  };
  const novels = useQuery({
    queryKey: ["novels", sort, novelPage, take],
    queryFn: () => api.listNovels({ sort, page: novelPage, page_size: NOVEL_PAGE_SIZE, take }),
    // タブを開くたびの再取得を避ける: 先読み済み・直前に
    // 取得済みの一覧はそのまま表示し、15秒経ってから裏で取り直す。
    // 控えで開いた場合は古い扱いにして必ず裏で取り直す。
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
    initialData: () =>
      sort === "newest" && novelPage === initialNovelList.page && take === NOVEL_PAGE_SIZE
        ? (initialSnapshot?.data ?? initialNovelList.cached)
        : undefined,
    initialDataUpdatedAt: 0,
  });
  // 「新規作成」の有効判定は作品一覧の応答（has_characters）を正とし、
  // キャラ一覧の全件取得を待たない。応答前は呼び出し側の既知の値を使う。
  const createDisabled = (novels.data?.has_characters ?? hasCharacters) !== true;
  const items: NovelItem[] = novels.data?.novels ?? [];
  const total = novels.data?.total ?? 0;
  const novelPageCount = Math.max(1, Math.ceil(total / NOVEL_PAGE_SIZE));
  const safeNovelPage = Math.min(novelPage, novelPageCount - 1);
  const pageItems = items;
  useEffect(() => {
    if (!novels.data || novels.isPlaceholderData) return;
    if (safeNovelPage !== novelPage) {
      sessionNovelPage = safeNovelPage;
      setNovelPage(safeNovelPage);
      setNovelRefreshing(true);
    } else if (take < NOVEL_PAGE_SIZE && total > novelPage * NOVEL_PAGE_SIZE + take) {
      setExpanded(pageKey);
    }
  }, [novels.data, novels.isPlaceholderData, safeNovelPage, novelPage, take, total, pageKey]);
  // 取り直しが終わったら「読み込み中」の重ね表示を消す。
  // 6件→30件の段階取得では、ページ分がそろうまで出したままにする。
  // 失敗した時も消し、前回の一覧とエラー表示を残す。
  useEffect(() => {
    if (!novelRefreshing || novels.isFetching) return;
    if (novels.isError) {
      setNovelRefreshing(false);
      return;
    }
    if (novels.isPlaceholderData || !novels.data) return;
    const pageComplete =
      novels.isError ||
      take === NOVEL_PAGE_SIZE ||
      total <= novelPage * NOVEL_PAGE_SIZE + items.length;
    if (pageComplete) setNovelRefreshing(false);
  }, [novelRefreshing, novels.isFetching, novels.isPlaceholderData, novels.data, novels.isError, take, total, novelPage, items.length]);
  // 表示し終えた一覧（新しい順・ページ分がそろったもの）を控える。
  useEffect(() => {
    if (!novels.data || !novels.dataUpdatedAt || novels.isPlaceholderData || sort !== "newest") return;
    if (take < NOVEL_PAGE_SIZE && total > novelPage * NOVEL_PAGE_SIZE + items.length) return;
    writeListSnapshot(NOVEL_SNAPSHOT_KEY, {
      page: novelPage,
      data: novels.data,
    } satisfies NovelSnapshot);
  }, [novels.data, novels.dataUpdatedAt, novels.isPlaceholderData, sort, take, total, novelPage, items.length]);
  return (
    <section aria-label={T.novel.sectionAria}>
      {/* 見出し文字は置かず、並び替え・取り込み・新規作成を1行に並べる。
          取り込みはアイコンだけにし、名前は aria-label / title で示す。 */}
      <div className="mt-4 flex flex-nowrap items-center gap-2">
        <label className="shrink-0 text-sm font-bold whitespace-nowrap" style={{ color: "var(--dim)" }} htmlFor="novel-sort">{T.novel.sortLabel}</label>
        <select
          id="novel-sort"
          value={sort}
          onChange={(e) => { setSort(e.target.value as "newest" | "oldest" | "recently_read" | "gojuon"); resetNovelPage(); setNovelRefreshing(true); }}
          className="mr-auto min-w-0 shrink truncate rounded-full px-3 py-1.5 text-sm font-bold"
          style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
        >
          <option value="newest">{T.novel.sortNewest}</option>
          <option value="oldest">{T.novel.sortOldest}</option>
          <option value="recently_read">{T.novel.sortRecentlyRead}</option>
          <option value="gojuon">{T.novel.sortGojuon}</option>
        </select>
        <button
          type="button"
          onClick={() => setShowImport(true)}
          aria-label={T.novel.importButton}
          title={T.novel.importButton}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
        >
          {/* インポート: トレイへ下向き矢印で取り込む形。 */}
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 3v10" />
            <path d="m7.5 8.5 4.5 4.5 4.5-4.5" />
            <path d="M4 15v3.5A2.5 2.5 0 0 0 6.5 21h11A2.5 2.5 0 0 0 20 18.5V15" />
          </svg>
        </button>
        {/* キャラが居ない間は、グループタブの「追加」と同様に
            「新規作成」をグレーアウトする（メインキャラを選べないため）。 */}
        <button
          type="button"
          disabled={createDisabled}
          onClick={() => go({ kind: "novel-create" })}
          className="shrink-0 rounded-full px-3 py-2 text-sm font-bold whitespace-nowrap text-white disabled:opacity-50"
          style={{ background: "var(--accent-bg)" }}
        >
          {T.novel.createButton}
        </button>
      </div>
      {showImport && <NovelImportSheet onClose={() => setShowImport(false)} />}
      {novels.isError && (
        <p className="mt-4 text-sm font-bold" style={{ color: "var(--danger)" }}>{T.novel.listLoadFailed}</p>
      )}
      {/* 初回読み込み中は、他の一覧と同じ読み込み表示を中央に出す。
          ボタン・並び替えは先に操作できる。前回の一覧が
          ある時はそれを裏に見せ、表に「読み込み中」を重ねる。 */}
      {!novels.data && !novels.isError && <LoadingIndicator label={T.common.loadingList} />}
      <div className="relative">
      {novels.data && items.length === 0 && (
        <p className="mt-6 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {(novels.data?.has_characters ?? hasCharacters) === false ? T.novel.emptyNoCharacters : T.novel.empty}
        </p>
      )}
      {/* 一覧は Kindle のライブラリのように、縦長（2:3）の表紙を
          3列グリッドで並べる。表紙が無い作品は、本の形に白字でタイトルを
          載せた表紙風プレースホルダ（PlaceholderCover）を同じ大きさで
          置く。タイトルと状態は表紙の下にも出して判別できるようにする。 */}
      <div className="mt-3 grid grid-cols-3 gap-x-3 gap-y-5">
        {pageItems.map((n) => (
          <button
            key={n.id}
            type="button"
            onClick={() =>
              // 一覧からタップした時は、執筆が始まった作品でも本文へ
              // 直行せず、必ず作品ページを開く。
              go({ kind: "novel", novelId: n.id })
            }
            // novel-list-cell: タップ時の色変化だけ無くす（押下
            // アニメーションは従来通り。theme.css 参照）。
            className="novel-list-cell relative min-w-0 text-left"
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
            {(n.status !== "done" || n.awaiting_confirmation) && (
              <span className="mt-1 flex flex-wrap items-center gap-1">
                {n.status !== "done" && statusBadge(n.status)}
                {n.awaiting_confirmation && awaitingConfirmationBadge()}
              </span>
            )}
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
              <span className="block text-xs font-bold" style={{ color: "var(--accent)" }}>
                {T.novel.authWaitList(waitEngineName(n.work_engine), n.work_engine === "gemini")}
              </span>
            )}
            {n.work_status === "rate_wait" && (
              <span className="block text-xs font-bold" style={{ color: "var(--gold)" }}>
                {T.novel.rateWaitList(n.work_resume_at ? formatNextRun(n.work_resume_at) : "", waitEngineName(n.work_engine))}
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
      <PageNav page={safeNovelPage} pageCount={novelPageCount} total={total} onChange={changeNovelPage} />
      <ListRefreshOverlay show={novelRefreshing && !!novels.data} />
      </div>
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
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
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
            style={{ background: "var(--accent-bg)" }}
          >
            {importM.isPending ? T.novel.importImporting : T.novel.importSubmit}
          </button>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ 新規作成

function SkipPolishOption({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-start gap-2">
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} className="mt-0.5 h-5 w-5 shrink-0" />
      <span>
        <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>{T.novel.skipPolish}</span>
        <span className="mt-0.5 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.skipPolishDesc}</span>
      </span>
    </label>
  );
}

export function NovelCreateView({ go, back }: { go: (v: View) => void; back: () => void }) {
  const queryClient = useQueryClient();
  // キャラ選択の一覧は全件取得（listHome）を待たず、最終表示順のまま
  // 小さな単位で取得して届いた分から表示する（個人タブと同じ方式）。
  // 一覧のキャッシュが既にあればそれをそのまま使う。
  const [characters, setCharacters] = useState<Home["characters"]>(() => {
    const cached = queryClient.getQueryData<Home>(["home"]);
    return cached?.characters ?? [];
  });
  const [categories, setCategories] = useState<Home["categories"]>(() => {
    const cached = queryClient.getQueryData<Home>(["home"]);
    return cached?.categories ?? [];
  });
  const [charactersComplete, setCharactersComplete] = useState(
    () => queryClient.getQueryData<Home>(["home"]) != null,
  );
  const [charactersFailed, setCharactersFailed] = useState(false);
  const [charactersSeq, setCharactersSeq] = useState(0);
  useEffect(() => {
    if (charactersComplete) return;
    let cancelled = false;
    void (async () => {
      try {
        await loadNovelCharacters<Home["characters"][number], Home["categories"]>(
          (offset, limit) => api.listHomeCharacters({ device_key: readerDeviceKey(), offset, limit, sort: "gojuon" }),
          (items, cats) => { setCharacters(items); setCategories(cats); },
          () => cancelled,
        );
        if (!cancelled) {
          setCharactersFailed(false);
          setCharactersComplete(true);
        }
      } catch {
        if (!cancelled) setCharactersFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
    // charactersComplete は取得完了で true になり、再実行は不要。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [charactersSeq]);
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
  // 生成間隔は既定で「都度生成」が選択済みのため、構想レビューを
  // スキップしてもそのまま作成できる（押し直しを要求しない）。
  const [interval, setInterval] = useState<IntervalValue>({ kind: "immediate", minutes: 60, weekdays: [], time: "" });
  const [skipReview, setSkipReview] = useState(false);
  const [skipPolish, setSkipPolish] = useState(false);
  const [engine, setEngine] = useState("");
  const [model, setModel] = useState("");
  const [error, setError] = useState("");
  const [step, setStep] = useState<1 | 2>(1);
  // 自由入力モデルの有効性と、実行可否の赤色警告用の全体設定。
  const [modelValid, setModelValid] = useState(true);
  const globalSettings = useQuery({
    queryKey: ["global-settings"],
    queryFn: () => api.getGlobalSettings({ device_key: readerDeviceKey() }),
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });

  // ---- 入力途中の控え
  // キャラ作成と同じ方式: 画面は即表示し、控えは裏で読み戻して
  // 利用者がまだ触っていない項目だけ復帰する。読み戻しが終わるまでは
  // 保存しないため、空の初期状態で控えを上書きすることはない。
  // 作成が完了したら控えを消す（サーバ側でも一致する控えを消す）。
  const touchedFieldsRef = useRef<Set<string>>(new Set());
  const touch = (field: string) => {
    touchedFieldsRef.current.add(field);
  };
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [draftSettled, setDraftSettled] = useState(false);
  const [draftLoadError, setDraftLoadError] = useState(false);
  const [draftLoadSeq, setDraftLoadSeq] = useState(0);
  const [restored, setRestored] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const draftLoadedRef = useRef(false);
  const draftHadContentRef = useRef(false);
  const submittedRef = useRef(false);
  const submittingRef = useRef(false);
  // 最後に保存できた控えの文字列。読み戻し前は null で、その間は保存しない。
  const lastSavedRef = useRef<string | null>(null);
  const saveSeqRef = useRef(0);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const queuedDraftJsonRef = useRef<string | null>(null);
  const saveNow = (json: string) => {
    if (lastSavedRef.current === null) return;
    if (queuedDraftJsonRef.current === json) return;
    if (queuedDraftJsonRef.current === null && lastSavedRef.current === json) return;
    queuedDraftJsonRef.current = json;
    const seq = ++saveSeqRef.current;
    saveQueueRef.current = saveQueueRef.current.then(async () => {
      try {
        await api.saveNovelInputDraft({ draft_json: json });
        lastSavedRef.current = json;
        if (saveSeqRef.current === seq) queuedDraftJsonRef.current = null;
      } catch {
        // 保存できなくても入力は続けられる。次の入力・画面を離れる
        // 時点で改めて保存を試みる。
        if (saveSeqRef.current === seq) queuedDraftJsonRef.current = null;
      }
    });
  };
  const currentDraft: NovelInputDraft = {
    step,
    characterIds: selected,
    tier,
    targetChars,
    theme,
    seed,
    styleSample,
    style,
    viewpointId,
    interval,
    skipReview,
    skipPolish,
    engine,
    model,
  };
  const draftJson = serializeNovelInputDraft(currentDraft);
  const draftJsonRef = useRef("");
  draftJsonRef.current = draftJson;
  useEffect(() => {
    if (draftLoadedRef.current) return;
    let cancelled = false;
    setDraftLoadError(false);
    api
      .getNovelInputDraft({})
      .then((data) => {
        if (cancelled || draftLoadedRef.current) return;
        draftLoadedRef.current = true;
        const parsed = parseNovelInputDraft(data.draft_json);
        const hasContent = novelInputDraftHasContent(parsed);
        draftHadContentRef.current = hasContent;
        lastSavedRef.current = data.draft_json;
        if (hasContent) {
          const touched = touchedFieldsRef.current;
          if (!touched.has("step") && parsed.characterIds.length > 0) setStep(parsed.step);
          if (!touched.has("selected")) setSelected(parsed.characterIds);
          if (!touched.has("tier")) setTier(parsed.tier);
          if (!touched.has("targetChars")) setTargetChars(parsed.targetChars);
          if (!touched.has("theme")) setTheme(parsed.theme);
          if (!touched.has("seed")) setSeed(parsed.seed);
          if (!touched.has("styleSample")) setStyleSample(parsed.styleSample);
          if (!touched.has("style")) setStyle(parsed.style);
          if (!touched.has("viewpointId")) {
            setViewpointId(parsed.viewpointId);
          }
          if (!touched.has("interval")) setInterval(parsed.interval);
          if (!touched.has("skipReview")) setSkipReview(parsed.skipReview);
          if (!touched.has("skipPolish")) setSkipPolish(parsed.skipPolish);
          if (!touched.has("engine")) setEngine(parsed.engine);
          if (!touched.has("model")) setModel(parsed.model);
          setRestored(true);
        }
        setDraftLoaded(true);
        setDraftSettled(true);
      })
      .catch(() => {
        if (!cancelled) {
          setDraftLoadError(true);
          setDraftSettled(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [draftLoadSeq]);
  // 入力が変わったら少し待ってから保存する（打鍵のたびに送らない）。
  useEffect(() => {
    if (!draftLoaded || submittedRef.current || submittingRef.current) return;
    if (queuedDraftJsonRef.current === null && draftJson === lastSavedRef.current) return;
    const timer = window.setTimeout(() => {
      if (!submittedRef.current && !submittingRef.current) saveNow(draftJsonRef.current);
    }, 500);
    return () => window.clearTimeout(timer);
    // saveNow は ref 経由で最新の控えを読む。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftLoaded, draftJson]);
  // アプリを離れる時（画面が隠れる・ページが閉じる）と、このページを
  // 離れる時は、待ち時間なしでその時点の入力を保存する。
  useEffect(() => {
    const flush = () => {
      if (!submittedRef.current && !submittingRef.current) saveNow(draftJsonRef.current);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flush);
      flush();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 選択キャラが削除されていた場合は、キャラ一覧が揃った時点で外す
  // （物語の種など他の入力はそのまま残す）。
  useEffect(() => {
    if (!charactersComplete) return;
    const ids = new Set(characters.map((c) => c.id));
    setSelected((prev) => {
      const next = prev.filter((id) => ids.has(id));
      return next.length === prev.length ? prev : next;
    });
    // 視点キャラが消えていても未指定に戻さず、作成前に選び直してもらう。
  }, [charactersComplete, characters, draftLoaded]);

  // 長さだけは前回作成した時に選んだ値を引き継ぐ（他の項目は初期値のまま）。
  // 入力途中の控えがある時は控えの長さを優先し、利用者が長さを
  // 変更していた場合もそちらを優先する。
  const createDefaults = useQuery({
    queryKey: ["novel-create-defaults"],
    queryFn: () => api.getNovelCreateDefaults({}),
    refetchOnWindowFocus: false,
  });
  const lengthTouchedRef = useRef(false);
  useEffect(() => {
    const data = createDefaults.data;
    if (!data || !draftSettled || draftHadContentRef.current || lengthTouchedRef.current) return;
    setTier(data.length_tier);
    setTargetChars(data.target_chars != null ? String(data.target_chars) : "");
  }, [createDefaults.data, draftSettled]);

  // ページ切り替え時はスクロールを一番上へ戻す。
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

  const changeViewpoint = (id: number | null) => {
    touch("viewpointId");
    touch("style");
    setStyle(prev => styleAfterViewpointChange(prev, viewpointId, id));
    setViewpointId(id);
  };

  const toggle = (id: number) => {
    touch("selected");
    if (viewpointId === id && selected.includes(id)) changeViewpoint(null);
    setSelected((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 16) return prev;
      return [...prev, id];
    });
  };

  const discardDraft = () => {
    setConfirmDiscard(false);
    setRestored(false);
    touchedFieldsRef.current.clear();
    lengthTouchedRef.current = false;
    draftHadContentRef.current = false;
    const empty = emptyNovelInputDraft();
    setStep(1);
    setSelected(empty.characterIds);
    setTier(createDefaults.data?.length_tier ?? empty.tier);
    setTargetChars(
      createDefaults.data?.target_chars != null ? String(createDefaults.data.target_chars) : "",
    );
    setTheme(empty.theme);
    setSeed(empty.seed);
    setStyleSample(empty.styleSample);
    setStyle(empty.style);
    setViewpointId(empty.viewpointId);
    setInterval(empty.interval);
    setSkipReview(empty.skipReview);
    setSkipPolish(empty.skipPolish);
    setEngine(empty.engine);
    setModel(empty.model);
    setError("");
    saveNow("");
  };

  const viewpointChar = characters.find((c) => c.id === viewpointId && selected.includes(c.id));
  const unresolvedViewpoint = viewpointId != null && !viewpointChar;
  const create = useMutation({
    mutationFn: async () => {
      if (unresolvedViewpoint) throw new Error(T.novel.charactersLoading);
      return await api.createNovel({
        character_ids: selected,
        length_tier: tier,
        target_chars: targetChars.trim() ? Number(targetChars) : null,
        theme,
        seed,
        style_sample: styleSample,
        style_preset: style,
        viewpoint_name: viewpointChar ? viewpointChar.display_name : "",
        skip_review: skipReview,
        skip_polish: skipPolish,
        engine,
        model,
        interval_kind: tier === "scene" ? "immediate" : interval.kind,
        interval_minutes: interval.kind === "minutes" ? interval.minutes : null,
        weekly_weekdays: interval.kind === "weekly" ? interval.weekdays : [],
        weekly_time: interval.kind === "weekly" ? interval.time : "",
      });
    },
    onSuccess: (res) => {
      // 作成が完了した入力は控えから消し、離れる時の保存でも戻さない。
      submittedRef.current = true;
      submittingRef.current = false;
      saveNow("");
      queryClient.invalidateQueries({ queryKey: ["novels"] });
      queryClient.invalidateQueries({ queryKey: ["novel-create-defaults"] });
      go({ kind: "novel", novelId: res.novel_id });
    },
    onError: (e) => {
      submittingRef.current = false;
      setError(errMsg(e, T.novel.createFailed));
    },
  });

  const submit = () => {
    setError("");
    if ((engine === "antigravity" || engine === "claude" || engine === "copilot" || engine === "codex" || engine === "gemini") && (!modelValid || (model !== "" && !isValidModelName(model)))) {
      return setError(T.enginePicker.customRequired);
    }
    if (!selected.length) { setStep(1); return setError(T.novel.errNoCharacter); }
    if (selected.length > 16) return setError(T.novel.errTooManyCharacters);
    if (tier !== "scene" && interval.kind === "weekly" && (!interval.weekdays.length || !interval.time)) {
      return setError(T.novel.errWeekly);
    }
    submittingRef.current = true;
    create.mutate();
  };

  const goNext = () => {
    setError("");
    if (!selected.length) return setError(T.novel.errNoCharacter);
    if (selected.length > 16) return setError(T.novel.errTooManyCharacters);
    touch("step");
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
              onLeft={() => { touch("step"); setStep(1); }}
              rightLabel={create.isPending ? T.novel.creating : T.novel.createSubmit}
              onRight={submit}
              rightDisabled={create.isPending || unresolvedViewpoint || !draftSettled}
            />
          )}
        </div>
      </div>

      {/* 控えの読み戻し中・失敗時の表示。本文の先頭に置くと表示・
          消滅のたびに画面が押し下がるため、画面最下部に固定して出す
          （キャラ作成画面と同じ形）。 */}
      {!draftLoaded && (
        <div
          className="fixed inset-x-0 bottom-0 z-40 px-4"
          style={{ paddingBottom: "calc(0.75rem + var(--host-footer-bottom, 0px))" }}
          role="status"
        >
          <div
            className="mx-auto flex w-full max-w-2xl items-center gap-2 rounded-2xl px-3 py-2.5 shadow-lg"
            style={{ background: "var(--surface-alt)", border: "1px solid var(--border)" }}
          >
            <p className="min-w-0 flex-1 text-sm" style={{ color: draftLoadError ? "var(--danger)" : "var(--dim)" }}>
              {draftLoadError ? T.importSheet.draftLoadFailed : T.importSheet.draftLoading}
            </p>
            {draftLoadError && (
              <button
                type="button"
                onClick={() => setDraftLoadSeq((seq) => seq + 1)}
                className="shrink-0 rounded-full px-4 py-1.5 text-sm font-bold"
                style={{ background: "var(--surface)", color: "var(--text)" }}
              >
                {T.common.reload}
              </button>
            )}
          </div>
        </div>
      )}
      {restored && (
        <div
          className="mt-4 flex items-center gap-2 rounded-2xl px-3 py-2.5"
          style={{ background: "var(--accent-soft)", border: "1px solid var(--accent)" }}
        >
          <p className="min-w-0 flex-1 text-sm font-bold" style={{ color: "var(--accent)" }}>
            {T.importSheet.restoredNotice}
          </p>
          <button
            type="button"
            onClick={() => setConfirmDiscard(true)}
            className="shrink-0 rounded-full px-4 py-1.5 text-sm font-bold"
            style={{ background: "var(--surface)", color: "var(--danger)" }}
          >
            {T.importSheet.discardInput}
          </button>
        </div>
      )}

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
            <div className="mt-3 flex flex-nowrap items-center gap-2">
              <CategoryFilterSelect id="novel-create-category-filter" categories={categories} value={catFilter} onChange={setCatFilter} />
            </div>
          )}
          <p className="mt-2 text-xs font-bold" style={{ color: "var(--dim)" }}>{T.novel.selectedCount(selected.length)}</p>
          {(characters.length === 0 || charactersFailed) && !charactersComplete ? (
            charactersFailed ? (
              <div className="mt-2 flex items-center gap-2">
                <p className="text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>
                <button
                  type="button"
                  onClick={() => { setCharactersFailed(false); setCharactersSeq((seq) => seq + 1); }}
                  className="rounded-full px-4 py-1.5 text-sm font-bold"
                  style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                >
                  {T.common.reload}
                </button>
              </div>
            ) : (
              <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.novel.charactersLoading}</p>
            )
          ) : characters.length === 0 ? (
            <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.novel.mainCharactersEmpty}</p>
          ) : (
            <>
              <CharacterCheckList characters={filtered} selected={selected} onToggle={toggle} ariaLabel={(c) => c.display_name} />
              {!charactersComplete && (
                <p className="mt-2 text-sm" role="status" style={{ color: "var(--dim)" }}>{T.novel.charactersLoading}</p>
              )}
            </>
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
                <input type="radio" name="novel-tier" checked={tier === k} onChange={() => { lengthTouchedRef.current = true; touch("tier"); setTier(k); }} className="h-5 w-5" />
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
            onChange={(e) => { lengthTouchedRef.current = true; touch("targetChars"); setTargetChars(e.target.value); }}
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
            onChange={(e) => { touch("theme"); setTheme(e.target.value); }}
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
            onChange={(e) => { touch("seed"); setSeed(e.target.value); }}
            placeholder={T.novel.seedPlaceholder}
            rows={4}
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
              onChange={(e) => changeViewpoint(e.target.value ? Number(e.target.value) : null)}
              className="rounded-full px-3 py-2 text-sm font-bold"
              style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
            >
              <option value="">{T.novel.viewpointUnspecified}</option>
              {unresolvedViewpoint && (
                <option value={String(viewpointId)} disabled>
                  {charactersComplete ? T.novel.viewpointMissing : charactersFailed ? T.common.loadFailed : T.novel.charactersLoading}
                </option>
              )}
              {characters
                .filter((c) => selected.includes(c.id))
                .map((c) => (
                  <option key={c.id} value={String(c.id)}>{c.display_name}</option>
                ))}
            </select>
          </div>
        </section>

        <section>
          {fieldLabel(T.novel.style)}
          <NovelStyles key={viewpointId ?? "none"} hasViewpoint={viewpointId != null} value={style}
            onChange={k => { touch("style"); setStyle(k); }} />
        </section>

        <section>
          {fieldLabel(T.novel.styleSample)}
          <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.styleSampleDesc}</p>
          <textarea
            aria-label={T.novel.styleSample}
            {...FIELDS.createNovel.style_sample}
            value={styleSample}
            onChange={(e) => { touch("styleSample"); setStyleSample(e.target.value); }}
            rows={5}
            placeholder={T.novel.styleSamplePlaceholder}
            className="mt-2 w-full rounded-3xl px-4 py-3 text-sm leading-relaxed"
            style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
          />
        </section>

        <hr style={{ borderColor: "var(--border)" }} />

        <section>
          {fieldLabel(T.novel.interval)}
          <div className="mt-2">
            <IntervalEditor value={interval} onChange={(v) => { touch("interval"); setInterval(v); }} tier={tier} />
          </div>
        </section>

        <section>
          <label className="flex cursor-pointer items-start gap-2">
            <input type="checkbox" checked={skipReview} onChange={(e) => { touch("skipReview"); setSkipReview(e.target.checked); }} className="mt-0.5 h-5 w-5 shrink-0" />
            <span>
              <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>{T.novel.skipReview}</span>
              <span className="mt-0.5 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.skipReviewDesc}</span>
            </span>
          </label>
        </section>

        <section>
          <SkipPolishOption checked={skipPolish} onChange={v => { touch("skipPolish"); setSkipPolish(v); }} />
        </section>

        <section>
          {fieldLabel(T.novel.aiSetting)}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <select
              aria-label={T.novel.aiSetting}
              value={engine}
              onChange={(e) => { touch("engine"); touch("model"); setEngine(e.target.value); setModel(e.target.value === "claude" ? "sonnet" : e.target.value === "antigravity" || e.target.value === "copilot" || e.target.value === "codex" || e.target.value === "gemini" ? "auto" : ""); }}
              className="rounded-full px-3 py-2 text-sm font-bold"
              style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
            >
              <NovelAiEngineOptions />
            </select>
            {(engine === "antigravity" || engine === "claude" || engine === "copilot" || engine === "codex" || engine === "gemini") && (
              <ModelPicker
                engine={engine as "antigravity" | "claude" | "copilot" | "codex" | "gemini"}
                value={model || (engine === "antigravity" || engine === "copilot" || engine === "codex" || engine === "gemini" ? "auto" : "sonnet")}
                ariaLabel={T.enginePicker.modelLabel}
                onChange={(v) => { touch("model"); setModel(v); }}
                onValidityChange={setModelValid}
                selectClassName="rounded-full px-3 py-2 text-sm font-bold disabled:opacity-50"
                selectStyle={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
              />
            )}
          </div>
          <EngineWarning
            status={globalSettings.data?.engine_status}
            engine={engine || (globalSettings.data?.reply_engine ?? "")}
          />
        </section>

        {error && (
          <p className="text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{error}</p>
        )}
        </>
        )}
      </div>
      {confirmDiscard && (
        <ConfirmSheet
          title={T.importSheet.discardInputConfirmTitle}
          body={T.novel.discardInputConfirm}
          confirmLabel={T.importSheet.discardInputDo}
          onConfirm={discardDraft}
          onCancel={() => setConfirmDiscard(false)}
        />
      )}
    </main>
  );
}

// ------------------------------------------------------------------ 構想の表示

/** 構想の中の開閉項目。構想は特に長くなる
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
        className="collapsible-header flex w-full items-center justify-between gap-2 py-0.5 text-left"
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
 *  おき、確定を判断する材料を一目で見られるようにする。確定後は従来通り「概要」だけが開いた状態で始まる。 */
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
              : d.viewpoint.person === "first"
                ? T.novel.personFirst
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
      {/* なぜこの話にしたか: 構想とは別の枠で出す表示専用の欄。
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
              {s.timeline && <span className="block text-xs" style={{ color: "var(--dim)" }}>{T.novel.sceneTimeline(s.timeline)}</span>}
              {s.source_facts && <span className="block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.sceneSourceFacts(s.source_facts)}</span>}
              {s.narrator_belief && <span className="block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.sceneBelief(s.narrator_belief)}</span>}
              {s.pending_errand && <span className="block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.novel.sceneErrand(s.pending_errand)}</span>}
              {s.character_drive && <span className="block text-xs leading-relaxed">{T.novel.sceneDrive(s.character_drive)}</span>}
              {s.relationship_shift && <span className="block text-xs leading-relaxed">{T.novel.sceneShift(s.relationship_shift)}</span>}
              {s.pace && <span className="block text-xs leading-relaxed">{T.novel.scenePace(s.pace)}</span>}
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
        className="collapsible-header flex w-full items-center justify-between gap-2 rounded-2xl px-1 py-1 text-left"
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
  const queryClient = useQueryClient();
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
      // キャラ設定の見直しが走る場合は、一覧上部の進行中セルへすぐ反映する。
      if (res.linked_review_id != null) {
        queryClient.invalidateQueries({ queryKey: ["pendingReviewApprovals"] });
      }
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
            style={{ background: "var(--accent-bg)" }}
          >
            {submitM.isPending ? T.novel.workReviewSubmitting : T.novel.workReviewSubmit}
          </button>
        )}
        {submitM.isPending && <SendingOverlay label={T.novel.workReviewSubmitting} />}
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

/** 作品ページの表紙枠。枠（2:3・w-48）は画像の
 *  読み込み前から確保し、読み込み中は明滅＋スピナーを出して、完了したら
 *  フェードインで差し替える。タップで原寸の拡大表示を開く。読み込みに
 *  失敗したらタイトル入りのプレースホルダ表紙に落とす。 */
function NovelCoverFrame({
  novelId,
  title,
  coverUrl,
  thumbUrl,
  onExpand,
  widthClass = "w-48",
}: {
  novelId: number;
  title: string;
  coverUrl: string;
  thumbUrl: string | null;
  onExpand: () => void;
  widthClass?: string;
}) {
  const src = thumbUrl ?? coverUrl;
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  if (failed) return <PlaceholderCover title={title} size="lg" className={`${widthClass} shrink-0`} />;
  return (
    <button
      type="button"
      aria-label={T.novel.coverExpandAria(title)}
      onClick={onExpand}
      className={`relative block aspect-[2/3] ${widthClass} shrink-0 cursor-zoom-in overflow-hidden rounded-md`}
      style={{ background: "var(--surface-alt)", border: "1px solid var(--border)" }}
    >
      {!loaded && (
        <span className="absolute inset-0" style={{ background: "var(--surface-alt)" }} aria-hidden="true" />
      )}
      <img
        src={src}
        alt={T.novel.coverAlt(title)}
        draggable={false}
        decoding="async"
        onLoad={(e) => {
          setLoaded(true);
          // 縮小版が無い表紙は、読み込んだ原寸から作って登録する。
          if (!thumbUrl) maybeRegisterCoverThumb(novelId, coverUrl, e.currentTarget);
        }}
        onError={() => setFailed(true)}
        className="absolute inset-0 h-full w-full object-cover"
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
      <div role="status" aria-label={T.common.loadingNovel}>
        <Section title={T.novel.bodyHeading}>
          <div
            className="flex gap-3 rounded-3xl px-4 py-4 sm:gap-4"
            style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
            aria-hidden="true"
          >
            <span className="w-36 shrink-0 sm:w-48">
              <span className="block aspect-[2/3] w-full animate-pulse rounded-md" style={{ background: "var(--surface-alt)", border: "1px solid var(--border)" }} />
              <span className="mt-2 block h-9 w-full animate-pulse rounded-full" style={{ background: "var(--surface-alt)" }} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block h-5 w-3/4 animate-pulse rounded" style={{ background: "var(--surface-alt)" }} />
              <span className="mt-2 block h-4 w-1/2 animate-pulse rounded" style={{ background: "var(--surface-alt)" }} />
              <span className="mt-1.5 block h-4 w-2/3 animate-pulse rounded" style={{ background: "var(--surface-alt)" }} />
              <span className="mt-3 block h-12 w-full animate-pulse rounded-full" style={{ background: "var(--surface-alt)" }} />
              <span className="mt-2 block h-10 w-full animate-pulse rounded-full" style={{ background: "var(--surface-alt)" }} />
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
 *  読み込みでは本文を読まないため）。 */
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
  useClearNovelCompletionNotice(novelId);
  // 段階表示: 上部（タイトル・本文への導線・
  // 表紙の枠）を軽い取得で先に表示して操作できるようにし、残り（構想・
  // 作品メモ・推敲・レビューなど）は並行して取得し、読み込み次第その下へ
  // 表示する。表紙画像自体も枠の中で後からフェードインする。
  const header = useQuery({
    queryKey: ["novel-header", novelId],
    queryFn: () => api.getNovelHeader({ novel_id: novelId }),
    // 開くたびに取り直す。この取得が最終閲覧時刻の更新と完成通知の
    // 消去を担うため、キャッシュで済ませると開いても消えない。
    staleTime: 0,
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
  const [confirmSkip, setConfirmSkip] = useState(false);
  const skipM = useMutation({
    mutationFn: async () => await api.skipNovelStage({ novel_id: novelId }),
    onSuccess: () => {
      setConfirmSkip(false);
      mutationOpts.onSuccess();
    },
    onError: mutationOpts.onError,
  });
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
  // 作品メモの表示切り替え: 確定前メモ（凍結版）が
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
      queryClient.removeQueries({ queryKey: ["novels"], type: "inactive" });
      clearListSnapshot(NOVEL_SNAPSHOT_KEY);
      clearListSnapshot("last-read-novel");
      clearListSnapshot("novel-completion-notices");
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
  const [includeDevelopment, setIncludeDevelopment] = useState(false);
  useEffect(() => setIncludeDevelopment(false), [novelId]);
  const exportJsonM = useMutation({
    // 表紙が設定されている作品では、サーバが返した cover_url から画像を
    // 取得して base64 化し、JSON の cover フィールドへ埋め込んでから
    // 保存する（サーバ側の blobs には読み取りAPIが無いため、キャラ情報
    // 出力と同じく画面側で画像実体を取得する）。表紙の取得に失敗したら
    // 表紙なしで保存せず、エラーとして知らせる。埋め込むかどうかは
    // 「JSONに表紙画像を埋め込む」チェックで選べる。
    mutationFn: async (includeCover: boolean) => {
      const res = await api.exportNovelJson({ novel_id: novelId, include_development: includeDevelopment });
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
  // 中に表示する（修正: 上部だけだと押しても無反応に見えた）。
  const [rePolishError, setRePolishError] = useState("");
  const rePolishM = useMutation({
    mutationFn: async (automatic: boolean) =>
      await api.requestRePolish({
        novel_id: novelId,
        automatic,
        instruction: automatic ? "" : rePolishText,
        chapter_no: !automatic && rePolishChapter > 0 ? rePolishChapter : null,
      }),
    onSuccess: (_, automatic) => {
      if (!automatic) {
        setRePolishText("");
        setRePolishChapter(0);
      }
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
  // 作品メモの編集ボタンは確定後も表示する（メモの確定前／
  // 確定後分離に伴う変更）: 確定後は表示・編集の対象が確定後メモになり、
  // 執筆中のメモの書き換えがそのまま生成に使われる。確定前メモは凍結
  // されて別枠（確定時のメモ）で読み取り専用表示するため、編集しても
  // 凍結側は書き変わらない。「執筆開始後は編集ボタンを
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
  // 本文欄の説明文は、長さ区分（完成時は文字数つき）だけにする。
  // 登場キャラは下の構想に書いてあるため、上部にも本文欄にも出さない。
  const bodyDesc = tierLabel(head.length_tier, head.status, head.body_chars);

  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-10">
      {/* 戻るボタン＋作品タイトルは固定ヘッダー:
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
            <button type="button" onClick={() => titleM.mutate()} disabled={!titleDraft.trim() || titleM.isPending} className="shrink-0 rounded-full px-3 py-1.5 text-sm font-bold text-white disabled:opacity-50" style={{ background: "var(--accent-bg)" }}>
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
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[22px] leading-none font-bold"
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

      {/* 本文と表紙は連結して1つの枠にする。
          左に表紙（タップで原寸拡大）と「表紙を設定」ボタン、右に
          タイトル・長さ区分・シーン数・最後に読んだ章と「本文を読む」
          「生成設定」を置く。スマホ幅では表紙を少し小さくして横並びを
          保ち、右列が潰れないようにする。 */}
      <Section title={T.novel.bodyHeading}>
        <div className="flex gap-3 rounded-3xl px-4 py-4 sm:gap-4" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
          <div className="w-36 shrink-0 sm:w-48">
            {head.cover_url ? (
              // 枠は先に確保し、画像は読み込み次第フェードインする。
              // タップで原寸の拡大表示を開く。
              <NovelCoverFrame
                key={head.cover_thumb_url ?? head.cover_url}
                novelId={head.id}
                title={head.title || T.novel.untitled}
                coverUrl={head.cover_url}
                thumbUrl={head.cover_thumb_url}
                onExpand={() => setShowCoverFull(true)}
                widthClass="w-full"
              />
            ) : (
              <PlaceholderCover title={head.title || T.novel.untitled} size="lg" className="w-full" />
            )}
            <button
              type="button"
              onClick={() => setShowCover(true)}
              disabled={!data}
              className="mt-2 w-full rounded-full px-3 py-2 text-sm font-bold disabled:opacity-50"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              {T.novel.coverSetButton}
            </button>
            {(header.data?.work_kind === "cover" || data?.work?.kind === "cover") && (
              <p className="mt-2 text-xs leading-relaxed" role="status" style={{ color: "var(--info)" }}>
                {T.novel.coverGenerating}
              </p>
            )}
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="font-display text-lg font-black break-words" style={{ color: "var(--text)" }}>
              {head.title || T.novel.untitled}
            </h3>
            <p className="mt-1.5 text-sm" style={{ color: "var(--dim)" }}>
              {bodyDesc}
            </p>
            {head.total_scenes > 0 && (
              <p className="mt-0.5 text-sm" style={{ color: "var(--dim)" }}>
                {T.novel.progress(doneScenes, head.total_scenes)}
              </p>
            )}
            {doneScenes > 0 && (
              <>
                <p className="mt-1 text-sm font-bold" style={{ color: "var(--text)" }}>
                  {T.novel.lastReadChapter(lastReadChapterLabel)}
                </p>
                <button
                  type="button"
                  onClick={() => go({ kind: "novel-toc", novelId, from: "novel" })}
                  className="mt-3 w-full rounded-full px-4 py-3 font-display text-base font-black text-white"
                  style={{ background: "var(--accent-bg)" }}
                >
                  {T.novel.readBodyButton}
                </button>
                <button
                  type="button"
                  onClick={() => setShowGenSettings(true)}
                  disabled={!data}
                  className="mt-2 w-full rounded-full px-4 py-2.5 text-sm font-bold disabled:opacity-50"
                  style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                >
                  {T.novel.genSettingsButton}
                </button>
              </>
            )}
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
                    style={{ background: "var(--accent-bg)" }}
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
            ? T.novel.workAuthWait(novelWorkLabel(data.work), waitEngineName(data.work.engine), data.work.engine === "gemini")
            : data.work.status === "rate_wait"
              ? T.novel.workRateWait(novelWorkLabel(data.work), data.work.resume_at ? formatNextRun(data.work.resume_at) : "", waitEngineName(data.work.engine))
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
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" onClick={() => retryM.mutate()} disabled={retryM.isPending} className="rounded-full px-4 py-2 text-sm font-bold text-white disabled:opacity-50" style={{ background: "var(--danger)" }}>
                {T.novel.retryButton}
              </button>
              {novel.skip_available && (
                <button type="button" onClick={() => setConfirmSkip(true)} disabled={skipM.isPending} className="rounded-full px-4 py-2 text-sm font-bold disabled:opacity-50" style={{ background: "var(--surface)", color: "var(--danger)", border: "1px solid var(--danger)" }}>
                  {T.novel.skipButton}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {!novel.needs_attention && novel.retry_wait && (
        <div className="mt-3 rounded-2xl px-4 py-3" style={{ background: "var(--accent-soft)" }} role="status">
          <p className="text-sm font-bold" style={{ color: "var(--accent)" }}>
            {T.novel.retryWait}: {novel.fail_target}
            {novel.next_run_at ? `（${formatNextRun(novel.next_run_at)}）` : ""}
          </p>
          {/* 生成をキャンセルした時は、同じ工程から再開できるよう
              再試行ボタンを出す（間隔待ちの再試行待ちには出さない）。 */}
          {novel.fail_reason === "cancelled" && !data.work && (
            <button type="button" onClick={() => retryM.mutate()} disabled={retryM.isPending} className="mt-2 rounded-full px-4 py-2 text-sm font-bold text-white disabled:opacity-50" style={{ background: "var(--accent-bg)" }}>
              {T.novel.retryButton}
            </button>
          )}
        </div>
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
          <button type="button" onClick={() => confirmPlanM.mutate()} disabled={locked || confirmPlanM.isPending} className="rounded-full px-5 py-2.5 font-bold text-white disabled:opacity-50" style={{ background: "var(--accent-bg)" }}>
            {confirmPlanM.isPending ? T.novel.confirming : T.novel.confirmPlanButton}
          </button>
        )}
        {(novel.status === "waiting" || novel.status === "writing") && (
          <>
            <button type="button" onClick={() => generateNowM.mutate()} disabled={!!data.work || generateNowM.isPending} className="rounded-full px-4 py-2 text-sm font-bold text-white disabled:opacity-50" style={{ background: "var(--accent-bg)" }}>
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
          <button type="button" onClick={() => resumeM.mutate()} disabled={resumeM.isPending} className="rounded-full px-4 py-2 text-sm font-bold text-white" style={{ background: "var(--accent-bg)" }}>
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
                style={{ background: "var(--accent-bg)" }}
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
              style={{ background: "var(--accent-bg)" }}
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

      {/* 文体見本は未設定でも常時表示する。
          見本で何を参考にして本文がどう変化するかと、目安の文字数を
          説明として併記する。編集は「作品の設定」から行い、完成後は
          変更できない。 */}
      {novel.style_design && (
        <CollapsibleSection title={T.novel.styleDesignHeading} defaultOpen={infoDefaultOpen}>
          <p className="text-sm leading-relaxed whitespace-pre-wrap" style={{ color: "var(--text)" }}>{novel.style_design}</p>
        </CollapsibleSection>
      )}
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
          novel.skip_polish && novel.status === "done" ? (
            <div>
              <p className="text-sm" style={{ color: "var(--dim)" }}>{T.novel.polishSkipped}</p>
              <button
                type="button"
                onClick={() => {
                  setRePolishError("");
                  rePolishM.mutate(true);
                }}
                disabled={rePolishM.isPending || data.work != null || novel.needs_attention}
                className="mt-2 rounded-full px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
                style={{ background: "var(--accent-bg)" }}
              >
                {T.novel.autoPolish}
              </button>
              {rePolishError && rePolishM.variables && (
                <p className="mt-2 text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{rePolishError}</p>
              )}
            </div>
          ) : (
            <p className="text-sm" style={{ color: "var(--dim)" }}>{T.novel.polishEmpty}</p>
          )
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
                  ? T.novel.rePolishBlockedAuthWait(novelWorkLabel(data.work), waitEngineName(data.work.engine), data.work.engine === "gemini")
                  : data.work.status === "rate_wait"
                    ? T.novel.rePolishBlockedRateWait(novelWorkLabel(data.work), data.work.resume_at ? formatNextRun(data.work.resume_at) : "", waitEngineName(data.work.engine))
                    : T.novel.rePolishBlocked(novelWorkLabel(data.work))}
              </p>
            )}
            <button
              type="button"
              onClick={() => {
                setRePolishError("");
                rePolishM.mutate(false);
              }}
              disabled={(!rePolishText.trim() && rePolishChapter === 0) || rePolishM.isPending || data.work != null}
              className="mt-2 rounded-full px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
              style={{ background: "var(--accent-bg)" }}
            >
              {rePolishChapter > 0 && !rePolishText.trim() ? T.novel.rePolishSubmitChapterOnly : T.novel.rePolishSubmit}
            </button>
            {rePolishError && !rePolishM.variables && (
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
                  <label className="mt-2 flex cursor-pointer items-center gap-2 text-sm font-bold" style={{ color: "var(--text)" }}>
                    <input type="checkbox" checked={includeDevelopment}
                      onChange={(e) => setIncludeDevelopment(e.target.checked)}
                      className="h-5 w-5 shrink-0" style={{ accentColor: "var(--accent)" }} />
                    {T.novel.exportJsonDevelopment}
                  </label>
                  <p className="mt-1.5 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
                    {includeDevelopment ? T.novel.exportJsonWarning : T.novel.exportJsonDesc}
                  </p>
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
      {confirmSkip && (
        <ConfirmSheet
          title={T.novel.skipConfirmTitle}
          body={T.novel.skipConfirmBody}
          confirmLabel={T.novel.skipDo}
          busy={skipM.isPending}
          onCancel={() => setConfirmSkip(false)}
          onConfirm={() => skipM.mutate()}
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
// （章の要約がまだ無い章は、生成済みシーンの要約で代用する）。要約は
// 初期状態では1行だけ表示し、要約行の一番右にある「…」を押した時だけ
// 全文に開く。要約の他の部分をタップすると章の本文ページへ進む。
// 章が無い作品（シーン級など）は全体を1つのまとまりとして扱う。
// 一度でも章を読んだ作品では目次の上に「続きから読む」ボタンを出し、
// 前回見た章の本文へ移動する（縦書きの時は前回見ていたページへ）。
// 本文ページ: 選んだ1章分の生成済み本文だけを読むページ。要約・他の章の
// 情報は出さず、シーン本文を繋げて表示する。固定ヘッダー右上の設定
// ボタンから開く設定ダイアログの「表示オプション」で表示方法を選べる:
// 通常（従来通り）／詳細（シーンの区切り目に
// 「シーンN」の見出しを表示）／JSON（表示中の章の元データをJSON形式の
// まま表示）。選択はデバイスごとにサーバ側（meta）に保存され、その
// デバイスで次に本文ページを開いた時も同じ表示になる（文字の向き・
// フォント・文字サイズ・行間も同じくデバイス別）。
// 本文の上部に小さいボタンで「前の章に戻る」「次の章に進む」（横書きでは「目次」も。縦書きのヘッダーには前後の章ボタンを置かず、章タイトルをタップすると
// 全章のタイトルが並ぶスクロールできる吹き出しが出て、選んだ章の最初へ
// 移動する）、
// 下部で「前の章に戻る」「次の章に進む」を選べ、
// 「作品ページに移動」は下部だけに出す。開いた章は
// 「最後に読んだ章」としてサーバへ記録する。横書き⇄縦書きを
// 切り替えた時は、今のスクロール位置／ページに近い場所から表示する。
// 縦書きではページを移動するたびにページ先頭の文の位置をサーバへ
// 記録し、閉じても「続きから読む」でそのページへ戻れるようにする
// （横書きの位置は記録しない）。
// 固定ヘッダー: 3ページとも、戻るボタン＋
// タイトル（本文ページは章タイトル、目次・作品ページは作品タイトル）の
// 行を sticky にして、スクロールしても常時表示する。
// 次の章（または次のシーン）がまだ出来ていない時は「次の章に進む」の
// 代わりに「次のシーンを生成する」ボタンを出し、押すと生成間隔の
// 設定に関わらずその場で次を生成する（手動生成）。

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

/** 目次ページ・本文ページで共用する作品詳細（本文込み）の取得。
 *  読み方設定はデバイス別に保存されるため device_key を渡す。 */
function useNovelReaderDetail(novelId: number) {
  return useQuery({
    queryKey: ["novel", novelId],
    queryFn: () => api.getNovel({ novel_id: novelId, device_key: readerDeviceKey() }),
    refetchInterval: (q) => {
      if (q.state.data?.work) return 5000;
      if (q.state.data?.novel.status === "done") return false;
      return 15000;
    },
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
  useClearNovelCompletionNotice(novelId);
  const detail = useNovelReaderDetail(novelId);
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
  const units = useMemo(() => (data ? buildReadUnits(data) : []), [data]);
  // 小説の読み上げ: 有効化している状態では
  // 目次の上部に全章の音声生成ボタン、各章のセルにその章の生成・
  // 再生ボタンを出す。
  const novelVoice = useNovelVoiceState(novelId);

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
        <LoadingIndicator label={T.common.loadingNovel} className="flex min-h-[70dvh] flex-col items-center justify-center gap-3" />
      </main>
    );
  }

  const doneTotal = data.scenes.filter((s) => s.status === "done").length;
  // 「続きから読む」: 一度でも章を読んだ作品
  // では目次の上にボタンを出し、押すと前回見た章の本文へ移動する。
  // 縦書きの時は記録済みのページ先頭の文の位置のページから開く
  // （本文ページ側で resume の印を見て復帰する）。読んだかどうかは
  // 最後に開いた時刻・章・ページ位置の記録の有無で判定し、移動先の
  // 章が読めない（未生成等）時はボタンを出さない。
  const lastReadAnchor = data.novel.last_read_anchor;
  const hasRead =
    data.novel.last_read_at != null ||
    data.novel.last_read_chapter_no != null ||
    lastReadAnchor != null;
  const continueChapterNo = data.novel.last_read_chapter_no ?? lastReadAnchor?.chapter_no ?? null;
  const continueUnit = hasRead
    ? units.find((u) => u.chapterNo === continueChapterNo && unitDoneCount(u) > 0)
    : undefined;

  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-10">
      {/* 戻るボタン＋作品タイトルは固定ヘッダー。 */}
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
      {novelVoiceEnabled(novelVoice.data) && (
        <div className="mt-3">
          <NovelVoiceControls
            novelId={novelId}
            novelTitle={novel.title || T.novel.untitled}
            coverUrl={novel.cover_thumb_url ?? novel.cover_url}
            data={novelVoice.data}
          />
        </div>
      )}

      {continueUnit && (
        <button
          type="button"
          aria-label={T.novel.tocContinueReadingAria(
            continueUnit.chapterNo != null ? continueUnit.title : T.novel.tocWholeTitle,
          )}
          onClick={() =>
            go({ kind: "novel-read", novelId, chapterNo: continueUnit.chapterNo, from, resume: true })
          }
          className="mt-3 flex w-full items-center justify-between gap-3 rounded-full px-5 py-3 text-left font-bold"
          style={{ background: "var(--accent-bg)", color: "var(--on-accent)" }}
        >
          <span className="shrink-0">{T.novel.tocContinueReading}</span>
          <span className="min-w-0 truncate text-sm opacity-90">
            {continueUnit.chapterNo != null ? continueUnit.title : T.novel.tocWholeTitle}
          </span>
        </button>
      )}

      {data.work && (
        <p className="mt-3 rounded-2xl px-4 py-2.5 text-sm font-bold" style={{ background: "var(--info-soft)", color: "var(--info)" }} role="status">
          {data.work.status === "auth_wait"
            ? T.novel.workAuthWait(novelWorkLabel(data.work), waitEngineName(data.work.engine), data.work.engine === "gemini")
            : data.work.status === "rate_wait"
              ? T.novel.workRateWait(novelWorkLabel(data.work), data.work.resume_at ? formatNextRun(data.work.resume_at) : "", waitEngineName(data.work.engine))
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
              {novelVoiceEnabled(novelVoice.data) && (
                <span className="mt-2 block">
                  <NovelVoiceControls
                    novelId={novelId}
                    novelTitle={novel.title || T.novel.untitled}
                    coverUrl={novel.cover_thumb_url ?? novel.cover_url}
                    data={novelVoice.data}
                    chapter={novelVoice.data?.chapters.find(
                      (c) => c.chapter_no === u.chapterNo,
                    )}
                  />
                </span>
              )}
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

      {/* 「作品ページに移動」ボタンは置かない:
          一覧からは必ず作品ページを開くようになったため、目次へは作品
          ページからだけ入り、戻るボタンで作品ページへ戻れる。 */}
    </main>
  );
}

/** 本文ページの文字の向き（横書き／縦書き）。 */
type ReaderOrientation = NovelDetail["reader_orientation"];

/** 本文ページのフォント（しっぽり明朝／BIZ UD明朝／クレー One／ゴシック／
 *  丸ゴシック／標準）。小説の本文ページだけに効く。しっぽり明朝・
 *  BIZ UD明朝・クレー One・丸ゴシック（Zen Maru Gothic）は Google Fonts
 *  から選択時に遅延ロードし、初期起動時の再描画やアプリ容量の肥大化を
 *  避ける。標準はアプリ全体の継承。 */
type ReaderFont = NovelDetail["reader_typography"][ReaderOrientation]["font"];
type ReaderTypography = NovelDetail["reader_typography"][ReaderOrientation];
const READER_FONT_FAMILY: Record<ReaderFont, string> = {
  shippori_mincho:
    '"Shippori Mincho", "Hiragino Mincho ProN", "YuMincho", "Yu Mincho", "BIZ UDMincho", "Noto Serif JP", serif',
  biz_ud_mincho:
    '"BIZ UDMincho", "BIZ UDPMincho", "Hiragino Mincho ProN", "YuMincho", "Yu Mincho", "Noto Serif JP", serif',
  klee_one:
    '"Klee One", "Klee", "UD Digi Kyokasho N-R", "Hiragino Maru Gothic ProN", "YuMincho", serif',
  gothic:
    '"Hiragino Sans", "Hiragino Kaku Gothic ProN", "BIZ UDPGothic", "Yu Gothic", "Noto Sans JP", sans-serif',
  maru:
    '"Zen Maru Gothic", "Hiragino Maru Gothic ProN", "M PLUS Rounded 1c", "Yu Gothic", "Noto Sans JP", sans-serif',
  default: "inherit",
};

type ReaderWebFontSpec = {
  cssFamily: string;
  href: string;
};

const READER_WEB_FONT_SPECS: Partial<Record<ReaderFont, ReaderWebFontSpec>> = {
  shippori_mincho: {
    cssFamily: "Shippori Mincho",
    href: "https://fonts.googleapis.com/css2?family=Shippori+Mincho:wght@400;700&display=swap",
  },
  biz_ud_mincho: {
    cssFamily: "BIZ UDMincho",
    href: "https://fonts.googleapis.com/css2?family=BIZ+UDMincho:wght@400;700&display=swap",
  },
  klee_one: {
    cssFamily: "Klee One",
    href: "https://fonts.googleapis.com/css2?family=Klee+One:wght@400;600&display=swap",
  },
  maru: {
    cssFamily: "Zen Maru Gothic",
    href: "https://fonts.googleapis.com/css2?family=Zen+Maru+Gothic:wght@400;700&display=swap",
  },
};

const readerFontLoadPromises = new Map<ReaderFont, Promise<boolean>>();

function ensureGoogleFontsPreconnect() {
  if (typeof document === "undefined" || !document.head) return;
  if (!document.head.querySelector('link[data-reader-font-preconnect="googleapis"]')) {
    const link = document.createElement("link");
    link.rel = "preconnect";
    link.href = "https://fonts.googleapis.com";
    link.dataset.readerFontPreconnect = "googleapis";
    document.head.appendChild(link);
  }
  if (!document.head.querySelector('link[data-reader-font-preconnect="gstatic"]')) {
    const link = document.createElement("link");
    link.rel = "preconnect";
    link.href = "https://fonts.gstatic.com";
    link.crossOrigin = "";
    link.dataset.readerFontPreconnect = "gstatic";
    document.head.appendChild(link);
  }
}

/** 選択された小説本文用Webフォントを遅延ロードする。読み込み完了で true を返す。 */
function ensureReaderWebFontLoaded(font: ReaderFont): Promise<boolean> {
  const spec = READER_WEB_FONT_SPECS[font];
  if (!spec || typeof document === "undefined" || !document.head) {
    return Promise.resolve(false);
  }
  const existing = readerFontLoadPromises.get(font);
  if (existing) return existing;

  const promise = new Promise<boolean>((resolve) => {
    ensureGoogleFontsPreconnect();
    const finish = () => {
      if (!document.fonts?.load) {
        resolve(true);
        return;
      }
      document.fonts
        .load(`400 16px "${spec.cssFamily}"`)
        .then(() => resolve(true))
        .catch(() => resolve(false));
    };

    const existingLink = document.head.querySelector<HTMLLinkElement>(
      `link[data-reader-font="${font}"]`,
    );
    if (existingLink) {
      finish();
      return;
    }

    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = spec.href;
    link.dataset.readerFont = font;
    link.addEventListener("load", finish, { once: true });
    link.addEventListener(
      "error",
      () => {
        readerFontLoadPromises.delete(font);
        link.remove();
        resolve(false);
      },
      { once: true },
    );
    document.head.appendChild(link);
  });

  readerFontLoadPromises.set(font, promise);
  return promise;
}

/** 読み込み中表示（ドット＋文言）。配置は呼び出し側の className / style で決める。
 *  登場・退出とも100msのフェード（LoadingIndicator と同じ）。 */
function ReaderLoading({ className, style }: { className: string; style?: CSSProperties }) {
  const ref = useLoadingFadeOut<HTMLDivElement>();
  return (
    <div ref={ref} className={`loading-fade ${className}`} style={style} role="status" aria-label={T.common.loadingNovel} aria-busy="true">
      <span className="loading-dots" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span className="text-sm font-bold" style={{ color: "var(--dim)" }}>
        {T.common.loadingNovel}
      </span>
    </div>
  );
}

/** 縦書き表示。
 *  本文を writing-mode: vertical-rl で組み、画面いっぱいの枠の横幅に
 *  収まる列数分を1ページとして表示する。進む・戻るは左右の端のタップと
 *  スワイプ／ドラッグ（右へ=次のページ、左へ=前のページ。縦書きの
 *  読み進め方向に合わせ、ページが右へ送られる向き。ドラッグ中は
 *  ページが動きに沿って付いてきて、離すと次のページか元のページへ
 *  スライドして収まる。左右タップ・矢印キーも同じ速さでスライド
 *  する）と、PCでは左右の矢印キー（左=次、右=前）で受け付け、
 *  それ以外の部分のタップは
 *  メニュー（戻る・タイトル・設定）の表示／非表示の
 *  切り替えに使う。タップ領域はホバーでもタップでも色を変えない
 *  （ハイライト無し）。章の最後のページで進むと次の章へ、最初の
 *  ページで戻ると前の章へ移る（で、章の境界も
 *  通常のページ送りと同じスライドで跨げるようにした。前後の章は
 *  表示中に裏で先に組版（実測）しておき、境界の隣には次章の最初の
 *  ページ／前章の最後のページを並べてスライドで見せる。先読みが
 *  終わっていない時は代わりにローディング表示を並べ、跨いだ後に
 *  組版する。作品全体の最初・最後ではそれ以上スライドさせない。
 *  最後のページで次のページへ進む操作（端タップ・矢印キー）を
 *  した時は、中央タップと完全に同じくメニューを出し入れする
 *  （開いている時にもう一度押すと閉じる）。
 *  移り先の章の表示位置は呼び出し側が決める。前の章へ戻った時は
 *  startAtLast でその章の最後のページから表示する）。メニュー表示中は
 *  下部にページ移動スライダーをフェードで出し、スライドで一気に
 *  ページを移動できる（スライダーは右端が最初のページで
 *  左へ進むほど後のページ）。章の始まりには本文の先頭列に「第N章」
 *  の見出しを出す（縦書きの時だけ）。
 *
 *  ページ分けは「列」単位で数える方式。
 *  新方式は、非表示の実測レイヤーで段落（項目）ごとの開始列と列数を
 *  測り、章全体を通した列番号でページを切る。表示するのは現在の
 *  ページ（スライド中は前後のページも）に掛かる項目だけを、列の
 *  境界に正確に合わせて切り取る
 *  （overflow hidden の窓の幅は列幅の整数倍で、窓の外の列は見えない）。
 *  枠の幅・高さ、文字サイズ、行間、フォントが変わったら即座に
 *  ページ数と表示位置を補正し、読み位置（ページ先頭の項目とその中の
 *  割合）を目印に同じ所から表示し直す。 */

/** 縦書きの1項目（段落または見出し）。blankBefore は直前の空行・
 *  区切りとして空ける列数。chapter は章の始まりの「第N章」見出しで、
 *  本文と同じフォント・同じ文字サイズで出す。 */
type VerticalItem = { text: string; heading?: boolean; chapter?: boolean; blankBefore: number };

/** 本文を行単位の項目に分ける。空行は次の項目の blankBefore（空ける
 *  列数）に変える。改行の空きの設定（blankLineMode）で、空行が無い
 *  改行に空行を入れたり、1行の空行を詰めたりする（2行以上空いて
 *  いる所はどの設定でもそのまま。reader-blank-lines.ts 参照）。 */
function verticalItemsFromText(
  text: string,
  blankLineMode: ReaderBlankLineMode,
): VerticalItem[] {
  const items: VerticalItem[] = [];
  let blank = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) {
      blank += 1;
      continue;
    }
    items.push({
      text: line,
      blankBefore:
        items.length === 0 ? 0 : adjustedBlankBefore(blank, blankLineMode),
    });
    blank = 0;
  }
  return items;
}

/** 通常表示でシーン同士を繋ぐ区切り。空行2行分。横書きでは空行2行、縦書き
 *  では空列2列として表示される。詳細表示には使わない。 */
const NORMAL_SCENE_SEPARATOR = "\n\n\n";

/** 読む単位（章）1つ分の縦書き項目列。詳細はシーン見出しつき、通常は
 *  本文そのまま（シーンの境目は空列2列分）。前後の章の先読みでも
 *  同じ作り方を使う。
 *  章の始まりには「第N章」の見出しを置く（縦書きの時だけ。横書きの本文には出さない）。見出しと本文の間は
 *  2列空ける。章が無い作品（全体で1単位）と、読める本文がまだ無い
 *  章では見出しを出さない（後者は空表示を出すため項目列も空にする）。 */
function verticalItemsForUnit(
  unit: ReadUnit,
  displayMode: ReaderDisplayMode,
  blankLineMode: ReaderBlankLineMode,
): VerticalItem[] {
  const doneScenes = unit.scenes.filter((s) => s.status === "done");
  if (doneScenes.length === 0) return [];
  const bodyItems =
    displayMode === "detail"
      ? doneScenes.flatMap((sc, i) => [
          {
            text: T.novel.readerSceneHeading(sc.scene_no),
            heading: true,
            blankBefore: i > 0 ? 1 : 0,
          },
          ...verticalItemsFromText(sc.body, blankLineMode),
        ])
      : verticalItemsFromText(
          doneScenes.map((s) => s.body).join(NORMAL_SCENE_SEPARATOR),
          blankLineMode,
        );
  if (unit.chapterNo == null) return bodyItems;
  const first = bodyItems[0];
  if (first) bodyItems[0] = { ...first, blankBefore: Math.max(2, first.blankBefore) };
  return [
    {
      text: T.novel.readerChapterHeading(unit.chapterNo),
      heading: true,
      chapter: true,
      blankBefore: 0,
    },
    ...bodyItems,
  ];
}

/** 読み位置の目印。横書き⇄縦書きの切り替えで
 *  近い場所から読み続けられるようにし、縦書きではページを移動する
 *  たびにサーバへ記録して、目次ページの「続きから読む」で前回見て
 *  いたページへ戻れるようにする。ページ数は画面寸法・文字サイズ等で
 *  変わるため、位置は「その文が本文のどこだったか」で表す:
 *  itemIndex / charOffset は項目列の中の大体の位置、globalOffset は
 *  項目列を改行で繋いだ本文中での文字位置、snippet はその位置から
 *  の本文の抜粋。復帰時は snippet を本文中から探して位置を特定し
 *  （本文が書き換わって見つからなければ itemIndex / charOffset の
 *  大体の位置へ戻る）。文が改行やページの境目を跨ぐ等で多少ずれる
 *  のは許容する。 */
type ReaderAnchor = {
  itemIndex: number;
  charOffset: number;
  globalOffset: number;
  snippet: string;
  // 縦書きで見ていた章内のページ数（1始まり）と総ページ数。
  // 一覧下部の進捗％を割り出すためにサーバへ一緒に記録する。
  // 横書きの位置から作った目印には付かない。
  page?: number;
  totalPages?: number;
};

/** 目印に持たせる本文の抜粋の長さ（文字数）。 */
const READER_ANCHOR_SNIPPET_LEN = 40;

/** 項目列の中の位置（項目番号＋項目内の文字位置）から目印を作る。 */
function readerAnchorFromItems(
  items: VerticalItem[],
  itemIndex: number,
  charOffset: number,
): ReaderAnchor {
  const idx = Math.min(Math.max(itemIndex, 0), Math.max(items.length - 1, 0));
  const item = items[idx];
  const offset = Math.min(Math.max(charOffset, 0), item?.text.length ?? 0);
  let globalOffset = offset;
  for (let i = 0; i < idx; i++) globalOffset += (items[i]?.text.length ?? 0) + 1;
  // 抜粋は項目列を改行で繋いだ本文の globalOffset から40字分。章全体を
  // 繋がず、対象項目の残りと後続項目から必要な分だけ取る（ページ移動の
  // たびに呼ばれるため）。
  let snippet = (item?.text ?? "").slice(offset, offset + READER_ANCHOR_SNIPPET_LEN);
  for (let i = idx + 1; i < items.length && snippet.length < READER_ANCHOR_SNIPPET_LEN; i++) {
    snippet += ("\n" + (items[i]?.text ?? "")).slice(0, READER_ANCHOR_SNIPPET_LEN - snippet.length);
  }
  return { itemIndex: idx, charOffset: offset, globalOffset, snippet };
}

/** 目印を現在の項目列の中の位置へ解決する。snippet を本文中から探し、
 *  複数見つかったら記録時の globalOffset に最も近いものを選ぶ。
 *  表示オプションの切り替え（シーン見出しの有無）で境目の文がそのまま
 *  見つからない時は、抜粋を短くして探し直す。それでも見つからなければ
 *  記録時の項目番号・文字位置をそのまま使う。 */
function resolveReaderAnchor(
  items: VerticalItem[],
  anchor: ReaderAnchor,
): { itemIndex: number; charOffset: number } | null {
  if (items.length === 0) return null;
  const joined = items.map((i) => i.text).join("\n");
  const toItemPos = (globalPos: number) => {
    let rest = globalPos;
    for (let i = 0; i < items.length; i++) {
      const len = items[i]?.text.length ?? 0;
      if (rest <= len) return { itemIndex: i, charOffset: rest };
      rest -= len + 1;
    }
    const last = items.length - 1;
    return { itemIndex: last, charOffset: items[last]?.text.length ?? 0 };
  };
  const snippet = anchor.snippet;
  if (snippet) {
    const lengths = [snippet.length, 24, 12].filter(
      (len, i, arr) => len > 0 && len <= snippet.length && arr.indexOf(len) === i,
    );
    for (const len of lengths) {
      const needle = snippet.slice(0, len);
      let best = -1;
      let from = 0;
      for (;;) {
        const found = joined.indexOf(needle, from);
        if (found < 0) break;
        if (best < 0 || Math.abs(found - anchor.globalOffset) < Math.abs(best - anchor.globalOffset)) {
          best = found;
        }
        from = found + 1;
      }
      if (best >= 0) return toItemPos(best);
    }
  }
  const idx = Math.min(Math.max(anchor.itemIndex, 0), items.length - 1);
  return {
    itemIndex: idx,
    charOffset: Math.min(Math.max(anchor.charOffset, 0), items[idx]?.text.length ?? 0),
  };
}

/** 項目列を、実測レイヤーが巨大になり過ぎない大きさのまとまりに分ける。
 *  区切りは項目の境界でだけ行う（段落の途中で切らない）。まとまりは
 *  実測のためだけに使い、ページ分けは章全体の列番号で行うため、
 *  まとまりの境目でページが空白になることはない。 */
function segmentVerticalItems(items: VerticalItem[]): VerticalItem[][] {
  const segments: VerticalItem[][] = [];
  let segment: VerticalItem[] = [];
  let chars = 0;
  for (const item of items) {
    const len = [...item.text].length;
    if (segment.length > 0 && chars + len > 4000) {
      segments.push(segment);
      segment = [];
      chars = 0;
    }
    segment.push(item);
    chars += len;
  }
  if (segment.length > 0 || segments.length === 0) segments.push(segment);
  return segments;
}

/** タップ領域の共通クラス。ホバー・タップ・フォーカスで色を一切変えず、
 *  タップ時のハイライトも出さない。キーボード操作の時だけ枠線を出す。
 *  no-press はボタン共通の押下フィードバック（scale）の除外印
 *  （ページ送りは頻繁な操作のため動かさない）。 */
const READER_TAP_CLASS =
  "reader-tap-area no-press absolute cursor-pointer touch-manipulation bg-transparent select-none outline-none hover:bg-transparent active:bg-transparent focus:bg-transparent focus-visible:outline-2 focus-visible:-outline-offset-2";

/** 縦書き本文の上下の余白（px）。下はページ数表示（下端から約18px）と
 *  重ならない範囲でできるだけ詰め、本文を下まで表示する。
 * */
const VERTICAL_PAD_TOP = 28;
const VERTICAL_PAD_BOTTOM = 22;

/** ページ送りのスライド時間（ms）。スワイプ／ドラッグを離した後の
 * 吸着も、左右タップ・矢印キーでの送りも同じ速さにする。 */
const VERTICAL_SLIDE_MS = 240;

/** 全章通しスライダーを引いている間の章切り替えの最小間隔（ms）。
 *  別の章が着地先になったら引いている間でも切り替えてヘッダーと
 *  本文を更新するが、速く引いて章を何度も跨ぐ時に組版が連続して
 *  引く操作が重くならないよう、この間隔で間引く。 */
const SLIDER_CHAPTER_NAV_INTERVAL_MS = 120;

/** ページとページの間に空ける空白（列数。1列＝行間1行分）。
 *  ページ同士を隙間なく並べると、(1) 現在のページの左右の余白分だけ
 *  隣のページの列が枠内にはみ出して見え、(2) スライド開始・終了の
 *  瞬間に隣のページの描画が始まる／終わるのが「隠れていた文字が
 *  出てくる／消える」形で見え、(3) 別ページの文字同士が1列間隔で
 *  詰まって見えた。2.5列分の空白を挟むと
 *  隣のページは止まっている位置では枠の外に完全に出るため、描画の
 *  開始・終了は見えず、スライドで滑らかに入ってくる／出ていく。
 *  空白は左右の余白（最大でも 12px＋列幅の半分）より常に広い。 */
const VERTICAL_PAGE_GAP_COLS = 2.5;

/** 実測した列配置。starts / cols は項目ごとの開始列と列数（章全体を通した
 *  列番号）、totalCols は章全体の列数。 */
type VerticalLayout = { key: string; starts: number[]; cols: number[]; totalCols: number };

/** 項目列の同一性（本文が変わったら測り直すための署名）。 */
function verticalItemsSig(items: VerticalItem[]): string {
  let hash = items.length;
  let chars = 0;
  for (const item of items) {
    chars += item.text.length;
    hash = (hash * 31 + item.blankBefore * 7 + (item.heading ? 1 : 0) + (item.chapter ? 2 : 0)) | 0;
    for (let i = 0; i < item.text.length; i++) {
      hash = (hash * 31 + item.text.charCodeAt(i)) | 0;
    }
  }
  return `${items.length}:${chars}:${hash}`;
}

/** 組版（実測）結果のキャッシュ。章を跨いだ直後に測り直さず即座に
 *  表示できるよう、コンポーネントの外に保持する（前後の章の先読みも
 *  ここへ入れる）。キーは文字サイズ・フォント・行間・枠の高さ・本文の
 *  署名を含むため、条件が変われば自然に測り直しになる。 */
const verticalLayoutCache = new Map<string, VerticalLayout>();
function cacheVerticalLayout(layout: VerticalLayout) {
  verticalLayoutCache.set(layout.key, layout);
  while (verticalLayoutCache.size > 16) {
    const oldest = verticalLayoutCache.keys().next().value;
    if (oldest === undefined) break;
    verticalLayoutCache.delete(oldest);
  }
}

/** 実測した列配置の総ページ数（1ページの列数で割る）。 */
function verticalTotalPages(layout: VerticalLayout, colsPerPage: number): number {
  return Math.max(1, Math.ceil(layout.totalCols / colsPerPage));
}

/** 指定した列を含む項目の番号（列より後ろに項目が無ければ最後の項目）。 */
function verticalItemIndexAtCol(layout: VerticalLayout, col: number, itemCount: number): number {
  const idx = layout.starts.findIndex((start, i) => start + (layout.cols[i] ?? 1) > col);
  return idx < 0 ? itemCount - 1 : idx;
}

/** 項目列の実測用まとまりと署名（現在の章・前後の章で共通）。項目列が
 *  同じ間は作り直さない（署名は本文全体のハッシュのため）。 */
function useVerticalItemsMeta(
  items: VerticalItem[] | null,
): { segments: VerticalItem[][]; sig: string } | null {
  return useMemo(
    () =>
      items ? { segments: segmentVerticalItems(items), sig: verticalItemsSig(items) } : null,
    [items],
  );
}

/** 非表示の実測レイヤー（まとまりごとの子要素）から項目ごとの開始列と
 *  列数を測る。項目数が合わなければ null。 */
function measureVerticalLayout(
  root: HTMLElement,
  itemCount: number,
  pitch: number,
  key: string,
): VerticalLayout | null {
  const starts = new Array<number>(itemCount).fill(0);
  const cols = new Array<number>(itemCount).fill(1);
  let cumulative = 0;
  let index = 0;
  let maxEnd = 0;
  for (const segmentEl of Array.from(root.children)) {
    const segWidth = (segmentEl as HTMLElement).offsetWidth;
    for (const itemEl of Array.from(segmentEl.children)) {
      const el = itemEl as HTMLElement;
      const itemCols = Math.max(1, Math.round(el.offsetWidth / pitch));
      // 縦書きは右から左へ列が進むため、開始列は右端からの距離で求める。
      const start =
        cumulative + Math.max(0, Math.round((segWidth - (el.offsetLeft + el.offsetWidth)) / pitch));
      starts[index] = start;
      cols[index] = itemCols;
      maxEnd = Math.max(maxEnd, start + itemCols);
      index += 1;
    }
    cumulative += Math.round(segWidth / pitch);
  }
  if (index !== itemCount) return null;
  return { key, starts, cols, totalCols: Math.max(cumulative, maxEnd) };
}

/** 縦書き表示でのみ半角記号を全角形へ置き換える対応表（本文データと
 *  横書き表示は半角のまま）。半角記号は縦書きで横倒しになるため、
 *  全角形にして正立させる。対象はASCII記号32文字と半角の約物・
 *  円記号。英数字の並びの中にある記号（「3.14」「12:30」「50%」
 *  「don't」など）は並びの一部として半角のまま正立させるため、
 *  ここでは変換しない。 */
const VERTICAL_FULLWIDTH_SYMBOLS: Record<string, string> = {
  "!": "！", '"': "＂", "#": "＃", $: "＄", "%": "％", "&": "＆",
  "'": "＇", "(": "（", ")": "）", "*": "＊", "+": "＋", ",": "，",
  "-": "－", ".": "．", "/": "／", ":": "：", ";": "；", "<": "＜",
  "=": "＝", ">": "＞", "?": "？", "@": "＠", "[": "［", "\\": "＼",
  "]": "］", "^": "＾", _: "＿", "`": "｀", "{": "｛", "|": "｜",
  "}": "｝", "~": "～",
  "｡": "。", "｢": "「", "｣": "」", "､": "、", "･": "・", "¥": "￥",
};

function toVerticalFullwidth(text: string): string {
  return text.replace(/[!-\/:-@\[-`{-~｡｢｣､･¥]/g, (ch) => VERTICAL_FULLWIDTH_SYMBOLS[ch] ?? ch);
}

/** 縦書き本文の1項目分の描画。半角のアルファベット・数字は、既定
 *  （text-orientation: mixed）では横倒しになるため、その並びだけを
 *  span で包んで1文字ずつ正立させる（章見出しの
 *  数字と同じく縦中横にはしない）。英数字の間にある . , : ; ' - / & と
 *  末尾の % は並びの一部として一緒に正立させ、「3.14」「12:30」
 *  「50%」のような表記で記号だけ横倒しにならないようにする。
 *  並びの外にある半角記号は全角形へ置き換えて正立させる
 *  （表示だけの変換で、本文データは変えない）。
 *  全角の英数字は既定でも正立するため対象にしない。本文全体へ
 *  text-orientation: upright を掛ける方法は、ーや括弧など日本語の
 *  約物の縦書き字形まで変わる恐れがあるため使わない。 */
function renderVerticalText(text: string) {
  const parts = text.split(/([A-Za-z0-9]+(?:[.,:;'\-/&][A-Za-z0-9]+)*%?)/g);
  if (parts.length === 1) return toVerticalFullwidth(text);
  return parts.map((part, i) =>
    i % 2 === 1 ? (
      <span key={i} style={{ textOrientation: "upright" }}>
        {part}
      </span>
    ) : (
      toVerticalFullwidth(part)
    ),
  );
}

/** 縦書き項目列の描画（表示・実測・ページ数計測で共通）。
 *  firstBlank は、先頭項目の blankBefore（空ける列数）を余白として
 *  付けるかどうか。実測ではまとまりの先頭以外で付け、表示では先頭項目の
 *  位置を開始列で直接合わせるため付けない。 */
function renderVerticalItems(
  segmentItems: VerticalItem[],
  firstBlank: boolean,
  fontSize: number,
  fontFamily: string,
  pitch: number,
) {
  return segmentItems.map((item, i) =>
    item.heading ? (
      <h3
        key={i}
        className="font-display font-black"
        style={{
          // 章見出し（第N章）は本文より濃く出すが、フォントも
          // 文字サイズも本文の設定と同じものを使う（font-display の指定をインラインで上書きする）。
          // 数字が横倒しにならないよう縦中横ではなく1文字ずつ
          // 正立させる。
          color: item.chapter ? "var(--text)" : "var(--dim)",
          fontFamily: item.chapter ? fontFamily : undefined,
          fontSize: item.chapter
            ? fontSize
            : Math.max(12, Math.round(fontSize * 0.875)),
          lineHeight: `${pitch}px`,
          textOrientation: item.chapter ? "upright" : undefined,
          marginBlockStart: i > 0 || firstBlank ? item.blankBefore * pitch : 0,
        }}
      >
        {renderVerticalText(item.text)}
      </h3>
    ) : (
      <p
        key={i}
        style={{
          color: "var(--text)",
          fontSize,
          fontFamily,
          lineHeight: `${pitch}px`,
          marginBlockStart: i > 0 || firstBlank ? item.blankBefore * pitch : 0,
        }}
      >
        {renderVerticalText(item.text)}
      </p>
    ),
  );
}

/** 縦書きレイヤーの共通スタイル（表示・実測・ページ数計測で共通）。 */
function verticalLayerStyle(): CSSProperties {
  return {
    height: "100%",
    width: "max-content",
    writingMode: "vertical-rl",
    paddingTop: VERTICAL_PAD_TOP,
    paddingBottom: VERTICAL_PAD_BOTTOM,
    boxSizing: "border-box",
    // iOS の文字自動拡大（text-size-adjust）を止める。拡大されると
    // 指定した文字サイズより大きく組まれ、列幅や1列の文字数が
    // 実測・ページ分けの前提とずれて端の文字が見切れる。
    WebkitTextSizeAdjust: "100%",
    textSizeAdjust: "100%",
  };
}

/** 空き時間に少しずつ進める作業の予約。requestIdleCallback が無い
 *  環境では短いタイマーで代用する。戻り値は予約の取り消し。 */
function scheduleIdleWork(work: () => void): () => void {
  const w = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (w.requestIdleCallback && w.cancelIdleCallback) {
    const id = w.requestIdleCallback(work, { timeout: 250 });
    return () => w.cancelIdleCallback?.(id);
  }
  const id = setTimeout(work, 30);
  return () => clearTimeout(id);
}

/** 全章通しのページ数を数えるための、章1つ分の計測対象。
 *  version は章の本文の版（生成済みシーンのIDと本文長の並び）で、
 *  本文が変わったら数え直す判定に使う。 */
type VerticalCountUnit = { unitKey: string; version: string; unit: ReadUnit };

/** 全章のページ数を裏で少しずつ数える部品。
 *  縦書きのページ数は全章まとめて表示し、スライダーで別の章まで
 *  一気に移動できるようにするため、各章のページ数が要る。全章を
 *  一度に組版すると重いため、開いた時に空き時間を使って1章ずつ、
 *  章の中でも実測用のまとまり（約4000文字）ごとに分けて測り、
 *  数え終わった章から呼び出し側へ知らせる。数え終わるまでは
 *  呼び出し側が文字数から見積もったページ数で表示する。
 *  文字サイズ・行間・フォント・表示オプション・改行の空き・枠の寸法が
 *  変わったら countKey が変わり、古い計測は捨てて同じく裏で数え直す。
 *  スライダーを操作している間（paused）は新しい計測を始めず、
 *  総ページ数が操作の途中で変わらないようにする。
 *  測った列配置は組版キャッシュへも入れるため、その章を開いた時に
 *  測り直さずに表示できる。 */
function VerticalPageCounter({
  units,
  countedKeys,
  countKey,
  displayMode,
  blankLineMode,
  fontSize,
  fontFamily,
  lineHeight,
  frameH,
  colsPerPage,
  fontEpoch,
  paused,
  onCounted,
}: {
  /** 計測対象の章（読める章だけ。数える順に並べて渡す）。 */
  units: VerticalCountUnit[];
  /** 数え終わった章のキー（countKey と本文の版を含む）の集合。 */
  countedKeys: ReadonlySet<string>;
  /** 組版条件（表示オプション・文字サイズ等・枠寸法）のキー。 */
  countKey: string;
  displayMode: ReaderDisplayMode;
  blankLineMode: ReaderBlankLineMode;
  fontSize: number;
  fontFamily: string;
  lineHeight: number;
  frameH: number;
  colsPerPage: number;
  fontEpoch: number;
  paused: boolean;
  onCounted: (unitKey: string, key: string, pages: number) => void;
}) {
  const pitch = Math.max(1, Math.round(fontSize * lineHeight));
  const fullKey = (u: VerticalCountUnit) => `${countKey}|${u.version}`;
  const pending = units.filter((u) => !countedKeys.has(fullKey(u)));
  const pendingSignature = pending.map((u) => `${u.unitKey}|${u.version}`).join(",");
  const [job, setJob] = useState<{
    unitKey: string;
    version: string;
    countKey: string;
    measureKey: string;
    segments: VerticalItem[][];
    segmentIndex: number;
    starts: number[];
    cols: number[];
    totalCols: number;
    itemCount: number;
  } | null>(null);
  const segmentRef = useRef<HTMLDivElement | null>(null);
  // 予約した空き時間の作業が最新の props で動くよう控えておく
  // （再描画のたびに予約し直すと計測が進まなくなるため）。
  const propsRef = useRef({
    units,
    countedKeys,
    countKey,
    displayMode,
    blankLineMode,
    fontSize,
    fontFamily,
    lineHeight,
    frameH,
    colsPerPage,
    fontEpoch,
    onCounted,
  });
  propsRef.current = {
    units,
    countedKeys,
    countKey,
    displayMode,
    blankLineMode,
    fontSize,
    fontFamily,
    lineHeight,
    frameH,
    colsPerPage,
    fontEpoch,
    onCounted,
  };

  // 次の章の計測を空き時間に始める。組版キャッシュに既にある章は
  // 測り直さずその場で確定させる。
  useEffect(() => {
    if (paused || job || frameH <= 0 || colsPerPage <= 0 || pendingSignature === "") return;
    return scheduleIdleWork(() => {
      const p = propsRef.current;
      const target = p.units.find(
        (u) => !p.countedKeys.has(`${p.countKey}|${u.version}`),
      );
      if (!target) return;
      const key = `${p.countKey}|${target.version}`;
      const items = verticalItemsForUnit(target.unit, p.displayMode, p.blankLineMode);
      if (items.length === 0) {
        p.onCounted(target.unitKey, key, 1);
        return;
      }
      const measureKey = `${p.fontSize}|${p.fontFamily}|${p.lineHeight}|${p.frameH}|${p.fontEpoch}|${verticalItemsSig(items)}`;
      const cached = verticalLayoutCache.get(measureKey);
      if (cached) {
        p.onCounted(target.unitKey, key, verticalTotalPages(cached, p.colsPerPage));
        return;
      }
      setJob({
        unitKey: target.unitKey,
        version: target.version,
        countKey: p.countKey,
        measureKey,
        segments: segmentVerticalItems(items),
        segmentIndex: 0,
        starts: [],
        cols: [],
        totalCols: 0,
        itemCount: items.length,
      });
    });
  }, [paused, job, frameH, colsPerPage, pendingSignature]);

  // 描画したまとまり1つ分を測り、空き時間に次へ進める。まとまりごとに
  // 描画と実測を分けることで、長い章でも操作を止めない。
  useLayoutEffect(() => {
    if (!job || paused) return;
    if (job.countKey !== countKey) {
      setJob(null);
      return;
    }
    const current = propsRef.current.units.find((u) => u.unitKey === job.unitKey);
    if (!current || current.version !== job.version) {
      setJob(null);
      return;
    }
    const segmentEl = segmentRef.current;
    if (!segmentEl) return;
    const segWidth = segmentEl.offsetWidth;
    const starts = [...job.starts];
    const cols = [...job.cols];
    let maxEnd = job.totalCols;
    for (const itemEl of Array.from(segmentEl.children)) {
      const el = itemEl as HTMLElement;
      const itemCols = Math.max(1, Math.round(el.offsetWidth / pitch));
      const start =
        job.totalCols +
        Math.max(0, Math.round((segWidth - (el.offsetLeft + el.offsetWidth)) / pitch));
      starts.push(start);
      cols.push(itemCols);
      maxEnd = Math.max(maxEnd, start + itemCols);
    }
    const totalCols = Math.max(job.totalCols + Math.round(segWidth / pitch), maxEnd);
    const isLast = job.segmentIndex >= job.segments.length - 1;
    return scheduleIdleWork(() => {
      const p = propsRef.current;
      if (isLast) {
        const layout: VerticalLayout = {
          key: job.measureKey,
          starts,
          cols,
          totalCols,
        };
        if (starts.length === job.itemCount) cacheVerticalLayout(layout);
        p.onCounted(
          job.unitKey,
          `${job.countKey}|${job.version}`,
          verticalTotalPages(layout, p.colsPerPage),
        );
        setJob(null);
      } else {
        setJob({
          ...job,
          segmentIndex: job.segmentIndex + 1,
          starts,
          cols,
          totalCols,
        });
      }
    });
  }, [job, paused, countKey, pitch]);

  if (!job) return null;
  const segment = job.segments[job.segmentIndex];
  if (!segment) return null;
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute top-0 left-0 overflow-hidden"
      style={{ height: frameH, width: 1, visibility: "hidden" }}
    >
      <div
        ref={segmentRef}
        style={{ ...verticalLayerStyle(), position: "absolute", top: 0, left: 0 }}
      >
        {renderVerticalItems(segment, job.segmentIndex > 0, fontSize, fontFamily, pitch)}
      </div>
    </div>
  );
}

function VerticalReader({
  items,
  prevItems,
  nextItems,
  fontSize,
  fontFamily,
  fontEpoch: externalFontEpoch = 0,
  lineHeight,
  startAtLast,
  initialAnchor,
  initialPage,
  pageIndicator,
  hidePageIndicator,
  onAnchorChange,
  chromeVisible,
  onToggleChrome,
  onPageInfoChange,
  jumpToPageRef,
  jumpToAnchorRef,
  pageNavRef,
  emptyText,
  onNextChapter,
  onPrevChapter,
}: {
  items: VerticalItem[];
  /** 前後の章の項目列（章の境界をスライドで跨ぐための先読み用。
   *  読める前後の章が無い時は null で、その方向へはスライドしない）。 */
  prevItems: VerticalItem[] | null;
  nextItems: VerticalItem[] | null;
  fontSize: number;
  fontFamily: string;
  fontEpoch?: number;
  lineHeight: number;
  startAtLast: boolean;
  /** 開いた時に表示する読み位置の目印（横書きからの切り替え・
   *  「続きから読む」の復帰先。マウント時の値だけを使い、その文の
   *  あるページから表示する。startAtLast が優先）。 */
  initialAnchor?: ReaderAnchor | null;
  /** 開いた時に表示する章内のページ（0始まり）。全章通しの
   *  スライダーで別の章へ跳んだ時の着地先で、startAtLast や
   *  initialAnchor より優先する。章の実際のページ数を超えていたら
   *  最後のページに丸める（見積もりで跳んだ場合）。 */
  initialPage?: number;
  /** 下部に出すページ数表記（全章通しの現在ページ／総ページ数）。
   *  呼び出し側が全章分のページ数から求めて渡す。 */
  pageIndicator?: { page: number; total: number };
  /** ページ数表記を隠すかどうか（メニュー表示でスライダーが
   *  出ている間は役割が重なるためフェードで消す）。 */
  hidePageIndicator?: boolean;
  /** 現在のページの先頭の文の目印を、ページが確定するたびに知らせる
   *  （横書きへ切り替えた時のスクロール先と、サーバへの記録用）。 */
  onAnchorChange?: (anchor: ReaderAnchor) => void;
  chromeVisible: boolean;
  /** メニュー（ヘッダー等）の表示／非表示を切り替える。中央タップと、
   *  作品全体の最後のページで次のページへ進もうとした時（端タップ・
   *  矢印キー）の両方で、完全に同じ操作として使う。 */
  onToggleChrome: () => void;
  /** 章内の現在ページ・総ページ数を呼び出し側へ知らせる。呼び出し側は
   *  全章分のページ数と合わせて全章通しのページ数を求め、フッターの
   *  スライダーとページ数表記に使う。 */
  onPageInfoChange?: (info: { page: number; totalPages: number }) => void;
  /** フッターのスライダーから指定ページへ跳ぶための受け渡し。 */
  jumpToPageRef?: RefObject<((target: number) => void) | null>;
  /** 読み上げの再生位置へ追随するための受け渡し（目印のあるページへ
   *  即座に移る）。 */
  jumpToAnchorRef?: RefObject<((anchor: ReaderAnchor) => void) | null>;
  /** メニュー表示で本文を縮小した時に生じる左右の余白から、端タップと
   *  同じページ送り（末尾でのメニュー開閉含む）を行うための受け渡し。 */
  pageNavRef?: RefObject<{ next: () => void; prev: () => void } | null>;
  emptyText?: string;
  onNextChapter?: () => void;
  onPrevChapter?: () => void;
}) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const measureRef = useRef<HTMLDivElement | null>(null);
  const prevMeasureRef = useRef<HTMLDivElement | null>(null);
  const nextMeasureRef = useRef<HTMLDivElement | null>(null);
  const [frameSize, setFrameSize] = useState({ w: 0, h: 0 });
  const itemsMeta = useVerticalItemsMeta(items);
  const prevItemsMeta = useVerticalItemsMeta(prevItems);
  const nextItemsMeta = useVerticalItemsMeta(nextItems);
  const segments = itemsMeta?.segments ?? [];
  const prevSegments = prevItemsMeta?.segments ?? null;
  const nextSegments = nextItemsMeta?.segments ?? null;
  const itemsSig = itemsMeta?.sig ?? "";
  // 列幅は文字サイズ×行間を整数pxに丸めて固定する。整数pxなら列幅・
  // 空行の余白・ページ幅・ずらし量が全て整数になり、実測と表示が
  // 一致する。1ページの横幅は列幅の整数倍に揃え、左右には少し
  // 余白を残す。
  const pitch = Math.max(1, Math.round(fontSize * lineHeight));
  const colsPerPage =
    frameSize.w > 0 ? Math.max(1, Math.floor((frameSize.w - 24) / pitch)) : 1;
  const pageWidth = colsPerPage * pitch;
  // ページの窓の左右端に付ける逃げ（px）。窓の切り取り境界を最外列の
  // 箱の端ちょうどに置かず、数px外へずらして、字形が列の箱からはみ出す
  // 分や描画の丸めで端の文字が見切れないようにする。逃げは列の中で
  // 文字の左右に残る余白（(列幅−文字サイズ)/2）より小さく保つため、
  // 窓の外にある隣の列の文字が逃げの範囲へ入って見える事はない。
  const edgeSlack = Math.max(0, Math.min(3, Math.floor((pitch - fontSize) / 2) - 1));
  // 隣のページまでの距離。ページ幅に2.5列分の空白を挟む
  // （VERTICAL_PAGE_GAP_COLS のコメント参照）。スライドで送る量も
  // ドラッグで引ける上限もこの距離になる。
  const pageStep = pageWidth + pitch * VERTICAL_PAGE_GAP_COLS;

  // Webフォントの読み込み完了後に列数が変わる事があるため、完了したら測り直す。
  const [localFontEpoch, setLocalFontEpoch] = useState(0);
  useEffect(() => {
    let cancelled = false;
    document.fonts?.ready.then(() => {
      if (!cancelled) setLocalFontEpoch(1);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const fontEpoch = localFontEpoch + externalFontEpoch;

  // 列配置の実測。枠の高さ・文字サイズ・行間・フォント・本文が変わったら
  // 測り直す（枠の幅だけの変化では列配置は変わらないため測り直さず、
  // 1ページの列数だけが即座に変わる）。
  const measureKeyFor = (meta: { sig: string } | null) =>
    frameSize.h > 0 && meta
      ? `${fontSize}|${fontFamily}|${lineHeight}|${frameSize.h}|${fontEpoch}|${meta.sig}`
      : "";
  const measureKey = measureKeyFor(itemsMeta);
  const prevMeasureKey = measureKeyFor(prevItemsMeta);
  const nextMeasureKey = measureKeyFor(nextItemsMeta);
  const [measured, setMeasured] = useState<VerticalLayout | null>(null);
  // 先読み済み（キャッシュ入り）の章は測り直さず即座に表示する。
  const cachedLayout = (key: string) =>
    key ? (verticalLayoutCache.get(key) ?? null) : null;
  const layout =
    measured && measured.key === measureKey ? measured : cachedLayout(measureKey);
  // 前後の章の先読み組版。測れたらキャッシュへ入れ、境界の隣に
  // そのページを並べられるようにする（測れるまではローディング表示）。
  const [, setPrefetchTick] = useState(0);
  const prevLayout = cachedLayout(prevMeasureKey);
  const nextLayout = cachedLayout(nextMeasureKey);

  // 表示位置（ページ番号）。startAtLast や読み位置の目印（initialAnchor）
  // がある時はページ数が測れるまで表示位置を決めない（最初のページが
  // 一瞬見えてから目的のページへ飛ぶのを防ぐ）。目印はマウント時の
  // 値だけを使い、表示後に変わっても表示位置は動かさない。
  const startAtLastRef = useRef(startAtLast);
  const initialAnchorRef = useRef(initialAnchor ?? null);
  const [pos, setPos] = useState<number | null>(
    initialPage != null
      ? Math.max(0, initialPage)
      : startAtLast || initialAnchor
        ? null
        : 0,
  );
  const totalPages = layout ? verticalTotalPages(layout, colsPerPage) : 1;
  const page = Math.min(Math.max(pos ?? 0, 0), totalPages - 1);
  // 見積もりで跳んだ着地先が章の実際のページ数を超えていたら、
  // 最後のページに確定させる（表示は page 側で既に丸めている）。
  useEffect(() => {
    if (layout && pos != null && pos > totalPages - 1) setPos(totalPages - 1);
  }, [layout, pos, totalPages]);

  // 枠の実寸をそのまま追う。小さい変化も無視しない（無視するとページ幅が
  // 実際の画面幅とずれ、左端に次のページの欠けた文字が見えたり、
  // ページ数が合わなくなったりする）。高さは 100dvh 基準の枠で、
  // ツールバーの出入り等で変わったら測り直して読み位置を補正する。
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const measure = () =>
      setFrameSize((prev) => {
        const w = frame.clientWidth;
        const h = frame.clientHeight;
        return prev.w === w && prev.h === h ? prev : { w, h };
      });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(frame);
    return () => ro.disconnect();
  }, []);

  // 非表示の実測用レイヤーで項目ごとの開始列と列数を測る。
  useLayoutEffect(() => {
    if (!measureKey || layout) return;
    const root = measureRef.current;
    if (!root) return;
    const result = measureVerticalLayout(root, items.length, pitch, measureKey);
    if (result) {
      cacheVerticalLayout(result);
      setMeasured(result);
    }
  }, [measureKey, layout, pitch, items.length]);

  // 前後の章の先読み: 現在の章の組版が終わって
  // 少し置いてから、非表示レイヤーで前後の章も測ってキャッシュへ入れる。
  // 章の境界をスライドで跨ぐ時に、隣のページをすぐ並べられるようにする
  // ため。本文データ自体は作品全体分が取得済みなので、残る待ちは組版
  // だけ。先読みが終わる前に境界へ来た時はローディング表示を並べ、
  // 跨いだ後にその章を組版する。
  const [prefetchArmed, setPrefetchArmed] = useState(false);
  useEffect(() => {
    setPrefetchArmed(false);
    if (!layout) return;
    const timer = setTimeout(() => setPrefetchArmed(true), 500);
    return () => clearTimeout(timer);
  }, [layout, prevMeasureKey, nextMeasureKey]);
  useLayoutEffect(() => {
    if (!prefetchArmed) return;
    let changed = false;
    const targets = [
      { items: prevItems, key: prevMeasureKey, layout: prevLayout, ref: prevMeasureRef },
      { items: nextItems, key: nextMeasureKey, layout: nextLayout, ref: nextMeasureRef },
    ];
    for (const target of targets) {
      if (!target.items || !target.key || target.layout || !target.ref.current) continue;
      const result = measureVerticalLayout(
        target.ref.current,
        target.items.length,
        pitch,
        target.key,
      );
      if (result) {
        cacheVerticalLayout(result);
        changed = true;
      }
    }
    if (changed) setPrefetchTick((t) => t + 1);
  });

  // startAtLast・読み位置の目印がある時の表示位置は、ページ数が
  // 測れてから決める。章の境界をスライドで跨いで来た時や「続きから
  // 読む」で復帰した時に、空白や最初のページが一瞬見えないよう、
  // 描画前に決める。目印の文があるページ（その文がページの途中に
  // 来る場合はそのページ）を表示する。
  useLayoutEffect(() => {
    if (pos != null || !layout) return;
    if (startAtLastRef.current) {
      setPos(totalPages - 1);
      return;
    }
    const anchor = initialAnchorRef.current;
    const resolved = anchor ? resolveReaderAnchor(items, anchor) : null;
    if (resolved) {
      const item = items[resolved.itemIndex];
      const ratio =
        item && item.text.length > 0 ? resolved.charOffset / item.text.length : 0;
      const anchorCol =
        (layout.starts[resolved.itemIndex] ?? 0) +
        ratio * (layout.cols[resolved.itemIndex] ?? 1);
      setPos(
        Math.min(Math.max(Math.floor(anchorCol / colsPerPage), 0), totalPages - 1),
      );
      return;
    }
    setPos(0);
  }, [pos, layout, totalPages, colsPerPage, items]);

  // 読み位置の目印（ページ先頭の項目と、その項目の中の割合）。
  // ページ幅・文字サイズ・行間などが変わったら、この目印から表示位置を
  // 即座に補正する。
  const anchorRef = useRef<{ item: number; ratio: number } | null>(null);
  const settledLayoutRef = useRef("");
  const layoutKey = layout ? `${measureKey}|${colsPerPage}` : "";
  useLayoutEffect(() => {
    if (!layout || pos == null) return;
    const anchorFromPage = (p: number) => {
      if (items.length === 0) return null;
      const col = p * colsPerPage;
      const idx = verticalItemIndexAtCol(layout, col, items.length);
      const start = layout.starts[idx] ?? 0;
      const itemCols = Math.max(1, layout.cols[idx] ?? 1);
      const ratio = Math.min(1, Math.max(0, (col - start) / itemCols));
      return { item: idx, ratio };
    };
    if (settledLayoutRef.current !== layoutKey) {
      const isFirst = settledLayoutRef.current === "";
      settledLayoutRef.current = layoutKey;
      const anchor = anchorRef.current;
      if (!isFirst && anchor && items.length > 0) {
        const idx = Math.min(anchor.item, items.length - 1);
        const anchorCol = (layout.starts[idx] ?? 0) + anchor.ratio * (layout.cols[idx] ?? 1);
        const newPage = Math.min(
          Math.max(Math.floor(anchorCol / colsPerPage), 0),
          totalPages - 1,
        );
        if (newPage !== pos) setPos(newPage);
        anchorRef.current = anchorFromPage(newPage);
        return;
      }
    }
    anchorRef.current = anchorFromPage(page);
  });

  // 現在のページの先頭の文の目印を呼び出し側へ知らせる。横書きへ切り替えた時に近い場所へスクロールする
  // ためと、ページを移動するたびにサーバへ記録して「続きから読む」
  // でこのページへ戻れるようにするため。ページ先頭の列が項目の
  // 途中にある場合は、列数×1列の文字数で大体の文字位置を求める
  // （多少ずれても良い）。同じ目印は繰り返し知らせない。
  const onAnchorChangeRef = useRef(onAnchorChange);
  onAnchorChangeRef.current = onAnchorChange;
  const reportedAnchorKeyRef = useRef("");
  useEffect(() => {
    if (!layout || pos == null || items.length === 0) return;
    const col = page * colsPerPage;
    const idx = verticalItemIndexAtCol(layout, col, items.length);
    const item = items[idx];
    if (!item) return;
    const colsInto = Math.max(0, col - (layout.starts[idx] ?? 0));
    const charsPerCol = Math.max(
      1,
      Math.floor((frameSize.h - VERTICAL_PAD_TOP - VERTICAL_PAD_BOTTOM) / fontSize),
    );
    const charOffset = Math.min(item.text.length, colsInto * charsPerCol);
    // ページ数・総ページ数も進捗％用に記録するため、組版の変化で
    // ページ数だけ変わった時も知らせ直す。
    const key = `${itemsSig}:${idx}:${charOffset}:${page + 1}/${totalPages}`;
    if (reportedAnchorKeyRef.current === key) return;
    reportedAnchorKeyRef.current = key;
    onAnchorChangeRef.current?.({
      ...readerAnchorFromItems(items, idx, charOffset),
      page: page + 1,
      totalPages,
    });
  });

  // フッターのページ移動スライダー用に、現在ページ・総ページ数を
  // 呼び出し側へ知らせる。組版が終わるまでは知らせない（章を跨いだ
  // 直後にスライダーと本文の縮小量が一瞬戻ってしまうのを防ぐため、
  // 前の章の値をそのまま残す）。
  const onPageInfoChangeRef = useRef(onPageInfoChange);
  onPageInfoChangeRef.current = onPageInfoChange;
  useEffect(() => {
    if (!layout || pos == null) return;
    onPageInfoChangeRef.current?.({ page, totalPages });
  }, [layout, pos, page, totalPages]);

  // ページ送りのスライド: スワイプ／ドラッグ
  // 中はページが指・マウスの動きに沿って動き、離した時に十分動いて
  // いれば次のページまで、少ししか動いていなければ元のページへ、
  // 滑らかにスライドして収まる。左右タップ・矢印キーでの送りも同じ
  // 速さ（VERTICAL_SLIDE_MS）でスライドする。スライド中は前後のページ
  // も並べて描画し、止まっている時は現在のページだけを見せる。
  // ページ間には2.5列分の空白（pageStep）があるため、隣のページは
  // 止まった位置では枠の外に完全に出ており、描画の開始・終了が
  // 見える事も、隣の欠けた列が端に見える事もない。
  const [slide, setSlide] = useState<{ dx: number; animate: boolean }>({ dx: 0, animate: false });
  const [sliding, setSliding] = useState(false);
  const slideDxRef = useRef(0);
  const slideBusyRef = useRef(false);
  const slideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (slideTimerRef.current) clearTimeout(slideTimerRef.current);
    },
    [],
  );
  const setSlideDx = (dx: number, animate: boolean) => {
    slideDxRef.current = dx;
    setSlide({ dx, animate });
  };
  // 枠幅が変わったら（回転・ウィンドウリサイズ）スライドを打ち切って
  // 現在のページへ戻す。ページ分けの補正は読み位置の目印側で行う。
  const prevPageStepRef = useRef(pageStep);
  useEffect(() => {
    if (prevPageStepRef.current === pageStep) return;
    prevPageStepRef.current = pageStep;
    if (slideTimerRef.current) clearTimeout(slideTimerRef.current);
    slideTimerRef.current = null;
    slideBusyRef.current = false;
    setSlideDx(0, false);
    setSliding(false);
  }, [pageStep]);

  const animateSlide = (targetDx: number, done: () => void) => {
    if (slideBusyRef.current) return;
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduced || pageWidth <= 0) {
      setSlideDx(0, false);
      setSliding(false);
      done();
      return;
    }
    slideBusyRef.current = true;
    // 先に前後のページを描画してから動かし始める（隣のページが
    // 途中から現れないようにする）。
    setSliding(true);
    requestAnimationFrame(() => {
      setSlideDx(targetDx, true);
      slideTimerRef.current = setTimeout(() => {
        slideTimerRef.current = null;
        slideBusyRef.current = false;
        // ページの確定とずれのリセットを同じ描画で行い、確定後の
        // ページがずれた位置で一瞬見えないようにする。
        done();
        setSlideDx(0, false);
        setSliding(false);
      }, VERTICAL_SLIDE_MS + 30);
    });
  };

  const canGoNext = page < totalPages - 1 || !!onNextChapter;
  const canGoPrev = page > 0 || !!onPrevChapter;
  // direction: 1 = 次のページ（右へ送る）、-1 = 前のページ（左へ送る）。
  // 章の境界でも通常のページ送りと同じスライドで跨ぐ。隣には隣の章の端のページ（先読み未完了なら
  // ローディング表示）を並べてあり、スライドし切ってから章を
  // 切り替える。作品全体の最後のページで進もうとした時（端タップ・
  // 矢印キー）は、中央タップと完全に同じくメニュー（ヘッダー等）を
  // 出し入れする（開いている時にもう一度押すと閉じる）。
  // 最初のページで戻ろうとした時は何も起きない。
  const goPage = (direction: 1 | -1) => {
    if (slideBusyRef.current) return;
    if (direction === 1) {
      if (!canGoNext) {
        // 組版・表示位置が確定する前は最後のページかどうか分からない
        // ため切り替えない。
        if (layout && pos != null) onToggleChrome();
        return;
      }
      if (page < totalPages - 1) animateSlide(pageStep, () => setPos(page + 1));
      else if (nextItems) animateSlide(pageStep, () => onNextChapter?.());
      else onNextChapter?.();
    } else {
      if (!canGoPrev) return;
      if (page > 0) animateSlide(-pageStep, () => setPos(page - 1));
      else if (prevItems) animateSlide(-pageStep, () => onPrevChapter?.());
      else onPrevChapter?.();
    }
  };
  const goNext = () => goPage(1);
  const goPrev = () => goPage(-1);
  const pageNavLatestRef = useRef({ next: goNext, prev: goPrev });
  pageNavLatestRef.current = { next: goNext, prev: goPrev };
  useEffect(() => {
    if (!pageNavRef) return;
    pageNavRef.current = {
      next: () => pageNavLatestRef.current.next(),
      prev: () => pageNavLatestRef.current.prev(),
    };
    return () => {
      pageNavRef.current = null;
    };
  }, [pageNavRef]);
  // ページ移動スライダーで一気に移動する（スライド中でも打ち切って
  // 指定ページへ即座に移る）。組版が終わる前に跳んだ場合は、ページ数が
  // 分かってから最後のページに丸めるため、ここでは下限だけ付ける。
  const jumpToPage = (target: number) => {
    if (slideTimerRef.current) clearTimeout(slideTimerRef.current);
    slideTimerRef.current = null;
    slideBusyRef.current = false;
    setSlideDx(0, false);
    setSliding(false);
    setPos(layout ? Math.min(Math.max(target, 0), totalPages - 1) : Math.max(target, 0));
  };
  if (jumpToPageRef) jumpToPageRef.current = jumpToPage;
  // 読み上げの再生位置の目印があるページへ即座に移る（スライドは
  // 付けない。再生が進むたびに呼ばれるため、同じページなら何もしない）。
  const jumpToAnchor = (anchor: ReaderAnchor) => {
    if (!layout) return;
    const resolved = resolveReaderAnchor(items, anchor);
    if (!resolved) return;
    const item = items[resolved.itemIndex];
    const ratio =
      item && item.text.length > 0 ? resolved.charOffset / item.text.length : 0;
    const anchorCol =
      (layout.starts[resolved.itemIndex] ?? 0) +
      ratio * (layout.cols[resolved.itemIndex] ?? 1);
    const target = Math.min(
      Math.max(Math.floor(anchorCol / colsPerPage), 0),
      totalPages - 1,
    );
    if (target !== page) jumpToPage(target);
  };
  if (jumpToAnchorRef) jumpToAnchorRef.current = jumpToAnchor;

  // PCでは左右の矢印キーでもページ送りする（左=次、右=前。縦書きの
  // 読み進め方向に合わせる）。入力欄や設定ダイアログを開いている時は
  // 反応しない。
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, select, textarea, [contenteditable='true']")) return;
      if (document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      if (e.key === "ArrowLeft") goNext();
      else goPrev();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // スワイプ／マウスドラッグでページを引っ張る（右へ=次、左へ=前）。
  // スマホのタッチとPCのマウス（ペン含む）をポインターイベントで
  // 共通に受け、ドラッグ中はページが動きに沿って付いてくる。離した
  // 時に、十分引いていれば（または勢いよく弾けば）次のページまで
  // スライドし、少ししか動いていなければ元のページへ戻る。移動後の
  // クリック（中央タップ・端タップ）で二重に反応しないよう、直後の
  // クリックは1回だけ握り潰す。
  const suppressClickUntilRef = useRef(0);
  const dragRef = useRef<{ id: number } | null>(null);
  const onPointerDown = (e: PointerEvent) => {
    if (slideBusyRef.current || dragRef.current) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const drag = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      cancelled: false,
      samples: [{ x: e.clientX, t: performance.now() }],
    };
    dragRef.current = drag;
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      if (dragRef.current === drag) dragRef.current = null;
    };
    const move = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== drag.id || drag.cancelled) return;
      const dx = ev.clientX - drag.startX;
      const dy = ev.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) < 6) return;
      drag.moved = true;
      // 縦の動きが明らかに大きい時はページ送りのドラッグではないと
      // みなし、引いていた分を元のページへ戻す。
      if (Math.abs(dy) > Math.abs(dx) * 1.5 && Math.abs(dx) < 48) {
        drag.cancelled = true;
        if (slideDxRef.current !== 0) animateSlide(0, () => {});
        return;
      }
      const now = performance.now();
      drag.samples.push({ x: ev.clientX, t: now });
      drag.samples = drag.samples.filter((s) => now - s.t <= 120);
      // 作品全体の端（最後の章の最後のページで進む向き／最初の章の
      // 最初のページで戻る向き）へはページを一切動かさない（空の方向
      // へのスライド／オーバースクロールをしない）。前後の章がある境界では、通常のページ送りと同じく
      // 指・マウスに沿って隣の章のページが入ってくる。
      let effective = dx;
      if (
        (dx > 0 && page >= totalPages - 1 && !nextItems) ||
        (dx < 0 && page <= 0 && !prevItems)
      ) {
        effective = 0;
      }
      effective = Math.max(-pageStep, Math.min(pageStep, effective));
      if (Math.abs(effective) > 2) setSliding(true);
      setSlideDx(effective, false);
    };
    const finish = (ev: globalThis.PointerEvent, cancelled: boolean) => {
      if (ev.pointerId !== drag.id) return;
      cleanup();
      if (drag.moved) suppressClickUntilRef.current = Date.now() + 500;
      if (cancelled || drag.cancelled || !drag.moved) {
        if (slideDxRef.current !== 0) animateSlide(0, () => {});
        return;
      }
      const dx = ev.clientX - drag.startX;
      const now = performance.now();
      const oldest = drag.samples[0];
      const velocity =
        oldest && now > oldest.t ? (ev.clientX - oldest.x) / (now - oldest.t) : 0;
      const threshold = Math.max(56, pageWidth * 0.18);
      const flickNext = dx > 28 && velocity > 0.45;
      const flickPrev = dx < -28 && velocity < -0.45;
      if ((dx > threshold || flickNext) && canGoNext) goNext();
      else if ((dx < -threshold || flickPrev) && canGoPrev) goPrev();
      else animateSlide(0, () => {});
    };
    const up = (ev: globalThis.PointerEvent) => finish(ev, false);
    const cancel = (ev: globalThis.PointerEvent) => finish(ev, true);
    // setPointerCapture はクリック先を枠へ奪って端タップ・中央タップの
    // クリックが届かなくなるため使わず、動きと離した位置は window で受ける。
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
  };
  const onClickCapture = (e: MouseEvent) => {
    if (Date.now() < suppressClickUntilRef.current) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const tapStyle = {
    background: "transparent",
    WebkitTapHighlightColor: "transparent",
  } as const;

  const renderItems = (segmentItems: VerticalItem[], firstBlank: boolean) =>
    renderVerticalItems(segmentItems, firstBlank, fontSize, fontFamily, pitch);

  const layerStyle = verticalLayerStyle();

  // 指定ページに掛かる項目だけを描画する窓。先頭項目の開始列がページ
  // 先頭より前なら、その分だけ右へずらして前の列を窓の外へ出し、後
  // なら左へずらして右側に空き列を残す。窓の幅は列幅の整数倍に
  // 左右の逃げ（edgeSlack）を足したもので、切り取り境界は最外列の
  // 箱の外にあるため列の途中で切れた文字は見えない。offsetPages は現在のページから
  // 見た位置（次のページは左隣 -1、前のページは右隣 +1）で、スライド
  // 中だけ前後のページも並べる。隣とは2.5列分の空白を空ける。
  const panelStyle = (offsetPages: number): CSSProperties => ({
    width: frameSize.w > 0 ? pageWidth + edgeSlack * 2 : "100%",
    left:
      frameSize.w > 0
        ? Math.floor((frameSize.w - pageWidth - edgeSlack * 2) / 2) + offsetPages * pageStep
        : offsetPages * pageStep,
  });
  const renderPagePanel = (
    pageNum: number,
    offsetPages: number,
    srcItems: VerticalItem[] = items,
    srcLayout: VerticalLayout | null = layout,
    srcTotalPages: number = totalPages,
  ) => {
    if (!srcLayout || pageNum < 0 || pageNum > srcTotalPages - 1) return null;
    const startCol = pageNum * colsPerPage;
    const endCol = startCol + colsPerPage;
    let first = srcLayout.starts.findIndex((s, i) => s + (srcLayout.cols[i] ?? 1) > startCol);
    if (first < 0 || (srcLayout.starts[first] ?? 0) >= endCol) {
      first = -1;
    }
    let last = first;
    if (first >= 0) {
      while (
        last + 1 < srcItems.length &&
        (srcLayout.starts[last + 1] ?? Number.POSITIVE_INFINITY) < endCol
      ) {
        last += 1;
      }
    }
    const firstStartCol = first >= 0 ? (srcLayout.starts[first] ?? startCol) : startCol;
    return (
      <div
        key={pageNum}
        className="absolute inset-y-0 overflow-hidden"
        style={{ ...panelStyle(offsetPages), clipPath: "inset(0px)" }}
      >
        <div
          style={{
            ...layerStyle,
            position: "absolute",
            top: 0,
            right: edgeSlack,
            transform: `translateX(${(startCol - firstStartCol) * pitch}px)`,
          }}
        >
          {first >= 0 ? renderItems(srcItems.slice(first, last + 1), false) : null}
        </div>
      </div>
    );
  };

  // 章の境界の隣に並べるパネル。先読み組版が済んでいれば次章の最初の
  // ページ／前章の最後のページを、済んでいなければローディング表示を
  // 並べる。跨いだ後の組版待ちでも同じ表示を
  // 使う。
  const boundaryPanel = (
    boundaryItems: VerticalItem[] | null,
    boundaryLayout: VerticalLayout | null,
    offsetPages: number,
    pageNumFor: (pages: number) => number,
  ) => {
    if (!boundaryItems) return null;
    if (!boundaryLayout) {
      return (
        <ReaderLoading
          key={`loading-${offsetPages}`}
          className="absolute inset-y-0 flex flex-col items-center justify-center gap-3"
          style={panelStyle(offsetPages)}
        />
      );
    }
    const pages = verticalTotalPages(boundaryLayout, colsPerPage);
    return renderPagePanel(pageNumFor(pages), offsetPages, boundaryItems, boundaryLayout, pages);
  };
  const nextBoundaryPanel = () => boundaryPanel(nextItems, nextLayout, -1, () => 0);
  const prevBoundaryPanel = () =>
    boundaryPanel(prevItems, prevLayout, 1, (pages) => pages - 1);

  // 組版待ちのローディング表示（跨いだ先の章がまだ測れていない時など）。
  // 測り終わるのが速い時は点滅しないよう、少し待ってから出す。
  const [showLoading, setShowLoading] = useState(false);
  const waitingLayout = items.length > 0 && (!layout || pos == null);
  useEffect(() => {
    if (!waitingLayout) {
      setShowLoading(false);
      return;
    }
    const timer = setTimeout(() => setShowLoading(true), 200);
    return () => clearTimeout(timer);
  }, [waitingLayout]);

  const renderMeasureLayer = (
    ref: RefObject<HTMLDivElement | null>,
    layerSegments: VerticalItem[][],
  ) => (
    <div
      ref={ref}
      aria-hidden="true"
      className="pointer-events-none absolute top-0 left-0 overflow-hidden"
      style={{ height: "100%", width: 1, visibility: "hidden" }}
    >
      {layerSegments.map((segmentItems, i) => (
        <div key={i} style={{ ...layerStyle, position: "absolute", top: 0, left: 0 }}>
          {renderItems(segmentItems, i > 0)}
        </div>
      ))}
    </div>
  );

  return (
    <div
      ref={frameRef}
      className="relative h-full w-full overflow-hidden select-none"
      style={{
        // 枠組みは見せない。本文は背景に直接置かれる形にする。
        background: "transparent",
        WebkitTapHighlightColor: "transparent",
        // スワイプをページ移動に使うため、ブラウザのスクロールや
        // 引っ張り更新に横取りさせない。
        touchAction: "none",
      }}
      onPointerDown={onPointerDown}
      onDragStart={(e) => e.preventDefault()}
      onClickCapture={onClickCapture}
    >
      {/* ページの帯。止まっている時は現在のページだけを中央に見せ、
          スライド／ドラッグ中は前後のページも2.5列分の空白を空けて
          左右に並べ、帯ごと指・マウスの動きやスライドに合わせて横へ
          動かす。各ページの窓の幅は列幅の整数倍で、窓の外の列は
          切り取って見せない。 */}
      <div
        className="absolute inset-0"
        style={{
          transform: `translateX(${slide.dx}px)`,
          transition: slide.animate
            ? `transform ${VERTICAL_SLIDE_MS}ms cubic-bezier(0.22, 0.61, 0.36, 1)`
            : "none",
          visibility: pos == null || !layout ? "hidden" : "visible",
          willChange: sliding ? "transform" : undefined,
        }}
      >
        {sliding &&
          (page < totalPages - 1 ? renderPagePanel(page + 1, -1) : nextBoundaryPanel())}
        {renderPagePanel(page, 0)}
        {sliding && (page > 0 ? renderPagePanel(page - 1, 1) : prevBoundaryPanel())}
      </div>
      {/* 項目ごとの開始列と列数を測るための非表示レイヤー（測れたら外す）。
          前後の章の先読み組版も同じ形で、現在の章の組版後少し置いてから
          測る。 */}
      {measureKey && !layout && renderMeasureLayer(measureRef, segments)}
      {prefetchArmed &&
        prevSegments &&
        prevMeasureKey &&
        !prevLayout &&
        renderMeasureLayer(prevMeasureRef, prevSegments)}
      {prefetchArmed &&
        nextSegments &&
        nextMeasureKey &&
        !nextLayout &&
        renderMeasureLayer(nextMeasureRef, nextSegments)}
      {showLoading && waitingLayout && (
        <ReaderLoading className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-3" />
      )}
      {items.length === 0 && emptyText && (
        <p
          className="pointer-events-none absolute inset-0 flex items-center justify-center px-6 text-center text-sm"
          style={{ color: "var(--dim)" }}
        >
          {emptyText}
        </p>
      )}
      {/* 中央（進む・戻るに該当しない部分）のタップでメニューを出し入れする。
          進む・戻るは左右に置き、中央より手前に置く。タップ範囲は
          左右とも画面の約36%（最大216px）まで広げる。中央タップの範囲が残るよう42%を上限にする。 */}
      <button
        type="button"
        aria-label={T.novel.readerChromeToggleAria(chromeVisible)}
        aria-expanded={chromeVisible}
        onClick={onToggleChrome}
        className={`${READER_TAP_CLASS} inset-0 z-10`}
        style={{ ...tapStyle, cursor: "grab" }}
      />
      <button
        type="button"
        aria-label={
          layout && pos != null && !canGoNext
            ? T.novel.readerChromeToggleAria(chromeVisible)
            : T.novel.readerNextPageAria
        }
        aria-expanded={layout && pos != null && !canGoNext ? chromeVisible : undefined}
        onClick={goNext}
        className={`${READER_TAP_CLASS} inset-y-0 left-0 z-20`}
        style={{ ...tapStyle, width: "min(clamp(132px, 36vw, 216px), 42%)" }}
      />
      <button
        type="button"
        aria-label={T.novel.readerPrevPageAria}
        onClick={goPrev}
        className={`${READER_TAP_CLASS} inset-y-0 right-0 z-20`}
        style={{ ...tapStyle, width: "min(clamp(132px, 36vw, 216px), 42%)" }}
      />
      {/* ページ数表記は全章通しの現在ページ／総ページ数（呼び出し側が求めて渡す）。メニュー表示でページ移動
          スライダー（下）が出ている間は役割が重なるため、スライダーの
          フェードインと入れ替わるよう同じ速さでフェードアウトする。
スライダーが出ない作品では表記のまま残す。 */}
      <p
        className="pointer-events-none absolute right-0 bottom-0.5 left-0 z-10 text-center text-xs motion-safe:transition-opacity motion-safe:duration-[250ms] motion-safe:ease-out"
        style={{
          color: "var(--dim)",
          visibility: pos == null || !layout ? "hidden" : "visible",
          opacity: hidePageIndicator ? 0 : 1,
        }}
        aria-live="polite"
        aria-hidden={hidePageIndicator}
      >
        {T.novel.readerPageIndicator(
          pageIndicator?.page ?? page + 1,
          pageIndicator?.total ?? totalPages,
        )}
      </p>
    </div>
  );
}

/** フォント・文字サイズ・行間の保存（向きごと）。成功時はキャッシュ側の
 *  保存済み選択を合わせ、失敗時は手元の上書きを外して保存済みの表示へ戻す。 */
function useReaderTypographyMutation<K extends keyof ReaderTypography>(
  field: K,
  save: (orientation: ReaderOrientation, value: ReaderTypography[K]) => Promise<unknown>,
  callbacks: {
    onSaved: (orientation: ReaderOrientation, patch: Partial<ReaderTypography>) => void;
    onFailed: (orientation: ReaderOrientation, field: K) => void;
  },
) {
  return useMutation({
    mutationFn: async (v: { orientation: ReaderOrientation; value: ReaderTypography[K] }) => {
      await save(v.orientation, v.value);
    },
    onSuccess: (_res, v) =>
      callbacks.onSaved(v.orientation, { [field]: v.value } as Partial<ReaderTypography>),
    onError: (_e, v) => callbacks.onFailed(v.orientation, field),
  });
}

/** 本文ページ設定シートの1行（項目名＋操作部品＋保存失敗の表示）。 */
function ReaderSettingRow({
  id,
  label,
  error,
  children,
}: {
  id: string;
  label: string;
  error: string;
  children: ReactNode;
}) {
  return (
    <>
      <div className="mt-4 flex items-center justify-between gap-3">
        <label htmlFor={id} className="font-display text-sm font-black" style={{ color: "var(--text)" }}>
          {label}
        </label>
        {children}
      </div>
      {error && (
        <p className="mt-3 text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{error}</p>
      )}
    </>
  );
}

const READER_SETTING_SELECT_CLASS =
  "rounded-full px-3 py-2 text-sm font-bold disabled:opacity-50";
const READER_SETTING_SELECT_STYLE = {
  background: "var(--surface)",
  color: "var(--text)",
  border: "1px solid var(--border)",
} as const;

/** 設定シートの選択行（表示オプション・文字の向き・フォント）。 */
function ReaderSettingSelect({
  id,
  label,
  ariaLabel,
  error,
  value,
  disabled,
  onChange,
  children,
}: {
  id: string;
  label: string;
  ariaLabel: string;
  error: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  return (
    <ReaderSettingRow id={id} label={label} error={error}>
      <select
        id={id}
        aria-label={ariaLabel}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className={READER_SETTING_SELECT_CLASS}
        style={READER_SETTING_SELECT_STYLE}
      >
        {children}
      </select>
    </ReaderSettingRow>
  );
}

/** 設定シートのスライダー行（文字サイズ・行間）。 */
function ReaderSettingSlider({
  id,
  label,
  ariaLabel,
  error,
  min,
  max,
  step,
  value,
  valueLabel,
  onChange,
}: {
  id: string;
  label: string;
  ariaLabel: string;
  error: string;
  min: number;
  max: number;
  step: number;
  value: number;
  valueLabel: string;
  onChange: (value: number) => void;
}) {
  return (
    <ReaderSettingRow id={id} label={label} error={error}>
      <span className="flex items-center gap-2">
        <input
          id={id}
          type="range"
          aria-label={ariaLabel}
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
          className="w-24 sm:w-36"
        />
        <span className="w-12 text-right text-sm font-bold" style={{ color: "var(--text)" }}>
          {valueLabel}
        </span>
      </span>
    </ReaderSettingRow>
  );
}

/**
 * 読み上げの再生位置へ本文表示を追随させる。
 * 再生中の塊の先頭文の目印（start_snippet）を本文中から探して塊の
 * 開始位置を求め、塊の中の再生割合で現在位置を補間する（文単位の
 * 正確な対応は音声側に無いため、塊の区切りを基準にした近似）。
 * 横書きはその段落が見える位置へスクロールし、縦書きはその文の
 * あるページへ移る。再生が別の章へ進んだら章も追随する。
 * 位置の更新で本文全体が描き直されないよう、再生位置の購読は
 * この小さいコンポーネントだけに閉じる。
 */
function NovelPlaybackFollower({
  novelId,
  chapterNo,
  orientation,
  displayMode,
  items,
  voiceData,
  articleRef,
  headerRef,
  jumpToAnchorRef,
  onFollowChapter,
}: {
  novelId: number;
  chapterNo: number | null;
  orientation: ReaderOrientation;
  displayMode: ReaderDisplayMode;
  items: VerticalItem[];
  voiceData: NovelVoiceState | undefined;
  articleRef: RefObject<HTMLElement | null>;
  headerRef: RefObject<HTMLDivElement | null>;
  jumpToAnchorRef: RefObject<((anchor: ReaderAnchor) => void) | null>;
  onFollowChapter: (chapterNo: number | null) => void;
}) {
  const player = useVoicePlayer();
  const progress = useVoiceItemProgress();
  const lastBucketRef = useRef("");
  const followedChapterKeyRef = useRef("");
  useEffect(() => {
    if (displayMode === "json") return;
    const key = player.currentKey;
    if (!key) {
      lastBucketRef.current = "";
      return;
    }
    const match = /^novel:(\d+):(\d+):(\d+)$/.exec(key);
    if (!match) return;
    if (Number(match[1]) !== novelId) return;
    const playChapter = Number(match[2]);
    const chunkIndex = Number(match[3]);
    if (playChapter !== (chapterNo ?? 0)) {
      if (followedChapterKeyRef.current !== key) {
        followedChapterKeyRef.current = key;
        onFollowChapter(playChapter === 0 ? null : playChapter);
      }
      return;
    }
    const chapterState = voiceData?.chapters.find(
      (c) => (c.chapter_no ?? 0) === playChapter,
    );
    const chunk = chapterState?.chunks[chunkIndex];
    if (!chapterState || !chunk || items.length === 0) return;
    const joinedLen = items.reduce((sum, i) => sum + i.text.length + 1, 0);
    const totalChars = Math.max(1, chapterState.total_chars);
    const cumBefore = chapterState.chunks
      .slice(0, chunkIndex)
      .reduce((sum, c) => sum + c.chars, 0);
    const resolveGlobal = (snippet: string, approx: number): number => {
      const resolved = resolveReaderAnchor(items, {
        itemIndex: 0,
        charOffset: 0,
        globalOffset: approx,
        snippet,
      });
      if (!resolved) return approx;
      let global = resolved.charOffset;
      for (let i = 0; i < resolved.itemIndex; i++) {
        global += (items[i]?.text.length ?? 0) + 1;
      }
      return global;
    };
    const approxStart = (cumBefore / totalChars) * joinedLen;
    const startGlobal = chunk.start_snippet
      ? resolveGlobal(chunk.start_snippet, approxStart)
      : approxStart;
    const nextChunk = chapterState.chunks[chunkIndex + 1];
    const approxEnd = ((cumBefore + chunk.chars) / totalChars) * joinedLen;
    const endGlobal = nextChunk?.start_snippet
      ? resolveGlobal(nextChunk.start_snippet, approxEnd)
      : Math.min(joinedLen, approxEnd);
    const ratio =
      progress && progress.key === key && progress.durationSec > 0
        ? Math.min(1, Math.max(0, progress.positionSec / progress.durationSec))
        : 0;
    const targetGlobal =
      startGlobal + ratio * Math.max(0, endGlobal - startGlobal);
    // 約120字ごとにだけ表示を動かす（再生位置の更新のたびに
    // スクロール・ページ移動を繰り返さないため）。
    const bucket = `${key}:${orientation}:${Math.floor(targetGlobal / 120)}`;
    if (lastBucketRef.current === bucket) return;
    lastBucketRef.current = bucket;
    let rest = targetGlobal;
    let itemIndex = items.length - 1;
    let charOffset = items[itemIndex]?.text.length ?? 0;
    for (let i = 0; i < items.length; i++) {
      const len = items[i]?.text.length ?? 0;
      if (rest <= len) {
        itemIndex = i;
        charOffset = rest;
        break;
      }
      rest -= len + 1;
    }
    const anchor = readerAnchorFromItems(items, itemIndex, Math.floor(charOffset));
    if (orientation === "vertical") {
      jumpToAnchorRef.current?.(anchor);
      return;
    }
    const article = articleRef.current;
    if (!article) return;
    const els = Array.from(
      article.querySelectorAll<HTMLElement>("[data-reader-item]"),
    );
    let target: HTMLElement | null = null;
    let ratioInItem = 0;
    for (const el of els) {
      const idx = Number(el.dataset.readerItem ?? -1);
      if (idx === itemIndex) {
        target = el;
        const len = items[idx]?.text.length ?? 0;
        ratioInItem = len > 0 ? charOffset / len : 0;
        break;
      }
      if (idx > itemIndex) {
        target = el;
        ratioInItem = 0;
        break;
      }
    }
    if (!target && els.length > 0) {
      target = els[els.length - 1] ?? null;
      ratioInItem = 1;
    }
    if (!target) return;
    const rect = target.getBoundingClientRect();
    const headerBottom = headerRef.current?.getBoundingClientRect().bottom ?? 0;
    const pointY = rect.top + ratioInItem * rect.height;
    // 再生中の文が既に見えている間は動かさない（下部は再生中セル分を空ける）。
    if (pointY >= headerBottom + 8 && pointY <= window.innerHeight - 110) return;
    const lineHeightPx =
      parseFloat(getComputedStyle(target).lineHeight) || rect.height;
    const offsetInItem =
      lineHeightPx > 0
        ? Math.floor((ratioInItem * rect.height) / lineHeightPx) * lineHeightPx
        : ratioInItem * rect.height;
    const delta = rect.top + offsetInItem - (headerBottom + 8);
    const root = document.querySelector<HTMLElement>("[data-generated-space-root]");
    const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? ("auto" as const)
      : ("smooth" as const);
    if (root && root.scrollHeight > root.clientHeight) {
      root.scrollTo({ top: root.scrollTop + delta, behavior });
    } else {
      window.scrollBy({ top: delta, behavior });
    }
  }, [
    player.currentKey,
    progress,
    novelId,
    chapterNo,
    orientation,
    displayMode,
    items,
    voiceData,
    articleRef,
    headerRef,
    jumpToAnchorRef,
    onFollowChapter,
  ]);
  return null;
}

export function NovelReaderView({
  novelId,
  chapterNo,
  from,
  resume,
  atLast,
  restoredOnLaunch,
  back,
  go,
}: {
  novelId: number;
  chapterNo: number | null;
  // "footer" は一覧下部の「最後に読んだ小説」から直接開いた本文。
  // 戻るボタン（back）は目次ではなく一覧ページへ戻り、横書きの
  // 「目次」ボタンだけが目次へ進む。章を移動してもこの区別は保つ。
  from: "list" | "novel" | "footer";
  /** 目次ページの「続きから読む」や一覧下部のセルから来た印。縦書きの
   *  時は記録済みのページ先頭の文の位置のページから開く（横書きは
   *  章の先頭から）。 */
  resume?: boolean;
  /** 縦書きでページ端・スライドで前の章へ戻った印。その章の最後の
   *  ページから開く（前の章ボタン・目次から選んだ時は付かず先頭から）。 */
  atLast?: boolean;
  /** アプリ再開（再読み込み）直後の画面復元で本文へ戻ってきた印。
   *  縦書きの時は、本文だけの表示ではなくヘッダーなど（メニュー）を
   *  出した状態で開く。開いた直後の初期表示にだけ効き、章を移動
   *  した後の開閉は従来の規則（章移動で本文だけに戻す等）に従う。 */
  restoredOnLaunch?: boolean;
  back: () => void;
  go: (v: View) => void;
}) {
  // 戻るボタンの読み上げ名は実際の戻り先に合わせる。
  const backAriaLabel = from === "footer" ? T.novel.backToList : T.novel.tocBackToToc;
  useClearNovelCompletionNotice(novelId);
  const queryClient = useQueryClient();
  const detail = useNovelReaderDetail(novelId);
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
  // 設定ダイアログ（表示オプション）。選択の正はデバイス別のサーバ保存値
  // （data.reader_display_mode）で、変更した直後だけ手元の上書きで即座に
  // 反映する。保存に失敗したら上書きを外して保存済みの表示へ戻す。
  const [settingsOpen, setSettingsOpen] = useState(false);
  // 小説の読み上げ: 設定欄の「音声設定」から
  // 開く設定ウィンドウと、ヘッダーの章の音声生成・再生ボタン。
  const [voiceSettingsOpen, setVoiceSettingsOpen] = useState(false);
  const novelVoice = useNovelVoiceState(novelId);
  const [displayOverride, setDisplayOverride] = useState<ReaderDisplayMode | null>(null);
  const [displayError, setDisplayError] = useState("");
  const setDisplayM = useMutation({
    mutationFn: async (mode: ReaderDisplayMode) => await api.setNovelReaderDisplayMode({ mode, device_key: readerDeviceKey() }),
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
  // 文字の向き（横書き／縦書き）も表示オプションと同じくサーバ保存値が正。
  const [orientationOverride, setOrientationOverride] = useState<ReaderOrientation | null>(null);
  const [orientationError, setOrientationError] = useState("");
  const setOrientationM = useMutation({
    mutationFn: async (orientation: ReaderOrientation) =>
      await api.setNovelReaderOrientation({ orientation, device_key: readerDeviceKey() }),
    onSuccess: (_res, orientation) => {
      setOrientationError("");
      queryClient.setQueryData<NovelDetail>(["novel", novelId], (prev) =>
        prev ? { ...prev, reader_orientation: orientation } : prev,
      );
    },
    onError: () => {
      setOrientationOverride(null);
      setOrientationError(T.novel.readerOrientationSaveFailed);
    },
  });
  // 改行の空き（そのまま／一行空ける／詰める）も同じくサーバ保存値が
  // 正。向きによらず横書き・縦書きの両方に効く。
  const [blankLineOverride, setBlankLineOverride] =
    useState<ReaderBlankLineMode | null>(null);
  const [blankLineError, setBlankLineError] = useState("");
  const setBlankLineM = useMutation({
    mutationFn: async (mode: ReaderBlankLineMode) =>
      await api.setNovelReaderBlankLineMode({
        mode,
        device_key: readerDeviceKey(),
      }),
    onSuccess: (_res, mode) => {
      setBlankLineError("");
      queryClient.setQueryData<NovelDetail>(["novel", novelId], (prev) =>
        prev ? { ...prev, reader_blank_line_mode: mode } : prev,
      );
    },
    onError: () => {
      setBlankLineOverride(null);
      setBlankLineError(T.novel.readerBlankLineSaveFailed);
    },
  });
  // changeDisplayMode / changeOrientation / changeBlankLineMode は、
  // 切り替え前の読み位置の目印を取るために本文データが揃った後
  // （下の方）で定義する。
  // フォント・文字サイズ・行間も同じくサーバ保存値が正（本文ページ
  // だけに効く）。横書き用と縦書き用で別々の値を保持し（デバイス×向き
  // の組み合わせごと）、設定シートで向きを
  // 切り替えるとその向き用の値に切り替わる。変更は表示中の向きの
  // 値として保存し、もう一方の向きには影響しない。
  const [typographyOverride, setTypographyOverride] = useState<
    Partial<Record<ReaderOrientation, Partial<ReaderTypography>>>
  >({});
  const displayMode: ReaderDisplayMode =
    displayOverride ?? data?.reader_display_mode ?? "normal";
  const orientation: ReaderOrientation =
    orientationOverride ?? data?.reader_orientation ?? "vertical";
  const blankLineMode: ReaderBlankLineMode =
    blankLineOverride ?? data?.reader_blank_line_mode ?? "as_is";
  const setTypographyField = (
    orientation: ReaderOrientation,
    patch: Partial<ReaderTypography>,
  ) =>
    setTypographyOverride((prev) => ({
      ...prev,
      [orientation]: { ...prev[orientation], ...patch },
    }));
  const clearTypographyField = (
    orientation: ReaderOrientation,
    field: keyof ReaderTypography,
  ) =>
    setTypographyOverride((prev) => {
      const next: Partial<ReaderTypography> = { ...prev[orientation] };
      delete next[field];
      return { ...prev, [orientation]: next };
    });
  // キャッシュ側の保存済み選択も合わせておく（目次へ戻って開き直した時に、
  // 再取得が終わるまで古い表示にならないように）。画面が使うのは向き別の
  // reader_typography だけなので、互換用の reader_font 等は合わせない
  // （再取得でサーバの値に置き換わる）。
  const updateTypographyCache = (
    orientation: ReaderOrientation,
    patch: Partial<ReaderTypography>,
  ) =>
    queryClient.setQueryData<NovelDetail>(["novel", novelId], (prev) =>
      prev
        ? {
            ...prev,
            reader_typography: {
              ...prev.reader_typography,
              [orientation]: { ...prev.reader_typography[orientation], ...patch },
            },
          }
        : prev,
    );
  const [typographyErrors, setTypographyErrors] = useState<
    Partial<Record<keyof ReaderTypography, string>>
  >({});
  const typographyErrorTexts: Record<keyof ReaderTypography, string> = {
    font: T.novel.readerFontSaveFailed,
    font_size: T.novel.readerFontSizeSaveFailed,
    line_height: T.novel.readerLineHeightSaveFailed,
  };
  const typographyCallbacks = {
    onSaved: (orientation: ReaderOrientation, patch: Partial<ReaderTypography>) => {
      const field = Object.keys(patch)[0] as keyof ReaderTypography;
      setTypographyErrors((prev) => ({ ...prev, [field]: "" }));
      updateTypographyCache(orientation, patch);
    },
    onFailed: (orientation: ReaderOrientation, field: keyof ReaderTypography) => {
      clearTypographyField(orientation, field);
      setTypographyErrors((prev) => ({ ...prev, [field]: typographyErrorTexts[field] }));
    },
  };
  const setFontM = useReaderTypographyMutation(
    "font",
    (orientation, font) =>
      api.setNovelReaderFont({ font, orientation, device_key: readerDeviceKey() }),
    typographyCallbacks,
  );
  const setFontSizeM = useReaderTypographyMutation(
    "font_size",
    (orientation, size) =>
      api.setNovelReaderFontSize({ size, orientation, device_key: readerDeviceKey() }),
    typographyCallbacks,
  );
  const setLineHeightM = useReaderTypographyMutation(
    "line_height",
    (orientation, lineHeight) =>
      api.setNovelReaderLineHeight({
        line_height: lineHeight,
        orientation,
        device_key: readerDeviceKey(),
      }),
    typographyCallbacks,
  );
  const changeTypography = <K extends keyof ReaderTypography>(
    field: K,
    mutation: ReturnType<typeof useReaderTypographyMutation<K>>,
    value: ReaderTypography[K],
  ) => {
    setTypographyField(orientation, { [field]: value } as Partial<ReaderTypography>);
    setTypographyErrors((prev) => ({ ...prev, [field]: "" }));
    mutation.mutate({ orientation: orientation, value });
  };
  const changeFont = (font: ReaderFont) => changeTypography("font", setFontM, font);
  const changeFontSize = (size: number) =>
    changeTypography("font_size", setFontSizeM, size);
  const changeLineHeight = (lineHeight: number) =>
    changeTypography("line_height", setLineHeightM, lineHeight);
  // 読み位置の目印。
  // - entryAnchor: 横書き⇄縦書きや表示オプションを切り替えた時に、
  // 切り替え先でも近い場所から表示するための目印。切り替えの直前に
  // 現在位置から取り、縦書きでは開くページの決定に、横書きでは
  // スクロール先の決定に使う（横書きで使ったら消す）。
  // - verticalAnchorRef: 縦書きで現在見ているページ先頭の目印
  // （VerticalReader がページ確定のたびに知らせる）。
  // - 縦書きのページ移動のたびに目印をサーバへ記録し、閉じても
  // 「続きから読む」でそのページへ戻れるようにする。記録は少し
  // まとめて送り（スライダーの連続移動で送り過ぎないため）、
  // 画面を離れる時にも送り切る。横書きの位置は記録しない。
  const [entryAnchor, setEntryAnchor] = useState<{
    anchor: ReaderAnchor;
    nonce: number;
  } | null>(null);
  const entryAnchorNonceRef = useRef(0);
  const verticalAnchorRef = useRef<{
    chapterNo: number | null;
    anchor: ReaderAnchor;
  } | null>(null);
  // 「続きから読む」の復帰先は開いた直後だけ使い、ページが確定したら
  // 使い終わりにする（表示オプションの切り替え等で再表示される時に、
  // 古い復帰先へ戻ってしまわないようにするため）。
  const [resumeConsumed, setResumeConsumed] = useState(false);
  const articleRef = useRef<HTMLElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const pendingSaveRef = useRef<{
    chapterNo: number | null;
    anchor: ReaderAnchor;
  } | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const patchReadPositionCache = (targetChapterNo: number | null, anchor: ReaderAnchor) =>
    queryClient.setQueryData<NovelDetail>(["novel", novelId], (prev) =>
      prev
        ? {
            ...prev,
            novel: {
              ...prev.novel,
              last_read_chapter_no: targetChapterNo,
              last_read_at: new Date().toISOString(),
              last_read_anchor: {
                chapter_no: targetChapterNo,
                item_index: anchor.itemIndex,
                char_offset: anchor.charOffset,
                global_offset: anchor.globalOffset,
                snippet: anchor.snippet,
                ...(anchor.page != null && anchor.totalPages != null
                  ? {
                      page: anchor.page,
                      total_pages: anchor.totalPages,
                      progress_known: true,
                    }
                  : { progress_known: false }),
              },
            },
          }
        : prev,
    );
  const flushSavePosition = async (): Promise<void> => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending = pendingSaveRef.current;
    if (!pending) return;
    pendingSaveRef.current = null;
    try {
      await api.saveNovelReadPosition({
        novel_id: novelId,
        chapter_no: pending.chapterNo,
        item_index: pending.anchor.itemIndex,
        char_offset: pending.anchor.charOffset,
        global_offset: pending.anchor.globalOffset,
        snippet: pending.anchor.snippet,
        page: pending.anchor.page,
        total_pages: pending.anchor.totalPages,
      });
      patchReadPositionCache(pending.chapterNo, pending.anchor);
      // 一覧へ戻った時にフッターの章・進捗％が最新になるよう、
      // 控えを古い扱いにしておく（表示中の画面には影響しない）。
      void queryClient.invalidateQueries({ queryKey: ["last-read-novel"] });
    } catch {
      // 記録に失敗しても次のページ移動で送り直されるため、表示は
      // 止めない。
    }
  };
  // 横書き・JSON表示へ切り替えたら、読み位置が分からなくなるため
  // フッターの進捗％を出さないよう記録する。切り替え直前の縦書き
  // ページ記録が後から届いて％を復活させないよう、先に送り切って
  // から無効化する。
  const invalidateReadProgress = () => {
    void flushSavePosition().then(async () => {
      try {
        await api.markNovelChapterRead({
          novel_id: novelId,
          chapter_no: chapterNo,
          position_known: false,
        });
        void queryClient.invalidateQueries({ queryKey: ["last-read-novel"] });
      } catch {
        // 記録に失敗しても表示は止めない（次に横書き等で開いた時に
        // 改めて無効化される）。
      }
    });
  };
  const scheduleSavePosition = (targetChapterNo: number | null, anchor: ReaderAnchor) => {
    // 章を跨いだ直後は、前の章の記録を先に送り切ってから新しい章の
    // 記録に切り替える。
    if (pendingSaveRef.current && pendingSaveRef.current.chapterNo !== targetChapterNo) {
      flushSavePosition();
    }
    pendingSaveRef.current = { chapterNo: targetChapterNo, anchor };
    // 目次へ戻った直後でも「続きから読む」が最新の位置を指すよう、
    // キャッシュ側は先に合わせておく。
    patchReadPositionCache(targetChapterNo, anchor);
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(flushSavePosition, 300);
  };
  // 画面を離れる時に、まとめて送る待ちの記録を送り切る。
  useEffect(
    () => () => {
      flushSavePosition();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const handleVerticalAnchor = (anchor: ReaderAnchor) => {
    verticalAnchorRef.current = { chapterNo, anchor };
    setResumeConsumed(true);
    scheduleSavePosition(chapterNo, anchor);
  };
  // 縦書きでページ端・スライドで前の章へ戻った時、その章の最後の
  // ページから表示するための印。それ以外の章移動（前の章ボタン・
  // 目次から）では先頭から表示する。初期値は遷移情報の atLast
  // （画面が作り直されても消えないよう遷移側にも持たせている）。
  // 表示位置が決まったら使い終わりにして消す（残したままだと、
  // 向きや表示オプションを切り替えて縦書きを作り直した時に
  // 最後のページへ戻ってしまうため）。
  const [entryAtLast, setEntryAtLast] = useState(atLast ?? false);
  // 縦書きでは既定で本文だけを画面いっぱいに表示し、戻る・タイトル・
  // 設定は中央タップで上から被せて出す（もう一度タップで本文だけに
  // 戻る）。章を移動したら本文だけの表示に戻す。ただしヘッダーが
  // 出ている時に章一覧の吹き出しから章を選んだ場合は、移動先の章でも
  // ヘッダーを開いたままにする（対象は当時の
  // 前後の章ボタンから章一覧へ引き継いだ）。
  // アプリ再開で本文へ復元された時だけは、最初からヘッダーなどを
  // 出した状態で開く（どこを読んでいたか・戻り先がすぐ分かるように）。
  // 向きは本文データ取得後に確定するが、横書きではヘッダーが常時
  // 出ているため、この初期値が表示に影響するのは縦書きの時だけ。
  const [chromeVisible, setChromeVisible] = useState(restoredOnLaunch ?? false);
  // 縦書きのヘッダーの章タイトルをタップすると出る章一覧の吹き出し。
  // 全章のタイトルが並び、今の章が中央に
  // 来る位置からスクロールできる。章を選ぶとその章の最初へ移動する。
  const [chapterListOpen, setChapterListOpen] = useState(false);
  const chapterListRef = useRef<HTMLDivElement | null>(null);
  const chapterListPanelRef = useRef<HTMLDivElement | null>(null);
  // メニューを閉じたら章一覧も残さない。Esc でも閉じる。
  useEffect(() => {
    if (!chromeVisible) setChapterListOpen(false);
  }, [chromeVisible]);
  useEffect(() => {
    if (!chapterListOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setChapterListOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [chapterListOpen]);
  // 章移動後のメニュー表示: "show" は開いたまま、"keep" は現在の
  // 開閉のまま（ページ送りで章を跨いだ時）、null は本文だけに戻す。
  const keepChromeRef = useRef<"show" | "keep" | null>(null);
  // 章移動中のロード表示（goChapter で出し、少し置いて外す）。
  const [chapterLoading, setChapterLoading] = useState(false);
  const chapterLoadingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (chapterLoadingTimerRef.current) clearTimeout(chapterLoadingTimerRef.current);
    },
    [],
  );
  // 上の章移動時の開閉は、本文を開いた直後（章がまだ変わっていない
  // 初回）には適用しない。適用すると、アプリ再開の復元で出した
  // ヘッダーが開いた直後に閉じてしまうため。開いた時の章を控えて
  // おき、実際に章が変わった時だけ開閉を決める。
  const chromeChapterRef = useRef({ novelId, chapterNo });
  useEffect(() => {
    if (
      chromeChapterRef.current.novelId === novelId &&
      chromeChapterRef.current.chapterNo === chapterNo
    ) {
      return;
    }
    chromeChapterRef.current = { novelId, chapterNo };
    setChapterListOpen(false);
    if (keepChromeRef.current === "show") {
      keepChromeRef.current = null;
      setChromeVisible(true);
    } else if (keepChromeRef.current === "keep") {
      keepChromeRef.current = null;
    } else {
      setChromeVisible(false);
    }
  }, [novelId, chapterNo]);
  // 中央タップでメニューが上から降りてくる時、本文が隠れないよう
  // Kindle アプリのように本文全体を滑らかに縮小してメニューの下へ
  // 収める。下部のページ移動スライダーにも
  // 本文が被らないよう、スライダーは縮小範囲の外（フッター）に置き、
  // その高さ分も差し引いて縮小する。縮小は transform で
  // 行うため本文の枠の実寸は変わらず、ページ分け（映す範囲）は
  // 変わらない。
  const chromeOverlayRef = useRef<HTMLDivElement | null>(null);
  const sliderOverlayRef = useRef<HTMLDivElement | null>(null);
  const readerWrapRef = useRef<HTMLDivElement | null>(null);
  const [chromeOverlayH, setChromeOverlayH] = useState(0);
  const [sliderOverlayH, setSliderOverlayH] = useState(0);
  const [readerWrapH, setReaderWrapH] = useState(0);
  // 本文枠の下余白（セーフエリア分）の実測。スライダー表示時の縮小率を
  // 「文字の下端がスライダーの上端にちょうど届く」値にするために使う
  // （下の immersiveVertical の縮小計算を参照）。
  const [readerSafeBottomH, setReaderSafeBottomH] = useState(0);
  // 本文枠の横幅の実測。全章のページ数の見積もりと計測
  // （1ページの列数）に使う。
  const [readerFrameW, setReaderFrameW] = useState(0);
  // フッターのスライダーに使う章内の現在ページ・総ページ数
  // （VerticalReader から知らされる。どの章の値かも持つ）と、
  // スライダー操作で指定ページへ跳ぶための受け渡し。
  const [readerPageInfo, setReaderPageInfo] = useState<{
    unitKey: string;
    page: number;
    totalPages: number;
  } | null>(null);
  // 全章通しのページ数: 章ごとに数え終わった
  // ページ数。キーは組版条件と本文の版を含むため、文字サイズ等を
  // 変えたり本文が変わったりしたら古い値は使われず、裏で数え直す
  // （VerticalPageCounter）。数え終わるまでは文字数からの見積もりで
  // 表示し、確定した章から差し替える。
  const [countedPages, setCountedPages] = useState<
    Record<string, { key: string; pages: number }>
  >({});
  // 全章通しのスライダーで別の章へ跳ぶ時の着地先。移動先の章の
  // 表示位置が確定するまでスライダーと吹き出しに着地先のページ数を
  // 出し続ける（移動直後に前の章のページ数へ戻って見えないように）。
  const [pendingJump, setPendingJump] = useState<{
    chapterNo: number | null;
    unitKey: string;
    localPage: number;
    globalPage: number;
  } | null>(null);
  // スライダーを引いている間も、別の章が着地先になったらその場で
  // 章を切り替えてヘッダーと本文を更新する。
  // ただし速く引いて章を何度も跨ぐと、そのたびに本文の組版が走って
  // 引く操作自体が重くなるため、章の切り替えは短い間隔で間引き、
  // 間引きの間に着地先が変わったら最新の着地先へ切り替える。
  // スライダーを離した時は間引き待ちを待たずに切り替える。
  const jumpNavTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jumpNavTargetRef = useRef<{ chapterNo: number | null } | null>(null);
  const lastJumpNavAtRef = useRef(0);
  useEffect(
    () => () => {
      if (jumpNavTimerRef.current) clearTimeout(jumpNavTimerRef.current);
    },
    [],
  );
  // Webフォントの遅延ロードと読み込み完了監視。完了・追加サブセット到着で
  // 組版が変わり得るため、全章の数え直しと VerticalReader の測り直しを走らせる。
  const activeReaderFont: ReaderFont | undefined =
    typographyOverride[orientation]?.font ?? data?.reader_typography[orientation]?.font;
  const [readerFontEpoch, setReaderFontEpoch] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const bump = () => {
      if (!cancelled) setReaderFontEpoch((n) => n + 1);
    };
    document.fonts?.ready.then(bump);
    document.fonts?.addEventListener?.("loadingdone", bump);
    return () => {
      cancelled = true;
      document.fonts?.removeEventListener?.("loadingdone", bump);
    };
  }, []);
  useEffect(() => {
    if (!activeReaderFont) return;
    let cancelled = false;
    void ensureReaderWebFontLoaded(activeReaderFont).then((loaded) => {
      if (!cancelled && loaded) setReaderFontEpoch((n) => n + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [activeReaderFont]);
  const jumpToPageRef = useRef<((target: number) => void) | null>(null);
  const pageNavRef = useRef<{ next: () => void; prev: () => void } | null>(null);
  const jumpToAnchorRef = useRef<((anchor: ReaderAnchor) => void) | null>(null);
  // ページ移動スライダーを押している間だけ、スライダーの上に今の
  // ページ数の吹き出しを出す。離したら消す。
  // スライダーの外で離した場合も消えるよう、押している間は窓全体の
  // 離す操作（pointerup / pointercancel）も見張る。
  const [sliderPressed, setSliderPressed] = useState(false);
  useEffect(() => {
    if (!sliderPressed) return;
    const release = () => setSliderPressed(false);
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
    };
  }, [sliderPressed]);
  // メニューを閉じたら吹き出しも残さない。
  useEffect(() => {
    if (!chromeVisible) setSliderPressed(false);
  }, [chromeVisible]);
  // 全章通しのスライダーで別の章が着地先になったら、引いている間でも
  // その章へ切り替える（上の pendingJump のコメント参照）。切り替えは
  // SLIDER_CHAPTER_NAV_INTERVAL_MS 間隔に間引き、間引き待ちの間に
  // 着地先が変わったら最新の着地先へ切り替える。メニューの開閉は
  // そのまま保つ。
  const navigateSliderJump = (targetChapterNo: number | null) => {
    if (jumpNavTimerRef.current) {
      clearTimeout(jumpNavTimerRef.current);
      jumpNavTimerRef.current = null;
    }
    jumpNavTargetRef.current = null;
    lastJumpNavAtRef.current = Date.now();
    keepChromeRef.current = "keep";
    setEntryAtLast(false);
    setEntryAnchor(null);
    go({ kind: "novel-read", novelId, chapterNo: targetChapterNo, from, atLast: false });
  };
  const scheduleSliderJump = (targetChapterNo: number | null) => {
    jumpNavTargetRef.current = { chapterNo: targetChapterNo };
    const wait =
      SLIDER_CHAPTER_NAV_INTERVAL_MS - (Date.now() - lastJumpNavAtRef.current);
    if (wait <= 0) {
      navigateSliderJump(targetChapterNo);
      return;
    }
    if (jumpNavTimerRef.current) return;
    jumpNavTimerRef.current = setTimeout(() => {
      jumpNavTimerRef.current = null;
      const target = jumpNavTargetRef.current;
      if (target) navigateSliderJump(target.chapterNo);
    }, wait);
  };
  const cancelSliderJump = () => {
    if (jumpNavTimerRef.current) {
      clearTimeout(jumpNavTimerRef.current);
      jumpNavTimerRef.current = null;
    }
    jumpNavTargetRef.current = null;
  };
  // スライダーを離したら、間引き待ちの章切り替えを待たずに実行する。
  useEffect(() => {
    if (sliderPressed) return;
    const target = jumpNavTargetRef.current;
    if (target && target.chapterNo !== chapterNo) {
      navigateSliderJump(target.chapterNo);
    } else if (target) {
      cancelSliderJump();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sliderPressed]);
  // フッターの余白部分を直接タップした時だけメニューを閉じるための印
  // （スライダーを引いて余白で離した時に閉じてしまわないように）。
  const sliderFooterTapRef = useRef(false);
  const immersiveVertical = !!data && orientation === "vertical" && displayMode !== "json";
  // 小説の読み上げの再生中セルは、本文にフォーカスしている間
  // （縦書きでヘッダー等が出ていない間）は出さず、ヘッダーなどが
  // 出ている状態なら出す。横書きは
  // ヘッダーが常時出ているため常に出す。
  useEffect(() => {
    setNovelNowPlayingSuppressed(immersiveVertical && !chromeVisible);
    return () => setNovelNowPlayingSuppressed(false);
  }, [immersiveVertical, chromeVisible]);
  // アプリを離れて戻ってきた時（再読み込みされず画面が残っていた
  // 場合）も、縦書きではヘッダーなどを出した状態にする。再読み込み
  // されて画面復元で戻る場合は、開く時の初期値（restoredOnLaunch）
  // で同じ状態になる。
  useEffect(() => {
    if (!immersiveVertical) return;
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") setChromeVisible(true);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [immersiveVertical]);
  // 章単位再生の章の終わりでフッターの「次へ」を押し、次の章に
  // 音声が無い時は、再生を止めて本文表示だけ次の章へ移す。
  // 移動の受け口は本文ページ表示中
  // だけ登録し、別の画面では再生を止めるだけにする。移動先では
  // 章の先頭から表示し、メニューの開閉は今のまま保つ。
  useEffect(() => {
    setNovelChapterMoveHandler((targetNovelId, targetChapterNo) => {
      if (targetNovelId !== novelId || targetChapterNo === chapterNo) return;
      keepChromeRef.current = chromeVisible ? "show" : "keep";
      setEntryAtLast(false);
      setEntryAnchor(null);
      cancelSliderJump();
      setPendingJump(null);
      setChapterLoading(true);
      if (chapterLoadingTimerRef.current) clearTimeout(chapterLoadingTimerRef.current);
      chapterLoadingTimerRef.current = setTimeout(() => {
        chapterLoadingTimerRef.current = null;
        setChapterLoading(false);
      }, 550);
      go({ kind: "novel-read", novelId, chapterNo: targetChapterNo, from, atLast: false });
    });
    return () => setNovelChapterMoveHandler(null);
    // cancelSliderJump は毎回作り直されるが中身は ref 操作だけのため、
    // 依存に入れず登録し直しを避ける。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [novelId, chapterNo, from, go, chromeVisible]);
  useLayoutEffect(() => {
    if (!immersiveVertical) return;
    const overlay = chromeOverlayRef.current;
    const slider = sliderOverlayRef.current;
    const wrap = readerWrapRef.current;
    if (!overlay || !slider || !wrap) return;
    const measure = () => {
      setChromeOverlayH((prev) => (prev === overlay.offsetHeight ? prev : overlay.offsetHeight));
      setSliderOverlayH((prev) => (prev === slider.offsetHeight ? prev : slider.offsetHeight));
      setReaderWrapH((prev) => (prev === wrap.clientHeight ? prev : wrap.clientHeight));
      const safeBottom = Number.parseFloat(getComputedStyle(wrap).paddingBottom) || 0;
      setReaderSafeBottomH((prev) => (prev === safeBottom ? prev : safeBottom));
      const wrapStyle = getComputedStyle(wrap);
      const frameW =
        wrap.clientWidth -
        (Number.parseFloat(wrapStyle.paddingLeft) || 0) -
        (Number.parseFloat(wrapStyle.paddingRight) || 0);
      setReaderFrameW((prev) => (prev === frameW ? prev : frameW));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(overlay);
    ro.observe(slider);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [immersiveVertical]);
  // 縦書き表示中は背面のページをスクロールさせない（枠は画面固定）。
  // スクロールは body ではなくルート要素が担うため、そちらも止める
  // （スワイプで背面が動いて表示位置がずれるのを防ぐ）。
  useEffect(() => {
    if (!immersiveVertical) return;
    const bodyEl = document.body;
    const rootEl = document.querySelector<HTMLElement>("[data-generated-space-root]");
    const prevOverflow = bodyEl.style.overflow;
    const prevOverscroll = bodyEl.style.overscrollBehavior;
    const prevRootOverflow = rootEl?.style.overflow ?? "";
    const prevRootOverscroll = rootEl?.style.overscrollBehavior ?? "";
    bodyEl.style.overflow = "hidden";
    bodyEl.style.overscrollBehavior = "none";
    if (rootEl) {
      rootEl.style.overflow = "hidden";
      rootEl.style.overscrollBehavior = "none";
    }
    return () => {
      bodyEl.style.overflow = prevOverflow;
      bodyEl.style.overscrollBehavior = prevOverscroll;
      if (rootEl) {
        rootEl.style.overflow = prevRootOverflow;
        rootEl.style.overscrollBehavior = prevRootOverscroll;
      }
    };
  }, [immersiveVertical]);

  // 横書きへ切り替えた時（横書きのまま表示オプションや改行の空きを
  // 変えた時）は、
  // 切り替え前の読み位置の目印の文が固定ヘッダーのすぐ下に来るよう
  // スクロールする。縦書きの時は
  // VerticalReader が目印のページから開くため、ここでは何もせず
  // 目印を保持する（再表示の時に同じページから開けるように）。
  const consumedEntryNonceRef = useRef(0);
  useEffect(() => {
    if (!entryAnchor || !data) return;
    if (displayMode === "json" || orientation === "vertical") return;
    if (consumedEntryNonceRef.current === entryAnchor.nonce) return;
    consumedEntryNonceRef.current = entryAnchor.nonce;
    const anchor = entryAnchor.anchor;
    const raf = requestAnimationFrame(() => {
      const article = articleRef.current;
      if (!article) return;
      const unitsNow = buildReadUnits(data);
      const unitNow = unitsNow.find((u) => u.chapterNo === chapterNo) ?? unitsNow[0];
      if (!unitNow) return;
      const itemsNow = verticalItemsForUnit(unitNow, displayMode, blankLineMode);
      const resolved = resolveReaderAnchor(itemsNow, anchor);
      if (!resolved) return;
      const els = Array.from(
        article.querySelectorAll<HTMLElement>("[data-reader-item]"),
      );
      // 目印の項目の段落を探す。横書きに出ない項目（章見出し等）の
      // 目印では、その次の段落の先頭へ合わせる。
      let target: HTMLElement | null = null;
      let ratio = 0;
      for (const el of els) {
        const idx = Number(el.dataset.readerItem ?? -1);
        if (idx === resolved.itemIndex) {
          target = el;
          const len = itemsNow[idx]?.text.length ?? 0;
          ratio = len > 0 ? resolved.charOffset / len : 0;
          break;
        }
        if (idx > resolved.itemIndex) {
          target = el;
          ratio = 0;
          break;
        }
      }
      if (!target && els.length > 0) {
        target = els[els.length - 1] ?? null;
        ratio = 1;
      }
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const headerBottom = headerRef.current?.getBoundingClientRect().bottom ?? 0;
      // 目印の文字のある行の頭がヘッダーのすぐ下に来るよう、行の高さ
      // 単位に切り下げて合わせる（行の途中で切れて隠れないように）。
      const lineHeightPx = parseFloat(getComputedStyle(target).lineHeight) || rect.height;
      const offsetInItem =
        lineHeightPx > 0
          ? Math.floor((ratio * rect.height) / lineHeightPx) * lineHeightPx
          : ratio * rect.height;
      const delta = rect.top + offsetInItem - (headerBottom + 8);
      const root = document.querySelector<HTMLElement>("[data-generated-space-root]");
      if (root && root.scrollHeight > root.clientHeight) {
        root.scrollTop += delta;
      } else {
        window.scrollBy(0, delta);
      }
      setEntryAnchor(null);
    });
    return () => cancelAnimationFrame(raf);
  }, [entryAnchor, data, orientation, displayMode, blankLineMode, chapterNo]);

  // 章を移動したら先頭から読む（目次から開いた直後も含む）。
  useEffect(() => {
    scrollToPageTop();
  }, [novelId, chapterNo]);

  const units = useMemo(() => (data ? buildReadUnits(data) : []), [data]);
  const foundUnitIndex = units.findIndex((u) => u.chapterNo === chapterNo);
  const unitIndexForItems = foundUnitIndex >= 0 ? foundUnitIndex : 0;
  const unitForItems = units[unitIndexForItems];
  const prevUnitForItems =
    unitIndexForItems > 0 ? units[unitIndexForItems - 1] : undefined;
  const nextUnitForItems =
    unitIndexForItems < units.length - 1 ? units[unitIndexForItems + 1] : undefined;
  const verticalItems = useMemo(
    () =>
      unitForItems
        ? verticalItemsForUnit(unitForItems, displayMode, blankLineMode)
        : [],
    [unitForItems, displayMode, blankLineMode],
  );
  const prevVerticalItems = useMemo(
    () =>
      prevUnitForItems && unitDoneCount(prevUnitForItems) > 0
        ? verticalItemsForUnit(prevUnitForItems, displayMode, blankLineMode)
        : null,
    [prevUnitForItems, displayMode, blankLineMode],
  );
  const nextVerticalItems = useMemo(
    () =>
      nextUnitForItems && unitDoneCount(nextUnitForItems) > 0
        ? verticalItemsForUnit(nextUnitForItems, displayMode, blankLineMode)
        : null,
    [nextUnitForItems, displayMode, blankLineMode],
  );
  const horizontalItems = useMemo(
    () =>
      verticalItems
        .map((item, i) => ({ item, i }))
        .filter(({ item }) => !item.chapter),
    [verticalItems],
  );
  // 章一覧の吹き出しを開いた時は、今の章が一覧の中央に来る位置まで
  // スクロールしておく（前後の章が上下に見える形）。章が少ない・今の章が端にある時はスクロール範囲で止まる。
  useLayoutEffect(() => {
    if (!chapterListOpen) return;
    const list = chapterListRef.current;
    const current = list?.querySelector<HTMLElement>('[data-current-chapter="true"]');
    if (!list || !current) return;
    list.scrollTop = current.offsetTop - (list.clientHeight - current.offsetHeight) / 2;
  }, [chapterListOpen, chapterNo]);

  // 開いた章を「最後に読んだ章」として記録する（作品ページの本文欄に
  // 表示するため）。同じ作品・同じ章では再送しない。記録に失敗したら
  // 印を戻し、次の再取得のタイミングで送り直す。横書き・JSON表示で
  // 開いた時は position_known=false で、フッターの進捗％を出さない
  // ようにする（向き・表示の切り替え時は changeOrientation /
  // changeDisplayMode 側で無効化するため、ここでは章が変わった時だけ
  // 送る）。
  const recordedChapterRef = useRef("");
  useEffect(() => {
    if (!data) return;
    const key = `${novelId}:${chapterNo ?? "whole"}`;
    if (recordedChapterRef.current === key) return;
    recordedChapterRef.current = key;
    api
      .markNovelChapterRead({
        novel_id: novelId,
        chapter_no: chapterNo,
        position_known: orientation === "vertical" && displayMode !== "json",
      })
      .then(() => {
        queryClient.invalidateQueries({ queryKey: ["novel", novelId] });
        // 作品ページ上部の「最後に読んだ章」も取り直す。
        queryClient.invalidateQueries({ queryKey: ["novel-header", novelId] });
        // 一覧下部の「最後に読んだ小説」もこの作品へ更新する
        // （×で閉じた後でも、本文を開き直したら再び表示される）。
        queryClient.invalidateQueries({ queryKey: ["last-read-novel"] });
      })
      .catch(() => {
        recordedChapterRef.current = "";
      });
  }, [data, novelId, chapterNo, queryClient]);

  if (detail.isError) {
    return (
      <main className="mx-auto w-full max-w-2xl px-4 pb-10">
        <div className="sticky top-0 z-30 -mx-4 flex items-center gap-3 px-4 pt-4 pb-2" style={{ background: "var(--bg)" }}>
          <button type="button" onClick={back} aria-label={backAriaLabel} className="flex h-10 w-10 items-center justify-center rounded-full text-xl" style={{ background: "var(--surface)", color: "var(--text)" }}>←</button>
          <h2 className="font-display text-lg font-black" style={{ color: "var(--text)" }}>{T.novel.bodyHeading}</h2>
        </div>
        <p className="mt-6 text-sm font-bold" style={{ color: "var(--danger)" }}>{T.novel.detailLoadFailed}</p>
      </main>
    );
  }
  if (!data || !novel) {
    return (
      <main className="mx-auto w-full max-w-2xl px-4 pb-10">
        <LoadingIndicator label={T.common.loadingNovel} className="flex min-h-[70dvh] flex-col items-center justify-center gap-3" />
      </main>
    );
  }

  const foundIdx = units.findIndex((u) => u.chapterNo === chapterNo);
  const idx = foundIdx >= 0 ? foundIdx : 0;
  const unit = units[idx]!;
  const doneScenes = unit.scenes.filter((s) => s.status === "done");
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
  // 表示中の向き用のフォント・文字サイズ・行間（向きごとに別々に保持）。
  const readerTypography = {
    ...data.reader_typography[orientation],
    ...typographyOverride[orientation],
  };
  const readerFont: ReaderFont = readerTypography.font;
  const readerFontSize = readerTypography.font_size;
  const readerLineHeight = readerTypography.line_height;
  const bodyTextStyle = {
    color: "var(--text)",
    fontSize: readerFontSize,
    fontFamily: READER_FONT_FAMILY[readerFont],
    lineHeight: readerLineHeight,
    // iOS の文字自動拡大を止め、指定した文字サイズのまま表示する。
    WebkitTextSizeAdjust: "100%",
    textSizeAdjust: "100%",
  } as const;
  // 縦書きの項目列（詳細はシーン見出しつき、通常は本文そのまま）と
  // 前後の章の分（境界をスライドで跨ぐための先読み用。読める章が無い
  // 方向は null で、その方向へはスライドしない）は、上のメモ化した
  // verticalItems / prevVerticalItems / nextVerticalItems を使う。
  // 現在の読み位置の目印を取る（横書き⇄縦書き・表示オプションの
  // 切り替えで、切り替え先でも近い場所から表示するため）。
  // 縦書きは現在ページ先頭の目印、横書きは固定ヘッダーのすぐ下に
  // ある段落とその中の割合から求める。JSON表示では位置を取らない。
  const captureCurrentAnchor = (): ReaderAnchor | null => {
    if (displayMode === "json" || doneScenes.length === 0) return null;
    if (orientation === "vertical") {
      const saved = verticalAnchorRef.current;
      return saved && saved.chapterNo === chapterNo ? saved.anchor : null;
    }
    const article = articleRef.current;
    if (!article) return null;
    const els = Array.from(article.querySelectorAll<HTMLElement>("[data-reader-item]"));
    if (els.length === 0) return null;
    const headerBottom = headerRef.current?.getBoundingClientRect().bottom ?? 0;
    const refY = headerBottom + 8;
    let chosen = els[els.length - 1]!;
    let ratio = 1;
    for (const el of els) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom > refY) {
        chosen = el;
        ratio =
          rect.height > 0
            ? Math.min(1, Math.max(0, (refY - rect.top) / rect.height))
            : 0;
        break;
      }
    }
    const itemIndex = Number(chosen.dataset.readerItem ?? -1);
    const item = verticalItems[itemIndex];
    if (!item) return null;
    return readerAnchorFromItems(
      verticalItems,
      itemIndex,
      Math.round(ratio * item.text.length),
    );
  };
  const rememberEntryAnchor = () => {
    const anchor = captureCurrentAnchor();
    entryAnchorNonceRef.current += 1;
    setEntryAnchor(
      anchor ? { anchor, nonce: entryAnchorNonceRef.current } : null,
    );
  };
  const changeDisplayMode = (mode: ReaderDisplayMode) => {
    if (mode !== displayMode) {
      // 表示オプションが変わるとページ分けも変わるため、スライダーの
      // 着地先の控えは捨てる（全章のページ数は裏で数え直す）。
      setPendingJump(null);
      // JSON表示へ／からの切り替えでは読み位置を引き継がない。
      if (mode === "json" || displayMode === "json") setEntryAnchor(null);
      else rememberEntryAnchor();
      // 縦書き本文からJSON表示へ移ったら、読み位置が分からなくなる
      // ためフッターの進捗％を無効化する。
      if (orientation === "vertical" && displayMode !== "json" && mode === "json") {
        invalidateReadProgress();
      }
    }
    setDisplayOverride(mode);
    setDisplayError("");
    setDisplayM.mutate(mode);
  };
  const changeOrientation = (nextOrientation: ReaderOrientation) => {
    if (nextOrientation !== orientation) {
      setPendingJump(null);
      rememberEntryAnchor();
      // 縦書き本文から横書きへ移ったら、スクロール位置を記録しない
      // ためフッターの進捗％を無効化する。
      if (
        orientation === "vertical" &&
        displayMode !== "json" &&
        nextOrientation === "horizontal"
      ) {
        invalidateReadProgress();
      }
    }
    setOrientationOverride(nextOrientation);
    setOrientationError("");
    setOrientationM.mutate(nextOrientation);
  };
  const changeBlankLineMode = (mode: ReaderBlankLineMode) => {
    if (mode !== blankLineMode) {
      // 空きが変わるとページ分けも変わるため、スライダーの着地先の
      // 控えは捨てる（全章のページ数は裏で数え直す）。読み位置は
      // 切り替え前の目印から近い場所へ合わせる（縦書きは組版の
      // 変化に追随して同じ文のページへ補正される）。
      setPendingJump(null);
      rememberEntryAnchor();
    }
    setBlankLineOverride(mode);
    setBlankLineError("");
    setBlankLineM.mutate(mode);
  };
  // 「続きから読む」の復帰先（記録済みのページ先頭の文）。同じ章の
  // 記録で、まだ使い終わっていない時だけ縦書きの開くページに使う。
  const savedAnchor = data.novel.last_read_anchor;
  const resumeAnchor: ReaderAnchor | null =
    resume && !resumeConsumed && savedAnchor && savedAnchor.chapter_no === chapterNo
      ? {
          itemIndex: savedAnchor.item_index,
          charOffset: savedAnchor.char_offset,
          globalOffset: savedAnchor.global_offset,
          snippet: savedAnchor.snippet,
        }
      : null;
  // 横書きの本文は縦書きと同じ項目列を段落ごとに描画する（章見出し
  // 「第N章」だけは横書きに出さない）。段落ごとに分けることで、
  // 読み位置の目印からスクロール先を求めたり、現在のスクロール位置
  // から目印を取ったりできる。空行は項目の blankBefore を行間分の
  // 余白に変える（通常表示のシーン境目は空行2行分で縦書きと同じ）。
  // （横書き用の項目列は上のメモ化した horizontalItems を使う）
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

  // 章の移動ボタン一式（本文の下部）。「次の章に進む」は青で
  // 強調し、次章が未生成の時は「続きを生成する」に切り替わる。
  // 上部は小さいボタンで「前の章に戻る」「次の章に進む」を置くが、
  // 縦書きのヘッダーには置かない（代わりに
  // 章タイトルをタップすると全章の吹き出しが出る）。「目次」ボタンは
  // 横書きだけに置く（縦書きのヘッダーには戻るボタンが常にあるため
  // 不要）。縦書きでも、次が未生成の時の
  // 「続きを生成する」だけはヘッダーに残す。
  const goChapter = (
    chapterNo: number | null,
    atLast = false,
    keepChrome = false,
    crossing = false,
  ) => {
    // ヘッダー内の章移動ボタンから来た時は、移動先でもヘッダーを開いた
    // ままにする。ページ送りで章を跨いだ時は開閉をそのままにする
    // （上の keepChromeRef を参照）。
    if (keepChrome && chromeVisible) keepChromeRef.current = "show";
    else if (crossing) keepChromeRef.current = "keep";
    setEntryAtLast(atLast);
    // 章を移動したら読み位置の目印は引き継がない（移動先の章の
    // 先頭、または前の章へ戻る時はその最後のページから表示する）。
    // スライダーの着地先の控えも捨てる（スライダーからの移動は
    // goChapter を通らないため、ここで消えても影響しない）。
    setEntryAnchor(null);
    cancelSliderJump();
    setPendingJump(null);
    if (!crossing) {
      // ボタンで前後の章へ移動する時は、ロード中のアニメーションを
      // 表示してから移動後のページを表示する。
      // ページ送りで跨ぐ時はスライド自体が移動の表示になるため、
      // ロード画面は挟まない（先読み組版が済んでいればそのまま読め、
      // 済んでいなければ境界と移動先でローディング表示が出る）。
      setChapterLoading(true);
      if (chapterLoadingTimerRef.current) clearTimeout(chapterLoadingTimerRef.current);
      chapterLoadingTimerRef.current = setTimeout(() => {
        chapterLoadingTimerRef.current = null;
        setChapterLoading(false);
      }, 550);
    }
    go({ kind: "novel-read", novelId, chapterNo, from, atLast });
  };
  // 章移動中のロード表示（ドット＋文言）。本文の上に被せて出し、
  // 移動後のページの準備ができたら外す。
  const chapterLoadingOverlay = chapterLoading ? (
    <ReaderLoading
      className="fixed inset-0 z-40 flex flex-col items-center justify-center gap-3"
      style={{ background: "var(--bg)" }}
    />
  ) : null;
  const chapterNavBottom = (
    <div className="mt-8 flex flex-col gap-2">
      {actionError && (
        <p className="text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{actionError}</p>
      )}
      {(prev || nextReadable || showGenerate) && (
        <div className="flex gap-2">
          {prev && (
            <button
              type="button"
              onClick={() => goChapter(prev.chapterNo)}
              className="flex-1 rounded-full px-4 py-3 text-sm font-bold"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              {T.novel.prevChapterButton}
            </button>
          )}
          {nextReadable && next && (
            <button
              type="button"
              onClick={() => goChapter(next.chapterNo)}
              className="flex-1 rounded-full px-4 py-3 text-sm font-bold text-white"
              style={{ background: "var(--accent-bg)" }}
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
              style={{ background: "var(--accent-bg)" }}
            >
              {data.work ? T.novel.generatingScene : T.novel.generateNextSceneButton}
            </button>
          )}
        </div>
      )}
    </div>
  );
  const smallNavButton =
    "rounded-full px-3.5 py-1.5 text-xs font-bold disabled:opacity-50";
  // 縦書きで出す物が無い時は行自体を出さず、ヘッダーをタイトルの
  // 行だけにする（本文の縮小量もその分小さくなる）。
  const chapterNavTop = immersiveVertical && !showGenerate && !actionError ? null : (
    <div className="mt-3 flex flex-col gap-2">
      {actionError && (
        <p className="text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{actionError}</p>
      )}
      <div
        className={`flex flex-wrap items-center gap-2 ${immersiveVertical ? "justify-end" : "justify-between"}`}
      >
        {/* 縦書きのヘッダーには「目次」ボタンを置かない（横に戻るボタンが
            常にあるため）。横書きでは従来通り。
            一覧下部のセルから開いた時は戻るボタンが一覧ページへ戻るため、
            「目次」ボタンは戻る経路とは分けて目次へ直接進める。 */}
        {!immersiveVertical && (
          <button
            type="button"
            onClick={() =>
              go({ kind: "novel-toc", novelId, from: from === "novel" ? "novel" : "list" })
            }
            className={smallNavButton}
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {T.novel.readerTocButton}
          </button>
        )}
        <div className="flex items-center gap-2">
          {/* 「次の章に進む」の横に「前の章に戻る」も置く（横書きのみ。縦書きのヘッダーでは章タイトルの吹き出しに置き換えた）。 */}
          {!immersiveVertical && prev && (
            <button
              type="button"
              onClick={() => goChapter(prev.chapterNo, false, true)}
              tabIndex={immersiveVertical && !chromeVisible ? -1 : 0}
              className={smallNavButton}
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              {T.novel.prevChapterButton}
            </button>
          )}
          {!immersiveVertical && nextReadable && next ? (
            <button
              type="button"
              onClick={() => goChapter(next.chapterNo, false, true)}
              tabIndex={immersiveVertical && !chromeVisible ? -1 : 0}
              className={smallNavButton}
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              {T.novel.nextChapterButton}
            </button>
          ) : showGenerate ? (
            <button
              type="button"
              onClick={() => generateM.mutate()}
              tabIndex={immersiveVertical && !chromeVisible ? -1 : 0}
              disabled={!!data.work || generateM.isPending}
              className={`${smallNavButton} text-white`}
              style={{ background: "var(--accent-bg)" }}
            >
              {data.work ? T.novel.generatingScene : T.novel.generateNextSceneButton}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );

  // 戻るボタン＋章タイトル＋設定ボタン。横書きでは固定ヘッダーとして、
  // 縦書きでは中央タップで上から被せるメニューの中身として使う。
  const chromeTabIndex = immersiveVertical && !chromeVisible ? -1 : 0;
  const headerRow = (
    <div className="flex items-center gap-3">
      <button type="button" onClick={back} tabIndex={chromeTabIndex} aria-label={backAriaLabel} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xl" style={{ background: "var(--surface)", color: "var(--text)" }}>
        ←
      </button>
      {immersiveVertical ? (
        // 縦書きでは章タイトル自体が章一覧の吹き出しを開くボタン。
        // 押せることが分かるよう右に小さな
        // ▾ を付け、開いている間は向きを反転させる。
        // このボタンはタップでアニメーションさせず、マウスオーバー・
        // 押下・フォーカスでも背景色を変えない。
        // no-press でボタン共通の押下 scale を外し、reader-chapter-title
        // （theme.css）で土台の button:hover 等の背景色を打ち消す。
        // Tailwind の hover:bg-transparent では土台側に負けて灰色の帯が
        // 残ったため、専用クラスで上書きする。▾ の反転も遷移なしで即時にする。
        <h2 className="min-w-0 flex-1">
          <button
            type="button"
            onClick={() => setChapterListOpen((v) => !v)}
            tabIndex={chromeTabIndex}
            aria-haspopup="true"
            aria-expanded={chapterListOpen}
            aria-label={T.novel.readerChapterListButtonAria(heading)}
            className="reader-chapter-title no-press flex w-full min-w-0 items-center gap-1 text-left font-display text-lg font-black"
            style={{ color: "var(--text)" }}
          >
            <span className="min-w-0 truncate">{heading}</span>
            <span
              aria-hidden="true"
              className={`shrink-0 text-xs ${chapterListOpen ? "rotate-180" : ""}`}
              style={{ color: "var(--dim)" }}
            >
              ▾
            </span>
          </button>
        </h2>
      ) : (
        <h2 className="min-w-0 flex-1 truncate font-display text-lg font-black" style={{ color: "var(--text)" }}>
          {heading}
        </h2>
      )}
      {/* 有効化している状態では、ヘッダーにその章の音声生成・再生
          ボタンが出る。 */}
      {novelVoiceEnabled(novelVoice.data) && (
        <NovelVoiceControls
          novelId={novelId}
          novelTitle={novel.title || T.novel.untitled}
          coverUrl={novel.cover_thumb_url ?? novel.cover_url}
          data={novelVoice.data}
          chapter={novelVoice.data?.chapters.find((c) => c.chapter_no === unit.chapterNo)}
          compact
        />
      )}
      <button
        type="button"
        onClick={() => setSettingsOpen(true)}
        tabIndex={chromeTabIndex}
        aria-label={T.novel.readerSettingsButton}
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full"
        style={{ background: "var(--surface)", color: "var(--text)" }}
      >
        {/* 一覧（個人・グループタブ）の設定ボタンと同じ歯車アイコン。 */}
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="3.2" />
          <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.51 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9c.24.6.86 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1Z" />
        </svg>
      </button>
    </div>
  );

  // フォント・文字サイズ・行間は向きごとに別々に保持するため、設定
  // シートの項目名にどちらの向き用の値かを示す。
  const typographyForLabel = T.novel.readerTypographyFor(
    orientation === "vertical" ? T.novel.readerOrientationVertical : T.novel.readerOrientationHorizontal,
  );
  const settingsSheet = settingsOpen ? (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.novel.readerSettingsTitle}>
      <div className="flex max-h-full w-full max-w-2xl flex-col rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.novel.readerSettingsTitle} closeAria={T.common.close} onClose={() => setSettingsOpen(false)} />
        <ReaderSettingSelect
          id="novel-reader-display-mode"
          label={T.novel.readerDisplayOption}
          ariaLabel={T.novel.readerDisplayOption}
          error={displayError}
          value={displayMode}
          disabled={setDisplayM.isPending}
          onChange={(v) => changeDisplayMode(v as ReaderDisplayMode)}
        >
          <option value="normal">{T.novel.readerDisplayNormal}</option>
          <option value="detail">{T.novel.readerDisplayDetail}</option>
          <option value="json">{T.novel.readerDisplayJson}</option>
        </ReaderSettingSelect>
        <ReaderSettingSelect
          id="novel-reader-orientation"
          label={T.novel.readerOrientationOption}
          ariaLabel={T.novel.readerOrientationOption}
          error={orientationError}
          value={orientation}
          // JSON表示は強制的に横書きにし、向きは変えられないようにする
          // （保存済みの向きはそのまま残り、通常／詳細に戻すと戻る）。
          disabled={setOrientationM.isPending || displayMode === "json"}
          onChange={(v) => changeOrientation(v as ReaderOrientation)}
        >
          <option value="horizontal">{T.novel.readerOrientationHorizontal}</option>
          <option value="vertical">{T.novel.readerOrientationVertical}</option>
        </ReaderSettingSelect>
        <ReaderSettingSelect
          id="novel-reader-blank-line"
          label={T.novel.readerBlankLineOption}
          ariaLabel={T.novel.readerBlankLineOption}
          error={blankLineError}
          value={blankLineMode}
          // JSON表示は元データそのままのため、改行の空きは効かせない
          // （保存済みの選択はそのまま残り、通常／詳細に戻すと戻る）。
          disabled={setBlankLineM.isPending || displayMode === "json"}
          onChange={(v) => changeBlankLineMode(v as ReaderBlankLineMode)}
        >
          <option value="as_is">{T.novel.readerBlankLineAsIs}</option>
          <option value="spaced">{T.novel.readerBlankLineSpaced}</option>
          <option value="compact">{T.novel.readerBlankLineCompact}</option>
        </ReaderSettingSelect>
        <ReaderSettingSelect
          id="novel-reader-font"
          label={`${T.novel.readerFontOption}${typographyForLabel}`}
          ariaLabel={T.novel.readerFontOption}
          error={typographyErrors.font ?? ""}
          value={readerFont}
          disabled={setFontM.isPending}
          onChange={(v) => changeFont(v as ReaderFont)}
        >
          <option value="shippori_mincho">{T.novel.readerFontShipporiMincho}</option>
          <option value="biz_ud_mincho">{T.novel.readerFontBizUdMincho}</option>
          <option value="klee_one">{T.novel.readerFontKleeOne}</option>
          <option value="gothic">{T.novel.readerFontGothic}</option>
          <option value="maru">{T.novel.readerFontMaru}</option>
          <option value="default">{T.novel.readerFontStandard}</option>
        </ReaderSettingSelect>
        <ReaderSettingSlider
          id="novel-reader-font-size"
          label={`${T.novel.readerFontSizeOption}${typographyForLabel}`}
          ariaLabel={T.novel.readerFontSizeOption}
          error={typographyErrors.font_size ?? ""}
          min={12}
          max={24}
          step={1}
          value={readerFontSize}
          valueLabel={T.novel.readerFontSizeValue(readerFontSize)}
          onChange={changeFontSize}
        />
        <ReaderSettingSlider
          id="novel-reader-line-height"
          label={`${T.novel.readerLineHeightOption}${typographyForLabel}`}
          ariaLabel={T.novel.readerLineHeightOption}
          error={typographyErrors.line_height ?? ""}
          min={1.4}
          max={2.6}
          step={0.1}
          value={readerLineHeight}
          valueLabel={T.novel.readerLineHeightValue(readerLineHeight)}
          onChange={changeLineHeight}
        />
        {/* 音声設定: 押すと読み上げの
            ボイスを選択するウィンドウへ移動する。 */}
        <div className="mt-3 border-t pt-3" style={{ borderColor: "var(--border)" }}>
          <button
            type="button"
            onClick={() => {
              setSettingsOpen(false);
              setVoiceSettingsOpen(true);
            }}
            className="flex w-full items-center justify-between rounded-2xl px-4 py-3 text-left font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            <span>{T.voice.novelVoiceSettings}</span>
            <span aria-hidden="true" style={{ color: "var(--dim)" }}>›</span>
          </button>
        </div>
      </div>
    </div>
  ) : null;
  const voiceSettingsSheet = voiceSettingsOpen ? (
    <NovelVoiceSheet
      novelId={novelId}
      novelTitle={novel.title || T.novel.untitled}
      onClose={() => setVoiceSettingsOpen(false)}
    />
  ) : null;
  // 読み上げの再生位置へ本文を追随させる。
  // 縦書き・横書きのどちらの表示でも同じ部品を置く。
  const playbackFollower = (
    <NovelPlaybackFollower
      novelId={novelId}
      chapterNo={chapterNo}
      orientation={orientation}
      displayMode={displayMode}
      items={verticalItems}
      voiceData={novelVoice.data}
      articleRef={articleRef}
      headerRef={headerRef}
      jumpToAnchorRef={jumpToAnchorRef}
      onFollowChapter={(targetChapterNo) =>
        go({ kind: "novel-read", novelId, chapterNo: targetChapterNo, from })
      }
    />
  );

  // 縦書きの時は、戻る・タイトル・設定も既定では
  // 出さず、本文だけを画面いっぱい（横幅・高さとも）に表示する。
  // 中央タップでメニューが上から被さり、
  // もう一度タップすると本文だけに戻る。高さはチャット画面と同じ
  // 100dvh 基準にする（dvh で実際に見えている高さまで使う。ツールバーの出入りで高さが
  // 変わった時は枠の実寸追従と読み位置の目印でページ分けを補正する）。
  if (immersiveVertical) {
    // 全章通しのページ数: ページ数表記と
    // スライダーは章内ではなく全章まとめてのページ数で出し、
    // スライダーで別の章まで一気に移動できるようにする。各章の
    // ページ数は裏で少しずつ数え（VerticalPageCounter）、数え終わる
    // までは文字数から見積もったページ数で表示して、確定した章から
    // 差し替える。見積もりは、数え終わった章の「実際のページ数 ÷
    // 見積もり」の比で補正し、段落の境目の無駄などをならす。
    // 読める本文が無い章はページ数に含めず、スライダーの着地先にも
    // ならない。
    const readerFrameH = readerWrapH - readerSafeBottomH;
    const readerPitch = Math.max(1, Math.round(readerFontSize * readerLineHeight));
    const readerColsPerPage =
      readerFrameW > 0 ? Math.max(1, Math.floor((readerFrameW - 24) / readerPitch)) : 0;
    const charsPerCol =
      readerFrameH > 0
        ? Math.max(
            1,
            Math.floor(
              (readerFrameH - VERTICAL_PAD_TOP - VERTICAL_PAD_BOTTOM) / readerFontSize,
            ),
          )
        : 0;
    const charsPerPage = charsPerCol * readerColsPerPage;
    const pageCountKey = [
      novelId,
      displayMode,
      blankLineMode,
      readerFont,
      readerFontSize,
      readerLineHeight,
      readerFrameW,
      readerFrameH,
      readerFontEpoch,
    ].join("|");
    const unitMetas = units.map((u) => {
      const done = u.scenes.filter((sc) => sc.status === "done");
      const charCount =
        done.reduce((sum, sc) => sum + sc.body.length, 0) +
        (displayMode === "detail"
          ? done.reduce((sum, sc) => sum + T.novel.readerSceneHeading(sc.scene_no).length, 0)
          : 0) +
        (u.chapterNo != null && done.length > 0
          ? T.novel.readerChapterHeading(u.chapterNo).length
          : 0);
      return {
        unit: u,
        unitKey: String(u.chapterNo ?? "whole"),
        readable: done.length > 0,
        charCount,
        version: done.map((sc) => `${sc.id}:${sc.body.length}`).join(","),
        rawEstimate:
          charsPerPage > 0 ? Math.max(1, Math.ceil(charCount / charsPerPage)) : 1,
      };
    });
    const currentMeta = unitMetas[idx];
    const localPageInfo =
      readerPageInfo && currentMeta && readerPageInfo.unitKey === currentMeta.unitKey
        ? readerPageInfo
        : null;
    // 数え終わった章（現在の章は表示中の実測を優先）で見積もりの
    // 補正比を求める。
    let countedActualSum = 0;
    let countedEstimateSum = 0;
    for (const meta of unitMetas) {
      if (!meta.readable) continue;
      const counted = countedPages[meta.unitKey];
      const actual =
        meta === currentMeta && localPageInfo
          ? localPageInfo.totalPages
          : counted && counted.key === `${pageCountKey}|${meta.version}`
            ? counted.pages
            : null;
      if (actual != null) {
        countedActualSum += actual;
        countedEstimateSum += meta.rawEstimate;
      }
    }
    const estimateRatio =
      countedEstimateSum > 0
        ? Math.min(1.8, Math.max(0.6, countedActualSum / countedEstimateSum))
        : 1;
    const unitPages = unitMetas.map((meta) => {
      if (!meta.readable) return 0;
      if (meta === currentMeta && localPageInfo) return localPageInfo.totalPages;
      const counted = countedPages[meta.unitKey];
      if (counted && counted.key === `${pageCountKey}|${meta.version}`) return counted.pages;
      return Math.max(1, Math.round(meta.rawEstimate * estimateRatio));
    });
    const globalTotalPages = Math.max(
      1,
      unitPages.reduce((sum, pages) => sum + pages, 0),
    );
    const offsetBeforeCurrent = unitPages
      .slice(0, idx)
      .reduce((sum, pages) => sum + pages, 0);
    const globalPage = Math.min(
      globalTotalPages - 1,
      Math.max(
        0,
        pendingJump
          ? pendingJump.globalPage
          : offsetBeforeCurrent +
              (localPageInfo
                ? localPageInfo.page
                : entryAtLast
                  ? Math.max(0, (unitPages[idx] ?? 1) - 1)
                  : 0),
      ),
    );
    // ページ移動スライダーは全章で2ページ以上ある時に出し、その時は
    // フッターの高さ分も本文の縮小で差し引く（全章で1ページだけの
    // 作品ではスライダーが無いため、ヘッダー分だけ縮小する）。
    const showPageSlider = globalTotalPages > 1 && readerFrameW > 0 && readerFrameH > 0;
    const footerOverlayH = showPageSlider ? sliderOverlayH : 0;
    // スライダー表示時の縮小率は、枠全体ではなく「文字の下端」で
    // 合わせる。文字の下端は枠の
    // 下端より、セーフエリア分の下余白と本文の下余白
    // （VERTICAL_PAD_BOTTOM、ページ数表記用でスライダー表示中は
    // 表記自体が消える）だけ上にある。文字の下端がフッターの上端
    // （スライダー枠の上余白4px分だけ上）にちょうど届く縮小率に
    // すると、スライダー自体には被らず本文を最大まで広げられる。
    // 押している間の吹き出しはフッター上端より上へ出るため文字と
    // 重なるが、それは許容する。
    const textBottomH = readerWrapH - readerSafeBottomH - VERTICAL_PAD_BOTTOM;
    const readerScale =
      readerWrapH > 0
        ? Math.min(
            1,
            showPageSlider && textBottomH > 0
              ? (readerWrapH - footerOverlayH - chromeOverlayH) / textBottomH
              : (readerWrapH - chromeOverlayH - footerOverlayH) / readerWrapH,
          )
        : 1;
    // スライダーのつまみの左端からの割合（右端＝最初のページのため
    // ページが進むほど小さくなる）。押している間の吹き出しの位置に使う。
    const sliderThumbFromLeft =
      globalTotalPages > 1 ? 1 - globalPage / (globalTotalPages - 1) : 1;
    // 全章のページ数計測の対象（読める章だけ。現在の章に近い章から
    // 数え、スライダーで近くの章へ跳ぶ時の見積もりを早く確定させる）。
    const countUnits: VerticalCountUnit[] = unitMetas
      .map((meta, i) => ({ meta, distance: Math.abs(i - idx) }))
      .filter(({ meta }) => meta.readable)
      .sort((a, b) => a.distance - b.distance)
      .map(({ meta }) => ({
        unitKey: meta.unitKey,
        version: meta.version,
        unit: meta.unit,
      }));
    const countedKeys = new Set(
      Object.values(countedPages).map((counted) => counted.key),
    );
    // スライダーで指定された全章通しのページ（0始まり）を、着地先の
    // 章とその章内のページへ直す。同じ章ならその場で跳び、別の章なら
    // 着地先を控えて、引いている間でもその章へ切り替える（切り替えは
    // 短い間隔で間引く。上の scheduleSliderJump を参照）。
    const jumpToGlobalPage = (target: number) => {
      const clamped = Math.min(globalTotalPages - 1, Math.max(0, target));
      let offset = 0;
      for (let i = 0; i < unitMetas.length; i++) {
        const meta = unitMetas[i]!;
        const pages = unitPages[i] ?? 0;
        if (!meta.readable || pages <= 0) continue;
        if (clamped < offset + pages) {
          const localPage = clamped - offset;
          if (i === idx) {
            cancelSliderJump();
            setPendingJump(null);
            jumpToPageRef.current?.(localPage);
          } else {
            setPendingJump({
              chapterNo: meta.unit.chapterNo,
              unitKey: meta.unitKey,
              localPage,
              globalPage: clamped,
            });
            scheduleSliderJump(meta.unit.chapterNo);
          }
          return;
        }
        offset += pages;
      }
    };
    return (
      <main
        className="fixed right-0 left-0 z-20"
        style={{
          top: "var(--header-height, 0px)",
          height: "calc(100dvh - var(--header-height, 0px))",
          background: "var(--bg)",
        }}
      >
        <div
          ref={readerWrapRef}
          className="h-full px-2 motion-safe:transition-transform motion-safe:duration-[250ms] motion-safe:ease-out sm:px-3"
          style={{
            // 下余白は端末のセーフエリア（ホームインジケータ分）だけにし、
            // ホスト側フッター分（--host-footer-bottom に含まれる
            // --bottom-padding）は無視する。
            // サブチャットから開いた時に下へ出る Muse のフッター分まで
            // 空けると、その分だけ本文下に余白が表示されていたため。
            // これでフッターの有無によらず本文の表示領域は変わらず、
            // フッターが無い時と全く同じ組版になる。設定シート等の
            // 操作要素は従来通りフッター分を避ける（sheet-overlay）。
            paddingBottom: "var(--twsa-safe-area-inset-bottom, 0px)",
            // メニュー表示中は本文をメニューの高さ分だけ下げて縮小し、
            // 全文がメニューの下・フッターのスライダーの上に収まる
            // ようにする。transform のためページ分けは変わらない。
            transform:
              chromeVisible &&
              readerWrapH > chromeOverlayH + footerOverlayH &&
              chromeOverlayH > 0 &&
              readerScale > 0
                ? `translateY(${chromeOverlayH}px) scale(${readerScale})`
                : "translateY(0px) scale(1)",
            transformOrigin: "50% 0",
          }}
        >
          <VerticalReader
            key={`${novelId}:${chapterNo ?? "whole"}:${displayMode}`}
            items={verticalItems}
            prevItems={prevVerticalItems}
            nextItems={nextVerticalItems}
            fontSize={readerFontSize}
            fontFamily={READER_FONT_FAMILY[readerFont]}
            fontEpoch={readerFontEpoch}
            lineHeight={readerLineHeight}
            startAtLast={entryAtLast}
            initialAnchor={entryAnchor?.anchor ?? resumeAnchor}
            initialPage={
              pendingJump && pendingJump.chapterNo === chapterNo
                ? pendingJump.localPage
                : undefined
            }
            pageIndicator={{ page: globalPage + 1, total: globalTotalPages }}
            hidePageIndicator={chromeVisible && showPageSlider}
            onAnchorChange={handleVerticalAnchor}
            chromeVisible={chromeVisible}
            onToggleChrome={() => setChromeVisible((v) => !v)}
            onPageInfoChange={(info) => {
              const unitKey = currentMeta?.unitKey ?? String(chapterNo ?? "whole");
              setReaderPageInfo((prev) =>
                prev &&
                prev.unitKey === unitKey &&
                prev.page === info.page &&
                prev.totalPages === info.totalPages
                  ? prev
                  : { unitKey, ...info },
              );
              // 表示中の章のページ数は実測で確定しているため、全章の
              // 計測結果としても記録する（裏の計測で数え直さない）。
              if (currentMeta?.readable) {
                const key = `${pageCountKey}|${currentMeta.version}`;
                setCountedPages((prev) =>
                  prev[unitKey]?.key === key && prev[unitKey]?.pages === info.totalPages
                    ? prev
                    : { ...prev, [unitKey]: { key, pages: info.totalPages } },
                );
              }
              // スライダーで跳んだ章の表示位置が確定したら、着地先の
              // 控えは使い終わりにする（以後は実測のページ数を出す）。
              if (pendingJump && pendingJump.unitKey === unitKey) {
                setPendingJump(null);
              }
              // 表示位置が決まったら「最後のページから開く」印は
              // 使い終わりにする（上の entryAtLast のコメント参照。
              // 縦書き自体は作り直されないため表示位置は変わらない）。
              if (entryAtLast) setEntryAtLast(false);
            }}
            jumpToPageRef={jumpToPageRef}
            jumpToAnchorRef={jumpToAnchorRef}
            pageNavRef={pageNavRef}
            emptyText={doneScenes.length === 0 ? T.novel.bodyEmpty : undefined}
            onNextChapter={
              nextReadable && next
                ? () => goChapter(next.chapterNo, false, false, true)
                : undefined
            }
            onPrevChapter={
              prev && prevVerticalItems
                ? () => goChapter(prev.chapterNo, true, false, true)
                : undefined
            }
          />
        </div>
        {/* メニュー表示中は本文が縮小して左右に余白が生じる。その余白は
            本文枠の外のため端タップが届かなかった。余白の幅ちょうどの
            タップ領域を左右に置き、通常時と同じ左右移動（左=次・
            右=前、末尾ではメニュー開閉）にする。ヘッダーとスライダーの
            高さ分は避け、それらの操作を妨げない。 */}
        {chromeVisible &&
          readerWrapH > chromeOverlayH + footerOverlayH &&
          chromeOverlayH > 0 &&
          readerScale > 0 &&
          readerScale < 1 && (
            <>
              <button
                type="button"
                tabIndex={-1}
                aria-label={T.novel.readerNextPageAria}
                onClick={() => pageNavRef.current?.next()}
                className={`${READER_TAP_CLASS} left-0 z-[5]`}
                style={{
                  top: chromeOverlayH,
                  bottom: footerOverlayH,
                  width: `calc((100% - ${readerScale * 100}%) / 2)`,
                }}
              />
              <button
                type="button"
                tabIndex={-1}
                aria-label={T.novel.readerPrevPageAria}
                onClick={() => pageNavRef.current?.prev()}
                className={`${READER_TAP_CLASS} right-0 z-[5]`}
                style={{
                  top: chromeOverlayH,
                  bottom: footerOverlayH,
                  width: `calc((100% - ${readerScale * 100}%) / 2)`,
                }}
              />
            </>
          )}
        {/* 全章のページ数を裏で少しずつ数える（表示はしない）。
            スライダー操作中は止め、総ページ数が途中で変わらないようにする。 */}
        <VerticalPageCounter
          units={countUnits}
          countedKeys={countedKeys}
          countKey={pageCountKey}
          displayMode={displayMode}
          blankLineMode={blankLineMode}
          fontSize={readerFontSize}
          fontFamily={READER_FONT_FAMILY[readerFont]}
          lineHeight={readerLineHeight}
          frameH={readerFrameH}
          colsPerPage={readerColsPerPage}
          fontEpoch={readerFontEpoch}
          paused={sliderPressed}
          onCounted={(unitKey, key, pages) =>
            setCountedPages((prev) =>
              prev[unitKey]?.key === key && prev[unitKey]?.pages === pages
                ? prev
                : { ...prev, [unitKey]: { key, pages } },
            )
          }
        />
        {/* 中央タップで出し入れするメニュー（上から被せる） */}
        <div
          ref={chromeOverlayRef}
          aria-hidden={!chromeVisible}
          className="absolute inset-x-0 top-0 z-30 px-3 pt-3 pb-3 motion-safe:transition-[transform,opacity] motion-safe:duration-[250ms] motion-safe:ease-out"
          style={{
            background: "var(--bg)",
            borderBottom: "1px solid var(--border)",
            boxShadow: "0 8px 24px rgba(0, 0, 0, 0.18)",
            transform: chromeVisible ? "translateY(0)" : "translateY(-110%)",
            opacity: chromeVisible ? 1 : 0,
            pointerEvents: chromeVisible ? "auto" : "none",
          }}
        >
          {headerRow}
          {chapterNavTop}
        </div>
        {/* 章一覧の吹き出し: ヘッダーの章
            タイトルをタップすると、ヘッダーの下に全章のタイトルが
            並ぶスクロールできる吹き出しが出る。今の章が中央に来る
            位置から開き（上の useLayoutEffect）、章をタップすると
            その章の最初へ移動する。未生成の章も並べるが押せない
            （目次と同じ扱い）。本文に被せて出すため、ヘッダーの
            高さ（本文の縮小量）には影響しない。外側のタップ・Esc・
            章タイトルの再タップで閉じる（外側タップは下の透明な
            面が受け、本文のページ送り・メニュー開閉には渡さない）。 */}
        {chapterListOpen && chromeVisible && (
          <>
            <div
              aria-hidden="true"
              className="absolute inset-0 z-[35]"
              onClick={(e) => {
                // 外側で押して吹き出しの内側で離した場合は閉じない
                // （タッチでは離した時の
                // click が押し始めのこの面へ届くため座標で判定する。内側で押して外側で離した場合は click がこの面へ
                // 届かないため元々閉じない）。
                const panel = chapterListPanelRef.current;
                if (panel) {
                  const r = panel.getBoundingClientRect();
                  if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return;
                }
                setChapterListOpen(false);
              }}
            />
            <div
              ref={chapterListPanelRef}
              role="dialog"
              aria-label={T.novel.readerChapterListTitle}
              className="popover-menu absolute inset-x-3 z-[36] mx-auto max-w-2xl rounded-2xl shadow-xl"
              style={{
                top: (chromeOverlayH > 0 ? chromeOverlayH : 64) + 8,
                transformOrigin: "top center",
                background: "var(--surface)",
                border: "1px solid var(--border)",
                color: "var(--text)",
              }}
            >
              <span
                aria-hidden="true"
                className="absolute -top-1.5 left-16 h-3 w-3 rotate-45"
                style={{
                  background: "var(--surface)",
                  borderTop: "1px solid var(--border)",
                  borderLeft: "1px solid var(--border)",
                }}
              />
              <div
                ref={chapterListRef}
                // 高さは7章分ほどにし、今の章が中央に来て前後3章ずつが
                // 見える形にする（全章が収まる高さだと中央に寄せられない
                // ため）。章が7つ以下の時は全章分だけの高さにする。
                className={`relative overflow-y-auto overscroll-contain rounded-2xl p-1.5 ${
                  units.length > 7 ? "h-[min(52dvh,18.25rem)]" : "max-h-[min(52dvh,18.25rem)]"
                }`}
              >
                {units.map((u, i) => {
                  const readable = unitDoneCount(u) > 0;
                  const current = i === idx;
                  const titleLabel = u.chapterNo != null ? u.title : T.novel.tocWholeTitle;
                  return (
                    <button
                      key={String(u.chapterNo ?? "whole")}
                      type="button"
                      disabled={!readable}
                      data-current-chapter={current ? "true" : undefined}
                      aria-current={current ? "true" : undefined}
                      aria-label={T.novel.tocOpenChapterAria(titleLabel)}
                      onClick={() => {
                        setChapterListOpen(false);
                        if (current) {
                          // 今の章を選んだらその章の最初のページへ戻す
                          // （章が変わらないため goChapter では動かない）。
                          cancelSliderJump();
                          setPendingJump(null);
                          setEntryAtLast(false);
                          jumpToPageRef.current?.(0);
                        } else {
                          goChapter(u.chapterNo, false, true);
                        }
                      }}
                      className="popover-menu-item flex w-full items-center gap-2 rounded-xl px-3 py-2.5 text-left text-sm disabled:opacity-50"
                      style={{
                        background: current ? "var(--accent-soft)" : undefined,
                        color: "var(--text)",
                        fontWeight: current ? 700 : undefined,
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">{titleLabel}</span>
                      {current && (
                        <span className="shrink-0 text-xs font-bold" style={{ color: "var(--accent)" }}>
                          {T.novel.readerCurrentChapter}
                        </span>
                      )}
                      {!readable && (
                        <span
                          className="shrink-0 rounded-full px-2.5 py-0.5 text-xs font-bold"
                          style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
                        >
                          {T.novel.tocNotGenerated}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          </>
        )}
        {/* ページ移動スライダー: 中央タップで
            メニューを出した時に下部へフェードで表示し、スライドすると
            全章通しのページ数で一気に移動でき、別の章まで跳べる
            （別の章が着地先の時は引いている間でも切り替える）。本文に被らないよう本文の縮小
            範囲の外（フッター）に置き、この高さ分も本文の縮小で
            差し引く。本文との距離が離れすぎていたため
            余白を詰めた: 上余白4px、枠の上下余白6px、
            下余白は8px＋セーフエリア（ホームインジケータ分）。
            押している間はつまみの上に今のページ数の吹き出しを出し、
            離すと消す（吹き出しは絶対配置でフッターの
            高さ＝本文の縮小量には影響せず、文字に重なってもよい。本文はスライダー自体に被らない範囲まで広げる）。
            向きは縦書きの読み進め方向に合わせ、右端が最初のページで
            左へ進むほど後のページになる。値とページ番号を反転させて
            実現するため、矢印キーも左=次・右=前になり、本文の矢印
            キー操作と一致する。色の染まりも右から左へ進む向きに
            するため、標準の描画ではなく .page-slider（theme.css）で
            トラックを描き、染まる割合を --page-slider-fill で渡す。 */}
        <div
          ref={sliderOverlayRef}
          aria-hidden={!chromeVisible || !showPageSlider}
          className="absolute inset-x-0 bottom-0 z-30 px-3 pt-1 motion-safe:transition-[opacity,transform] motion-safe:duration-[250ms] motion-safe:ease-out"
          style={{
            paddingBottom:
              "calc(0.5rem + var(--twsa-safe-area-inset-bottom, 0px))",
            opacity: chromeVisible && showPageSlider ? 1 : 0,
            transform:
              chromeVisible && showPageSlider ? "translateY(0)" : "translateY(8px)",
            pointerEvents: chromeVisible && showPageSlider ? "auto" : "none",
          }}
          onPointerDown={(e) => {
            sliderFooterTapRef.current = e.target === e.currentTarget;
          }}
          onClick={() => {
            if (!sliderFooterTapRef.current) return;
            sliderFooterTapRef.current = false;
            setChromeVisible(false);
          }}
        >
          {showPageSlider && (
            <div
              className="mx-auto flex max-w-xl items-center gap-3 rounded-full px-4 py-1.5"
              style={{
                background: "var(--surface)",
                border: "1px solid var(--border)",
                boxShadow: "0 8px 24px rgba(0, 0, 0, 0.18)",
                pointerEvents: chromeVisible ? "auto" : "none",
              }}
            >
              <div className="relative min-w-0 flex-1">
                {sliderPressed && chromeVisible && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute bottom-full z-10 mb-2.5 -translate-x-1/2 rounded-full px-3.5 py-1.5 text-base font-bold whitespace-nowrap tabular-nums"
                    style={{
                      // つまみの真上に置く（つまみは両端で半径10px分
                      // 内側に入る）。端では画面からはみ出さないよう
                      // 左右に下限・上限を付ける。
                      left: `clamp(2.5rem, calc(${sliderThumbFromLeft * 100}% + ${10 - sliderThumbFromLeft * 20}px), calc(100% - 2.5rem))`,
                      background: "var(--accent-bg)",
                      color: "var(--on-accent)",
                      boxShadow: "0 6px 18px rgba(0, 0, 0, 0.25)",
                    }}
                  >
                    {T.novel.readerPageBubble(globalPage + 1, globalTotalPages)}
                    <span
                      aria-hidden="true"
                      className="absolute top-full left-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rotate-45"
                      style={{ background: "var(--accent-bg)" }}
                    />
                  </div>
                )}
                <input
                  type="range"
                  aria-label={T.novel.readerPageSliderAria}
                  aria-valuetext={T.novel.readerPageIndicator(
                    globalPage + 1,
                    globalTotalPages,
                  )}
                  min={1}
                  max={globalTotalPages}
                  step={1}
                  value={globalTotalPages - globalPage}
                  tabIndex={chromeVisible ? 0 : -1}
                  onChange={(e) =>
                    jumpToGlobalPage(globalTotalPages - Number(e.target.value))
                  }
                  onPointerDown={() => setSliderPressed(true)}
                  onPointerUp={() => setSliderPressed(false)}
                  onPointerCancel={() => setSliderPressed(false)}
                  onBlur={() => setSliderPressed(false)}
                  onKeyDown={(e) => {
                    if (
                      ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(e.key)
                    ) {
                      setSliderPressed(true);
                    }
                  }}
                  onKeyUp={() => setSliderPressed(false)}
                  className="page-slider block w-full min-w-0"
                  style={
                    {
                      touchAction: "auto",
                      "--page-slider-fill": `${(globalPage / (globalTotalPages - 1)) * 100}%`,
                    } as CSSProperties
                  }
                />
              </div>
              <span
                className="shrink-0 text-xs font-bold tabular-nums"
                style={{ color: "var(--dim)" }}
              >
                {T.novel.readerPageIndicator(globalPage + 1, globalTotalPages)}
              </span>
            </div>
          )}
        </div>
        {settingsSheet}
        {voiceSettingsSheet}
        {chapterLoadingOverlay}
        {playbackFollower}
      </main>
    );
  }

  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-10">
      {playbackFollower}
      {/* 戻るボタン＋章タイトルは固定ヘッダー。
          右上に設定ボタン。 */}
      <div ref={headerRef} className="sticky top-0 z-30 -mx-4 px-4 pt-4 pb-2" style={{ background: "var(--bg)" }}>
        {headerRow}
      </div>

      {chapterNavTop}

      {displayMode === "json" ? (
        <article className="mt-5 rounded-3xl px-4 py-4" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
          <pre className="font-mono text-xs leading-relaxed whitespace-pre-wrap" style={{ color: "var(--text)" }}>{rawJson}</pre>
        </article>
      ) : doneScenes.length === 0 ? (
        <p className="mt-6 text-sm" style={{ color: "var(--dim)" }}>{T.novel.bodyEmpty}</p>
      ) : (
        <article ref={articleRef} className="mt-5 rounded-3xl px-4 py-4" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
          {horizontalItems.map(({ item, i }, renderedIdx) =>
            item.heading ? (
              <h3
                key={i}
                data-reader-item={i}
                className="font-display text-sm font-black"
                style={{ color: "var(--dim)", marginTop: renderedIdx === 0 ? 0 : "2rem" }}
              >
                {item.text}
              </h3>
            ) : (
              <p
                key={i}
                data-reader-item={i}
                className="whitespace-pre-wrap"
                style={{
                  ...bodyTextStyle,
                  marginTop:
                    renderedIdx === 0
                      ? 0
                      : horizontalItems[renderedIdx - 1]?.item.heading
                        ? "0.5rem"
                        : `${item.blankBefore * readerLineHeight}em`,
                }}
              >
                {item.text}
              </p>
            ),
          )}
        </article>
      )}

      {chapterNavBottom}

      {settingsSheet}
        {voiceSettingsSheet}
      {chapterLoadingOverlay}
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
      <div className="flex max-h-full w-full max-w-2xl flex-col rounded-3xl p-5" style={{ background: "var(--surface)" }}>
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
          style={{ background: "var(--accent-bg)" }}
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
  const home = useQuery({ queryKey: ["home"], queryFn: () => api.listHome({ device_key: readerDeviceKey() }) });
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
  // 自由入力モデルの有効性と、実行可否の赤色警告用の全体設定。
  const [modelValid, setModelValid] = useState(true);
  const globalSettings = useQuery({
    queryKey: ["global-settings"],
    queryFn: () => api.getGlobalSettings({ device_key: readerDeviceKey() }),
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });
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
  const canSkipPolish = !completed && novel.status !== "polishing" && !novel.polish_stage;
  const [skipPolish, setSkipPolish] = useState(novel.skip_polish);
  const save = useMutation({
    mutationFn: async () =>
      await api.updateNovelSettings({
        novel_id: novel.id,
        ...(canSkipPolish && skipPolish !== novel.skip_polish ? { skip_polish: skipPolish } : {}),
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
      <div className="flex max-h-full w-full max-w-2xl flex-col overflow-hidden rounded-3xl" style={{ background: "var(--surface)" }}>
        {structuralEditable && step === 1 ? (
          <TopActionBar
            title={T.novel.settingsTitle}
            stepLabel={`${T.common.stepIndicator(1, 2)} ${T.common.stepCharacters}`}
            leftLabel={T.common.cancel}
            onLeft={onClose}
            rightLabel={T.common.next}
            onRight={goNextSettings}
            rightDisabled={selected.length < 1}
            onClose={onClose}
          />
        ) : (
          <TopActionBar
            title={T.novel.settingsTitle}
            stepLabel={structuralEditable ? `${T.common.stepIndicator(2, 2)} ${T.common.stepSettings}` : T.common.stepSettings}
            leftLabel={structuralEditable ? T.common.back : T.common.cancel}
            onLeft={structuralEditable ? () => setStep(1) : onClose}
            rightLabel={T.novel.saveSettings}
            onRight={() => {
              if ((engine === "antigravity" || engine === "claude" || engine === "copilot" || engine === "codex" || engine === "gemini") && (!modelValid || (model !== "" && !isValidModelName(model)))) {
                setError(T.enginePicker.customRequired);
                return;
              }
              save.mutate();
            }}
            rightDisabled={save.isPending || (structuralEditable && !selected.length)}
            onClose={onClose}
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
              {STYLE_KEYS.filter(k => k !== "subjective" || novel.viewpoint_name || novel.style_preset === k).map((k) => (
                <option key={k} value={k}>{stylePreset(k, novel.viewpoint_name).label}</option>
              ))}
            </select>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{stylePreset(style, novel.viewpoint_name).desc}</p>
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
          {canSkipPolish && <SkipPolishOption checked={skipPolish} onChange={setSkipPolish} />}
          <section>
            {label(T.novel.aiSetting)}
            <div className="mt-2 flex flex-wrap gap-2">
              <select
                aria-label={T.novel.aiSetting}
                value={engine}
                disabled={completed}
                onChange={(e) => { setEngine(e.target.value); setModel(e.target.value === "claude" ? "sonnet" : e.target.value === "antigravity" || e.target.value === "copilot" || e.target.value === "codex" || e.target.value === "gemini" ? "auto" : ""); }}
                className="rounded-full px-3 py-2 text-sm font-bold disabled:opacity-50"
                style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
              >
                <NovelAiEngineOptions />
              </select>
              {(engine === "antigravity" || engine === "claude" || engine === "copilot" || engine === "codex" || engine === "gemini") && (
                <ModelPicker
                  engine={engine as "antigravity" | "claude" | "copilot" | "codex" | "gemini"}
                  value={model || (engine === "antigravity" || engine === "copilot" || engine === "codex" || engine === "gemini" ? "auto" : "sonnet")}
                  disabled={completed}
                  ariaLabel={T.enginePicker.modelLabel}
                  onChange={setModel}
                  onValidityChange={setModelValid}
                  selectClassName="rounded-full px-3 py-2 text-sm font-bold disabled:opacity-50"
                  selectStyle={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                />
              )}
            </div>
            <EngineWarning
              status={globalSettings.data?.engine_status}
              engine={engine || (globalSettings.data?.reply_engine ?? "")}
            />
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
// updateNovelSettings に間隔・推敲・AIの項目を渡す（作品設定シートの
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
  // 自由入力モデルの有効性と、実行可否の赤色警告用の全体設定。
  const [modelValid, setModelValid] = useState(true);
  const globalSettings = useQuery({
    queryKey: ["global-settings"],
    queryFn: () => api.getGlobalSettings({ device_key: readerDeviceKey() }),
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });
  const [error, setError] = useState("");
  // 完成済みの作品では生成間隔・生成に使うAIを変更できない。
  const completed = novel.status === "done";
  const canSkipPolish = !completed && novel.status !== "polishing" && !novel.polish_stage;
  const [skipPolish, setSkipPolish] = useState(novel.skip_polish);
  const save = useMutation({
    mutationFn: async () =>
      await api.updateNovelSettings({
        novel_id: novel.id,
        ...(canSkipPolish && skipPolish !== novel.skip_polish ? { skip_polish: skipPolish } : {}),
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
    if ((engine === "antigravity" || engine === "claude" || engine === "copilot" || engine === "codex" || engine === "gemini") && (!modelValid || (model !== "" && !isValidModelName(model)))) {
      setError(T.enginePicker.customRequired);
      return;
    }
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
      <div className="flex max-h-full w-full max-w-2xl flex-col rounded-3xl p-5" style={{ background: "var(--surface)" }}>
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
          {canSkipPolish && <SkipPolishOption checked={skipPolish} onChange={setSkipPolish} />}
          <section>
            {label(T.novel.aiSetting)}
            <div className="mt-2 flex flex-wrap gap-2">
              <select
                aria-label={T.novel.aiSetting}
                value={engine}
                disabled={completed}
                onChange={(e) => { setEngine(e.target.value); setModel(e.target.value === "claude" ? "sonnet" : e.target.value === "antigravity" || e.target.value === "copilot" || e.target.value === "codex" || e.target.value === "gemini" ? "auto" : ""); }}
                className="rounded-full px-3 py-2 text-sm font-bold disabled:opacity-50"
                style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
              >
                <NovelAiEngineOptions />
              </select>
              {(engine === "antigravity" || engine === "claude" || engine === "copilot" || engine === "codex" || engine === "gemini") && (
                <ModelPicker
                  engine={engine as "antigravity" | "claude" | "copilot" | "codex" | "gemini"}
                  value={model || (engine === "antigravity" || engine === "copilot" || engine === "codex" || engine === "gemini" ? "auto" : "sonnet")}
                  disabled={completed}
                  ariaLabel={T.enginePicker.modelLabel}
                  onChange={setModel}
                  onValidityChange={setModelValid}
                  selectClassName="rounded-full px-3 py-2 text-sm font-bold disabled:opacity-50"
                  selectStyle={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                />
              )}
            </div>
            <EngineWarning
              status={globalSettings.data?.engine_status}
              engine={engine || (globalSettings.data?.reply_engine ?? "")}
            />
          </section>
        </div>
        {error && <p className="mt-2 text-sm font-bold" role="alert" style={{ color: "var(--danger)" }}>{error}</p>}
        <button
          type="button"
          onClick={submit}
          disabled={save.isPending}
          className="mt-4 rounded-full px-6 py-3 font-bold text-white disabled:opacity-50"
          style={{ background: "var(--accent-bg)" }}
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
  useEffect(() => {
    const src = coverImg?.src;
    if (!src || !src.startsWith("blob:")) return;
    return () => URL.revokeObjectURL(src);
  }, [coverImg]);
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
      <div className="flex max-h-full w-full max-w-2xl flex-col rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.novel.coverSheetTitle} closeAria={T.common.close} onClose={onClose} />
        <div className="mt-3 flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto pr-1">
          <div className="flex justify-center">
            {novel.cover_url ? (
              <img
                src={novel.cover_thumb_url ?? novel.cover_url}
                alt={T.novel.coverAlt(novel.title || T.novel.untitled)}
                draggable={false}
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
                    style={{ background: "var(--accent-bg)" }}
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
                  style={{ background: "var(--accent-bg)" }}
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
                  style={{ background: "var(--accent-bg)" }}
                >
                  {T.novel.coverGenerateButton}
                </button>
                {data.work != null && (
                  <p className="mt-1.5 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
                    {data.work.status === "auth_wait"
                      ? T.novel.workAuthWait(novelWorkLabel(data.work), waitEngineName(data.work.engine), data.work.engine === "gemini")
                      : data.work.status === "rate_wait"
                        ? T.novel.workRateWait(novelWorkLabel(data.work), data.work.resume_at ? formatNextRun(data.work.resume_at) : "", waitEngineName(data.work.engine))
                        : T.novel.workPending(novelWorkLabel(data.work))}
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
