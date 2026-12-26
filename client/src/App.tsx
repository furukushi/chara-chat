import { Component, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, setFailureNoticeText } from "@hatch/space-sdk/client";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { CharacterAddView } from "./character-add";
import { ChatView } from "./chat";
import { GroupCreateView } from "./create-group";
import { GroupView } from "./group";
import { HomeView } from "./home";
import { LogsView } from "./logs";
import { NovelCreateView, NovelReaderView, NovelTocView, NovelView } from "./novel";
import { PromptsView } from "./prompts";
import { QueueView } from "./queue";
import { cacheThemeColor, cacheView, deviceKey, parseViewValue, readCachedThemeColor, readCachedView, VIEW_RESTORE_MAX_AGE_MS, type HomeTab, type View } from "./shared";
import { NowPlayingBar, VoicePlayerProvider } from "./voice";


setFailureNoticeText((error) => {
  const e = error as { issues?: unknown; message?: string } | null;
  if (e && Array.isArray(e.issues)) return T.notice.inputCheck;
  if (e?.message) return e.message;
  return T.notice.genericFailure;
});

// 描画中の例外で画面全体が真っ白になるのを防ぐ受け皿。
// 例外が出た画面はこの表示に置き換わり、一覧へ戻る／再読み込みで
// 復旧できる。受け皿の key は画面の種類（view.kind）だけにする。
// 種類が同じ間の移動（章移動）では状態を保ち、種類が変わる移動
// （一覧へ戻る等）で受け皿を作り直して失敗状態を解除する。
class ViewErrorBoundary extends Component<
  { back: () => void; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="px-4 py-16 text-center">
        <p className="text-sm" style={{ color: "var(--dim)" }}>
          {T.common.renderFailed}
        </p>
        <div className="mt-4 flex justify-center gap-2">
          <button
            type="button"
            onClick={() => {
              // 一覧自体で失敗している場合も再試行できるよう、失敗状態を
              // 解除してから一覧へ戻る（画面が変わる場合は key でも作り直される）。
              this.setState({ failed: false });
              this.props.back();
            }}
            className="rounded-full px-5 py-2 font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {T.common.backToList}
          </button>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-full px-5 py-2 font-bold"
            style={{ background: "var(--accent-bg)", color: "var(--on-accent)" }}
          >
            {T.common.reload}
          </button>
        </div>
      </div>
    );
  }
}

// ------------------------------------------------------------------ app

/** 画面から決まる一覧の戻り先タブ。グループ画面は、再読み込み後に
 *  一覧を経ず直接復帰した場合もグループタブへ戻る。 */
function homeTabForView(view: View): HomeTab | null {
  if (view.kind === "home") return view.tab ?? null;
  if (view.kind === "group" || view.kind === "group-create") return "group";
  if (view.kind === "character-add") return "personal";
  // プロンプト確認は全体設定（どのタブからでも開ける）から来るため、
  // 直前のタブを維持する（null を返すと lastHomeTabRef が使われる）。
  return null;
}

// 上部スクリムは variant="solid"（マスク無しの不透明な帯）で使うこと。
// デフォルトの gradient は mask-image のフェード付きで、iOS WebKit では
// スクロール時にその帯の下を通過する要素（ホームのタブバー等）の再描画が
// 失敗し、直前の描画が二重に残る残像が出た。
// 不透明な帯は下の再描画を必要としないため、この発生条件が消える。
export function App() {
  const queryClient = useQueryClient();
  // 再読み込み（再起動）直後だけ、控えてあった画面から開き直す
  // （控えが古ければ一覧から）。まず sessionStorage の控えで開き、
  // 一覧から開いた場合はサーバ側の控え（デバイス別）も確認する。
  // 埋め込み表示ではブラウザ側ストレージが再読み込みで保持されない
  // 場合があり、その時はサーバ側の控えだけが元の画面を覚えている。
  const [view, setViewState] = useState<View>(readCachedView);
  const [initialView] = useState(view);
  // サーバ側の控え確認が終わるまでは記録しない。起動直後の一覧を
  // 先に記録してしまうと、復元すべき控えを上書きしてしまうため。
  const [restoreSettled, setRestoreSettled] = useState(initialView.kind !== "home");
  // 起動直後の復元で開いた画面かどうか。小説本文へ復元された時は、
  // 縦書きでもヘッダーなど（メニュー）を出した状態で開くために使う。
  // 利用者が画面を移動したら復元扱いを終える（目次などから改めて
  // 本文を開いた時は、従来通り本文だけの表示から始める）。
  const [restoredOnLaunch, setRestoredOnLaunch] = useState(initialView.kind !== "home");
  const userNavigatedRef = useRef(false);
  const lastHomeTabRef = useRef<HomeTab>(homeTabForView(initialView) ?? "personal");
  const setView = (v: View) => {
    userNavigatedRef.current = true;
    setRestoredOnLaunch(false);
    const tab = homeTabForView(v);
    if (tab) lastHomeTabRef.current = tab;
    setViewState(v);
  };
  const lastViewQuery = useQuery({
    queryKey: ["last-view"],
    queryFn: () => api.getLastView({ device_key: deviceKey() }),
    enabled: initialView.kind === "home",
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
  });
  useEffect(() => {
    if (restoreSettled) return;
    if (lastViewQuery.isError) {
      setRestoreSettled(true);
      return;
    }
    const data = lastViewQuery.data;
    if (!data) return;
    // 確認が終わる前に利用者が移動していたら、そちらを優先する。
    if (!userNavigatedRef.current && data.view_json && data.age_ms != null && data.age_ms <= VIEW_RESTORE_MAX_AGE_MS) {
      try {
        const restored = parseViewValue(JSON.parse(data.view_json));
        const tab = homeTabForView(restored);
        if (tab) lastHomeTabRef.current = tab;
        setViewState(restored);
        setRestoredOnLaunch(restored.kind !== "home");
      } catch {
        // 控えが壊れていれば一覧のまま。
      }
    }
    setRestoreSettled(true);
  }, [lastViewQuery.data, lastViewQuery.isError, restoreSettled]);
  useEffect(() => {
    if (!restoreSettled) return;
    const record = (v: View) => {
      cacheView(v);
      void api
        .recordLastView({ device_key: deviceKey(), view_json: JSON.stringify(v) })
        .catch(() => {
          // 記録できなくても表示には影響しない。
        });
    };
    record(view);
    // 同じ画面に長く留まったまま再読み込みされても復元できるよう、
    // 表示中は控えの時刻を定期的に更新する。
    const timer = window.setInterval(() => record(view), 60000);
    const onHide = () => cacheView(view);
    window.addEventListener("pagehide", onHide);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("pagehide", onHide);
    };
  }, [view, restoreSettled]);
  // テーマカラー（個人タブ「その他」で選択、デバイスごとにサーバ保存）は
  // アプリ全体に効くため、ここで取得して外枠 div の data-theme-color へ
  // 反映する（theme.css の変数定義も外枠スコープ）。ルート
  // （<html>）は触らず、本文は常時描画する。取得前は localStorage の控え（無ければ
  // default）を初期値にする。控えが無い端末では初回だけ取得後に
  // 外枠の色が切り替わるが、表示が出ないより優先する。
  const globalSettings = useQuery({
    queryKey: ["global-settings-theme"],
    queryFn: () => api.getGlobalSettings({ device_key: deviceKey(), include_availability: false }),
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });
  const themeColor = globalSettings.data?.theme_color;
  const [cachedThemeColor] = useState(readCachedThemeColor);
  useEffect(() => {
    if (themeColor) cacheThemeColor(themeColor);
  }, [themeColor]);
  // iOS 等では、モーダル内パネルがスクロール不要（内容が収まっている）の時に
  // パネル上をドラッグすると html/body の overflow: hidden を突き抜けて背面が
  // 動いてしまう。モーダル表示中の touchmove で、実際にスクロール可能な要素の
  // 内側（または range 入力）でなければ既定のスクロールを止める。
  useEffect(() => {
    const MODAL_SELECTOR = ".sheet-overlay, [aria-modal='true']";
    const isScrollable = (el: HTMLElement): boolean => {
      const style = window.getComputedStyle(el);
      const canY =
        (style.overflowY === "auto" || style.overflowY === "scroll") &&
        el.scrollHeight > el.clientHeight + 1;
      const canX =
        (style.overflowX === "auto" || style.overflowX === "scroll") &&
        el.scrollWidth > el.clientWidth + 1;
      return canY || canX;
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!document.querySelector(MODAL_SELECTOR)) return;
      const target =
        e.target instanceof Element
          ? e.target
          : ((e.target as Node | null)?.parentElement ?? null);
      if (!target) {
        e.preventDefault();
        return;
      }
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
      const modal = target.closest(MODAL_SELECTOR);
      if (!modal) {
        e.preventDefault();
        return;
      }
      let cur: HTMLElement | null = target instanceof HTMLElement ? target : target.parentElement;
      while (cur && cur !== modal) {
        if (isScrollable(cur)) return;
        cur = cur.parentElement;
      }
      e.preventDefault();
    };
    let attached = false;
    const syncListener = () => {
      const hasModal = document.querySelector(MODAL_SELECTOR) !== null;
      if (hasModal && !attached) {
        document.addEventListener("touchmove", onTouchMove, { passive: false });
        attached = true;
      } else if (!hasModal && attached) {
        document.removeEventListener("touchmove", onTouchMove);
        attached = false;
      }
    };
    syncListener();
    const observer = new MutationObserver(syncListener);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      if (attached) document.removeEventListener("touchmove", onTouchMove);
    };
  }, []);
  // 一覧へ戻るたびに最新の状態を取り直す。
  // 並び替え・未読などの表示が、手動更新なしで常に最新になるようにする。
  const goHome = () => {
    queryClient.invalidateQueries({ queryKey: ["home"] });
    setView({ kind: "home", tab: homeTabForView(view) ?? lastHomeTabRef.current });
  };
  const onHomeTabChange = (tab: HomeTab) => {
    lastHomeTabRef.current = tab;
    setView({ kind: "home", tab });
  };
  return (
    <div
      data-theme-color={themeColor ?? cachedThemeColor ?? "default"}
      className="relative isolate min-h-dvh"
      style={{
        background: "var(--bg)",
        color: "var(--text)",
      }}
    >
      {/* セーフエリア・下部フッター余白・オーバースクロール領域まで含めて
          ビューポート全体を現在のテーマ背景色で覆う（本文やボタンより背面）。 */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 -z-10"
        style={{ background: "var(--bg)" }}
      />
      <SafeAreaTopScrim variant="solid" backgroundColor="var(--bg)" />
      <VoicePlayerProvider>
      <ViewErrorBoundary key={view.kind} back={goHome}>
      {view.kind === "home" && (
          <HomeView go={setView} initialTab={view.tab} onTabChange={onHomeTabChange} />
      )}
      {view.kind === "chat" && (
          <ChatView key={view.characterId} characterId={view.characterId} unreadFromSeq={view.unreadFromSeq} back={goHome} />
      )}
      {view.kind === "group" && (
          <GroupView key={view.groupId} groupId={view.groupId} unreadFromSeq={view.unreadFromSeq} back={goHome} />
      )}
      {view.kind === "character-add" && (
          <CharacterAddView back={goHome} initialMode={view.mode} />
      )}
      {view.kind === "group-create" && (
          <GroupCreateView back={goHome} go={setView} />
      )}
      {view.kind === "novel-create" && (
          <NovelCreateView go={setView} back={goHome} />
      )}
      {view.kind === "novel" && (
          <NovelView novelId={view.novelId} back={goHome} go={setView} />
      )}
      {view.kind === "novel-toc" && (
          <NovelTocView
            novelId={view.novelId}
            from={view.from}
            back={view.from === "list" ? goHome : () => setView({ kind: "novel", novelId: view.novelId })}
            backLabel={view.from === "list" ? T.novel.backToList : T.novel.readerBackToNovel}
            go={setView}
          />
      )}
      {view.kind === "novel-read" && (
          <NovelReaderView
            key={view.novelId}
            novelId={view.novelId}
            chapterNo={view.chapterNo}
            from={view.from}
            resume={view.resume}
            atLast={view.atLast}
            restoredOnLaunch={restoredOnLaunch}
            // 一覧下部の「最後に読んだ小説」から直接開いた本文は、戻る
            // ボタンで目次ではなく一覧ページまで戻す。
            back={
              view.from === "footer"
                ? goHome
                : () =>
                    setView({
                      kind: "novel-toc",
                      novelId: view.novelId,
                      from: view.from === "novel" ? "novel" : "list",
                    })
            }
            go={setView}
          />
      )}
      {view.kind === "prompts" && (
          <PromptsView back={goHome} />
      )}
      {view.kind === "logs" && (
          <LogsView back={goHome} openQueue={() => setView({ kind: "queue" })} />
      )}
      {view.kind === "queue" && (
          <QueueView back={() => setView({ kind: "logs" })} />
      )}
      </ViewErrorBoundary>
      {/* 再生中セル: 再生中はどの画面でも
          画面下に出し、一覧では小説フッターの上に重ねる。
          ボタン以外の部分を押すと対象のチャット／小説へ移動する
          （小説は再生中の章の本文。既にその画面なら何もしない）。 */}
      <NowPlayingBar
        homeVisible={view.kind === "home"}
        onOpenTarget={(target) => {
          if (target.kind === "chat") {
            if (view.kind === "chat" && view.characterId === target.characterId) return;
            setView({ kind: "chat", characterId: target.characterId, unreadFromSeq: null });
          } else if (target.kind === "group") {
            if (view.kind === "group" && view.groupId === target.groupId) return;
            setView({ kind: "group", groupId: target.groupId, unreadFromSeq: null });
          } else {
            if (
              view.kind === "novel-read" &&
              view.novelId === target.novelId &&
              view.chapterNo === target.chapterNo
            ) {
              return;
            }
            setView({
              kind: "novel-read",
              novelId: target.novelId,
              chapterNo: target.chapterNo,
              from: "novel",
            });
          }
        }}
      />
      </VoicePlayerProvider>
    </div>
  );
}
