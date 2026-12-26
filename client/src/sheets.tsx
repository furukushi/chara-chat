import { useEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { TEXTS as T } from "./display-texts";
import { formatElapsed, useNow } from "./shared";


/** ウィンドウ外（背景オーバーレイ）を押して閉じる処理の共通部品。
 *背景の div へ {...useBackdropClose(onClose)}
 * の形で付ける。閉じるのは「押し始めも離した場所も背景自身」の時だけ。
 * click イベントは押し始めと離した場所の共通祖先へ届くため、従来の
 * 「click の target が背景自身なら閉じる」判定では、外側で押して内側で
 * 離しても、内側で押して外側で離しても click の target が背景になり
 * 閉じてしまっていた（テキスト選択のドラッグ等で誤って閉じる）。
 * 押し始めが背景自身だったかを pointerdown で控え、click では離した
 * 座標がウィンドウ本体（背景の直下の要素）の内側なら閉じない。
 * 内側に重なるシートの背景を押した時は押し始めの target がこの背景
 * 自身でないため閉じない（従来通り）。 */
export function useBackdropClose(onClose: () => void) {
  const pressOnBackdropRef = useRef(false);
  return {
    onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => {
      pressOnBackdropRef.current = e.target === e.currentTarget;
    },
    onClick: (e: ReactMouseEvent<HTMLDivElement>) => {
      const pressedOnBackdrop = pressOnBackdropRef.current;
      pressOnBackdropRef.current = false;
      if (!pressedOnBackdrop || e.target !== e.currentTarget) return;
      // 離した場所がウィンドウ本体の内側なら閉じない（外側で押して
      // 内側で離した形）。本体は背景の直下の要素で判定する（表紙拡大
      // 表示のように×ボタンと画像が並ぶ形でも効くよう全ての子を見る）。
      for (const child of Array.from(e.currentTarget.children)) {
        const r = child.getBoundingClientRect();
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return;
      }
      onClose();
    },
  };
}

/** 送信中表示。送信している間だけ描画する（呼び出し側が送信中かどうかで
 * 出し分ける）。画面全体を覆って戻る・閉じる等の操作を受け付けず、
 * 送信アニメーション（…）と経過時間を表示する。キャラ自動作成の
 * 送信中表示と同じ形で、レビュー・整理・再レビュー等の送信でも共用する。
 * 表示が始まったらフォーカスを移し、入力欄のキーボードを閉じる
 * （表示の裏で入力が続かないようにする）。 */
export function SendingOverlay({ label }: { label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [startedAt] = useState(() => Date.now());
  const now = useNow(true);
  const elapsedSec = Math.max(0, Math.floor((now - startedAt) / 1000));
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="alertdialog"
      aria-modal="true"
      aria-label={label}
      aria-busy="true"
      className="loading-fade fixed inset-0 z-[70] flex touch-none items-center justify-center px-4 outline-none"
      style={{ background: "rgba(0, 0, 0, 0.55)" }}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div
        className="flex w-full max-w-xs flex-col items-center gap-3 rounded-3xl px-5 py-6 text-center"
        style={{ background: "var(--surface)", color: "var(--text)" }}
      >
        <span className="loading-dots" aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
        <p className="text-base font-bold" role="status">
          {label}
          <span className="ml-2 text-sm tabular-nums" style={{ color: "var(--dim)" }}>
            {formatElapsed(elapsedSec)}
          </span>
        </p>
        <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.common.sendingNote}
        </p>
      </div>
    </div>
  );
}

/** チャット画面内の「新着」区切り。未読の先頭発言の直前に置く。 */
export function NewMessageDivider() {
  return (
    <div className="flex items-center gap-3 py-1" role="separator" aria-label={T.divider.newMessagesAria}>
      <span aria-hidden="true" className="h-0.5 flex-1 rounded-full" style={{ background: "var(--danger)" }} />
      <span className="text-xs font-black tracking-widest" style={{ color: "var(--danger)" }}>{T.divider.newMessages}</span>
      <span aria-hidden="true" className="h-0.5 flex-1 rounded-full" style={{ background: "var(--danger)" }} />
    </div>
  );
}

/** 区間の帯: 区間と区間の間に置く、その区間で最初に生成された掛け合いの
 * 生成日時（JST、日付＋時分）を載せる帯。帯の地は区間フレームより更に暗い色
 * （--segment-band）で、上下のフレームの角丸の裏側まで回り込む（負マージンで
 * フレームの下へ潜らせる）。フレームはこの帯の所でのみ角丸で「閉じて」見え、
 * それ以外の場所では横幅いっぱいに通常の背景と連続する。 */
export function SegmentBand({ date }: { date: string | null }) {
  return (
    <div
      className="relative z-0 -my-6 flex items-center justify-center py-9"
      style={{ background: "var(--segment-band)" }}
      role="separator"
      aria-label={T.segment.bandAria(date)}
    >
      {date && (
        <span className="text-xs font-bold tracking-wider" style={{ color: "var(--text)" }}>
          {date}
        </span>
      )}
    </div>
  );
}

/** ISO日時を JST の "YYYY/MM/DD HH:MM" に整形する（区間の帯の日時用）。 */
function formatSegmentDateTime(iso: string): string {
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}/${get("month")}/${get("day")} ${get("hour")}:${get("minute")}`;
}

type SegmentGroup<M> = { segmentNo: number; date: string | null; messages: M[] };

/** 発言列を区間（segment_no の連続した並び）ごとにまとめる。
 * 帯に載せる日時 date は、その区間の segment_date（サーバが付けた、その区間で
 * 最初に履歴なし生成された掛け合いの生成日時）を優先し、区間に履歴なし生成が
 * 無い場合は区間先頭の発言の作成日時（JST）を使う。 */
export function groupIntoSegments<M extends { segment_no: number; segment_date: string | null; created_at: string }>(
  messages: M[],
): SegmentGroup<M>[] {
  const groups: SegmentGroup<M>[] = [];
  for (const m of messages) {
    const last = groups[groups.length - 1];
    if (last && last.segmentNo === m.segment_no) {
      last.messages.push(m);
    } else {
      groups.push({ segmentNo: m.segment_no, date: null, messages: [m] });
    }
  }
  for (const g of groups) {
    const first = g.messages[0];
    g.date = g.messages.find((m) => m.segment_date)?.segment_date ?? (first ? formatSegmentDateTime(first.created_at) : null);
  }
  return groups;
}

/** チャット全文出力シート。全履歴をプレーンテキストで表示し、全文コピーできる。 */
export function ExportSheet({
  title,
  queryKey,
  fetchText,
  onClose,
}: {
  title: string;
  queryKey: string[];
  fetchText: (showNames: boolean) => Promise<{ text: string }>;
  onClose: () => void;
}) {
  const [showNames, setShowNames] = useState(true);
  const q = useQuery({ queryKey: [...queryKey, showNames ? "names" : "no-names"], queryFn: () => fetchText(showNames) });
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyAll = async () => {
    if (!q.data) return;
    try {
      await navigator.clipboard.writeText(q.data.text);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      setCopied(false);
      setCopyFailed(true);
    }
  };
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={title}>
      <div className="flex max-h-full w-full max-w-2xl flex-col rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={title} closeAria={T.exportSheet.closeAria} onClose={onClose} />
        <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.exportSheet.description}
        </p>
        <div className="mt-3 flex items-center gap-2">
          <span className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.exportSheet.showNames}</span>
          <button
            type="button"
            onClick={() => { setShowNames((v) => !v); setCopied(false); }}
            aria-pressed={showNames}
            aria-label={showNames ? T.exportSheet.showNamesOn : T.exportSheet.showNamesOff}
            className="shrink-0 rounded-full px-3 py-1.5 text-xs font-bold whitespace-nowrap"
            style={
              showNames
                ? { background: "var(--accent-bg)", color: "#fff" }
                : { background: "var(--surface-alt)", color: "var(--dim)" }
            }
          >
            {showNames ? T.exportSheet.showNamesOn : T.exportSheet.showNamesOff}
          </button>
        </div>
        {q.isPending && <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>{T.common.loading}</p>}
        {q.error && (
          <div className="mt-3">
            <p className="text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>
            <button type="button" onClick={() => q.refetch()} className="mt-2 rounded-full px-4 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
              {T.common.reload}
            </button>
          </div>
        )}
        {q.data && (
          <>
            <label className="sr-only" htmlFor="export-text">{T.exportSheet.textLabel}</label>
            <textarea
              id="export-text"
              readOnly
              value={q.data.text}
              rows={14}
              className="mt-3 min-h-0 w-full flex-1 rounded-2xl p-3 text-sm"
              style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
            />
            {copyFailed && (
              <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{T.exportSheet.copyFailed}</p>
            )}
            <button
              type="button"
              onClick={copyAll}
              className="mt-3 w-full rounded-full px-4 py-2.5 font-bold text-white"
              style={{ background: "var(--accent-bg)" }}
            >
              {copied ? T.exportSheet.copied : T.exportSheet.copy}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

export function ConfirmSheet({
  title,
  body,
  confirmLabel,
  onConfirm,
  onCancel,
  busy,
  confirmTone = "danger",
  children,
}: {
  title: string;
  body: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
  // 既定は削除などの危険操作向けの赤。ランダム選択の確認のような
  // 通常操作では "accent" を渡す。
  confirmTone?: "danger" | "accent";
  // 本文とボタンの間に入れる追加の入力（人数の選択など）。
  children?: ReactNode;
}) {
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={title}>
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={title} closeAria={T.common.close} onClose={onCancel} />
        <p className="mt-2 text-sm whitespace-pre-wrap" style={{ color: "var(--dim)" }}>{body}</p>
        {children}
        <div className="mt-5 flex gap-3">
          <button
            type="button"
            onClick={onCancel}
            className="flex-1 rounded-full px-4 py-2.5 font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {T.common.cancel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className="flex-1 rounded-full px-4 py-2.5 font-bold disabled:opacity-50"
            style={
              confirmTone === "accent"
                ? { background: "var(--accent-bg)", color: "var(--on-accent)" }
                : { background: "var(--danger)", color: "#fff" }
            }
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 作成・編集シート／画面の上部固定アクションバー。
 * 戻る（キャンセル）と主操作（次へ／保存／作成など）を上部に置き、
 * 本文（キャラ一覧など）をスクロールしても操作ボタンが常に見えるようにする。
 * シート内では flex レイアウトの先頭に置いて固定し、ページ内では
 * sticky で使う。stepLabel には「1 / 2 キャラクター選択」のような段階表示を渡す。
 * 右ボタンが無効（rightDisabled）の時はグレー地＋淡色文字にして、押せない
 * ことが見て分かるようにする（キャラ選択の最小人数不足など）。
 * onClose を渡した時（シートとして使う時）は、主操作ボタンの右に
 * ×閉じるボタンを置く（ウィンドウは基本的に
 * 右上に×を配置する）。ページとして使う小説作成画面では渡さない。 */
export function TopActionBar({
  title,
  stepLabel,
  leftLabel,
  onLeft,
  rightLabel,
  onRight,
  rightDisabled,
  leftAriaLabel,
  rightAriaLabel,
  onClose,
}: {
  title: ReactNode;
  stepLabel?: string;
  leftLabel: string;
  onLeft: () => void;
  rightLabel?: string;
  onRight?: () => void;
  rightDisabled?: boolean;
  leftAriaLabel?: string;
  rightAriaLabel?: string;
  onClose?: () => void;
}) {
  return (
    <div
      className="flex shrink-0 items-center gap-2 px-4 py-3"
      style={{ background: "var(--surface)", borderBottom: "1px solid var(--border)" }}
    >
      <button
        type="button"
        onClick={onLeft}
        aria-label={leftAriaLabel ?? leftLabel}
        className="shrink-0 rounded-full px-3 py-2 text-sm font-bold"
        style={{ background: "var(--surface-alt)", color: "var(--text)" }}
      >
        {leftLabel}
      </button>
      <div className="min-w-0 flex-1">
        <h2 className="font-display truncate text-base font-bold" style={{ color: "var(--text)" }}>{title}</h2>
        {stepLabel ? (
          <p className="truncate text-xs font-bold" style={{ color: "var(--dim)" }}>{stepLabel}</p>
        ) : null}
      </div>
      {rightLabel && onRight ? (
        <button
          type="button"
          onClick={onRight}
          disabled={rightDisabled}
          aria-label={rightAriaLabel ?? rightLabel}
          aria-disabled={rightDisabled || undefined}
          className="shrink-0 rounded-full px-4 py-2 text-sm font-bold"
          style={
            rightDisabled
              ? { background: "var(--surface-alt)", color: "var(--dim)" }
              : { background: "var(--accent-bg)", color: "#fff" }
          }
        >
          {rightLabel}
        </button>
      ) : null}
      {onClose ? <SheetCloseButton ariaLabel={T.common.close} onClick={onClose} /> : null}
    </div>
  );
}

/** キャラ一覧の設定ボタンから開くメニュー。項目は今後ここへ追加していく。
 * 削除もここから行う（一覧行の×ボタンは廃止）。赤字の項目を選ぶと、呼び出し側が
 * 従来通りの確認ダイアログを挟んでから削除する。 */
/** シート右上の×閉じるボタン（SheetHeader と TopActionBar で共用）。
 * size はボタンの大きさ: "lg" は h-9 w-9、"sm" は h-8 w-8。 */
function SheetCloseButton({
  ariaLabel,
  onClick,
  size = "lg",
  disabled,
}: {
  ariaLabel: string;
  onClick: () => void;
  size?: "lg" | "sm";
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel}
      className={
        size === "lg"
          ? "flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-base disabled:opacity-50"
          : "flex h-8 w-8 shrink-0 items-center justify-center rounded-full disabled:opacity-50"
      }
      style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
    >
      ×
    </button>
  );
}

/** シート共通の見出し行（タイトル＋右上の×閉じるボタン）。
 * size はボタンの大きさと行の間隔: "lg" は h-9 w-9・gap-3、
 * "sm" は h-8 w-8・gap-2。leading はタイトル左に置く要素
 * （キャラのアバターなど）。titleTruncate は長いタイトルを1行で
 * 省略表示するかどうか。 */
export function SheetHeader({
  title,
  closeAria,
  onClose,
  size = "lg",
  leading,
  titleTruncate,
  closeDisabled,
}: {
  title: ReactNode;
  closeAria: string;
  onClose: () => void;
  size?: "lg" | "sm";
  leading?: ReactNode;
  titleTruncate?: boolean;
  closeDisabled?: boolean;
}) {
  return (
    <div className={`flex justify-between ${leading ? "items-center" : "items-start"} ${size === "lg" ? "gap-3" : "gap-2"}`}>
      {leading}
      <h2
        className={`font-display min-w-0 flex-1 text-lg font-bold${titleTruncate ? " truncate" : ""}`}
        style={{ color: "var(--text)" }}
      >
        {title}
      </h2>
      <SheetCloseButton ariaLabel={closeAria} onClick={onClose} size={size} disabled={closeDisabled} />
    </div>
  );
}

/**
 * 一画面に広げる作成・確認ページの土台。小説の新規作成画面
 * （NovelCreateView）と同じ形式にそろえる: 本文カラムは max-w-2xl、
 * 上部に固定するアクションバー（TopActionBar）を角丸の面に入れ、
 * 本文はその下に section の並びとして置く。
 * キャラクターを追加・グループを作る・プロンプト確認で使う。
 */
export function CreatePageShell({
  title,
  stepLabel,
  leftLabel,
  leftAriaLabel,
  onLeft,
  rightLabel,
  rightAriaLabel,
  onRight,
  rightDisabled,
  children,
}: {
  title: ReactNode;
  stepLabel?: string;
  leftLabel: string;
  leftAriaLabel?: string;
  onLeft: () => void;
  rightLabel?: string;
  rightAriaLabel?: string;
  onRight?: () => void;
  rightDisabled?: boolean;
  children: ReactNode;
}) {
  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-10">
      <div className="sticky top-0 z-30 -mx-4 mt-0 overflow-hidden" style={{ background: "var(--bg)" }}>
        <div className="mx-4 mt-3 overflow-hidden rounded-3xl" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
          <TopActionBar
            title={title}
            stepLabel={stepLabel}
            leftLabel={leftLabel}
            leftAriaLabel={leftAriaLabel}
            onLeft={onLeft}
            rightLabel={rightLabel}
            rightAriaLabel={rightAriaLabel}
            onRight={onRight}
            rightDisabled={rightDisabled}
          />
        </div>
      </div>
      <div className="mt-5 flex flex-col gap-6">{children}</div>
    </main>
  );
}

/** 作成ページの欄見出し（小説の新規作成画面の fieldLabel と同じ形）。 */
export function CreatePageFieldLabel({ children }: { children: ReactNode }) {
  return (
    <h3 className="font-display text-base font-black" style={{ color: "var(--text)" }}>
      {children}
    </h3>
  );
}
