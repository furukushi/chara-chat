import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { TEXTS as T } from "./display-texts";
import { useNow, elapsedSecondsSince, formatElapsed, failReasonLabel } from "./shared";
import type { RequestInfo, CharacterItem } from "./shared";


// 一度表示できた画像URLの記録（セッション内）。一覧の定期再取得や画面遷移で
// Avatar が作り直されても、読み込み中プレースホルダを出し直してちらつかせない。
// 再取得でURLのクエリ（署名等）だけが変わる場合もあるため、記録は
// クエリを除いた部分で照合する（同じ画像なのに毎回消えて見えるのを防ぐ）。
/**
 * 読み込み表示の退出フェード（100ms）。表示がパッと消えると目に
 * 痛いため、アンマウント時にその場の複製をテーマの外枠へ残し、
 * 不透明度を0へ落としてから取り除く。複製は固定配置で操作を
 * 受け付けないため、後ろに現れた本文の操作や配置には影響しない。
 * 登場側は .loading-fade（theme.css）が同じ100msで出す。
 */
export function useLoadingFadeOut<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (!el) return;
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) return;
      const clone = el.cloneNode(true) as HTMLElement;
      clone.removeAttribute("role");
      clone.removeAttribute("aria-label");
      clone.removeAttribute("aria-busy");
      clone.setAttribute("aria-hidden", "true");
      clone.classList.remove("loading-fade");
      Object.assign(clone.style, {
        position: "fixed",
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
        margin: "0",
        pointerEvents: "none",
        zIndex: "60",
        opacity: window.getComputedStyle(el).opacity,
        animation: "loading-fade-out 100ms var(--ease-out) forwards",
      });
      const host = el.closest("[data-theme-color]") ?? document.body;
      queueMicrotask(() => {
        // StrictMode の初回再実行では要素がまだ接続されているため、
        // その場合は複製を表示しない。host が未接続の場合も同様。
        if (el.isConnected || !host.isConnected) return;
        host.appendChild(clone);
        window.setTimeout(() => clone.remove(), 130);
      });
    };
  }, []);
  return ref;
}

/**
 * 画面遷移の読み込み表示。生成待ちの「…」と同じ形で少し大きい
 * ドットを画面中央に置き、下に遷移先の文言
 * （「一覧を読み込み中…」等）を出す。配置の大きさは呼び出し側の
 * className で決める。登場・退出とも100msのフェード。
 */
export function LoadingIndicator({
  label,
  className = "flex min-h-[50dvh] flex-col items-center justify-center gap-3",
}: {
  label: string;
  className?: string;
}) {
  const ref = useLoadingFadeOut<HTMLDivElement>();
  return (
    <div ref={ref} className={`loading-fade ${className}`} role="status" aria-label={label} aria-busy="true">
      <span className="loading-dots" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span className="text-sm font-bold" style={{ color: "var(--dim)" }}>
        {label}
      </span>
    </div>
  );
}

/**
 * 一覧の再取得中表示。前回の一覧を裏に見せたまま、表に薄い覆いと
 * 「読み込み中…」の札を重ねる。覆いは操作を受け付けない
 * （pointer-events-none）ため、裏の一覧もタブ・検索などの
 * コントロールもそのまま操作できる。再取得が終わったら
 * 呼び出し側が show を落とし、新しい一覧へ差し替わる。
 * 親要素（relative）の一覧領域いっぱいに広がり、札は
 * スクロールしても画面上部に残るよう sticky で置く。
 */
export function ListRefreshOverlay({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <div
      className="pointer-events-none absolute inset-0 z-20"
      style={{ background: "color-mix(in srgb, var(--bg) 45%, transparent)" }}
      role="status"
      aria-label={T.common.loadingList}
      aria-busy="true"
    >
      <div className="sticky top-4 flex justify-center px-4 pt-4">
        <span
          className="loading-fade flex items-center gap-2 rounded-full px-4 py-2 text-sm font-bold"
          style={{
            background: "var(--surface)",
            color: "var(--dim)",
            border: "1px solid var(--border)",
            boxShadow: "0 2px 10px rgba(0, 0, 0, 0.18)",
          }}
        >
          <span className="flex items-center gap-1" aria-hidden="true">
            <span className="list-refresh-dot" />
            <span className="list-refresh-dot" style={{ animationDelay: "150ms" }} />
            <span className="list-refresh-dot" style={{ animationDelay: "300ms" }} />
          </span>
          {T.common.loading}
        </span>
      </div>
    </div>
  );
}

const loadedAvatarUrls = new Set<string>();
function avatarUrlKey(url: string): string {
  return url.split("?")[0] ?? url;
}

/**
 * キャラの丸アイコン。画像は原寸のまま配信されるため、読み込みに時間が
 * かかることがある（個人タブの高速化）。表示を画像の読み込みで
 * ブロックせず、読み込み中は頭文字のプレースホルダを出し、完了後に画像へ
 * 差し替える（フェードは付けない）。画面外の画像は遅延読み込みにし、一覧の先頭など
 * すぐ見える位置では eager を渡して優先的に読む。
 * 読み込みに失敗したら従来通り頭文字アバターに落ちる。
 *
 * 枠の大きさは読み込み前後で一切変えない:
 * 外枠は size×size 固定＋overflow-hidden、画像は絶対配置で枠と同寸に
 * 明示し、自然サイズがレイアウトへ効く余地を無くす。プレースホルダの
 * 明滅も、セルごとにずれて光って見えるため付けない。
 *
 * onTapMenu を渡すとアイコン自体がボタンになり、タップでそのキャラの
 * 設定吹き出し（個人タブの「⋯」と同じ項目。ただし削除は無い）を開く
 * 入口になる（チャット画面のヘッダー・発言・参加者チップで使う）。
 * 吹き出しの位置決めに使うため、ボタンの矩形を渡す。menuAnchorId は
 * 吹き出し側の anchorId と対応させ、同じアイコンの再タップで閉じられる
 * ようにする。ボタンの大きさはアイコンと同寸にし、周りのレイアウトは
 * 変えない。
 */
export function Avatar({
  imageUrl,
  name,
  themeColor,
  size,
  eager = false,
  onTapMenu,
  menuAnchorId,
  menuExpanded = false,
  thinRing = false,
}: {
  imageUrl: string | null;
  name: string;
  themeColor: string;
  size: number;
  eager?: boolean;
  onTapMenu?: (anchor: { top: number; bottom: number; left: number; right: number }) => void;
  menuAnchorId?: string;
  menuExpanded?: boolean;
  /** イメージカラーの枠を細くする（音声再生フッターの小さいアイコン用）。 */
  thinRing?: boolean;
}) {
  const ring = themeColor || "var(--accent)";
  const [errorUrl, setErrorUrl] = useState<string | null>(null);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const initial = (
    <span
      aria-hidden="true"
      className="font-display absolute inset-0 flex items-center justify-center rounded-full font-bold"
      style={{
        fontSize: size * 0.42,
        color: "#ffffff",
        textShadow: "0 1px 2px rgba(0, 0, 0, 0.28)",
        background: ring,
      }}
    >
      {name.slice(0, 1)}
    </span>
  );
  const frameStyle = {
    width: size,
    height: size,
    minWidth: size,
    minHeight: size,
    boxShadow: thinRing
      ? `0 0 0 1px var(--surface), 0 0 0 2.5px ${ring}`
      : `0 0 0 2px var(--surface), 0 0 0 4px ${ring}`,
  } as const;
  const wrap = (frame: ReactNode) =>
    onTapMenu ? (
      <button
        type="button"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          onTapMenu({ top: r.top, bottom: r.bottom, left: r.left, right: r.right });
        }}
        data-cell-menu-anchor={menuAnchorId}
        aria-label={T.characterMenu.menuAria(name)}
        aria-haspopup="menu"
        aria-expanded={menuExpanded}
        // min-w-0／minWidth 指定が無いと土台のボタン最小幅（32px）が
        // 効き、22px のチップアイコン等でボタンの右に余りが出る。
        className="block min-h-0 min-w-0 shrink-0 rounded-full p-0 leading-none"
        style={{ width: size, height: size, minWidth: size, background: "transparent" }}
      >
        {frame}
      </button>
    ) : (
      frame
    );
  if (!imageUrl || errorUrl === imageUrl) {
    return wrap(
      <span
        aria-label={onTapMenu ? undefined : name}
        role={onTapMenu ? undefined : "img"}
        aria-hidden={onTapMenu ? true : undefined}
        className="relative block shrink-0 overflow-hidden rounded-full"
        style={frameStyle}
      >
        {initial}
      </span>,
    );
  }
  const loaded = loadedUrl === imageUrl || loadedAvatarUrls.has(avatarUrlKey(imageUrl));
  return wrap(
    <span
      aria-hidden={onTapMenu ? true : undefined}
      className="relative block shrink-0 overflow-hidden rounded-full"
      style={frameStyle}
    >
      {!loaded && initial}
      <img
        src={imageUrl}
        alt={name}
        draggable={false}
        width={size}
        height={size}
        loading={eager ? "eager" : "lazy"}
        decoding="async"
        ref={(img) => {
          // キャッシュ済みで読み込み完了イベントを取りこぼす場合に備え、
          // 既に表示できる状態ならその場で表示済みにする。表示済み記録に
          // 既にある画像では状態を触らない（再取得のたびに全アバターが
          // 再描画されるのを防ぐ）。
          if (img?.complete && img.naturalWidth > 0 && !loadedAvatarUrls.has(avatarUrlKey(imageUrl))) {
            loadedAvatarUrls.add(avatarUrlKey(imageUrl));
            setLoadedUrl(imageUrl);
          }
        }}
        onLoad={() => {
          if (!loadedAvatarUrls.has(avatarUrlKey(imageUrl))) {
            loadedAvatarUrls.add(avatarUrlKey(imageUrl));
            setLoadedUrl(imageUrl);
          }
        }}
        onError={() => setErrorUrl(imageUrl)}
        className="absolute inset-0 block rounded-full object-cover"
        style={{
          width: size,
          height: size,
          maxWidth: "none",
          maxHeight: "none",
          opacity: loaded ? 1 : 0,
        }}
      />
    </span>,
  );
}

/**
 * 一覧セルの状態タグ（個人行・グループ行で共用）。色はベースカラーに
 * 寄せず状態ごとに固定する: 返信待ちは黄色、生成中・失敗は赤、
 * 推敲中は紫。音声生成中（VoiceGeneratingBadge）は従来通り青のまま。
 */
export function StatusBadge({ status }: { status: string }) {
  if (status === "pending")
    return <span className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold whitespace-nowrap" style={{ background: "var(--pending-soft)", color: "var(--pending)" }}>{T.status.pending}</span>;
  if (status === "processing")
    return <span className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold whitespace-nowrap" style={{ background: "var(--danger-soft)", color: "var(--danger)" }}>{T.status.processing}</span>;
  if (status === "polishing")
    return <span className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold whitespace-nowrap" style={{ background: "var(--polish-soft)", color: "var(--polish)" }}>{T.status.polishing}</span>;
  if (status === "failed")
    return <span className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold whitespace-nowrap" style={{ background: "var(--danger-soft)", color: "var(--danger)" }}>{T.status.failed}</span>;
  return null;
}

/** 「音声生成中」タグ（一覧の個人行・グループ行で共用）。
 * そのチャットに生成待ち・生成中の音声仕事が1件でもある間だけ出す。
 * 返信の生成状態（StatusBadge）とは独立で、両方同時に出ることもある。 */
export function VoiceGeneratingBadge({ active }: { active: boolean }) {
  if (!active) return null;
  return (
    <span className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold whitespace-nowrap" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>
      {T.status.voiceGenerating}
    </span>
  );
}

/** 未読件数バッジ（アバター右上の赤丸）。 */
export function UnreadBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span
      className="absolute -top-1 -right-1 flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[11px] font-black text-white"
      style={{ background: "var(--danger)" }}
    >
      {count}
    </span>
  );
}

/** 未返信バッジ（返信待ちでない時に、未返信の利用者発言が残っている印。
 * 返信待ちと同じ黄色基調）。 */
export function UnrepliedBadge({ count, status }: { count: number; status: string }) {
  if (count <= 0 || status !== "none") return null;
  return (
    <span className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold whitespace-nowrap" style={{ background: "var(--pending-soft)", color: "var(--pending)" }}>
      {T.status.unreplied(count)}
    </span>
  );
}

/**
 * 自動投稿の残り回数バッジ（一覧の個人行・グループ行で共用）。
 * 文字ではなくリピートアイコンと残り回数の数字で示す。
 * 自動投稿が実際に発火し得る状態（サーバ側の auto_topic_active: 自動が
 * オンで、最後の発言がキャラ側で、最後のリクエストが失敗しておらず、
 * 残り回数が残っている）の時だけ表示する。発言がまだ無い会話など、
 * 設定がオンでも発火しない状況では表示しない。残り回数（上限3回から
 * 連続自動投稿回数を引いた数）が0になったら表示しない（行の枠色も
 * 通常に戻る。枠色側の判定は autoFrameActive を使う）。
 * 意味は aria-label / title と、行ボタンの aria-label 側でも示す。
 */
export function AutoRemainingBadge({ active, remaining }: { active: boolean; remaining: number }) {
  if (!active || remaining <= 0) return null;
  const label = T.home.autoBadgeAria(remaining);
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className="flex h-5 shrink-0 items-center gap-0.5 rounded-full px-1.5 text-xs leading-none font-bold tabular-nums"
      style={{ background: "var(--info-soft)", color: "var(--info)" }}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m17 2 4 4-4 4" />
        <path d="M3 11v-1a4 4 0 0 1 4-4h14" />
        <path d="m7 22-4-4 4-4" />
        <path d="M21 13v1a4 4 0 0 1-4 4H3" />
      </svg>
      <span aria-hidden="true">{remaining}</span>
    </span>
  );
}

/**
 * スケジュール設定済みバッジ（グループ一覧の行用）。
 * 文字ではなく青い時計アイコンで示す。意味は aria-label / title と、
 * 行ボタンの aria-label 側でも示す。
 */
export function ScheduleBadge({ scheduled }: { scheduled: boolean }) {
  if (!scheduled) return null;
  return (
    <span
      role="img"
      aria-label={T.home.scheduleBadgeAria}
      title={T.home.scheduleBadgeAria}
      className="flex h-5 w-6 shrink-0 items-center justify-center rounded-full"
      style={{ background: "var(--info-soft)", color: "var(--info)" }}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </svg>
    </span>
  );
}

/** 一覧の行に「自動」の枠色を付けるかどうか（バッジの表示条件と同一）。 */
export function autoFrameActive(active: boolean, remaining: number): boolean {
  return active && remaining > 0;
}

/** 一覧のページ送り（グループ一覧の既存の形を共通化したもの）。
 *  page は0始まりで、範囲内に収めた値を渡すこと。1ページだけの時は
 *  何も出さない。個人一覧（50人/ページ）・グループ一覧（10件/ページ）・
 *  小説一覧（30作品/ページ）で共用する。 */
export function PageNav({
  page,
  pageCount,
  total,
  onChange,
}: {
  page: number;
  pageCount: number;
  total: number;
  onChange: (page: number) => void;
}) {
  if (pageCount <= 1) return null;
  return (
    <div className="mt-3 flex items-center justify-between gap-2">
      <button
        type="button"
        onClick={() => onChange(page - 1)}
        disabled={page === 0}
        aria-label={T.home.prevPage}
        className="rounded-full px-4 py-2 text-sm font-bold disabled:opacity-40"
        style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
      >
        {T.home.prevPage}
      </button>
      <span className="text-xs font-bold" style={{ color: "var(--dim)" }}>
        {T.home.pageIndicator(page + 1, pageCount, total)}
      </span>
      <button
        type="button"
        onClick={() => onChange(page + 1)}
        disabled={page >= pageCount - 1}
        aria-label={T.home.nextPage}
        className="rounded-full px-4 py-2 text-sm font-bold disabled:opacity-40"
        style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
      >
        {T.home.nextPage}
      </button>
    </div>
  );
}

export function RequestBanner({ request, isGroup, onDismissFailure }: { request: RequestInfo; isGroup?: boolean; onDismissFailure?: () => void }) {
  const now = useNow(request.status === "pending" || request.status === "processing");
  const elapsed = request.requested_at
    ? elapsedSecondsSince(request.requested_at, now)
    : request.elapsed_seconds;
  if (request.status === "none") return null;
  if (request.status === "failed") {
    // 失敗バナーは自動では消えない。×ボタンで閉じるか、次の発言を
    // 送信した時だけ消える（呼び出し側が dismissRequestFailure を呼ぶ）。
    return (
      <div className="mx-3 mt-2 flex items-start gap-2 rounded-xl px-3 py-2 text-sm" style={{ background: "var(--accent-soft)", color: "var(--danger)" }} role="alert">
        <div className="min-w-0 flex-1">
          <p>{failReasonLabel(request.fail_reason)}{T.requestBanner.failedSuffix}</p>
          {request.fail_detail ? (
            <p className="mt-1 text-xs whitespace-pre-wrap break-words" style={{ color: "var(--dim)" }}>{T.reviewHistory.failDetailLabel(request.fail_detail)}</p>
          ) : null}
        </div>
        {onDismissFailure && (
          <button type="button" onClick={onDismissFailure} aria-label={T.chat.closeNoticeAria} className="shrink-0 text-sm font-bold" style={{ color: "var(--dim)" }}>×</button>
        )}
      </div>
    );
  }
  return (
    <div className="mx-3 mt-2 rounded-xl px-3 py-2 text-sm" style={{ background: "var(--accent-soft)", color: "var(--text)" }} role="status">
      {request.status === "processing"
        ? T.requestBanner.generating(isGroup ? T.requestBanner.groupWord : T.requestBanner.replyWord, formatElapsed(elapsed))
        : T.requestBanner.waiting(isGroup ? T.requestBanner.groupWord : T.requestBanner.replyWord, formatElapsed(elapsed))}
    </div>
  );
}

/** 「自動」の議題の投稿カード。利用者の発言ともキャラの発言とも
 *  区別できるよう、中央に「自動」と分かる形で表示する。
 *  枠・見出しが黄色（--gold）のため、地色も青系の --accent-soft では
 *  なく --gold を面に混ぜた黄色寄りにし、全体を黄色でそろえる。 */
export function TopicCard({ body, source }: { body: string; source: string }) {
  const label = T.autoTopic.sourceLabels[source];
  return (
    <div
      className="w-full max-w-[92%] rounded-2xl px-4 py-3"
      style={{
        background: "color-mix(in srgb, var(--gold) 18%, var(--surface))",
        border: "1.5px dashed var(--gold)",
      }}
    >
      <p className="text-xs font-black" style={{ color: "var(--gold)" }}>
        {T.autoTopic.cardHeading(label)}
      </p>
      <p className="mt-1 text-base whitespace-pre-wrap" style={{ color: "var(--text)" }}>{body}</p>
    </div>
  );
}

/** 開閉できる枠: 見出しボタンで本文を開閉する
 * 枠。作成シート類の長い設定群を畳んでおくために使う。初期状態は閉。
 * 開閉状態はこの部品の中だけで持ち、呼び出し側は意識しない。
 * summary は閉じていても見出し右に出す補足（件数や色見本など）。
 * open / onOpenChange を渡すと呼び出し側が開閉を制御できる
 * （入力エラー時に該当の枠を開く等）。 */
export function CollapsibleFrame({
  title,
  children,
  className = "",
  summary,
  open: openProp,
  onOpenChange,
}: {
  title: string;
  children: ReactNode;
  className?: string;
  summary?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;
  const toggle = () => {
    const next = !open;
    if (openProp === undefined) setOpenState(next);
    onOpenChange?.(next);
  };
  return (
    <div className={`rounded-2xl ${className}`} style={{ border: "1px solid var(--border)" }}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        aria-label={T.common.sectionToggleAria(title, open)}
        className="collapsible-header flex w-full items-center justify-between gap-2 px-4 py-3 text-left"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="text-sm font-bold" style={{ color: "var(--text)" }}>{title}</span>
          {summary}
        </span>
        <span
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          aria-hidden="true"
        >
          {open ? "▾" : "▸"}
        </span>
      </button>
      {open && <div className="px-4 pb-4">{children}</div>}
    </div>
  );
}

/** 閉じるボタンつきの通知帯（チャット画面下部のレビュー結果・送信取り消し
 * 結果の表示で共用）。text が空なら何も表示しない。 */
export function DismissibleNotice({ text, onDismiss }: { text: string; onDismiss: () => void }) {
  if (!text) return null;
  return (
    <div className="mb-2 flex items-start gap-2 rounded-xl px-3 py-2" style={{ background: "var(--accent-soft)" }} role="status">
      <p className="min-w-0 flex-1 text-sm" style={{ color: "var(--text)" }}>{text}</p>
      <button type="button" onClick={onDismiss} aria-label={T.chat.closeNoticeAria} className="shrink-0 text-sm font-bold" style={{ color: "var(--dim)" }}>×</button>
    </div>
  );
}

/** 送信取り消しボタン（返信待ちの間だけ、対象の利用者発言の下に出る）。
 *  1対1／グループの各発言分岐で同じ見た目・文言を使うため部品化する。 */
export function CancelSendButton({
  onCancel,
  pending,
  selfStart,
}: {
  onCancel: () => void;
  pending: boolean;
  selfStart?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onCancel}
      disabled={pending}
      aria-label={T.chat.cancelSendAria}
      className={
        selfStart
          ? "mt-1 self-start rounded-full px-3 py-1 text-xs font-bold disabled:opacity-50"
          : "mt-1 rounded-full px-3 py-1 text-xs font-bold disabled:opacity-50"
      }
      style={{ background: "var(--surface)", color: "var(--danger)", border: "1px solid var(--border)" }}
    >
      {T.chat.cancelSend}
    </button>
  );
}

/** 入力欄の送信／自動ボタン（1対1／グループ共用）。未入力で送信可能な
 *  時は「自動」（オレンジ、押すと議題を投下）、入力がある時は送信
 *  （従来の青）になる。色は theme.css の .send-auto-btn が背景色を
 *  徐々に変化させて切り替え、ラベルは重ねてクロスフェードする。 */
export function SendAutoButton({
  auto,
  sendLabel,
  disabled,
  onAuto,
  onSend,
}: {
  auto: boolean;
  sendLabel: string;
  disabled: boolean;
  onAuto: () => void;
  onSend: () => void;
}) {
  return (
    <button
      type="button"
      data-mode={auto ? "auto" : "send"}
      disabled={disabled}
      onClick={auto ? onAuto : onSend}
      aria-label={auto ? T.autoTopic.buttonAria : sendLabel}
      className="send-auto-btn shrink-0 rounded-full px-5 py-2.5 font-bold text-white disabled:opacity-50"
    >
      <span className="send-auto-labels" aria-hidden="true">
        <span className="send-auto-label-auto">{T.autoTopic.buttonLabel}</span>
        <span className="send-auto-label-send">{sendLabel}</span>
      </span>
    </button>
  );
}

/** 選択中キャラのアイコン列（キャラ選択ステップの見出しの下に置き、
 * 誰を選んでいるか一目で分かるようにする。キャラ選択を使う各画面で共用。
 * 設定ステップ（2ページ目）でも同じ列を表示する）。
 * アイコンは一覧のアイコン（36px）より一回り小さい 80% 程度（29px）にし、
 * 目立ちすぎないようにする。
 * characters は選択順に並んだ選択中キャラ。未選択なら何も表示しない。 */
export function SelectedCharacterIcons({ characters }: { characters: CharacterItem[] }) {
  if (characters.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2" role="list" aria-label={T.common.selectedCount(characters.length)}>
      {characters.map((c) => (
        <div key={c.id} role="listitem" className="flex w-12 flex-col items-center gap-1">
          <Avatar imageUrl={c.image_url} name={c.display_name} themeColor={c.theme_color} size={29} />
          <span className="w-full truncate text-center text-[10px] leading-tight" style={{ color: "var(--dim)" }}>
            {c.display_name}
          </span>
        </div>
      ))}
    </div>
  );
}

/** キャラ選択のチェックボックス一覧（キャラ情報の出力・グループ作成・
 * 参加者変更で共用）。badge はキャラごとの追加表示（画像なしの注記や
 * 参加中バッジなど）を差し込むためのもの。 */
export function CharacterCheckList({
  characters,
  selected,
  onToggle,
  ariaLabel,
  badge,
  showEmpty = true,
}: {
  characters: CharacterItem[];
  selected: number[];
  onToggle: (id: number) => void;
  ariaLabel: (c: CharacterItem) => string;
  badge?: (c: CharacterItem) => ReactNode;
  showEmpty?: boolean;
}) {
  return (
    <div className="mt-2 flex flex-col gap-1">
      {characters.map((c) => (
        <label key={c.id} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-2xl px-2 py-1.5" style={{ background: selected.includes(c.id) ? "var(--accent-soft)" : "transparent" }}>
          <input
            type="checkbox"
            checked={selected.includes(c.id)}
            onChange={() => onToggle(c.id)}
            aria-label={ariaLabel(c)}
            className="h-5 w-5 shrink-0"
          />
          <Avatar imageUrl={c.image_url} name={c.display_name} themeColor={c.theme_color} size={36} />
          <span className="font-bold" style={{ color: "var(--text)" }}>{c.display_name}</span>
          {badge?.(c)}
        </label>
      ))}
      {characters.length === 0 && showEmpty && (
        <p className="px-2 py-3 text-sm" style={{ color: "var(--dim)" }}>{T.common.categoryEmpty}</p>
      )}
    </div>
  );
}
