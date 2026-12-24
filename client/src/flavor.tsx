import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { flavorTitle } from "../../server/src/flavor";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { errMsg } from "./shared";
import { SheetHeader } from "./sheets";



/**
 * フレーバー一式の編集部品（指定中の一覧＋貼り付け追加＋履歴からの追加）。
 * チャット用シート（変更のたびに即保存）とスケジュール編集シート（保存時に
 * まとめて送る）の両方で使う。履歴はアプリ全体で共有され、新しく指定した
 * フレーバーだけが最大10件まで残る（登録はサーバ側で行う）。
 */
export function FlavorListEditor({
  value,
  onChange,
  disabled,
}: {
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const [paste, setPaste] = useState("");
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<number | null>(null);
  const history = useQuery({
    queryKey: ["flavor-history"],
    queryFn: () => api.getFlavorHistory({}),
  });
  const historyItems = history.data?.items ?? [];
  const addFlavor = (raw: string) => {
    const text = raw.trim();
    if (!text) { setError(T.flavors.emptyPasteError); return; }
    if (value.includes(text)) { setError(T.flavors.alreadyAddedError); return; }
    setError("");
    setPaste("");
    onChange([...value, text]);
  };
  return (
    <div>
      <p className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.flavors.currentHeading}</p>
      {value.length === 0 ? (
        <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.flavors.empty}</p>
      ) : (
        <div className="mt-2 flex flex-col gap-2">
          {value.map((f, i) => (
            <div key={`${i}-${f.slice(0, 24)}`} className="rounded-2xl px-3 py-2.5" style={{ background: "var(--surface-alt)" }}>
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-sm font-bold" style={{ color: "var(--text)" }}>{flavorTitle(f)}</span>
                <button
                  type="button"
                  onClick={() => setExpanded(expanded === i ? null : i)}
                  aria-expanded={expanded === i}
                  className="shrink-0 rounded-full px-2.5 py-1 text-xs font-bold"
                  style={{ background: "var(--surface)", color: "var(--dim)" }}
                >
                  {expanded === i ? T.flavors.hideText : T.flavors.showText}
                </button>
                <button
                  type="button"
                  onClick={() => onChange(value.filter((_, j) => j !== i))}
                  disabled={disabled}
                  aria-label={T.flavors.removeAria(flavorTitle(f))}
                  className="shrink-0 rounded-full px-2.5 py-1 text-xs font-bold disabled:opacity-50"
                  style={{ background: "var(--surface)", color: "var(--danger)" }}
                >
                  {T.flavors.remove}
                </button>
              </div>
              {expanded === i && (
                <p className="mt-2 text-xs leading-relaxed whitespace-pre-wrap" style={{ color: "var(--text)" }}>{f}</p>
              )}
            </div>
          ))}
        </div>
      )}

      <p className="mt-5 text-sm font-bold" style={{ color: "var(--text)" }}>{T.flavors.addHeading}</p>
      <label className="mt-2 block text-xs font-bold" style={{ color: "var(--dim)" }} htmlFor="flavor-paste-text">
        {T.flavors.pasteLabel}
      </label>
      <textarea
        id="flavor-paste-text"
        value={paste}
        onChange={(e) => setPaste(e.target.value)}
        rows={6}
        placeholder={T.flavors.pastePlaceholder}
        className="mt-1 w-full rounded-2xl px-3 py-2.5 text-sm"
        style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
      />
      <button
        type="button"
        onClick={() => addFlavor(paste)}
        disabled={disabled}
        className="mt-2 w-full rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
        style={{ background: "var(--accent-bg)" }}
      >
        {T.flavors.addButton}
      </button>
      {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}

      <p className="mt-5 text-sm font-bold" style={{ color: "var(--text)" }}>{T.flavors.historyHeading}</p>
      <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.flavors.historyNote}</p>
      {historyItems.length === 0 ? (
        <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.flavors.historyEmpty}</p>
      ) : (
        <div className="mt-2 flex flex-col gap-2">
          {historyItems.map((item) => {
            const already = value.includes(item.text);
            return (
              <button
                key={item.text}
                type="button"
                onClick={() => addFlavor(item.text)}
                disabled={disabled || already}
                aria-label={T.flavors.historyAddAria(item.title)}
                className="flex w-full items-center gap-2 rounded-2xl px-3 py-2.5 text-left disabled:opacity-50"
                style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              >
                <span className="min-w-0 flex-1 truncate text-sm font-bold">{item.title}</span>
                {already && <span className="shrink-0 text-xs font-bold" style={{ color: "var(--dim)" }}>{T.flavors.historyAdded}</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * フレーバーの選択シート（チャット／グループ画面の設定吹き出しから開く）。
 * 1対1・グループ共通。追加・取り外しのたびに即保存し、新しく指定された
 * フレーバーはサーバ側でフレーバー履歴へ登録される。
 */
export function FlavorSheet({
  targetKind,
  targetId,
  current,
  onClose,
}: {
  targetKind: "chat" | "group";
  targetId: number;
  current: string[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [list, setList] = useState(current);
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: async (next: string[]) => await api.setFlavors({ target_kind: targetKind, target_id: targetId, flavors: next }),
    onSuccess: (_res, next) => {
      setList(next);
      setError("");
      queryClient.invalidateQueries({ queryKey: [targetKind, targetId] });
      queryClient.invalidateQueries({ queryKey: ["flavor-history"] });
    },
    onError: (e) => setError(errMsg(e, T.flavors.saveFailed)),
  });
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.flavors.title}>
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.flavors.title} closeAria={T.common.close} onClose={onClose} />
        <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.flavors.description}
        </p>
        <div className="mt-4">
          <FlavorListEditor value={list} onChange={(next) => save.mutate(next)} disabled={save.isPending} />
        </div>
        {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
        <button
          type="button"
          onClick={onClose}
          className="mt-5 w-full rounded-full px-4 py-2.5 font-bold"
          style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
        >
          {T.common.close}
        </button>
      </div>
    </div>
  );
}
