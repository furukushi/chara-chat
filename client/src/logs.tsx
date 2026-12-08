import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { ReviewPromptResponse, DiffList, RevisionJsonDetails, formatDateTime, RereviewPanel } from "./review";
import { saveFile, errMsg, useScrollToTopOnMount } from "./shared";
import type { AppLogItem } from "./shared";


// ------------------------------------------------------------------ app logs (v2.0 / D)

// 種別ラベルは display-texts.ts に集約（設計書 v3.3）。

/** 生成ログの本文を「リクエスト（プロンプト）」と「レスポンス（生の返信文）」へ
 * 分ける。生成ログの本文は `--- 見出し ---` 区切りの節の並びで、システム
 * プロンプト／ユーザープロンプトがリクエスト、「生レスポンス」節が
 * レスポンス、「失敗」節は失敗時の記録。分けられない形（節が無い等）は
 * null を返し、呼び出し側は従来通り本文をそのまま表示する。 */
function splitGenerationLogBody(body: string): { request: string; response: string } | null {
  const rebuilt: { title: string; text: string }[] = [];
  let cur: { title: string; lines: string[] } | null = null;
  for (const line of body.split("\n")) {
    const m = /^--- (.+) ---$/.exec(line);
    if (m) {
      if (cur) rebuilt.push({ title: cur.title, text: cur.lines.join("\n").trim() });
      cur = { title: m[1]!, lines: [] };
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  if (cur) rebuilt.push({ title: cur.title, text: cur.lines.join("\n").trim() });
  if (!rebuilt.length) return null;
  const requestParts = rebuilt.filter((s) => s.title === "システムプロンプト" || s.title === "ユーザープロンプト");
  const responseParts = rebuilt.filter((s) => s.title === "生レスポンス" || s.title === "失敗");
  if (!requestParts.length && !responseParts.length) return null;
  const others = rebuilt.filter((s) => !requestParts.includes(s) && !responseParts.includes(s));
  const request = [...requestParts, ...others].map((s) => `--- ${s.title} ---\n${s.text}`).join("\n\n");
  const response = responseParts.map((s) => (s.title === "失敗" ? `--- ${s.title} ---\n${s.text}` : s.text)).join("\n\n");
  return { request, response };
}

function LogBody({ id }: { id: number }) {
  const q = useQuery({ queryKey: ["app-log", id], queryFn: () => api.getAppLogBody({ id }) });
  if (q.isPending) return <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.common.loading}</p>;
  if (q.error) {
    return (
      <div className="mt-2">
        <p className="text-sm" style={{ color: "var(--danger)" }}>{T.logs.bodyLoadFailed}</p>
        <button type="button" onClick={() => q.refetch()} className="mt-1 rounded-full px-3 py-1.5 text-xs font-bold" style={{ background: "var(--surface)", color: "var(--text)" }}>
          {T.common.reload}
        </button>
      </div>
    );
  }
  const body = q.data?.body ?? "";
  // 生成ログは、AIへ送ったリクエストとAIから貰ったレスポンスを別々に表示する。
  const split = (q.data?.kind === "generation" || q.data?.kind === "regeneration") && body ? splitGenerationLogBody(body) : null;
  if (split) {
    return <ReviewPromptResponse prompt={split.request} response={split.response} wrapperClassName="mt-2" />;
  }
  const revision = q.data?.review_revision ?? null;
  // レビュー結果のログで生記録（自動レビュー分）が残っている場合は、
  // レビュー履歴と同じ形式でリクエスト／レスポンスも表示する。
  const record = q.data?.review_record ?? null;
  // レビューへ紐付くログでは、対象レビューが終了していればレビュー履歴と
  // 同じ再レビュー欄（変更前に戻す含む）も出す。
  const target = q.data?.review_target ?? null;
  const targetFinished = !!target && (target.status === "done" || target.status === "no_change");
  return (
    <>
      <pre className="mt-2 max-h-80 overflow-auto rounded-xl p-3 text-xs leading-relaxed whitespace-pre-wrap break-words" style={{ background: "var(--surface)", color: "var(--text)" }}>
        {body || T.logs.bodyEmpty}
      </pre>
      {record && <ReviewPromptResponse prompt={record.prompt_text} response={record.response_text} />}
      {revision && (
        <>
          <DiffList diff={revision.diff} />
          <RevisionJsonDetails beforeJson={revision.before_json} afterJson={revision.after_json} />
          {revision.reverted_at && (
            <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>{T.reviewHistory.revertedNote(formatDateTime(revision.reverted_at))}</p>
          )}
        </>
      )}
      {targetFinished && (
        <RereviewPanel
          reviewId={target.review_id}
          revision={revision ? { id: revision.id, reverted_at: revision.reverted_at } : null}
        />
      )}
    </>
  );
}

/** 全体ログ（履歴ページ）。見出しのみの一覧で、タップした行だけ本文を個別に読み込んで開閉表示する。
 *  上部のチップで種別（タグ）ごとに絞り込める。絞り込みはサーバ側（listAppLogs の kind）で行う。 */
export function LogsView({ back, openQueue }: { back: () => void; openQueue: () => void }) {
  // 履歴ページは前の画面のスクロール位置を引き継がず、一番上から表示する。
  useScrollToTopOnMount();
  const LOG_KINDS = ["user_send", "generation", "regeneration", "review", "settings", "auto", "import", "novel"] as const;
  type LogKind = (typeof LOG_KINDS)[number];
  const [kindFilter, setKindFilter] = useState<LogKind | "all">("all");
  const logs = useQuery({
    queryKey: ["app-logs", kindFilter],
    queryFn: () => api.listAppLogs(kindFilter === "all" ? {} : { kind: kindFilter }),
    refetchInterval: 20000,
  });
  const [openId, setOpenId] = useState<number | null>(null);
  const [exportError, setExportError] = useState("");
  // ファイル保存も共有も使えない端末向けのフォールバック: ログ本文を
  // そのまま表示し、コピーして保存できるようにする。
  const [fallbackText, setFallbackText] = useState<string | null>(null);
  const [copyMsg, setCopyMsg] = useState("");
  const items: AppLogItem[] = logs.data?.logs ?? [];
  const selectKind = (k: LogKind | "all") => {
    setKindFilter(k);
    setOpenId(null);
  };
  // 保持している全てのログ（種別の絞り込みに関係なく最新500件）を見出しと
  // 本文つきで1つのテキストファイルにして保存する。iOS では通常の
  // ダウンロードが効かないため、共有対応端末では共有シート経由で保存し、
  // どちらも使えない場合は本文を表示してコピーできる形にフォールバックする。
  const exportLogs = useMutation({
    mutationFn: async () => await api.exportAppLogs({}),
    onSuccess: async (res) => {
      setExportError("");
      setFallbackText(null);
      setCopyMsg("");
      const now = new Date();
      const entries = res.logs.map((l) => {
        const head = `【${formatDateTime(l.created_at)}】${T.logs.kindLabels[l.kind] ?? l.kind}: ${l.title}`;
        return l.body ? `${head}\n${l.body}` : head;
      });
      const text = `${T.logs.exportHeading(res.logs.length, formatDateTime(now.toISOString()))}\n\n${entries.join("\n\n")}`;
      const pad = (n: number) => String(n).padStart(2, "0");
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
      const result = await saveFile(
        new Blob([text], { type: "text/plain;charset=utf-8" }),
        `chara-chat-logs-${stamp}.txt`,
      );
      if (result === "failed") setFallbackText(text);
    },
    onError: (e) => setExportError(errMsg(e, T.logs.exportFailed)),
  });
  const copyFallback = async () => {
    if (fallbackText === null) return;
    try {
      await navigator.clipboard.writeText(fallbackText);
      setCopyMsg(T.logs.exportCopied);
    } catch {
      setCopyMsg(T.logs.exportCopyFailed);
    }
  };
  const chipStyle = (active: boolean) =>
    active
      ? { background: "var(--accent)", color: "#fff" }
      : { background: "var(--surface)", color: "var(--dim)" };
  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-10">
      <div className="mt-4 flex items-center gap-3">
        <button type="button" onClick={back} aria-label={T.common.backToList} className="flex h-10 w-10 items-center justify-center rounded-full text-xl" style={{ background: "var(--surface)", color: "var(--text)" }}>
          ←
        </button>
        <h2 className="font-display text-lg font-black" style={{ color: "var(--text)" }}>{T.logs.title}</h2>
      </div>
      <p className="mt-2 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
        {T.logs.description}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={openQueue}
          className="rounded-full px-4 py-2 text-sm font-bold"
          style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
        >
          {T.logs.queueButton}
        </button>
        <button
          type="button"
          onClick={() => exportLogs.mutate()}
          disabled={exportLogs.isPending}
          className="rounded-full px-4 py-2 text-sm font-bold disabled:opacity-50"
          style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
        >
          {T.logs.exportButton}
        </button>
        {exportError && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{exportError}</p>}
        {fallbackText !== null && (
          <div className="mt-3 rounded-3xl p-4" style={{ background: "var(--surface)", border: "1px solid var(--border)" }}>
            <p className="text-sm leading-relaxed" style={{ color: "var(--text)" }}>{T.logs.exportFallbackNote}</p>
            <textarea
              readOnly
              value={fallbackText}
              aria-label={T.logs.exportTextAria}
              rows={10}
              className="mt-2 w-full rounded-xl p-2 text-xs leading-relaxed"
              style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
              onFocus={(e) => e.target.select()}
            />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void copyFallback()}
                className="rounded-full px-4 py-2 text-sm font-bold"
                style={{ background: "var(--accent)", color: "#fff" }}
              >
                {T.logs.exportCopyButton}
              </button>
              <button
                type="button"
                onClick={() => { setFallbackText(null); setCopyMsg(""); }}
                className="rounded-full px-4 py-2 text-sm font-bold"
                style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              >
                {T.logs.exportClose}
              </button>
            </div>
            {copyMsg && <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{copyMsg}</p>}
          </div>
        )}
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label={T.logs.filterGroupAria}>
        <button
          type="button"
          onClick={() => selectKind("all")}
          aria-pressed={kindFilter === "all"}
          aria-label={T.logs.filterAria(T.logs.filterAll)}
          className="rounded-full px-3 py-1.5 text-xs font-bold"
          style={chipStyle(kindFilter === "all")}
        >
          {T.logs.filterAll}
        </button>
        {LOG_KINDS.map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => selectKind(k)}
            aria-pressed={kindFilter === k}
            aria-label={T.logs.filterAria(T.logs.kindLabels[k] ?? k)}
            className="rounded-full px-3 py-1.5 text-xs font-bold"
            style={chipStyle(kindFilter === k)}
          >
            {T.logs.kindLabels[k] ?? k}
          </button>
        ))}
      </div>
      {logs.isPending && <p className="mt-6 text-center text-sm" style={{ color: "var(--dim)" }}>{T.common.loading}</p>}
      {logs.error && (
        <div className="mt-6 text-center">
          <p className="text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>
          <button type="button" onClick={() => logs.refetch()} className="mt-3 rounded-full px-5 py-2 font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
            {T.common.reload}
          </button>
        </div>
      )}
      {logs.data && items.length === 0 && (
        <p className="mt-6 rounded-3xl p-5 text-sm" style={{ background: "var(--surface)", color: "var(--dim)" }}>
          {kindFilter === "all" ? T.logs.empty : T.logs.emptyForKind(T.logs.kindLabels[kindFilter] ?? kindFilter)}
        </p>
      )}
      <div className="mt-4 flex flex-col gap-2">
        {items.map((l) => {
          const open = openId === l.id;
          return (
            <div key={l.id} className="rounded-2xl px-3 py-2.5" style={{ background: "var(--surface-alt)" }}>
              <button
                type="button"
                onClick={() => setOpenId(open ? null : l.id)}
                aria-expanded={open}
                aria-label={T.logs.toggleAria(l.title, open)}
                className="flex w-full items-center gap-2 text-left"
              >
                <span className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface)", color: "var(--dim)" }}>
                  {T.logs.kindLabels[l.kind] ?? l.kind}
                </span>
                <span className="min-w-0 flex-1 truncate text-sm font-bold" style={{ color: "var(--text)" }}>{l.title}</span>
                <span className="shrink-0 text-xs" style={{ color: "var(--dim)" }}>{formatDateTime(l.created_at)}</span>
                <span aria-hidden="true" className="shrink-0 text-xs" style={{ color: "var(--dim)" }}>{open ? "▲" : "▼"}</span>
              </button>
              {open && <LogBody id={l.id} />}
            </div>
          );
        })}
      </div>
    </main>
  );
}
