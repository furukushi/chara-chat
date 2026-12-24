import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { categoryAncestorIds, categoryDescendantIds, pruneAncestorCategoryIds as pruneAncestorCategoryIdsShared } from "../../server/src/category-tree";
import type { CategoryTreeNode } from "../../server/src/category-tree";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { deviceKey, elapsedSecondsSince, errMsg, FIELDS, formatElapsed, useCategoryPushStatus } from "./shared";
import type { Home, CharacterItem } from "./shared";
import { SheetHeader } from "./sheets";
import { Avatar } from "./widgets";


// ------------------------------------------------------------------ categories

export type CategoryItem = Home["categories"][number];

type CategoryTreeEntry = { cat: CategoryItem; depth: number };

/**
 * カテゴリを階層（ツリー）順に並べた一覧を返す。
 * 親→子の順に辿り、各項目に深さ（最上位=0）を持たせる。兄弟の並びは登録順。
 * 親が存在しないカテゴリは最上位として扱い、循環などで辿れなかったものも
 * 表示から消えないよう最上位として末尾に置く。
 */
export function categoryTreeEntries(categories: CategoryItem[]): CategoryTreeEntry[] {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const childrenByParent = new Map<number | null, CategoryItem[]>();
  for (const c of categories) {
    const key = c.parent_id != null && byId.has(c.parent_id) ? c.parent_id : null;
    const arr = childrenByParent.get(key) ?? [];
    arr.push(c);
    childrenByParent.set(key, arr);
  }
  const out: CategoryTreeEntry[] = [];
  const visited = new Set<number>();
  const walk = (parentKey: number | null, depth: number) => {
    for (const c of childrenByParent.get(parentKey) ?? []) {
      if (visited.has(c.id)) continue;
      visited.add(c.id);
      out.push({ cat: c, depth });
      walk(c.id, depth + 1);
    }
  };
  walk(null, 0);
  for (const c of categories) {
    if (!visited.has(c.id)) out.push({ cat: c, depth: 0 });
  }
  return out;
}

// カテゴリ木ロジック（子孫展開・祖先集合・祖先除外）の実体は、サーバと共用の
// 純粋関数モジュール（server/src/category-tree）が正（冗長性レビュー B-6 で
// 一本化）。ここでは応答の形
// （parent_id）を共用モジュールの形（parentId）へ写して委譲するだけにする。
function toCategoryTreeNodes(categories: CategoryItem[]): CategoryTreeNode[] {
  return categories.map((c) => ({ id: c.id, parentId: c.parent_id ?? null }));
}

/** カテゴリ id の子孫ID集合（自分自身を含む）。絞り込みの共通判定に使う。 */
function categoryDescendantIdSet(categories: CategoryItem[], id: number): Set<number> {
  return categoryDescendantIds(toCategoryTreeNodes(categories), id);
}

/** カテゴリ id の祖先ID集合（親・祖父…。自分自身は含まない）。 */
function categoryAncestorIdSet(categories: CategoryItem[], id: number): Set<number> {
  return categoryAncestorIds(toCategoryTreeNodes(categories), id);
}

/**
 * 割り当て集合から祖先側を落として子だけを残す。
 * サーバ側の強制と同じ規則を、割り当てシートの初期表示・操作にも適用する。
 */
function pruneAncestorCategoryIds(categories: CategoryItem[], ids: number[]): number[] {
  return pruneAncestorCategoryIdsShared(toCategoryTreeNodes(categories), ids);
}

/** キャラがカテゴリ filterId（その子孫カテゴリを含む）に属するか。 */
function charMatchesCategory(c: CharacterItem, categories: CategoryItem[], filterId: number): boolean {
  const set = categoryDescendantIdSet(categories, filterId);
  return c.category_ids.some((cid) => set.has(cid));
}

/** カテゴリ絞り込みの値: "all" = 全員 / "none" = 未分類のみ / 数値 = そのカテゴリ（子孫カテゴリを含む）。 */
export type CategoryFilter = "all" | "none" | number;

/** キャラがカテゴリ絞り込みに一致するか（一覧・グループ作成・参加者変更で共用）。 */
export function charMatchesFilter(c: CharacterItem, categories: CategoryItem[], filter: CategoryFilter): boolean {
  if (filter === "all") return true;
  if (filter === "none") return c.category_ids.length === 0;
  return charMatchesCategory(c, categories, filter);
}

/**
 * カテゴリ絞り込みセレクト（ラベル＋セレクト）。値の相互変換もここで担う。
 * fixedWidth の時は幅を基準値として固定し、読み込み前（選択肢がまだ
 * 無い状態）から読み込み完了後まで、周りのコントロールの位置が
 * ずれないようにする（ホームの個人タブで使う）。
 * ただしスマホ幅で操作行が折り返さないよう、幅が足りない時は
 * セレクト側が縮み、長いカテゴリ名は省略表示になる。
 */
export function CategoryFilterSelect({
  id,
  categories,
  value,
  onChange,
  fixedWidth = false,
  disabled = false,
}: {
  id: string;
  categories: CategoryItem[];
  value: CategoryFilter;
  onChange: (next: CategoryFilter) => void;
  fixedWidth?: boolean;
  disabled?: boolean;
}) {
  return (
    <>
      <label className="shrink-0 text-xs font-bold whitespace-nowrap" style={{ color: "var(--dim)" }} htmlFor={id}>{T.common.category}</label>
      <select
        id={id}
        value={value === "all" ? "all" : value === "none" ? "none" : String(value)}
        disabled={disabled}
        onChange={(e) => {
          const v = e.target.value;
          onChange(v === "all" ? "all" : v === "none" ? "none" : Number(v));
        }}
        className={`min-w-0 max-w-full truncate rounded-full px-3 py-1.5 text-sm font-bold ${fixedWidth ? "w-36" : ""}`}
        style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
      >
        <option value="all">{T.common.all}</option>
        {categoryTreeEntries(categories).map(({ cat, depth }) => (
          <option key={cat.id} value={String(cat.id)}>{categoryOptionLabel(cat, depth)}</option>
        ))}
        <option value="none">{T.common.uncategorized}</option>
      </select>
    </>
  );
}

/** セレクトの選択肢表示用の階段式ラベル（深さぶん全角スペースで字下げする）。
 * 他キャラとの関係の相手選択のカテゴリ見出し（optgroup）でも使う。 */
export function categoryOptionLabel(cat: CategoryItem, depth: number): string {
  return depth > 0 ? `${"　".repeat(depth)}└ ${cat.name}` : cat.name;
}

/** カテゴリの管理シート（一覧側の全体メニューから開く）。追加・編集（名前と親カテゴリ）・削除を行う。 */
export function CategoryManageSheet({ categories, onClose }: { categories: CategoryItem[]; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [parentId, setParentId] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<CategoryItem | null>(null);
  const [editing, setEditing] = useState<CategoryItem | null>(null);
  const [editName, setEditName] = useState("");
  const [editParentId, setEditParentId] = useState<number | null>(null);
  const tree = categoryTreeEntries(categories);
  const nameById = new Map(categories.map((c) => [c.id, c.name]));
  const create = useMutation({
    mutationFn: async (v: { name: string; parent_id: number | null }) => await api.createCategory({ name: v.name, parent_id: v.parent_id }),
    onSuccess: () => {
      setName("");
      setParentId(null);
      setError("");
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
    onError: (e) => setError(errMsg(e, T.categoryManage.addFailed)),
  });
  const update = useMutation({
    mutationFn: async (v: { category_id: number; name: string; parent_id: number | null }) =>
      await api.updateCategory({ category_id: v.category_id, name: v.name, parent_id: v.parent_id }),
    onSuccess: () => {
      setEditing(null);
      setError("");
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
    onError: (e) => setError(errMsg(e, T.common.saveFailed)),
  });
  const del = useMutation({
    mutationFn: async (id: number) => await api.deleteCategory({ category_id: id }),
    onSuccess: () => {
      setConfirmDelete(null);
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
    onError: (e) => setError(errMsg(e, T.common.deleteFailed)),
  });
  const submit = () => {
    const v = name.trim();
    if (!v) { setError(T.categoryManage.nameRequired); return; }
    setError("");
    create.mutate({ name: v, parent_id: parentId });
  };
  const startEdit = (cat: CategoryItem) => {
    setEditing(cat);
    setEditName(cat.name);
    setEditParentId(cat.parent_id ?? null);
    setConfirmDelete(null);
    setError("");
  };
  const submitEdit = () => {
    if (!editing) return;
    const v = editName.trim();
    if (!v) { setError(T.categoryManage.nameRequired); return; }
    setError("");
    update.mutate({ category_id: editing.id, name: v, parent_id: editParentId });
  };
  // 編集中カテゴリの親の選択肢: 自分自身と自分の子孫は選べない（循環防止）。
  const editBlockedIds = editing ? categoryDescendantIdSet(categories, editing.id) : new Set<number>();
  const childCountOf = (id: number) => categories.filter((c) => c.parent_id === id).length;
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.categoryManage.title}>
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.categoryManage.title} closeAria={T.categoryManage.closeAria} onClose={onClose} />
        <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.categoryManage.description}
        </p>

        <label className="mt-4 block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="category-name">
          {T.categoryManage.newNameLabel}
        </label>
        <input
          id="category-name"
          {...FIELDS.createCategory.name}
          value={name}
          onChange={(e) => { setName(e.target.value); setError(""); }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
          }}
          placeholder={T.categoryManage.namePlaceholder}
          className="mt-1 w-full rounded-2xl px-3 py-2.5"
          style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
        />
        <label className="mt-3 block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="category-parent">
          {T.categoryManage.parentLabel}
        </label>
        <select
          id="category-parent"
          value={parentId === null ? "" : String(parentId)}
          onChange={(e) => setParentId(e.target.value === "" ? null : Number(e.target.value))}
          className="mt-1 w-full rounded-2xl px-3 py-2.5"
          style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
        >
          <option value="">{T.categoryManage.topLevelOption}</option>
          {tree.map(({ cat, depth }) => (
            <option key={cat.id} value={String(cat.id)}>{categoryOptionLabel(cat, depth)}</option>
          ))}
        </select>
        <button
          type="button"
          onClick={submit}
          disabled={create.isPending}
          className="mt-3 w-full rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
          style={{ background: "var(--accent-bg)" }}
        >
          {create.isPending ? T.categoryManage.adding : T.categoryManage.add}
        </button>
        {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}

        <div className="mt-4 flex flex-col gap-2">
          {categories.length === 0 && (
            <p className="text-sm" style={{ color: "var(--dim)" }}>{T.categoryManage.empty}</p>
          )}
          {tree.map(({ cat, depth }) => (
            <div key={cat.id} style={{ marginLeft: depth * 20 }}>
              {editing?.id === cat.id ? (
                <div className="rounded-2xl px-3 py-3" style={{ background: "var(--surface-alt)" }}>
                  <label className="block text-xs font-bold" style={{ color: "var(--dim)" }} htmlFor={`category-edit-name-${cat.id}`}>
                    {T.categoryManage.nameLabel}
                  </label>
                  <input
                    id={`category-edit-name-${cat.id}`}
                    {...FIELDS.updateCategory.name}
                    value={editName}
                    onChange={(e) => { setEditName(e.target.value); setError(""); }}
                    className="mt-1 w-full rounded-xl px-3 py-2"
                    style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                  />
                  <label className="mt-3 block text-xs font-bold" style={{ color: "var(--dim)" }} htmlFor={`category-edit-parent-${cat.id}`}>
                    {T.categoryManage.parentLabel}
                  </label>
                  <select
                    id={`category-edit-parent-${cat.id}`}
                    value={editParentId === null ? "" : String(editParentId)}
                    onChange={(e) => setEditParentId(e.target.value === "" ? null : Number(e.target.value))}
                    className="mt-1 w-full rounded-xl px-3 py-2"
                    style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                  >
                    <option value="">{T.categoryManage.topLevelOption}</option>
                    {tree.filter(({ cat: c }) => !editBlockedIds.has(c.id)).map(({ cat: c, depth: d }) => (
                      <option key={c.id} value={String(c.id)}>{categoryOptionLabel(c, d)}</option>
                    ))}
                  </select>
                  <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>{T.categoryManage.parentNote}</p>
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      onClick={() => { setEditing(null); setError(""); }}
                      className="flex-1 rounded-full px-3 py-2 text-sm font-bold"
                      style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                    >
                      {T.common.cancel}
                    </button>
                    <button
                      type="button"
                      onClick={submitEdit}
                      disabled={update.isPending}
                      className="flex-1 rounded-full px-3 py-2 text-sm font-bold text-white disabled:opacity-50"
                      style={{ background: "var(--accent-bg)" }}
                    >
                      {update.isPending ? T.common.saving : T.common.save}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-2 rounded-2xl px-3 py-2" style={{ background: "var(--surface-alt)" }}>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-bold" style={{ color: "var(--text)" }}>
                      {depth > 0 && <span aria-hidden="true" style={{ color: "var(--dim)" }}>└ </span>}
                      {cat.name}
                    </span>
                    <span className="block truncate text-xs" style={{ color: "var(--dim)" }}>
                      {T.categoryManage.parentDisplay(cat.parent_id != null ? (nameById.get(cat.parent_id) ?? T.categoryManage.unknownParent) : null)}
                    </span>
                  </span>
                  {confirmDelete?.id === cat.id ? (
                    <>
                      <span className="shrink-0 text-xs" style={{ color: "var(--danger)" }}>
                        {T.categoryManage.deleteConfirmPrefix}{childCountOf(cat.id) > 0 ? T.categoryManage.deleteChildMoveNote(cat.parent_id != null ? T.categoryManage.deleteDestNamed(nameById.get(cat.parent_id) ?? "") : T.categoryManage.deleteDestTop) : ""}
                      </span>
                      <button
                        type="button"
                        disabled={del.isPending}
                        onClick={() => del.mutate(cat.id)}
                        className="shrink-0 rounded-full px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50"
                        style={{ background: "var(--danger)" }}
                      >
                        {T.common.deleteConfirm}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDelete(null)}
                        className="shrink-0 rounded-full px-3 py-1.5 text-xs font-bold"
                        style={{ background: "var(--surface)", color: "var(--text)" }}
                      >
                        {T.categoryManage.cancelDelete}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => startEdit(cat)}
                        aria-label={T.categoryManage.editAria(cat.name)}
                        className="shrink-0 rounded-full px-3 py-1.5 text-xs font-bold"
                        style={{ background: "var(--surface)", color: "var(--text)" }}
                      >
                        {T.common.edit}
                      </button>
                      <button
                        type="button"
                        onClick={() => { setConfirmDelete(cat); setEditing(null); setError(""); }}
                        aria-label={T.categoryManage.deleteAria(cat.name)}
                        className="shrink-0 rounded-full px-3 py-1.5 text-xs font-bold"
                        style={{ background: "var(--surface)", color: "var(--danger)" }}
                      >
                        {T.common.delete}
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
        <CategoryPushSection />
      </div>
    </div>
  );
}

/**
 * カテゴリをアバター管理へ反映する導線。カテゴリ管理ウィンドウの
 * 一番下に置く（以前はキャラクターを追加する画面にあった）。
 * アバター管理との連携（全体設定、既定 OFF。既存データのある環境では
 * サーバ側で ON が維持される）が未連携の時はグレーアウトして出し、
 * 理由を添える。アバター管理ツールが無い環境でも同じく
 * グレーアウト表示のまま、理由は「アバター管理ツールが必要です」にする。
 */
function CategoryPushSection() {
  const { pushKick, pushStatus, now: pushNow } = useCategoryPushStatus();
  const globalSettings = useQuery({
    queryKey: ["global-settings"],
    queryFn: () => api.getGlobalSettings({ device_key: deviceKey() }),
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });
  const avatarLinkEnabled = globalSettings.data?.avatar_link_enabled ?? false;
  const avatarToolAvailable = globalSettings.data?.avatar_tool_available ?? true;
  const avatarLinkUsable = avatarLinkEnabled && avatarToolAvailable;
  return (
    <div className="mt-5 border-t pt-4" style={{ borderColor: "var(--border)" }}>
      <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.categoryPush.desc}</p>
      <button
        type="button"
        onClick={() => pushKick.mutate()}
        disabled={!avatarLinkUsable || pushKick.isPending || pushStatus.data?.state === "running"}
        className="mt-2 w-full rounded-full px-4 py-2.5 font-bold disabled:opacity-50"
        style={{ background: "var(--surface-alt)", color: "var(--text)" }}
      >
        {pushStatus.data?.state === "running" ? T.categoryPush.running : T.categoryPush.button}
      </button>
      {!avatarLinkUsable && (
        <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>
          {avatarToolAvailable ? T.categoryPush.linkOff : T.categoryPush.toolRequired}
        </p>
      )}
      {pushStatus.data?.state === "running" && (
        <p className="mt-2 text-xs" style={{ color: "var(--dim)" }} role="status">
          {T.categoryPush.runningBanner(
            pushStatus.data.started_at
              ? formatElapsed(elapsedSecondsSince(pushStatus.data.started_at, pushNow))
              : "",
          )} {T.categoryPush.runningNote}
        </p>
      )}
      {pushStatus.data?.state === "done" && (
        <p className="mt-2 text-xs" style={{ color: "var(--dim)" }} role="status">{T.categoryPush.doneBanner(pushStatus.data.note)}</p>
      )}
      {pushStatus.data?.state === "failed" && (
        <p className="mt-2 text-xs" style={{ color: "var(--danger)" }} role="alert">{T.categoryPush.failedBanner(pushStatus.data.note)}</p>
      )}
      {pushKick.isSuccess && pushStatus.data?.state !== "running" && pushStatus.data?.state !== "done" && pushStatus.data?.state !== "failed" && (
        <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>{T.categoryPush.started}</p>
      )}
    </div>
  );
}

/** キャラへカテゴリを割り当てるシート（キャラの設定メニューから開く）。複数選択可。 */
export function CategoryAssignSheet({
  character,
  categories,
  onClose,
}: {
  character: CharacterItem;
  categories: CategoryItem[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const rawInitialIds: number[] = character.category_ids;
  // 初期表示も祖先除外ルールでそろえる（子と祖先が両方付いた古いデータは子だけ表示）。
  const initialIds: number[] = pruneAncestorCategoryIds(categories, rawInitialIds);
  const [selectedIds, setSelectedIds] = useState<number[]>(initialIds);
  const assign = useMutation({
    mutationFn: async (ids: number[]) => await api.setCharacterCategories({ character_id: character.id, category_ids: ids }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["home"] });
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.categoryAssign.setFailed)),
  });
  const toggle = (id: number) => {
    setSelectedIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      // 子カテゴリを付けたら、付いていた祖先カテゴリは自動で外す。
      const ancestors = categoryAncestorIdSet(categories, id);
      return [...prev.filter((x) => !ancestors.has(x)), id];
    });
    setError("");
  };
  // 選択中の子孫カテゴリがあるカテゴリ（祖先側）は選べない。
  const blockingChildName = (id: number): string | null => {
    for (const sid of selectedIds) {
      if (sid !== id && categoryAncestorIdSet(categories, sid).has(id)) {
        return categories.find((c) => c.id === sid)?.name ?? null;
      }
    }
    return null;
  };
  const isDirty = [...selectedIds].sort((a, b) => a - b).join(",") !== [...initialIds].sort((a, b) => a - b).join(",");
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.categoryAssign.sheetAria(character.display_name)}>
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader
          title={T.categoryAssign.title(character.display_name)}
          closeAria={T.common.close}
          onClose={onClose}
          leading={<Avatar imageUrl={character.image_url} name={character.display_name} themeColor={character.theme_color} size={40} />}
          titleTruncate
        />
        <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.categoryAssign.description}
        </p>
        {categories.length === 0 && (
          <p className="mt-3 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
            {T.common.noCategoriesYet}
          </p>
        )}
        <div className="mt-4 flex flex-col gap-2" role="group" aria-label={T.common.categoryFilterGroupAria}>
          {categoryTreeEntries(categories).map(({ cat, depth }) => {
            const selected = selectedIds.includes(cat.id);
            // 子孫カテゴリが選択中なら、この祖先カテゴリは選択できない。
            const blockedBy = selected ? null : blockingChildName(cat.id);
            const disabled = blockedBy !== null;
            return (
              <label
                key={cat.id}
                className="flex items-center gap-3 rounded-2xl px-4 py-3"
                style={{
                  background: selected ? "var(--accent-soft)" : "var(--surface-alt)",
                  color: "var(--text)",
                  outline: selected ? "2px solid var(--accent)" : "none",
                  marginLeft: depth * 20,
                  cursor: disabled ? "not-allowed" : "pointer",
                  opacity: disabled ? 0.55 : 1,
                }}
              >
                <input
                  type="checkbox"
                  checked={selected}
                  disabled={disabled}
                  onChange={() => toggle(cat.id)}
                  aria-label={T.common.categoryAria(cat.name)}
                  className="h-5 w-5 shrink-0"
                  style={{ accentColor: "var(--accent)" }}
                />
                <span className="font-bold">
                  {depth > 0 && <span aria-hidden="true" style={{ color: "var(--dim)" }}>└ </span>}
                  {cat.name}
                </span>
                {selected && <span className="ml-auto text-xs font-bold" style={{ color: "var(--accent)" }}>{T.common.selected}</span>}
                {disabled && (
                  <span className="ml-auto text-right text-xs" style={{ color: "var(--dim)" }}>
                    {T.categoryAssign.blockedByChild(blockedBy ?? "")}
                  </span>
                )}
              </label>
            );
          })}
          {categories.length > 0 && selectedIds.length === 0 && (
            <p className="px-1 text-xs" style={{ color: "var(--dim)" }}>{T.categoryAssign.currentlyUncategorized}</p>
          )}
        </div>
        {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
        <div className="mt-4 flex gap-3">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 rounded-full px-4 py-2.5 font-bold"
            style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
          >
            {T.common.cancel}
          </button>
          <button
            type="button"
            onClick={() => assign.mutate(selectedIds)}
            disabled={assign.isPending || !isDirty}
            className="flex-1 rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
            style={{ background: "var(--accent-bg)" }}
          >
            {assign.isPending ? T.common.saving : T.common.save}
          </button>
        </div>
      </div>
    </div>
  );
}
