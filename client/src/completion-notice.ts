// 小説の完成通知一覧（listNovelCompletionNotices）のキャッシュ操作。
// 通知は、その小説を開くか通知セルの×を押すまで表示し続ける。
// 開いた時はサーバ側の印が消える（作品ページ・目次・本文の取得時）
// ため、画面側のキャッシュからもその場で除去しないと、一覧へ戻った
// 直後に古いキャッシュの通知が残って見える。

export type NovelCompletionNoticesData = {
  notices: { novel_id: number; title: string }[];
};

/** 指定した小説の完成通知が一覧に含まれているか。 */
export function hasNovelCompletionNotice(
  data: NovelCompletionNoticesData | undefined,
  novelId: number,
): boolean {
  return data?.notices.some((n) => n.novel_id === novelId) ?? false;
}

/** 指定した小説の完成通知だけを除いた一覧を返す（他の通知は残す）。 */
export function withoutNovelCompletionNotice(
  data: NovelCompletionNoticesData | undefined,
  novelId: number,
): NovelCompletionNoticesData | undefined {
  if (!data) return data;
  return { notices: data.notices.filter((n) => n.novel_id !== novelId) };
}
