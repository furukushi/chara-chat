import { useLayoutEffect, useRef, type RefObject } from "react";

// 既存のチャットキャッシュを使い、送信・削除・再生成による無効化も同じ窓に反映する。
export function useHistoryRange() {
  return useRef<{ recent: true; history_before?: number; history_from?: number }>({ recent: true });
}

export function useOlderMessages(
  range: ReturnType<typeof useHistoryRange>,
  scroll: RefObject<HTMLDivElement | null>,
  data: { has_older: boolean; messages: { seq: number }[] } | undefined,
  fetching: boolean,
  refetch: () => Promise<unknown>,
) {
  const anchor = useRef<{ height: number; first: number } | null>(null);
  const previousTop = useRef(0);
  const first = data?.messages[0]?.seq;
  useLayoutEffect(() => {
    if (!data || fetching) return;
    range.current = { recent: true, history_from: first };
    const el = scroll.current;
    const saved = anchor.current;
    anchor.current = null;
    if (el && saved && first != null && first < saved.first) {
      el.scrollTop += el.scrollHeight - saved.height;
      previousTop.current = el.scrollTop;
    }
  }, [data, first, fetching, range, scroll]);

  function load() {
    const el = scroll.current;
    if (!el || !data?.has_older || first == null || fetching || anchor.current) return;
    anchor.current = { height: el.scrollHeight, first };
    range.current = { recent: true, history_before: first };
    void refetch();
  }

  function onScroll() {
    const top = scroll.current?.scrollTop ?? 0;
    if ((top < previousTop.current || top === 0) && top < 180) load();
    previousTop.current = top;
  }
  return { load, onScroll };
}
