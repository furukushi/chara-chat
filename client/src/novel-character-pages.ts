// 取得中に並び順や総数が変わった場合は一度だけ先頭からやり直す。
// 不完全な一覧で下書きのキャラを「削除済み」と判定しない。
export async function loadNovelCharacters<T extends { id: number }, C>(
  fetchPage: (offset: number, limit: number) => Promise<{ characters: T[]; total: number; categories: C }>,
  show: (items: T[], categories: C) => void,
  cancelled: () => boolean,
) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const items = new Map<number, T>();
    let offset = 0;
    let total: number | undefined;
    while (!cancelled()) {
      const page = await fetchPage(offset, offset ? 30 : 20);
      if (cancelled()) return;
      total ??= page.total;
      if (page.total !== total) break;
      for (const c of page.characters) items.set(c.id, c);
      offset += page.characters.length;
      if (items.size !== offset || offset > total) break;
      show([...items.values()], page.categories);
      if (offset === total) return;
      if (!page.characters.length) break;
    }
  }
  if (!cancelled()) throw new Error("キャラ一覧が変更されました。再読み込みしてください。");
}
