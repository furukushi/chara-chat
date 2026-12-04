import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, setFailureNoticeText } from "@hatch/space-sdk/client";
import { TEXTS as T } from "./display-texts";
import { ChatView } from "./chat";
import { GroupView } from "./group";
import { HomeView } from "./home";
import { LogsView } from "./logs";
import { QueueView } from "./queue";
import type { View } from "./shared";


setFailureNoticeText((error) => {
  const e = error as { issues?: unknown; message?: string } | null;
  if (e && Array.isArray(e.issues)) return T.notice.inputCheck;
  if (e?.message) return e.message;
  return T.notice.genericFailure;
});

// ------------------------------------------------------------------ app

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
          <SafeAreaTopScrim backgroundColor="var(--bg)" />
          <HomeView go={setView} />
        </>
      )}
      {view.kind === "chat" && <ChatView characterId={view.characterId} unreadFromSeq={view.unreadFromSeq} back={goHome} />}
      {view.kind === "group" && <GroupView groupId={view.groupId} unreadFromSeq={view.unreadFromSeq} back={goHome} />}
      {view.kind === "logs" && (
        <>
          <SafeAreaTopScrim backgroundColor="var(--bg)" />
          <LogsView back={goHome} openQueue={() => setView({ kind: "queue" })} />
        </>
      )}
      {view.kind === "queue" && (
        <>
          <SafeAreaTopScrim backgroundColor="var(--bg)" />
          <QueueView back={() => setView({ kind: "logs" })} />
        </>
      )}
    </div>
  );
}
