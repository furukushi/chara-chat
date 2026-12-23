import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { formatDateTime } from "./review";
import { useScrollToTopOnMount } from "./shared";
import type { QueueItem } from "./shared";
import { SheetHeader } from "./sheets";


// ------------------------------------------------------------------ 生成待ちキュー

/** 生成待ちキューの画面。全体ログ画面のボタンから遷移する。
 * 返信生成・レビュー・再生成・議題作成・キャラ自動作成の待ちを1つの一覧で見せる（listQueue）。
 * 項目の detail の意味は種別ごとに異なる（サーバ側 listQueue の組み立て参照）:
 * reply / topic = スケジュール名（スケジュール由来の時だけ）、
 * review = 対象キャラ名（設定全体レビューの時は "settings" の印）、
 * regen = 候補の連番（文字列）。
 * 状態 auth_wait は「ログイン待ち」: 生成AI（Antigravity CLI / Claude /
 * Codex CLI / Gemini / GitHub Copilot）のログイン切れ・APIキー未設定や
 * 無効で失敗とせず保留しているもので、再ログイン・キー設定後に自動で
 * 再開する（Geminiは「APIキー認証待ち」と言い分ける）。通常の待機中・
 * 処理中とはバッジの色と言葉で区別する。
 * 状態 rate_wait は「制限待ち」: 生成AIの使用量上限で
 * 失敗とせず保留しているもので、再開予定時刻（resume_at）をあわせて
 * 示し、その時刻に自動で再開する。
 * キャンセル: 項目ごとのキャンセルボタンと、確認を挟む
 * 「全てキャンセル」ボタンを置く。サーバ側の扱いは cancelQueueItem /
 * cancelAllQueueItems（返信生成は「送信を取り消す」と同じ扱いで発言が
 * 下書きへ戻る。処理中のものを取りやめると生成結果は破棄される）。 */
export function QueueView({ back }: { back: () => void }) {
  // 全体ログから開く画面も、前のスクロール位置を引き継がず一番上から表示する。
  useScrollToTopOnMount();
  const queryClient = useQueryClient();
  const [confirmAll, setConfirmAll] = useState(false);
  const queue = useQuery({
    queryKey: ["queue"],
    queryFn: () => api.listQueue({}),
    refetchInterval: 10000,
  });
  const items: QueueItem[] = queue.data?.items ?? [];
  // 音声仕事は件数が多くなり得るため別セクションに折りたたむ（設計書 §6）。
  const voiceItems = items.filter((it) => it.kind === "voice");
  const mainItems = items.filter((it) => it.kind !== "voice");
  const [showVoice, setShowVoice] = useState(false);
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["queue"] });
    queryClient.invalidateQueries({ queryKey: ["home"] });
  };
  const cancelItem = useMutation({
    mutationFn: async (it: QueueItem) =>
      await api.cancelQueueItem({ kind: it.kind, id: it.id, target_kind: it.target_kind }),
    onSuccess: invalidate,
  });
  const cancelAll = useMutation({
    mutationFn: async () => await api.cancelAllQueueItems({}),
    onSuccess: () => {
      setConfirmAll(false);
      invalidate();
    },
  });
  const detailText = (it: QueueItem): string => {
    if (it.kind === "review") {
      // 設定全体レビューは対象表示名がキャラ名そのものなので、種別を補う。
      return it.detail === "tidy" ? T.queue.tidyReviewNote : it.detail === "settings" ? T.queue.settingsReviewNote : it.detail;
    }
    if (it.kind === "novel") {
      // 小説: detail は生成種別（構想生成・シーン生成など）がそのまま入る。
      return it.detail;
    }
    if (it.kind === "regen") {
      const seq = Number(it.detail);
      return Number.isFinite(seq) && seq > 0 ? T.queue.regenDetail(seq) : "";
    }
    if (it.kind === "character_create") {
      // キャラ自動作成: detail は再レビュー時だけ「再レビュー」。
      return it.detail;
    }
    if (it.kind === "voice") {
      // 音声: detail は話者名。
      return it.detail;
    }
    // reply / topic: スケジュール由来の時だけスケジュール名が入る。
    // reply の推敲中は detail が "polish:" で始まる（名前はその後）。
    if (it.detail.startsWith("polish:")) {
      const name = it.detail.slice("polish:".length);
      return name ? T.queue.polishScheduleDetail(name) : T.queue.polishDetail;
    }
    return it.detail ? T.queue.scheduleDetail(it.detail) : "";
  };
  const statusStyle = (status: QueueItem["status"]) =>
    status === "processing"
      ? { background: "var(--info-soft)", color: "var(--info)" }
      : status === "auth_wait"
        ? { background: "var(--accent-soft)", color: "var(--accent)" }
        : status === "rate_wait"
          ? { background: "color-mix(in srgb, var(--gold) 18%, var(--surface))", color: "var(--gold)" }
          : { background: "var(--surface)", color: "var(--dim)" };
  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-10">
      <div className="mt-4 flex items-center gap-3">
        <button type="button" onClick={back} aria-label={T.common.backToList} className="flex h-10 w-10 items-center justify-center rounded-full text-xl" style={{ background: "var(--surface)", color: "var(--text)" }}>
          ←
        </button>
        <h2 className="font-display text-lg font-black" style={{ color: "var(--text)" }}>{T.queue.title}</h2>
        {items.length > 0 && (
          <button
            type="button"
            onClick={() => setConfirmAll(true)}
            disabled={cancelAll.isPending}
            className="ml-auto shrink-0 rounded-full px-4 py-2 text-sm font-bold"
            style={{ background: "var(--surface)", color: "var(--danger)", border: "1px solid var(--danger)" }}
          >
            {T.queue.cancelAllButton}
          </button>
        )}
      </div>
      <p className="mt-2 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
        {T.queue.description}
      </p>
      {queue.isPending && <p className="mt-6 text-center text-sm" style={{ color: "var(--dim)" }}>{T.common.loading}</p>}
      {queue.error && (
        <div className="mt-6 text-center">
          <p className="text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>
          <button type="button" onClick={() => queue.refetch()} className="mt-3 rounded-full px-5 py-2 font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
            {T.common.reload}
          </button>
        </div>
      )}
      {queue.data && items.length === 0 && (
        <p className="mt-6 rounded-3xl p-5 text-sm" style={{ background: "var(--surface)", color: "var(--dim)" }}>
          {T.queue.empty}
        </p>
      )}
      <div className="mt-4 flex flex-col gap-2">
        {(showVoice ? items : mainItems).map((it) => {
          const detail = detailText(it);
          return (
            <div key={`${it.kind}-${it.id}-${it.target_kind}`} className="rounded-2xl px-3 py-2.5" style={{ background: "var(--surface-alt)" }}>
              <div className="flex items-center gap-2">
                <span className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface)", color: "var(--dim)" }}>
                  {T.queue.kindLabels[it.kind] ?? it.kind}
                </span>
                <span className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold" style={statusStyle(it.status)}>
                  {it.status === "auth_wait" && it.engine === "gemini"
                    ? T.queue.authWaitBadgeGemini
                    : (T.queue.statusLabels[it.status] ?? it.status)}
                </span>
                <span className="min-w-0 flex-1 truncate text-sm font-bold" style={{ color: "var(--text)" }}>{it.target_label}</span>
                <button
                  type="button"
                  onClick={() => cancelItem.mutate(it)}
                  disabled={cancelItem.isPending}
                  aria-label={`${it.target_label}の${T.queue.kindLabels[it.kind] ?? it.kind}をキャンセル`}
                  className="shrink-0 rounded-full px-3 py-1 text-xs font-bold"
                  style={{ background: "var(--surface)", color: "var(--danger)", border: "1px solid var(--danger)" }}
                >
                  {T.queue.cancelButton}
                </button>
              </div>
              <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
                {[
                  detail,
                  // ログイン待ち・制限待ちは理由（どのAIの認証／使用量
                  // 上限か）も添える。エンジンが分からない項目は出さない。
                  it.engine && it.status === "auth_wait"
                    ? T.queue.authWaitReason(T.enginePicker.engineNames[it.engine] ?? it.engine, it.engine === "gemini")
                    : it.engine && it.status === "rate_wait"
                      ? T.queue.rateWaitReason(T.enginePicker.engineNames[it.engine] ?? it.engine)
                      : "",
                  T.queue.originLabel(T.queue.originLabels[it.origin] ?? it.origin),
                  T.queue.queuedAtLabel(formatDateTime(it.created_at)),
                  it.status === "rate_wait" && it.resume_at ? T.queue.resumeAtLabel(formatDateTime(it.resume_at)) : "",
                ]
                  .filter(Boolean)
                  .join("　・　")}
              </p>
            </div>
          );
        })}
      </div>
      {voiceItems.length > 0 && (
        <button
          type="button"
          onClick={() => setShowVoice((v) => !v)}
          aria-expanded={showVoice}
          className="mt-3 rounded-full px-4 py-2 text-sm font-bold"
          style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
        >
          {T.voice.queueSection(voiceItems.length)} {showVoice ? "▲" : "▼"}
        </button>
      )}
      {confirmAll && (
        <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.queue.cancelConfirmTitle}>
          <div className="w-full max-w-lg rounded-3xl p-5" style={{ background: "var(--surface)" }}>
            <SheetHeader title={T.queue.cancelConfirmTitle} closeAria={T.common.close} onClose={() => setConfirmAll(false)} closeDisabled={cancelAll.isPending} />
            <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.queue.cancelConfirmBody(items.length)}
            </p>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => setConfirmAll(false)}
                disabled={cancelAll.isPending}
                className="flex-1 rounded-full px-4 py-2.5 font-bold"
                style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              >
                {T.queue.cancelConfirmBack}
              </button>
              <button
                type="button"
                onClick={() => cancelAll.mutate()}
                disabled={cancelAll.isPending}
                className="flex-1 rounded-full px-4 py-2.5 font-bold text-white"
                style={{ background: "var(--danger)" }}
              >
                {T.queue.cancelConfirmDo}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
