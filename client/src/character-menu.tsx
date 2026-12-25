import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { bytesToBase64 } from "@hatch/space-sdk/client";
import { api } from "./api";
import type { ApiResponse } from "./api";
import { TEXTS as T } from "./display-texts";
import { ReviewHistorySheet, ReviewStatusBadge, ReviewOutcome, DiffList, ReviewPromptResponse } from "./review";
import { errMsg, FIELDS } from "./shared";
import type { CharacterSettingsTarget } from "./shared";
import { SendingOverlay, SheetHeader, useBackdropClose } from "./sheets";
import { useVoiceSettings } from "./voice";
import { CharacterAutoCreateForm } from "./character-auto-form";
import type { AutoCreateInput } from "./character-auto-form";
import type { SelectedImage } from "./image-edit";


// ------------------------------------------------------------------ character settings menu

export function GearIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3.2" />
      <path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1" />
    </svg>
  );
}

type MenuSheetItem = { label: string; description: string; onSelect: () => void; danger?: boolean; disabled?: boolean };

/** メニューシート共通の土台（タイトル＋右上の×＋項目ボタン列＋閉じるボタン）。
 * その他などの設定メニューはこの土台を使う。ウィンドウの外（背景）を押しても閉じる
 * （閉じる判定は useBackdropClose で、押し始めも
 * 離した場所も背景自身の時だけ閉じる）。
 * leading はタイトル左に置く要素（キャラのアバターなど）。titleTruncate は
 * 長いタイトルを1行で省略表示するかどうか。 */
export function MenuSheet({
  title,
  ariaLabel,
  leading,
  titleTruncate,
  items,
  onClose,
}: {
  title: string;
  ariaLabel: string;
  leading?: ReactNode;
  titleTruncate?: boolean;
  items: MenuSheetItem[];
  onClose: () => void;
}) {
  const backdropClose = useBackdropClose(onClose);
  return (
    <div
      className="sheet-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      {...backdropClose}
    >
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={title} closeAria={T.common.close} onClose={onClose} leading={leading} titleTruncate={leading ? true : titleTruncate} />
        <div className="mt-4 flex flex-col gap-2">
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              disabled={item.disabled}
              onClick={item.onSelect}
              className="w-full rounded-2xl px-4 py-3 text-left disabled:opacity-50"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              <span className="block font-bold" style={item.danger ? { color: "var(--danger)" } : undefined}>{item.label}</span>
              <span className="mt-0.5 block text-xs" style={{ color: "var(--dim)" }}>{item.description}</span>
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="mt-4 w-full rounded-full px-4 py-2.5 font-bold"
          style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
        >
          {T.common.close}
        </button>
      </div>
    </div>
  );
}

/** 一覧セルの「⋯」から開く吹き出しメニューの項目（アイコン＋名前）。
 * Discord のメッセージ操作メニューの形で、説明文は付けない。 */
export type PopoverMenuItem = {
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  // 右端に出す現在の状態（ON/OFF・件数など。チャット／
  // グループ設定の吹き出し用）。説明文は付けない方針のまま、状態だけ添える。
  trailing?: string;
  // 現在ON（有効・設定済み）の項目。アイコンを青（--accent）にして、
  // 右端のON/OFF表示だけでは判別し辛い状態をアイコンでも示す。
  // お気に入りはON時に黄色の塗り★（favoriteRemove）で示すため使わない。
  active?: boolean;
  // この項目の上に区切り線を引く（danger 項目は従来通り自動で引く）。
  separatorBefore?: boolean;
};

/** 吹き出しの基準になる「⋯」ボタンの位置（getBoundingClientRect の控え）。 */
export type PopoverAnchor = { top: number; bottom: number; left: number; right: number };

function PopoverIcon({ children }: { children: ReactNode }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

export const popoverIcons = {
  editSettings: (
    <PopoverIcon>
      <path d="M4 7h8M18 7h2M4 17h2M12 17h8" />
      <circle cx="15" cy="7" r="2.2" />
      <circle cx="9" cy="17" r="2.2" />
    </PopoverIcon>
  ),
  editImage: (
    <PopoverIcon>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <circle cx="8.5" cy="10" r="1.6" />
      <path d="m5 19 5-5 3 3 3-3 3 3" />
    </PopoverIcon>
  ),
  rename: (
    <PopoverIcon>
      <path d="M5 6V4h14v2M12 4v16M9 20h6" />
    </PopoverIcon>
  ),
  setCategory: (
    <PopoverIcon>
      <path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z" />
      <circle cx="7.5" cy="7.5" r="1.2" />
    </PopoverIcon>
  ),
  delete: (
    <PopoverIcon>
      <path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 11v6M14 11v6" />
    </PopoverIcon>
  ),
  voice: (
    <PopoverIcon>
      <path d="M4 10v4h3l5 4V6l-5 4H4Z" />
      <path d="M15.5 9.5a4 4 0 0 1 0 5M18 7a7.5 7.5 0 0 1 0 10" />
    </PopoverIcon>
  ),
  // 以下はチャット／グループ画面の設定吹き出し用。
  autoTopic: (
    <PopoverIcon>
      <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z" />
      <path d="M19 15.5l.8 2.2 2.2.8-2.2.8L19 21.5l-.8-2.2-2.2-.8 2.2-.8L19 15.5Z" />
    </PopoverIcon>
  ),
  webSearch: (
    <PopoverIcon>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <path d="M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3Z" />
    </PopoverIcon>
  ),
  flavor: (
    <PopoverIcon>
      <path d="m12 3 9 5-9 5-9-5 9-5Z" />
      <path d="m3 13 9 5 9-5" />
    </PopoverIcon>
  ),
  history: (
    <PopoverIcon>
      <path d="M3 12a9 9 0 1 0 2.6-6.4L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </PopoverIcon>
  ),
  reviewMode: (
    <PopoverIcon>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="3" />
    </PopoverIcon>
  ),
  // 「お気に入りに登録」は白抜きの☆で黄色にせず、
  // 「お気に入りを解除」は塗りの★を小説ページと同じ黄色（--gold）で出す。
  favoriteAdd: (
    <PopoverIcon>
      <path d="m12 3 2.7 5.6 6.1.8-4.5 4.3 1.1 6.1-5.4-2.9-5.4 2.9 1.1-6.1L3.2 9.4l6.1-.8L12 3Z" />
    </PopoverIcon>
  ),
  favoriteRemove: (
    <span className="flex shrink-0" style={{ color: "var(--gold)" }}>
      <PopoverIcon>
        <path
          d="m12 3 2.7 5.6 6.1.8-4.5 4.3 1.1 6.1-5.4-2.9-5.4 2.9 1.1-6.1L3.2 9.4l6.1-.8L12 3Z"
          fill="currentColor"
        />
      </PopoverIcon>
    </span>
  ),
  exportText: (
    <PopoverIcon>
      <path d="M12 3v11" />
      <path d="m7 10 5 5 5-5" />
      <path d="M4 19h16" />
    </PopoverIcon>
  ),
  members: (
    <PopoverIcon>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6" />
      <path d="M15.5 4.9a3.5 3.5 0 0 1 0 6.2" />
      <path d="M17.5 14.2c2.1.8 3.5 2.9 3.5 5.8" />
    </PopoverIcon>
  ),
  friendliness: (
    <PopoverIcon>
      <path d="M12 20.2 4.8 13a4.9 4.9 0 1 1 7.2-6.1A4.9 4.9 0 1 1 19.2 13L12 20.2Z" />
    </PopoverIcon>
  ),
  tone: (
    <PopoverIcon>
      <circle cx="12" cy="12" r="9" />
      <path d="M8.5 14.5c1 1.2 2.2 1.8 3.5 1.8s2.5-.6 3.5-1.8" />
      <path d="M9 9.5h.01M15 9.5h.01" />
    </PopoverIcon>
  ),
  options: (
    <PopoverIcon>
      <path d="M10 6h11M10 12h11M10 18h11" />
      <path d="m3.5 6 1.2 1.2L7 4.9M3.5 12l1.2 1.2L7 10.9M3.5 18l1.2 1.2L7 16.9" />
    </PopoverIcon>
  ),
};

/**
 * 設定吹き出し（Discord の操作メニューを
 * 参考にした形）。個人タブ・グループタブの各セルの「⋯」と、個人／
 * グループチャット画面上部の「設定」ボタンがこれを使う（その他メニュー等の他の
 * 設定ウィンドウは従来のシートのまま）。項目を押すと吹き出しを閉じて
 * からその項目のウィンドウを開き（トグル項目はその場で切り替わり）、
 * 外側を押す・Esc・スクロール・画面回転で閉じる。位置はボタンの真下
 * （下に収まらなければ真上）に、ボタンのある側へ寄せて画面内に収める。
 * 下端は他のウィンドウと同じく Muse のフッター分
 * （--host-footer-bottom）を避ける。
 * 項目数が多く画面に収まらない時は吹き出し内をスクロールさせる。
 * anchorId はボタン側の data-cell-menu-anchor と対応させ、ボタン自身の
 * 押下（開閉の切り替え）を外側押下として扱わないために使う。
 */
export function CellMenuPopover({
  ariaLabel,
  anchor,
  anchorId,
  items,
  onClose,
}: {
  ariaLabel: string;
  anchor: PopoverAnchor;
  anchorId: string;
  items: PopoverMenuItem[];
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; origin: string } | null>(null);
  // onClose は親の再描画のたびに新しい関数になることがあるため、ref に
  // 控えて最新を呼ぶ。リスナー付け直しと focus の再実行を避けるため、
  // 下の effect の依存には入れない。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const w = panel.offsetWidth;
    const h = panel.offsetHeight;
    const vw = window.innerWidth;
    // フッター分を除いた高さまでを置ける範囲にする（シートの
    // sheet-overlay と同じ --host-footer-bottom）。CSS 変数の値は
    // max(...) の式のまま返るため、数値として読まず、実際にその
    // 高さの要素を置いて測る。
    const probe = document.createElement("div");
    probe.style.cssText =
      "position:fixed;left:0;bottom:0;width:1px;height:var(--host-footer-bottom,0px);visibility:hidden;pointer-events:none";
    document.documentElement.appendChild(probe);
    const bottomPadding = probe.getBoundingClientRect().height;
    probe.remove();
    const vh = window.innerHeight - bottomPadding;
    const alignLeft = anchor.left < vw / 2;
    const left = Math.min(
      Math.max(8, alignLeft ? anchor.left : anchor.right - w),
      Math.max(8, vw - w - 8),
    );
    const belowTop = anchor.bottom + 6;
    const aboveTop = anchor.top - h - 6;
    const placeAbove = belowTop + h > vh - 8 && aboveTop >= 8;
    const top = placeAbove ? aboveTop : Math.min(belowTop, Math.max(8, vh - h - 8));
    setPos({ top, left, origin: `${placeAbove ? "bottom" : "top"} ${alignLeft ? "left" : "right"}` });
  }, [anchor]);

  // focus は開いた直後の初回だけ（親の再描画で奪い直さない）。
  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const close = () => onCloseRef.current();
    // 外側を押して閉じるのは、押し始めも離した場所も外側の時だけ
    // （シートの useBackdropClose と同じ扱い。外側で押して内側で離した場合と、内側で押して外側で離した場合は
    // 閉じない）。タッチでは離した時の target が押し始めの要素に固定
    // されるため、離した座標が吹き出しの内側かどうかでも判定する。
    let pressOutside = false;
    const isOutside = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target) return false;
      if (panelRef.current?.contains(target)) return false;
      if (target.closest(`[data-cell-menu-anchor="${anchorId}"]`)) return false;
      const panel = panelRef.current;
      if (panel) {
        const r = panel.getBoundingClientRect();
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return false;
      }
      return true;
    };
    const onPointerDown = (e: PointerEvent) => {
      pressOutside = isOutside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      const pressedOutside = pressOutside;
      pressOutside = false;
      if (pressedOutside && isOutside(e)) close();
    };
    const onPointerCancel = () => {
      pressOutside = false;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const onScroll = (e: Event) => {
      // 吹き出し自身の中のスクロールでは閉じない。一覧側が動いたら
      // 基準の「⋯」と離れてしまうため閉じる。
      if (e.target instanceof Node && panelRef.current?.contains(e.target)) return;
      close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("pointercancel", onPointerCancel, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerUp, true);
      document.removeEventListener("pointercancel", onPointerCancel, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [anchorId]);

  const onPanelKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const buttons = Array.from(
      panelRef.current?.querySelectorAll<HTMLButtonElement>("[role='menuitem']:not(:disabled)") ?? [],
    );
    if (buttons.length === 0) return;
    e.preventDefault();
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? buttons.length - 1
          : e.key === "ArrowDown"
            ? (current + 1) % buttons.length
            : (current - 1 + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  return (
    <div
      ref={panelRef}
      role="menu"
      aria-label={ariaLabel}
      tabIndex={-1}
      onKeyDown={onPanelKeyDown}
      className="popover-menu fixed z-[60] max-h-[calc(100dvh-16px-var(--host-footer-bottom,0px))] w-[min(260px,calc(100vw-16px))] overflow-y-auto rounded-2xl p-1.5 shadow-xl outline-none"
      style={{
        top: pos?.top ?? anchor.bottom + 6,
        left: pos?.left ?? anchor.left,
        visibility: pos ? "visible" : "hidden",
        transformOrigin: pos?.origin ?? "top left",
        background: "var(--surface)",
        border: "1px solid var(--border)",
        color: "var(--text)",
      }}
    >
      {items.map((item, i) => (
        <div key={item.label}>
          {(item.danger || item.separatorBefore) && i > 0 && (
            <div aria-hidden="true" className="mx-2 my-1.5 border-t" style={{ borderColor: "var(--border)" }} />
          )}
          <button
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onClick={() => {
              onClose();
              item.onSelect();
            }}
            className="popover-menu-item flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left text-sm disabled:opacity-50"
            style={{ color: item.danger ? "var(--danger)" : "var(--text)" }}
          >
            <span
              className="flex shrink-0 items-center"
              aria-hidden="true"
              style={item.active ? { color: "var(--accent)" } : undefined}
            >
              {item.icon}
            </span>
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.trailing && (
              <span className="shrink-0 text-xs font-bold" style={{ color: "var(--dim)" }}>{item.trailing}</span>
            )}
          </button>
        </div>
      ))}
    </div>
  );
}

/** チャット上部の状態表示。自動設定・
 * フレーバーは設定吹き出しへ移したが、設定されている場合だけ上部に
 * 「自動」「フレーバー：N」とそれぞれ表示する（押せるボタンではない）。 */
export function ActiveSettingBadges({
  autoEnabled,
  flavorCount,
}: {
  autoEnabled: boolean;
  flavorCount: number;
}) {
  const badgeClass = "shrink-0 rounded-full px-3 py-1.5 text-xs font-bold whitespace-nowrap text-white";
  return (
    <>
      {autoEnabled && (
        <span className={badgeClass} style={{ background: "var(--accent-bg)" }}>
          {T.autoTopic.headerBadge}
        </span>
      )}
      {flavorCount > 0 && (
        <span className={badgeClass} style={{ background: "var(--accent-bg)" }}>
          {T.flavors.buttonWithCount(flavorCount)}
        </span>
      )}
    </>
  );
}

/** 個人タブのセル「⋯」と、チャット画面のキャラアイコンから開く
 * 設定の吹き出し。項目はアイコン＋名前だけで、押すと各項目の
 * ウィンドウが開く。onDelete を渡さない場合は「キャラクターを削除」
 * を出さない（チャット画面のアイコンから開く時は削除を省く）。
 * onEditImage / onSetCategory を渡さない間はその項目を選べない
 * （チャット画面では一覧データの取得が終わるまで待つため）。
 * favorite を渡した時だけ「お気に入りに登録／解除」を出す（一覧の
 * セル用。チャット内と同じ文言・アイコンで、その場で切り替わる）。 */
export function CharacterCellMenuPopover({
  character,
  anchor,
  anchorId,
  onClose,
  onEditSettings,
  onEditImage,
  onRename,
  onSetCategory,
  onVoiceSettings,
  onDelete,
  favorite,
}: {
  character: { display_name: string };
  anchor: PopoverAnchor;
  anchorId: string;
  onClose: () => void;
  onEditSettings: () => void;
  onEditImage?: () => void;
  onRename: () => void;
  onSetCategory?: () => void;
  onVoiceSettings: () => void;
  onDelete?: () => void;
  favorite?: { isFavorite: boolean; disabled?: boolean; onToggle: () => void };
}) {
  // 音声読み上げ: 全体ONの時だけ「音声設定」を出す。
  // シート自体は呼び出し側が持つ（吹き出しを閉じるとこの部品ごと
  // アンマウントされるため、内部状態では開けない）。
  const voiceSettings = useVoiceSettings();
  const items: PopoverMenuItem[] = [
    { label: T.characterMenu.editSettings, icon: popoverIcons.editSettings, onSelect: onEditSettings },
    { label: T.characterMenu.editImage, icon: popoverIcons.editImage, onSelect: onEditImage ?? (() => {}), disabled: !onEditImage },
    { label: T.characterMenu.rename, icon: popoverIcons.rename, onSelect: onRename },
    { label: T.characterMenu.setCategory, icon: popoverIcons.setCategory, onSelect: onSetCategory ?? (() => {}), disabled: !onSetCategory },
    ...(voiceSettings.data?.enabled
      ? [{ label: T.voice.characterSettings, icon: popoverIcons.voice, onSelect: onVoiceSettings }]
      : []),
    ...(favorite
      ? [{
          label: favorite.isFavorite ? T.favorite.remove : T.favorite.add,
          icon: favorite.isFavorite ? popoverIcons.favoriteRemove : popoverIcons.favoriteAdd,
          separatorBefore: true,
          disabled: favorite.disabled,
          onSelect: favorite.onToggle,
        }]
      : []),
    ...(onDelete
      ? [{ label: T.characterMenu.deleteCharacter, icon: popoverIcons.delete, onSelect: onDelete, danger: true }]
      : []),
  ];
  return (
    <CellMenuPopover
      ariaLabel={T.characterMenu.menuAria(character.display_name)}
      anchor={anchor}
      anchorId={anchorId}
      items={items}
      onClose={onClose}
    />
  );
}

/** 設定全体へのレビューのフォーム（「設定を編集する」画面のレビュー画面に置く）。
 * 特定の発言ではなく設定全体への指摘を送ると、通常のレビューと同じ流れで
 * 見直され、差分があれば承認待ちになって承認後に適用される。結果は
 * レビュー履歴に残る。
 * 「レビューを送る」「整理を実行する」の送信中はキャラ作成時と同じ
 * 送信中表示（画面を覆って操作を受け付けない）を出し、送信が終わったら
 * レビューウィンドウを閉じる（onSubmitted）。送信に失敗した場合は閉じず、
 * 入力を残したままエラーを出す。 */
function SettingsReviewSection({
  characterId,
  characterName,
  onSubmitted,
}: {
  characterId: number;
  characterName: string;
  onSubmitted: () => void;
}) {
  const queryClient = useQueryClient();
  const [reviewText, setReviewText] = useState("");
  const [reviewError, setReviewError] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const [tidyError, setTidyError] = useState("");
  const [showRebuild, setShowRebuild] = useState(false);
  // 指示書の本文表示: 「指示書に沿って整理」欄で
  // 指示書そのものを読めるようにする。正本はサーバ側（settings-guide.ts）
  // にあるため、開いた時に getSettingsGuide で取得して欄内に展開する
  // （文面はビルドで固定のため、取得後は再取得しない）。
  const [showGuide, setShowGuide] = useState(false);
  const guide = useQuery({
    queryKey: ["settings-guide"],
    queryFn: () => api.getSettingsGuide({}),
    enabled: showGuide,
    staleTime: Infinity,
  });
  // 承認待ちのレビュー結果があれば、この画面でも分かるようにする
  // （確認・承認はメインページの確認待ちセルかレビュー履歴から）。
  // 履歴シートと同じクエリを共有する。
  const history = useQuery({
    queryKey: ["reviewHistory", characterId],
    queryFn: () => api.getReviewHistory({ character_id: characterId }),
    refetchInterval: 10000,
  });
  const awaiting = (history.data?.reviews ?? []).some(
    (r) => r.status === "awaiting_approval",
  );
  const submitTidyReview = useMutation({
    mutationFn: async () => await api.submitTidyReview({ character_id: characterId }),
    onSuccess: () => {
      setTidyError("");
      queryClient.invalidateQueries({ queryKey: ["reviewHistory", characterId] });
      // 一覧上部の進行中セル（整理中）へすぐ反映する。
      queryClient.invalidateQueries({ queryKey: ["pendingReviewApprovals"] });
      onSubmitted();
    },
    onError: (e) => {
      setTidyError(errMsg(e, T.characterSettings.tidyFailed));
    },
  });
  const submitSettingsReview = useMutation({
    mutationFn: async (feedback: string) => await api.submitSettingsReview({ character_id: characterId, feedback }),
    onSuccess: () => {
      setReviewText("");
      setReviewError("");
      queryClient.invalidateQueries({ queryKey: ["reviewHistory", characterId] });
      // 一覧上部の進行中セル（レビュー中）へすぐ反映する。
      queryClient.invalidateQueries({ queryKey: ["pendingReviewApprovals"] });
      onSubmitted();
    },
    onError: (e) => {
      setReviewError(errMsg(e, T.characterSettings.reviewFailed));
    },
  });
  const sending = submitSettingsReview.isPending || submitTidyReview.isPending;
  return (
    <>
      <div className="rounded-2xl p-3" style={{ background: "var(--surface-alt)" }}>
        <h3 className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.characterSettings.reviewHeading}</h3>
        <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.characterSettings.reviewDesc}
        </p>
        <label className="mt-3 block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="settings-review-feedback">
          {T.characterSettings.reviewLabel}
        </label>
        <textarea
          id="settings-review-feedback"
          {...FIELDS.submitSettingsReview.feedback}
          value={reviewText}
          onChange={(e) => { setReviewText(e.target.value); setReviewError(""); }}
          rows={3}
          placeholder={T.characterSettings.reviewPlaceholder}
          className="mt-1 w-full rounded-2xl p-3 text-sm"
          style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
        />
        {reviewError && <p className="mt-1 text-sm" style={{ color: "var(--danger)" }}>{reviewError}</p>}
        <div className="mt-3 flex items-center gap-2">
          <button
            type="button"
            disabled={sending}
            onClick={() => {
              if (!reviewText.trim()) { setReviewError(T.characterSettings.reviewRequired); return; }
              submitSettingsReview.mutate(reviewText.trim());
            }}
            className="rounded-full px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
            style={{ background: "var(--accent-bg)" }}
          >
            {submitSettingsReview.isPending ? T.characterSettings.reviewSending : T.characterSettings.reviewSubmit}
          </button>
          <button
            type="button"
            onClick={() => setShowHistory(true)}
            className="rounded-full px-3 py-2 text-xs font-bold"
            style={{ background: "var(--surface)", color: "var(--dim)" }}
          >
            {T.characterSettings.reviewOpenHistory}
          </button>
        </div>
      </div>
      <div className="mt-3 rounded-2xl p-3" style={{ background: "var(--surface-alt)" }}>
        <h3 className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.characterSettings.tidyHeading}</h3>
        <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.characterSettings.tidyDesc}
        </p>
        <div className="mt-2">
          <button
            type="button"
            onClick={() => setShowGuide((v) => !v)}
            aria-expanded={showGuide}
            className="rounded-full px-3 py-1.5 text-xs font-bold"
            style={{ background: "var(--surface)", color: "var(--dim)" }}
          >
            {showGuide ? T.characterSettings.tidyGuideHide : T.characterSettings.tidyGuideShow}
          </button>
          {showGuide && (
            <div className="mt-2 rounded-2xl p-3" style={{ background: "var(--surface)" }}>
              {guide.isPending && (
                <p className="text-sm" style={{ color: "var(--dim)" }}>{T.common.loading}</p>
              )}
              {guide.error && (
                <div>
                  <p className="text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>
                  <button
                    type="button"
                    onClick={() => guide.refetch()}
                    className="mt-2 rounded-full px-3 py-1.5 text-xs font-bold"
                    style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                  >
                    {T.common.reload}
                  </button>
                </div>
              )}
              {guide.data && (
                <p className="text-sm leading-relaxed whitespace-pre-wrap" style={{ color: "var(--text)" }}>
                  {guide.data.guide}
                </p>
              )}
            </div>
          )}
        </div>
        {awaiting && (
          <p className="mt-2 text-sm font-bold" style={{ color: "var(--gold)" }} role="status">
            {T.characterSettings.awaitingNote}
          </p>
        )}
        {tidyError && <p className="mt-1 text-sm" style={{ color: "var(--danger)" }}>{tidyError}</p>}
        <div className="mt-3 flex items-center gap-2">
          <button
            type="button"
            disabled={sending}
            onClick={() => submitTidyReview.mutate()}
            className="rounded-full px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
            style={{ background: "var(--accent-bg)" }}
          >
            {submitTidyReview.isPending ? T.characterSettings.tidySending : T.characterSettings.tidyButton}
          </button>
          <button
            type="button"
            onClick={() => setShowHistory(true)}
            className="rounded-full px-3 py-2 text-xs font-bold"
            style={{ background: "var(--surface)", color: "var(--dim)" }}
          >
            {T.characterSettings.tidyOpenHistory}
          </button>
        </div>
      </div>
      {/* 一から作り直す: 設定レビュー欄の一番下。名前・説明・画像だけ
          から設定を作り直し、承認で置き換える。 */}
      <button
        type="button"
        onClick={() => setShowRebuild(true)}
        className="mt-3 w-full rounded-full px-4 py-2.5 font-bold"
        style={{ background: "var(--surface-alt)", color: "var(--danger)" }}
      >
        {T.characterAutoCreate.rebuildButton}
      </button>
      {showHistory && (
        <ReviewHistorySheet characterId={characterId} characterName={characterName} onClose={() => setShowHistory(false)} />
      )}
      {showRebuild && (
        <CharacterRebuildSheet characterId={characterId} onClose={() => setShowRebuild(false)} />
      )}
      {sending && (
        <SendingOverlay
          label={submitTidyReview.isPending ? T.characterSettings.tidySending : T.characterSettings.reviewSending}
        />
      )}
    </>
  );
}

/** 現在の画像を作り直しフォームの初期値にする。元画像がそのまま
 * 送れる大きさ・形式ならバイト列を変えずに使い、大きすぎる場合は
 * 512px の JPEG へ縮小する（触らなければ承認後も同じ画像になる）。 */
async function prepareCurrentImage(url: string): Promise<SelectedImage | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    // サーバ側の画像読み取りは JPEG / PNG 対象のため、WebP や大きすぎる
    // 画像は 512px 以内の JPEG へ変換する。
    const passthrough = ["image/png", "image/jpeg"];
    if (passthrough.includes(blob.type) && blob.size <= 1_400_000) {
      return { image_base64: bytesToBase64(new Uint8Array(await blob.arrayBuffer())), image_mime: blob.type };
    }
    const bitmap = await createImageBitmap(blob);
    try {
      const scale = Math.min(1, 512 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx2d = canvas.getContext("2d");
      if (!ctx2d) return null;
      ctx2d.fillStyle = "#ffffff";
      ctx2d.fillRect(0, 0, canvas.width, canvas.height);
      ctx2d.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.9);
      return { image_base64: dataUrl.split(",")[1] ?? "", image_mime: "image/jpeg" };
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  }
}

/** 「一から作り直す」のウィンドウ。自動作成とほぼ同じ入力で、名前と
 * 画像は現在のものを初期値にし、説明は空から書く。現在の設定は
 * 生成・見直しの材料に使わない。 */
function CharacterRebuildSheet({ characterId, onClose }: { characterId: number; onClose: () => void }) {
  const queryClient = useQueryClient();
  const backdrop = useBackdropClose(onClose);
  const [initial, setInitial] = useState<AutoCreateInput | null>(null);
  const [loadError, setLoadError] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api
      .getCharacterSettings({ character_id: characterId })
      .then(async (data) => {
        const image = data.image_url ? await prepareCurrentImage(data.image_url) : null;
        if (!cancelled) setInitial({ name: data.name, description: "", image });
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [characterId]);
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.characterAutoCreate.rebuildTitle} {...backdrop}>
      <div
        className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5"
        style={{ background: "var(--surface)", color: "var(--text)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <SheetHeader title={T.characterAutoCreate.rebuildTitle} closeAria={T.common.close} onClose={onClose} />
        <p className="mt-2 mb-4 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.characterAutoCreate.rebuildIntro}
        </p>
        {loadError ? (
          <p className="py-8 text-center text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>
        ) : !initial ? (
          <p className="py-8 text-center text-sm" style={{ color: "var(--dim)" }}>{T.common.loading}</p>
        ) : (
          <CharacterAutoCreateForm
            initial={initial}
            submitLabel={T.characterAutoCreate.submit}
            submittingLabel={T.characterAutoCreate.submitting}
            failLabel={T.characterAutoCreate.rebuildSubmitFailed}
            onSubmit={async (input) => {
              await api.submitCharacterRebuild({
                character_id: characterId,
                name: input.name,
                description: input.description,
                ...(input.image
                  ? { image_base64: input.image.image_base64, image_mime: input.image.image_mime }
                  : {}),
              });
              void queryClient.invalidateQueries({ queryKey: ["characterCreateDrafts"] });
              void queryClient.invalidateQueries({ queryKey: ["home"] });
              onClose();
            }}
          />
        )}
      </div>
    </div>
  );
}

/** レビューの画面（「設定を編集する」画面の保存ボタンの上にある「レビュー」
 * ボタンから移動する。中身がレビュー
 * だけのため）。設定全体へのレビューだけを集めた画面で、この画面で変更して
 * そのまま保存できる（レビューは送信ボタン）。本体の編集フォームとは
 * 独立しており、戻ると編集画面へ戻る。右上の×も下の「設定の編集に
 * 戻る」ボタンと同じく編集画面へ戻す。
 * 自動レビューの ON/OFF はここには無い: 自動レビューはキャラ設定ではなく、
 * チャット画面のレビューモードを ON にして送信した時に実行される。
 * 下余白は設定画面と同じく Muse のフッター分を避ける
 * （theme.css 参照）。 */
export function CharacterReviewSheet({
  character,
  onBack,
}: {
  character: CharacterSettingsTarget;
  onBack: () => void;
}) {
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.settingsEdit.reviewAria(character.display_name)}>
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.settingsEdit.reviewTitle} closeAria={T.settingsEdit.reviewBack} onClose={onBack} />
        <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.settingsEdit.reviewIntro}
        </p>
        <div className="mt-4">
          <SettingsReviewSection characterId={character.id} characterName={character.display_name} onSubmitted={onBack} />
        </div>
        <button
          type="button"
          onClick={onBack}
          className="mt-5 w-full rounded-full px-4 py-2.5 font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
        >
          {T.settingsEdit.reviewBack}
        </button>
      </div>
    </div>
  );
}

type AutoReviewItem = ApiResponse<typeof api, "getChatState">["auto_reviews"][number];

/** 自動レビューの結果シート。自動レビューが走った回の生成バッチの後ろの
 * 「レビュー結果」ボタンから開く。その回の結果（実行待ち・実行中・変更あり・
 * 変更なし・失敗の状態と、差分・改訂の意図）をキャラごとに表示する。 */
export function AutoReviewResultSheet({ reviews, onClose }: { reviews: AutoReviewItem[]; onClose: () => void }) {
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.autoReview.resultTitle}>
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.autoReview.resultTitle} closeAria={T.autoReview.closeAria} onClose={onClose} size="sm" />
        <div className="mt-4 flex flex-col gap-4">
          {reviews.map((r) => (
            <article key={r.review_id} className="rounded-2xl p-3" style={{ background: "var(--surface-alt)" }}>
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold" style={{ color: "var(--text)" }}>{r.character_name}</span>
                <ReviewStatusBadge status={r.status} labels={T.autoReview.statusLabels} />
                {r.reverted_at && (
                  <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface)", color: "var(--danger)" }}>{T.reviewHistory.revertedBadge}</span>
                )}
              </div>
              {(r.status === "pending" || r.status === "processing") && (
                <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.autoReview.waitingNote}</p>
              )}
              <ReviewOutcome status={r.status} failReason={r.fail_reason} failDetail={r.fail_detail} intent={r.intent} />
              <DiffList diff={r.diff} />
              {r.reverted_at && (
                <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>{T.autoReview.revertedNote}</p>
              )}
              <ReviewPromptResponse prompt={r.prompt_text} response={r.response_text} />
            </article>
          ))}
        </div>
        <p className="mt-3 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.autoReview.historyHint}</p>
      </div>
    </div>
  );
}

/** レビュー対象になった発言の吹き出しの下に置く「レビュー履歴」ボタン。
 * その発言に対するレビューだけを絞り込んだ履歴シートを開く。 */
export function MessageReviewHistoryButton({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={T.conversationReviews.messageButtonAria}
      className="mt-1 self-start rounded-full px-3 py-1 text-xs font-bold"
      style={{ background: "var(--surface)", color: "var(--dim)", border: "1px solid var(--border)" }}
    >
      {T.review.historyButton}
    </button>
  );
}

/** その回の生成バッチの後ろに置く「レビュー結果」ボタン。 */
export function AutoReviewResultButton({ onOpen }: { onOpen: () => void }) {
  return (
    <div className="flex justify-center">
      <button
        type="button"
        onClick={onOpen}
        aria-label={T.autoReview.resultButtonAria}
        className="rounded-full px-3.5 py-1.5 text-xs font-bold"
        style={{ background: "var(--surface)", color: "var(--dim)", border: "1px solid var(--border)" }}
      >
        {T.autoReview.resultButton}
      </button>
    </div>
  );
}

// ------------------------------------------------------------------ chat

type AutoReviewBatches = {
  map: Map<number, AutoReviewItem[]>;
  batchEndIds: Set<number>;
};

/** 自動レビューの結果表示用に、生成バッチ（request_id）ごとのレビュー一覧と、
 * バッチの最後の発言IDの集合を作る（1対1・グループで共用）。
 * バッチの最後の発言の後ろに「レビュー結果」ボタンを置くための算出で、
 * 表示の有無はその回に自動レビューが走ったかどうかだけで決まる。 */
export function buildAutoReviewBatches(
  messages: { id: number; request_id: number | null }[],
  autoReviews: AutoReviewItem[],
): AutoReviewBatches {
  const map = new Map<number, AutoReviewItem[]>();
  for (const r of autoReviews) {
    const arr = map.get(r.request_id) ?? [];
    arr.push(r);
    map.set(r.request_id, arr);
  }
  const batchEndIds = new Set<number>();
  messages.forEach((m, i) => {
    if (m.request_id != null && map.has(m.request_id)) {
      const next = messages[i + 1];
      if (!next || next.request_id !== m.request_id) batchEndIds.add(m.id);
    }
  });
  return { map, batchEndIds };
}
