// キャラ一覧の並び替え・名前検索の正（クライアント／サーバ共用・純粋関数）。
//
// 個人タブの逐次表示（2026-12-11）で、サーバが最終表示順のまま小さな
// 単位に切って返すようになったため、並び替え規則はクライアント
// （client/src/shared.ts の sortCharactersBy）とサーバ
// （actions-home.ts の listHomeCharacters）で同一実装を使う。規則が
// 両側で食い違うと、逐次表示の途中で順番が入れ替わってチカつく。
// カテゴリ木（category-tree.ts）と同じく、ここへ一本化する。

export type CharSort = "added" | "gojuon" | "recent";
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
};

/**
 * 選択中の並び替えでキャラ配列を並べ替える（一覧とグループ作成で共用）。
 * dir が "desc" の時は、選んだ並び替えの結果をそのまま逆順にする。
 * お気に入り（2026-12-04）: お気に入りのキャラは、どの並び替え・向きでも
 * 非お気に入りより常に前に並ぶ。お気に入り同士・非お気に入り同士の中では
 * 選択中の並び替え（向きの反転を含む）に従うため、並べ替えと向き反転を
 * 済ませた列を、お気に入りかどうかで安定分割して前に寄せる。
 */
export function sortCharacterLike<T>(
  list: readonly T[],
  sort: CharSort,
  dir: CharSortDir,
  keys: (item: T) => CharacterSortKeys,
): T[] {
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
// 「あるキャラ（ひらがな表記）」で「あるキャラ」が、「あるキャラ」で「あるキャラ（ひらがな表記）」を含む名前が一致する。
export function normalizeKanaForSearch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[ぁ-ゖ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0x60));
}
