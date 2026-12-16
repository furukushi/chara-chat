// キャラ一覧の並び替え・名前検索の正（クライアント／サーバ共用・純粋関数）。
//
// 個人タブの逐次表示（2026-12-11）で、サーバが最終表示順のまま小さな
// 単位に切って返すようになったため、並び替え規則はクライアント
// （client/src/shared.ts の sortCharactersBy）とサーバ
// （actions-home.ts の listHomeCharacters）で同一実装を使う。規則が
// 両側で食い違うと、逐次表示の途中で順番が入れ替わってチカつく。
// カテゴリ木（category-tree.ts）と同じく、ここへ一本化する。

export type CharSort = "added" | "gojuon" | "recent" | "category";
// 並び順の向き: "asc" = 選んだ並び替えの通常順、"desc" = その逆順。
export type CharSortDir = "asc" | "desc";

/** 並び替えに必要な最小の項目。クライアントの応答形とサーバのDB行の
 * どちらからも写せるよう、項目名はここで定義した形にそろえる。 */
export type CharacterSortKeys = {
  id: number;
  displayName: string;
  isFavorite: boolean;
  // 最後に発言があった時刻（ISO文字列）。会話が無ければ null。
  lastActivityAt: string | null;
  // 直接割り当てられたカテゴリID（祖先除外済み。カテゴリ順でのみ使う）。
  categoryIds?: readonly number[];
};

/** カテゴリ順の区画順を決めるための最小のカテゴリ形。入力順は登録順
 * （id 昇順）で渡すこと。兄弟の並びはその順になる。 */
export type CategorySortNode = { id: number; parentId: number | null };

/** カテゴリ順でキャラが現れる区画（カテゴリ名の欄）1件分。
 * sectionId が null の区画は「未分類」。複数カテゴリのキャラは
 * カテゴリごとに1件ずつ現れるため、同じキャラが複数回出ることがある。 */
export type CharacterOccurrence<T> = { item: T; sectionId: number | null };

/**
 * カテゴリの区画の並び順（カテゴリ順用）。カテゴリ管理・絞り込み
 * セレクトと同じ木順（親→子を辿る深さ優先、兄弟は登録順）で、
 * 親が存在しないカテゴリは最上位として扱い、循環などで辿れなかった
 * ものも末尾に置く。区画として出すのは直接割り当てられたカテゴリ
 * （一番子のカテゴリ）だけで、親カテゴリの区画へ子カテゴリのキャラを
 * まとめることはしない（2026-12-17 利用者要望）。
 */
export function categorySectionOrder(categories: readonly CategorySortNode[]): number[] {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const childrenByParent = new Map<number | null, CategorySortNode[]>();
  for (const c of categories) {
    const key = c.parentId != null && byId.has(c.parentId) ? c.parentId : null;
    const arr = childrenByParent.get(key) ?? [];
    arr.push(c);
    childrenByParent.set(key, arr);
  }
  const out: number[] = [];
  const visited = new Set<number>();
  const walk = (parentKey: number | null) => {
    for (const c of childrenByParent.get(parentKey) ?? []) {
      if (visited.has(c.id)) continue;
      visited.add(c.id);
      out.push(c.id);
      walk(c.id);
    }
  };
  walk(null);
  for (const c of categories) {
    if (!visited.has(c.id)) out.push(c.id);
  }
  return out;
}

/**
 * カテゴリ順の表示列を、区画（カテゴリ名の欄）付きの出現列として返す。
 * 区画は直接割り当てられた一番子のカテゴリごとで、親が共通でも
 * 子カテゴリ同士はまとめない。親カテゴリに直接割り当てられたキャラは
 * その親カテゴリの区画に入る。複数カテゴリのキャラは各カテゴリの
 * 区画に現れ、カテゴリが無い（または割り当て先が消えている）キャラは
 * 「未分類」区画（null）へ入る。区画の並びは木順で未分類は最後。
 * 区画内はお気に入りを前に寄せ、その中は五十音順。
 * お気に入りを一覧全体の先頭へ寄せる他の並び替えと違い、区画の
 * まとまりを崩さないよう区画内でのみ前に寄せる。
 * dir が "desc" の時は出現列全体をそのまま逆順にする（区画の並びも
 * 区画内の並びも逆になり、未分類が先頭に来る）。
 */
export function sortCharacterOccurrencesByCategory<T>(
  list: readonly T[],
  dir: CharSortDir,
  keys: (item: T) => CharacterSortKeys,
  categories: readonly CategorySortNode[],
): CharacterOccurrence<T>[] {
  const order = categorySectionOrder(categories);
  const sectionRank = new Map(order.map((id, i) => [id, i]));
  const occurrences: CharacterOccurrence<T>[] = [];
  for (const item of list) {
    const assigned = [...new Set(keys(item).categoryIds ?? [])].filter((id) => sectionRank.has(id));
    if (assigned.length === 0) {
      occurrences.push({ item, sectionId: null });
    } else {
      for (const sectionId of assigned) occurrences.push({ item, sectionId });
    }
  }
  occurrences.sort((a, b) => {
    const rankA = a.sectionId === null ? order.length : (sectionRank.get(a.sectionId) ?? order.length);
    const rankB = b.sectionId === null ? order.length : (sectionRank.get(b.sectionId) ?? order.length);
    if (rankA !== rankB) return rankA - rankB;
    const ka = keys(a.item);
    const kb = keys(b.item);
    if (ka.isFavorite !== kb.isFavorite) return ka.isFavorite ? -1 : 1;
    const byName = ka.displayName.localeCompare(kb.displayName, "ja");
    return byName !== 0 ? byName : ka.id - kb.id;
  });
  return dir === "desc" ? occurrences.reverse() : occurrences;
}

/**
 * 選択中の並び替えでキャラ配列を並べ替える（一覧とグループ作成で共用）。
 * dir が "desc" の時は、選んだ並び替えの結果をそのまま逆順にする。
 * お気に入り（2026-12-04）: お気に入りのキャラは、どの並び替え・向きでも
 * 非お気に入りより常に前に並ぶ。お気に入り同士・非お気に入り同士の中では
 * 選択中の並び替え（向きの反転を含む）に従うため、並べ替えと向き反転を
 * 済ませた列を、お気に入りかどうかで安定分割して前に寄せる。
 * カテゴリ順だけは区画のまとまりを優先し、お気に入りは区画内でのみ
 * 前に寄せる（sortCharacterOccurrencesByCategory）。この関数はキャラ
 * 1人につき1件だけ返すため、複数カテゴリのキャラは最初に現れる
 * 区画の位置に1回だけ出る（一覧の区画表示は出現列を直接使う）。
 * categories はカテゴリ順の時だけ必要で、省略すると全員が未分類扱いになる。
 */
export function sortCharacterLike<T>(
  list: readonly T[],
  sort: CharSort,
  dir: CharSortDir,
  keys: (item: T) => CharacterSortKeys,
  categories: readonly CategorySortNode[] = [],
): T[] {
  if (sort === "category") {
    const seen = new Set<number>();
    const out: T[] = [];
    for (const occ of sortCharacterOccurrencesByCategory(list, dir, keys, categories)) {
      const id = keys(occ.item).id;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(occ.item);
    }
    return out;
  }
  const sorted = [...list].sort((a, b) => {
    const ka = keys(a);
    const kb = keys(b);
    if (sort === "gojuon") {
      const byName = ka.displayName.localeCompare(kb.displayName, "ja");
      return byName !== 0 ? byName : ka.id - kb.id;
    }
    if (sort === "recent") {
      // 会話のあるキャラを最終発言時刻の新しい順に。会話が無いキャラは追加順で後ろ。
      if (ka.lastActivityAt && kb.lastActivityAt) {
        const byTime = kb.lastActivityAt.localeCompare(ka.lastActivityAt);
        return byTime !== 0 ? byTime : ka.id - kb.id;
      }
      if (ka.lastActivityAt) return -1;
      if (kb.lastActivityAt) return 1;
      return ka.id - kb.id;
    }
    return ka.id - kb.id; // 追加順（サーバも id 昇順で返す）
  });
  const ordered = dir === "desc" ? sorted.reverse() : sorted;
  return [
    ...ordered.filter((c) => keys(c).isFavorite),
    ...ordered.filter((c) => !keys(c).isFavorite),
  ];
}

// ひらがなとカタカナを区別しない検索用に、ひらがなをカタカナへ寄せて
// 小文字化した文字列を返す。検索語とキャラ名の両方に適用して照合すると、
// ひらがなの検索語でカタカナの名前が、その逆も一致する。
export function normalizeKanaForSearch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[ぁ-ゖ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0x60));
}
