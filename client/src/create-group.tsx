import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { charMatchesFilter, CategoryFilterSelect } from "./categories";
import type { CategoryItem, CategoryFilter } from "./categories";
import { sortCharactersBy, errMsg, FIELDS } from "./shared";
import type { CharacterItem, View } from "./shared";
import { CharacterCheckList } from "./widgets";
import { SheetHeader } from "./sheets";


export function CreateGroupSheet({ characters, categories, onClose, go }: { characters: CharacterItem[]; categories: CategoryItem[]; onClose: () => void; go: (v: View) => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<number[]>([]);
  const [autoTitle, setAutoTitle] = useState(false);
  const [error, setError] = useState("");
  // シート内のカテゴリ絞り込み（v1.23、階層対応 v1.26）: "all" = 未指定（全員）/
  // "none" = 未分類のみ / 数値 = そのカテゴリ（子孫カテゴリを含む）。
  // 一覧側の絞り込み・並び替え設定とは独立に持ち、並びは設定に関わらず常に五十音順にする。
  const [catFilter, setCatFilter] = useState<CategoryFilter>("all");
  const visibleCharacters = sortCharactersBy(
    characters.filter((c) => charMatchesFilter(c, categories, catFilter)),
    "gojuon",
  );
  const create = useMutation({
    // ゲスト・モブ・ナレーションは作成時には指定しない（全てオフで作成し、
    // 必要なら作成後にグループ設定から変える）。
    mutationFn: async () => await api.createGroup({ name: name.trim(), character_ids: selected, allow_guests: false, allow_mobs: false, allow_narration: false, auto_title: autoTitle }),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: ["home"] });
      onClose();
      go({ kind: "group", groupId: r.id, unreadFromSeq: null });
    },
    onError: (e) => setError(errMsg(e, T.createGroup.createFailed)),
  });
  const toggle = (id: number) => {
    setSelected((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 8) { setError(T.createGroup.maxMembersError); return prev; }
      setError("");
      return [...prev, id];
    });
  };
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.createGroup.title}>
      <div className="max-h-full w-full max-w-md overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.createGroup.title} closeAria={T.common.close} onClose={onClose} />
        <label className="mt-4 block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="group-name">{T.createGroup.nameLabel}</label>
        <input
          id="group-name"
          {...FIELDS.createGroup.name}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={T.createGroup.namePlaceholder}
          disabled={autoTitle}
          className="mt-1 w-full rounded-2xl px-3 py-2 text-sm disabled:opacity-50"
          style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
        />
        <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-2xl px-3 py-2.5" style={{ background: "var(--surface-alt)" }}>
          <input
            type="checkbox"
            checked={autoTitle}
            onChange={(e) => setAutoTitle(e.target.checked)}
            aria-label={T.createGroup.autoTitleLabel}
            className="mt-0.5 h-5 w-5 shrink-0"
          />
          <span>
            <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>{T.createGroup.autoTitleLabel}</span>
          </span>
        </label>
        <p className="mt-4 text-sm font-bold" style={{ color: "var(--text)" }}>{T.createGroup.membersHeading}</p>
        {categories.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <CategoryFilterSelect id="group-create-category-filter" categories={categories} value={catFilter} onChange={setCatFilter} />
            <span className="text-xs" style={{ color: "var(--dim)" }}>{T.common.selectedCount(selected.length)}</span>
          </div>
        )}
        <CharacterCheckList
          characters={visibleCharacters}
          selected={selected}
          onToggle={toggle}
          ariaLabel={(c) => T.createGroup.joinAria(c.display_name)}
        />
        {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
        <div className="mt-4 flex gap-3">
          <button type="button" onClick={onClose} className="flex-1 rounded-full px-4 py-2.5 font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
            {T.common.cancel}
          </button>
          <button
            type="button"
            disabled={create.isPending}
            onClick={() => {
              if (selected.length < 1) { setError(T.createGroup.selectRequired); return; }
              create.mutate();
            }}
            className="flex-1 rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
            style={{ background: "var(--accent)" }}
          >
            {T.createGroup.create}
          </button>
        </div>
      </div>
    </div>
  );
}
