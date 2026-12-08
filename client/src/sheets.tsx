import { useState } from "react";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { TEXTS as T } from "./display-texts";


/** チャット画面内の「新着」区切り（LINE風、設計書 v1.8 / 4.9章）。未読の先頭発言の直前に置く。 */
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

/** 発言列を区間（segment_no の連続した並び）ごとにまとめる（設計書 v3.3）。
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

/** チャット全文出力シート（設計書 v1.8 / 4.12章）。全履歴をプレーンテキストで表示し、全文コピーできる。 */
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
      <div className="flex max-h-full w-full max-w-md flex-col rounded-3xl p-5" style={{ background: "var(--surface)" }}>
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
                ? { background: "var(--accent)", color: "#fff" }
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
              style={{ background: "var(--accent)" }}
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
}: {
  title: string;
  body: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
}) {
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={title}>
      <div className="max-h-full w-full max-w-md overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <h2 className="font-display text-lg font-bold" style={{ color: "var(--text)" }}>{title}</h2>
        <p className="mt-2 text-sm whitespace-pre-wrap" style={{ color: "var(--dim)" }}>{body}</p>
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
            className="flex-1 rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
            style={{ background: "var(--danger)" }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 作成・編集シート／画面の上部固定アクションバー（2026-12-06）。
 * 戻る（キャンセル）と主操作（次へ／保存／作成など）を上部に置き、
 * 本文（キャラ一覧など）をスクロールしても操作ボタンが常に見えるようにする。
 * シート内では flex レイアウトの先頭に置いて固定し、ページ内では
 * sticky で使う。stepLabel には「1 / 2 キャラクター選択」のような段階表示を渡す。
 * 右ボタンが無効（rightDisabled）の時はグレー地＋淡色文字にして、押せない
 * ことが見て分かるようにする（キャラ選択の最小人数不足など）。 */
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
          <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{stepLabel}</p>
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
              : { background: "var(--accent)", color: "#fff" }
          }
        >
          {rightLabel}
        </button>
      ) : null}
    </div>
  );
}

/** キャラ一覧の設定ボタンから開くメニュー。項目は今後ここへ追加していく。
 * 削除もここから行う（一覧行の×ボタンは廃止）。赤字の項目を選ぶと、呼び出し側が
 * 従来通りの確認ダイアログを挟んでから削除する。 */
/** シート共通の見出し行（タイトル＋×閉じるボタン）。size はボタンの大きさと
 * 行の間隔: "lg" は h-9 w-9・gap-3、"sm" は h-8 w-8・gap-2。 */
export function SheetHeader({
  title,
  closeAria,
  onClose,
  size = "lg",
}: {
  title: ReactNode;
  closeAria: string;
  onClose: () => void;
  size?: "lg" | "sm";
}) {
  return (
    <div className={`flex items-start justify-between ${size === "lg" ? "gap-3" : "gap-2"}`}>
      <h2 className="font-display text-lg font-bold" style={{ color: "var(--text)" }}>{title}</h2>
      <button
        type="button"
        onClick={onClose}
        aria-label={closeAria}
        className={
          size === "lg"
            ? "flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-base"
            : "flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
        }
        style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
      >
        ×
      </button>
    </div>
  );
}
