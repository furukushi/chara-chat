import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, setFailureNoticeText } from "@hatch/space-sdk/client";
import { TEXTS as T } from "./display-texts";
import { ChatView } from "./chat";
import { GroupView } from "./group";
import { HomeView } from "./home";
import { LogsView } from "./logs";
import { NovelCreateView, NovelReaderView, NovelTocView, NovelView } from "./novel";
import { QueueView } from "./queue";
import type { View } from "./shared";


setFailureNoticeText((error) => {
  const e = error as { issues?: unknown; message?: string } | null;
  if (e && Array.isArray(e.issues)) return T.notice.inputCheck;
  if (e?.message) return e.message;
  return T.notice.genericFailure;
});

// ------------------------------------------------------------------ app

// 上部スクリムは variant="solid"（マスク無しの不透明な帯）で使うこと。
// デフォルトの gradient は mask-image のフェード付きで、iOS WebKit では
// スクロール時にその帯の下を通過する要素（ホームのタブバー等）の再描画が
// 失敗し、直前の描画が二重に残る残像が出た（2026-12-06 利用者報告）。
// 不透明な帯は下の再描画を必要としないため、この発生条件が消える。
export function App() {
  const queryClient = useQueryClient();
  const [view, setView] = useState<View>({ kind: "home" });
  // 一覧へ戻るたびに最新の状態を取り直す（設計書 v1.8 / 4.8章）。
  // 並び替え・未読などの表示が、手動更新なしで常に最新になるようにする。
  const goHome = () => {
    queryClient.invalidateQueries({ queryKey: ["home"] });
    setView({ kind: "home" });
  };
  return (
    <div className="min-h-screen" style={{ background: "var(--bg)", color: "var(--text)" }}>
      {view.kind === "home" && (
        <>
          <SafeAreaTopScrim variant="solid" backgroundColor="var(--bg)" />
          <HomeView go={setView} />
        </>
      )}
      {view.kind === "chat" && (
        <>
          <SafeAreaTopScrim variant="solid" backgroundColor="var(--bg)" />
          <ChatView characterId={view.characterId} unreadFromSeq={view.unreadFromSeq} back={goHome} />
        </>
      )}
      {view.kind === "group" && (
        <>
          <SafeAreaTopScrim variant="solid" backgroundColor="var(--bg)" />
          <GroupView groupId={view.groupId} unreadFromSeq={view.unreadFromSeq} back={goHome} />
        </>
      )}
      {view.kind === "novel-create" && (
        <>
          <SafeAreaTopScrim variant="solid" backgroundColor="var(--bg)" />
          <NovelCreateView go={setView} back={goHome} />
        </>
      )}
      {view.kind === "novel" && (
        <>
          <SafeAreaTopScrim variant="solid" backgroundColor="var(--bg)" />
          <NovelView novelId={view.novelId} back={goHome} go={setView} />
        </>
      )}
      {view.kind === "novel-toc" && (
        <>
          <SafeAreaTopScrim variant="solid" backgroundColor="var(--bg)" />
          <NovelTocView
            novelId={view.novelId}
            from={view.from}
            back={view.from === "list" ? goHome : () => setView({ kind: "novel", novelId: view.novelId })}
            backLabel={view.from === "list" ? T.novel.backToList : T.novel.readerBackToNovel}
            go={setView}
          />
        </>
      )}
      {view.kind === "novel-read" && (
        <>
          <SafeAreaTopScrim variant="solid" backgroundColor="var(--bg)" />
          <NovelReaderView
            novelId={view.novelId}
            chapterNo={view.chapterNo}
            from={view.from}
            back={() => setView({ kind: "novel-toc", novelId: view.novelId, from: view.from })}
            go={setView}
          />
        </>
      )}
      {view.kind === "logs" && (
        <>
          <SafeAreaTopScrim variant="solid" backgroundColor="var(--bg)" />
          <LogsView back={goHome} openQueue={() => setView({ kind: "queue" })} />
        </>
      )}
      {view.kind === "queue" && (
        <>
          <SafeAreaTopScrim variant="solid" backgroundColor="var(--bg)" />
          <QueueView back={() => setView({ kind: "logs" })} />
        </>
      )}
    </div>
  );
}
