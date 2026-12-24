import { useEffect, useRef, useState } from "react";
import { TEXTS as T } from "./display-texts";
import { FIELDS, errMsg, formatElapsed, useNow } from "./shared";
import { SheetHeader, useBackdropClose } from "./sheets";
import { ImageSelectField } from "./image-edit";
import type { SelectedImage } from "./image-edit";

// キャラクター自動作成の入力フォームと、作成直後の続けて作成ウィンドウ。
// 追加ページ・失敗時の入力修正・「一から作り直す」で共用する。
// character-menu（設定レビュー）からも使うため、settings-form を
// 経由する循環を避けてこのファイルへ切り出してある。

export type AutoCreateInput = {
  name: string;
  description: string;
  image: SelectedImage | null;
};

/** 入力途中の内容（送信形に、画像URL欄の打ちかけを足したもの）。
 * 入力中にアプリを離れても復帰できるよう、追加ページが控えとして
 * 保存・復元する。 */
export type AutoCreateDraftInput = AutoCreateInput & { imageUrl: string };

function AutoCreateTipsSheet({ onClose }: { onClose: () => void }) {
  const backdrop = useBackdropClose(onClose);
  const C = T.characterAutoCreate;
  return (
    <div
      className="sheet-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={C.tipsTitle}
      {...backdrop}
    >
      <div
        className="flex max-h-full w-full max-w-2xl flex-col rounded-3xl p-5"
        style={{ background: "var(--surface)", color: "var(--text)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <SheetHeader title={C.tipsTitle} closeAria={C.tipsCloseAria} onClose={onClose} />
        <div className="mt-3 min-h-0 flex-1 space-y-3 overflow-y-auto pr-0.5 text-sm leading-relaxed">
          <p style={{ color: "var(--dim)" }}>{C.tipsIntro}</p>
          <div className="space-y-3">
            {C.tipsItems.map((item) => (
              <div key={item.heading}>
                <p className="font-bold" style={{ color: "var(--text)" }}>
                  {item.heading}
                </p>
                <p className="mt-0.5 whitespace-pre-wrap text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
                  {item.body}
                </p>
              </div>
            ))}
          </div>
          <div className="space-y-2.5 pt-1">
            <p className="text-xs font-bold" style={{ color: "var(--text)" }}>
              {C.tipsExamplesHeading}
            </p>
            {C.tipsExamples.map((ex) => (
              <div
                key={ex.label}
                className="rounded-2xl p-3"
                style={{ background: "var(--surface-alt)", border: "1px solid var(--border)" }}
              >
                <p className="text-xs font-bold" style={{ color: "var(--text)" }}>
                  {ex.label}
                </p>
                <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
                  {ex.body}
                </p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export function CharacterAutoCreateForm({
  initial,
  submitLabel,
  submittingLabel,
  failLabel,
  onSubmit,
  onInputChange,
  onSubmittingChange,
}: {
  initial?: AutoCreateInput & { imageUrl?: string };
  submitLabel: string;
  submittingLabel: string;
  failLabel: string;
  onSubmit: (input: AutoCreateInput) => Promise<void>;
  /** 入力が変わるたび現在の内容を渡す（控えの保存用。追加ページ
   * からの時だけ渡し、失敗時の入力修正では渡さない）。 */
  onInputChange?: (input: AutoCreateDraftInput) => void;
  /** 送信中かどうかを渡す（追加ページが送信中の控え保存を止める用）。 */
  onSubmittingChange?: (submitting: boolean) => void;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [image, setImage] = useState<SelectedImage | null>(initial?.image ?? null);
  const [imageUrl, setImageUrl] = useState(initial?.imageUrl ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [tipsOpen, setTipsOpen] = useState(false);
  const ready = name.trim() !== "" && description.trim() !== "";
  // 送信中の経過時間（送信中表示に添える。長く待っても進んでいる
  // ことが分かるようにする）。
  const [submitStartedAt, setSubmitStartedAt] = useState(0);
  const now = useNow(busy);
  const submitElapsedSec = busy
    ? Math.max(0, Math.floor((now - submitStartedAt) / 1000))
    : 0;
  const submittingRef = useRef<HTMLDivElement>(null);
  // 送信が始まったらフォーカスを送信中表示へ移し、入力欄の
  // キーボードを閉じる（表示の裏で入力が続かないようにする）。
  useEffect(() => {
    if (busy) submittingRef.current?.focus();
  }, [busy]);

  // 入力途中の控え用に、現在の内容を呼び出し側へ渡す。開いた直後にも
  // 一度渡す（復帰した内容をそのまま控え直すだけで、呼び出し側が
  // 前回保存分と同じなら保存は走らない）。
  useEffect(() => {
    onInputChange?.({ name, description, image, imageUrl });
  }, [onInputChange, name, description, image, imageUrl]);

  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setSubmitStartedAt(Date.now());
    onSubmittingChange?.(true);
    setError("");
    try {
      await onSubmit({ name: name.trim(), description: description.trim(), image });
    } catch (e) {
      setError(errMsg(e, failLabel));
    } finally {
      setBusy(false);
      onSubmittingChange?.(false);
    }
  };

  return (
    <div aria-busy={busy || undefined}>
      {/* 送信中は入力欄・ボタン類を全て無効化し（fieldset の disabled）、
          さらに画面全体を覆う送信中表示で戻る・閉じる等のフォーム外の
          操作も受け付けない。送信が終わる前に一覧へ戻れてしまうと、
          受付済みなのに完了が分からず、入力も残って見えるため。 */}
      <fieldset disabled={busy} className="m-0 min-w-0 border-0 p-0">
      <label className="block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="auto-create-name">
        {T.characterAutoCreate.nameLabel}
      </label>
      <input
        id="auto-create-name"
        type="text"
        placeholder={T.characterAutoCreate.namePlaceholder}
        aria-label={T.characterAutoCreate.nameLabel}
        {...FIELDS.submitCharacterAutoCreate.name}
        value={name}
        onChange={(e) => setName(e.target.value)}
        className="mt-1 w-full rounded-xl px-3 py-2.5"
        style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
      />
      <div className="mt-4 flex items-center justify-between gap-2">
        <label className="block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="auto-create-description">
          {T.characterAutoCreate.descriptionLabel}
        </label>
        <button
          type="button"
          onClick={() => setTipsOpen(true)}
          className="shrink-0 rounded-full px-3 py-1 text-xs font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--accent)", border: "1px solid var(--border)" }}
        >
          {T.characterAutoCreate.tipsButton}
        </button>
      </div>
      <textarea
        id="auto-create-description"
        rows={6}
        placeholder={T.characterAutoCreate.descriptionPlaceholder}
        aria-label={T.characterAutoCreate.descriptionLabel}
        {...FIELDS.submitCharacterAutoCreate.description}
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        className="mt-1 w-full rounded-xl px-3 py-2.5"
        style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
      />
      <p className="mt-4 text-sm font-bold" style={{ color: "var(--text)" }}>
        {T.characterAutoCreate.imageHeading}
      </p>
      <p className="text-xs" style={{ color: "var(--dim)" }}>{T.characterAutoCreate.imageNote}</p>
      <ImageSelectField value={image} onChange={setImage} urlInput={imageUrl} onUrlInputChange={setImageUrl} />
      {error && <p className="mt-3 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
      <button
        type="button"
        disabled={!ready || busy}
        onClick={() => void submit()}
        className="mt-5 w-full rounded-full px-4 py-3.5 text-base font-bold"
        style={
          ready && !busy
            ? { background: "var(--accent-bg)", color: "var(--on-accent)" }
            : { background: "var(--surface-alt)", color: "var(--dim)" }
        }
      >
        {busy ? submittingLabel : submitLabel}
      </button>
      </fieldset>
      {tipsOpen && <AutoCreateTipsSheet onClose={() => setTipsOpen(false)} />}
      {busy && (
        <div
          ref={submittingRef}
          tabIndex={-1}
          role="alertdialog"
          aria-modal="true"
          aria-label={submittingLabel}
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
              {submittingLabel}
              <span className="ml-2 text-sm tabular-nums" style={{ color: "var(--dim)" }}>
                {formatElapsed(submitElapsedSec)}
              </span>
            </p>
            <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.characterAutoCreate.submittingNote}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}


/** 作成直後の続けて作成ウィンドウ。手動作成の登録後と、自動作成の
 * 「後はMuseに任せる」による受付後に出し、続けて作成（空の入力で
 * 同じ作成画面へ戻る）か閉じる（一覧へ戻る）かを選ぶ。自動作成の
 * 承認後には出さない。 */
export function RegisteredSheet({
  name,
  title,
  onContinue,
  onClose,
}: {
  name: string;
  title?: string;
  onContinue: () => void;
  onClose: () => void;
}) {
  const backdrop = useBackdropClose(onClose);
  const heading = title ?? T.characterAutoCreate.registeredTitle(name);
  return (
    <div
      className="sheet-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={heading}
      {...backdrop}
    >
      <div
        className="w-full max-w-sm rounded-3xl p-5 text-center"
        style={{ background: "var(--surface)", color: "var(--text)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <p className="text-lg font-black">{heading}</p>
        <div className="mt-5 flex flex-col gap-2">
          <button
            type="button"
            onClick={onContinue}
            className="w-full rounded-full px-4 py-3 font-bold"
            style={{ background: "var(--accent-bg)", color: "var(--on-accent)" }}
          >
            {T.characterAutoCreate.registeredContinue}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="w-full rounded-full px-4 py-3 font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {T.common.close}
          </button>
        </div>
      </div>
    </div>
  );
}
