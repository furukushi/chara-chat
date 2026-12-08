import { useState } from "react";
import type { ReactNode } from "react";
import { TEXTS as T } from "./display-texts";
import { useNow, elapsedSecondsSince, formatElapsed, failReasonLabel } from "./shared";
import type { RequestInfo, CharacterItem } from "./shared";


export function Avatar({
  imageUrl,
  name,
  themeColor,
  size,
}: {
  imageUrl: string | null;
  name: string;
  themeColor: string;
  size: number;
}) {
  const ring = themeColor || "var(--accent)";
  const [imgError, setImgError] = useState(false);
  if (imageUrl && !imgError) {
    return (
      <img
        src={imageUrl}
        alt={name}
        width={size}
        height={size}
        onError={() => setImgError(true)}
        className="shrink-0 rounded-full object-cover"
        style={{ width: size, height: size, boxShadow: `0 0 0 2px var(--surface), 0 0 0 4px ${ring}` }}
      />
    );
  }
  return (
    <div
      aria-label={name}
      className="font-display flex shrink-0 items-center justify-center rounded-full font-bold"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.42,
        color: "var(--surface)",
        background: ring,
        boxShadow: `0 0 0 2px var(--surface), 0 0 0 4px ${ring}`,
      }}
    >
      {name.slice(0, 1)}
    </div>
  );
}

export function StatusBadge({ status }: { status: string }) {
  if (status === "pending")
    return <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--accent-soft)", color: "var(--gold)" }}>{T.status.pending}</span>;
  if (status === "processing")
    return <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>{T.status.processing}</span>;
  if (status === "failed")
    return <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--accent-soft)", color: "var(--danger)" }}>{T.status.failed}</span>;
  return null;
}

/** カテゴリチップ列（個人一覧の行／カードで共用。align で寄せ方向だけ変える）。 */
export function CategoryChips({ ids, nameById, align }: { ids: number[]; nameById: Map<number, string>; align: "end" | "center" }) {
  if (ids.length === 0) return null;
  return (
    <span className={`flex flex-wrap gap-1 ${align === "end" ? "shrink-0 justify-end" : "justify-center"}`}>
      {ids.map((cid) => nameById.get(cid) ? (
        <span key={cid} className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface-alt)", color: "var(--dim)" }}>
          {nameById.get(cid)}
        </span>
      ) : null)}
    </span>
  );
}

/** 未読件数バッジ（アバター右上の赤丸）。size で行用（小）／カード用（大）を切り替える。 */
export function UnreadBadge({ count, size }: { count: number; size: "sm" | "lg" }) {
  if (count <= 0) return null;
  return (
    <span
      className={`absolute -top-1 -right-1 flex items-center justify-center rounded-full px-1 font-black text-white ${size === "sm" ? "h-5 min-w-5 text-[11px]" : "h-6 min-w-6 text-xs"}`}
      style={{ background: "var(--danger)" }}
    >
      {count}
    </span>
  );
}

/** 未返信バッジ（返信待ちでない時に、未返信の利用者発言が残っている印）。 */
export function UnrepliedBadge({ count, status }: { count: number; status: string }) {
  if (count <= 0 || status !== "none") return null;
  return (
    <span className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--accent-soft)", color: "var(--gold)" }}>
      {T.status.unreplied(count)}
    </span>
  );
}

/**
 * 「自動：N」バッジ（一覧の個人行／カード・グループ行で共用）。
 * 自動投稿が実際に発火し得る状態（サーバ側の auto_topic_active: 自動が
 * オンで、最後の発言がキャラ側で、最後のリクエストが失敗しておらず、
 * 残り回数が残っている）の時だけ表示する。発言がまだ無い会話など、
 * 設定がオンでも発火しない状況では表示しない。残り回数（上限3回から
 * 連続自動投稿回数を引いた数）が0になったら表示しない（行の枠色も
 * 通常に戻る。枠色側の判定は autoFrameActive を使う）。
 */
export function AutoRemainingBadge({ active, remaining }: { active: boolean; remaining: number }) {
  if (!active || remaining <= 0) return null;
  return (
    <span className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--info-soft)", color: "var(--info)" }}>
      {T.home.autoOnBadge(remaining)}
    </span>
  );
}

/** 一覧の行に「自動」の枠色を付けるかどうか（バッジの表示条件と同一）。 */
export function autoFrameActive(active: boolean, remaining: number): boolean {
  return active && remaining > 0;
}

export function RequestBanner({ request, isGroup }: { request: RequestInfo; isGroup?: boolean }) {
  const now = useNow(request.status === "pending" || request.status === "processing");
  const elapsed = request.requested_at
    ? elapsedSecondsSince(request.requested_at, now)
    : request.elapsed_seconds;
  if (request.status === "none") return null;
  if (request.status === "failed") {
    return (
      <div className="mx-3 mt-2 rounded-xl px-3 py-2 text-sm" style={{ background: "var(--accent-soft)", color: "var(--danger)" }} role="status">
        <p>{failReasonLabel(request.fail_reason)}{T.requestBanner.failedSuffix}</p>
        {request.fail_detail ? (
          <p className="mt-1 text-xs whitespace-pre-wrap break-words" style={{ color: "var(--dim)" }}>{T.reviewHistory.failDetailLabel(request.fail_detail)}</p>
        ) : null}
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

/** 「自動」の議題の投稿カード（ローカル改善）。利用者の発言ともキャラの発言とも
 *  区別できるよう、中央に「自動」と分かる形で表示する。 */
export function TopicCard({ body, source }: { body: string; source: string }) {
  const label = T.autoTopic.sourceLabels[source];
  return (
    <div
      className="w-full max-w-[92%] rounded-2xl px-4 py-3"
      style={{ background: "var(--accent-soft)", border: "1.5px dashed var(--gold)" }}
    >
      <p className="text-xs font-black" style={{ color: "var(--gold)" }}>
        {T.autoTopic.cardHeading(label)}
      </p>
      <p className="mt-1 text-base whitespace-pre-wrap" style={{ color: "var(--text)" }}>{body}</p>
    </div>
  );
}

/** 開閉できる枠（2026-12-08、利用者要望）: 見出しボタンで本文を開閉する
 * 枠。作成シート類の長い設定群を畳んでおくために使う。初期状態は閉。
 * 開閉状態はこの部品の中だけで持ち、呼び出し側は意識しない。 */
export function CollapsibleFrame({
  title,
  children,
  className = "",
}: {
  title: string;
  children: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`rounded-2xl ${className}`} style={{ border: "1px solid var(--border)" }}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={T.common.sectionToggleAria(title, open)}
        className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left"
      >
        <span className="text-sm font-bold" style={{ color: "var(--text)" }}>{title}</span>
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
