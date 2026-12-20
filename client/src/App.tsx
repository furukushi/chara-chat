import { Component, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, setFailureNoticeText } from "@hatch/space-sdk/client";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { ChatView } from "./chat";
import { GroupView } from "./group";
import { HomeView } from "./home";
import { LogsView } from "./logs";
import { NovelCreateView, NovelReaderView, NovelTocView, NovelView } from "./novel";
import { QueueView } from "./queue";
import { cacheThemeColor, cacheView, deviceKey, readCachedThemeColor, readCachedView, type View } from "./shared";
import { NowPlayingBar, VoicePlayerProvider } from "./voice";


setFailureNoticeText((error) => {
  const e = error as { issues?: unknown; message?: string } | null;
  if (e && Array.isArray(e.issues)) return T.notice.inputCheck;
  if (e?.message) return e.message;
  return T.notice.genericFailure;
});

// 描画中の例外で画面全体が真っ白になるのを防ぐ受け皿（2026-12-12）。
// 例外が出た画面はこの表示に置き換わり、一覧へ戻る／再読み込みで
// 復旧できる。受け皿の key は画面の種類（view.kind）だけにする。
// 以前は view 全体を key にしていたため、小説本文で章を移動する
// たびに本文画面が作り直され、「前の章の最後のページから開く」印や
// メニューの開閉などの状態が消えていた（2026-12-12 利用者報告:
// ページ端・スライドで前の章へ戻るとその章の最初に戻ってしまう）。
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
            style={{ background: "var(--accent)", color: "var(--on-accent)" }}
          >
            {T.common.reload}
          </button>
        </div>
      </div>
    );
  }
}

// ------------------------------------------------------------------ app

// 上部スクリムは variant="solid"（マスク無しの不透明な帯）で使うこと。
// デフォルトの gradient は mask-image のフェード付きで、iOS WebKit では
// スクロール時にその帯の下を通過する要素（ホームのタブバー等）の再描画が
// 失敗し、直前の描画が二重に残る残像が出た（2026-12-06 利用者報告）。
// 不透明な帯は下の再描画を必要としないため、この発生条件が消える。
export function App() {
  const queryClient = useQueryClient();
  // 再読み込み（再起動）直後だけ、控えてあった画面から開き直す
  // （2026-12-19 利用者報告。控えが古ければ一覧から）。
  const [view, setView] = useState<View>(readCachedView);
  useEffect(() => {
    cacheView(view);
    // 同じ画面に長く留まったまま生成が終わって再読み込みされても
    // 復元できるよう、表示中は控えの時刻を定期的に更新する。
    const timer = window.setInterval(() => cacheView(view), 60000);
    const onHide = () => cacheView(view);
    window.addEventListener("pagehide", onHide);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("pagehide", onHide);
    };
  }, [view]);
  // テーマカラー（個人タブ「その他」で選択、デバイスごとにサーバ保存）は
  // アプリ全体に効くため、ここで取得して外枠 div の data-theme-color へ
  // 反映する（theme.css の変数定義も外枠スコープ）。
  // 以前は <html> に属性を付けて描画後に切り替えており、ルートの
  // CSS変数と color-scheme が一斉に変わる経路になっていた。iOS の
  // 埋め込み表示で「チカついて何も表示されなくなる」報告（2026-12-12）
  // の主因として最も濃いため、ルートを触る経路（index.html の先行
  // スクリプト含む）と、テーマ確定まで本文を描画しないゲートを撤去
  // した。ゲートはちらつきこそ消したが、背景だけの面でルート切り替え
  // が起きてから本文を描く形になり、何も表示されなくなった。
  // 本文は常時描画し、取得前は localStorage の控え（無ければ
  // default）を初期値にする。控えが無い端末では初回だけ取得後に
  // 外枠の色が切り替わるが、表示が出ないより優先する。
  const globalSettings = useQuery({
    queryKey: ["global-settings"],
    queryFn: () => api.getGlobalSettings({ device_key: deviceKey() }),
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });
  const themeColor = globalSettings.data?.theme_color;
  const [cachedThemeColor] = useState(readCachedThemeColor);
  useEffect(() => {
    if (themeColor) cacheThemeColor(themeColor);
  }, [themeColor]);
  // 一覧へ戻るたびに最新の状態を取り直す（設計書 v1.8 / 4.8章）。
  // 並び替え・未読などの表示が、手動更新なしで常に最新になるようにする。
  const goHome = () => {
    queryClient.invalidateQueries({ queryKey: ["home"] });
    setView({ kind: "home" });
  };
  return (
    <div
      data-theme-color={themeColor ?? cachedThemeColor ?? "default"}
      className="min-h-screen"
      style={{
        background: "var(--bg)",
        color: "var(--text)",
      }}
    >
      <SafeAreaTopScrim variant="solid" backgroundColor="var(--bg)" />
      <VoicePlayerProvider>
      <ViewErrorBoundary key={view.kind} back={goHome}>
      {view.kind === "home" && (
          <HomeView go={setView} />
      )}
      {view.kind === "chat" && (
          <ChatView characterId={view.characterId} unreadFromSeq={view.unreadFromSeq} back={goHome} />
      )}
      {view.kind === "group" && (
          <GroupView groupId={view.groupId} unreadFromSeq={view.unreadFromSeq} back={goHome} />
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
            novelId={view.novelId}
            chapterNo={view.chapterNo}
            from={view.from}
            resume={view.resume}
            atLast={view.atLast}
            // 一覧下部の「最後に読んだ小説」から直接開いた本文は、戻る
            // ボタンで目次ではなく一覧ページまで戻す（2026-12-12 利用者要望）。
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
      {view.kind === "logs" && (
          <LogsView back={goHome} openQueue={() => setView({ kind: "queue" })} />
      )}
      {view.kind === "queue" && (
          <QueueView back={() => setView({ kind: "logs" })} />
      )}
      </ViewErrorBoundary>
      {/* 再生中セル（2026-12-19、利用者要望）: 再生中はどの画面でも
          画面下に出し、一覧では小説フッターの上に重ねる。 */}
      <NowPlayingBar homeVisible={view.kind === "home"} />
      </VoicePlayerProvider>
    </div>
  );
}
