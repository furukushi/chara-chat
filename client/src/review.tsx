import { useState } from "react";
import type { ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import type { ApiResponse } from "./api";
import { TEXTS as T } from "./display-texts";
import { labelFrom, FIELDS, errMsg, useTopScrollRef } from "./shared";
import { SendingOverlay, SheetHeader } from "./sheets";
import { CollapsibleFrame } from "./widgets";
import { splitPromptResponseLog } from "./log-split";
import type { SplitLogBody } from "./log-split";
import { dedupeProcessingReviews, processingReviewCategory } from "./review-processing";
import { listSnapshotInitialData, usePersistListSnapshot } from "./list-snapshot";
import type { ProcessingReview } from "./review-processing";


// ------------------------------------------------------------------ review

type ReviewHistoryData = ApiResponse<typeof api, "getReviewHistory">;
type PendingReviewApprovals = ApiResponse<typeof api, "listPendingReviewApprovals">;

// 表示文は display-texts.ts に集約。失敗理由の解決は
// 返信側の failReasonLabel と共通の labelFrom を使う。
function reviewFailLabel(reason: string): string {
  return labelFrom(T.review.failReasons, reason, T.review.failWithDetail, T.review.failFallback);
}

export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** 選択した発言へのレビューパネル。
 * まずグッド／バッドの二択を選ばせる。バッドは従来通り
 * 改善点の指摘（必須）を書いて送り、設定の見直しが行われる。グッドは
 * 良かった理由を選ぶプルダウンを出し、理由を選ぶまで送信できない。
 * 「自分で入力」を選んだ時だけ自由記入欄（入力必須）を出す。送信しても
 * 設定の見直しは行わず、選んだ理由がグッドとして記録だけ残る。 */
export function ReviewPanel({
  speakerName,
  messageBody,
  busy,
  error,
  onSubmit,
  onCancel,
  onOpenHistory,
}: {
  speakerName: string;
  messageBody: string;
  busy: boolean;
  error: string;
  onSubmit: (feedback: string, verdict: "good" | "bad") => void;
  onCancel: () => void;
  onOpenHistory: () => void;
}) {
  const [verdict, setVerdict] = useState<"good" | "bad" | null>(null);
  const [feedback, setFeedback] = useState("");
  // グッドの理由: プルダウンの選択値（"" は未選択）。「自分で入力」の時は
  // goodCustom の自由記入が理由になる。
  const [goodReason, setGoodReason] = useState("");
  const [goodCustom, setGoodCustom] = useState("");
  const [localError, setLocalError] = useState("");
  const goodReasonIsCustom = goodReason === T.review.goodReasonCustomOption;
  // 送信できる状態か: グッドは理由を選ぶまで（自由記入は入力するまで）押せない。
  const goodReady = goodReason !== "" && (!goodReasonIsCustom || goodCustom.trim() !== "");
  // グッドは緑、バッドは赤。未選択でも色で区別でき、選択時は濃くする。
  const verdictButtonStyle = (kind: "good" | "bad", selected: boolean) =>
    kind === "good"
      ? {
          background: selected ? "var(--good)" : "var(--good-soft)",
          color: selected ? "#fff" : "var(--good)",
          border: `1px solid ${selected ? "var(--good)" : "var(--border)"}`,
        }
      : {
          background: selected ? "var(--danger)" : "var(--danger-soft)",
          color: selected ? "#fff" : "var(--danger)",
          border: `1px solid ${selected ? "var(--danger)" : "var(--border)"}`,
        };
  return (
    <div className="mb-2 rounded-2xl p-3" style={{ background: "var(--surface)", border: "1.5px solid var(--accent)" }} role="form" aria-label={T.review.panelAria}>
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.review.targetLabel(speakerName)}</p>
        <button type="button" onClick={onCancel} aria-label={T.review.cancelSelectionAria} className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm" style={{ background: "var(--surface-alt)", color: "var(--dim)" }}>
          ×
        </button>
      </div>
      <p className="mt-1 line-clamp-3 text-sm whitespace-pre-wrap" style={{ color: "var(--text)" }}>{messageBody}</p>
      <p className="mt-3 text-sm font-bold" style={{ color: "var(--text)" }}>{T.review.verdictPrompt}</p>
      <div className="mt-2 flex gap-2" role="group" aria-label={T.review.verdictPrompt}>
        <button
          type="button"
          aria-pressed={verdict === "good"}
          aria-label={T.review.goodButtonAria}
          onClick={() => { setVerdict("good"); setLocalError(""); }}
          className="flex-1 rounded-full px-4 py-2.5 text-sm font-bold"
          style={verdictButtonStyle("good", verdict === "good")}
        >
          {T.review.goodButton}
        </button>
        <button
          type="button"
          aria-pressed={verdict === "bad"}
          aria-label={T.review.badButtonAria}
          onClick={() => { setVerdict("bad"); setLocalError(""); }}
          className="flex-1 rounded-full px-4 py-2.5 text-sm font-bold"
          style={verdictButtonStyle("bad", verdict === "bad")}
        >
          {T.review.badButton}
        </button>
      </div>
      {verdict === "bad" && (
        <>
          <label className="mt-3 block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="review-feedback">
            {T.review.feedbackLabel}
          </label>
          <textarea
            id="review-feedback"
            {...FIELDS.submitReview.feedback}
            value={feedback}
            onChange={(e) => { setFeedback(e.target.value); setLocalError(""); }}
            rows={3}
            placeholder={T.review.feedbackPlaceholder}
            className="mt-1 w-full rounded-2xl p-3 text-sm"
            style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
          />
        </>
      )}
      {verdict === "good" && (
        <div className="mt-3">
          <label className="block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="review-good-reason">
            {T.review.goodReasonLabel}
          </label>
          <select
            id="review-good-reason"
            value={goodReason}
            onChange={(e) => { setGoodReason(e.target.value); setLocalError(""); }}
            className="mt-1 w-full rounded-2xl p-3 text-sm"
            style={{ background: "var(--surface-alt)", color: goodReason ? "var(--text)" : "var(--dim)", border: "1px solid var(--border)" }}
          >
            <option value="">{T.review.goodReasonUnselected}</option>
            {T.review.goodReasonOptions.map((opt) => (
              <option key={opt} value={opt}>{opt}</option>
            ))}
          </select>
          {goodReasonIsCustom && (
            <>
              <label className="mt-2 block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="review-good-feedback">
                {T.review.goodReasonCustomLabel}
              </label>
              <textarea
                id="review-good-feedback"
                {...FIELDS.submitReview.feedback}
                value={goodCustom}
                onChange={(e) => { setGoodCustom(e.target.value); setLocalError(""); }}
                rows={3}
                placeholder={T.review.goodReasonPlaceholder}
                className="mt-1 w-full rounded-2xl p-3 text-sm"
                style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
              />
            </>
          )}
        </div>
      )}
      {(localError || error) && <p className="mt-1 text-sm" style={{ color: "var(--danger)" }}>{localError || error}</p>}
      <div className="mt-3 flex items-center gap-2">
        {verdict !== null && (
          <button
            type="button"
            disabled={busy || (verdict === "good" && !goodReady)}
            onClick={() => {
              if (verdict === "bad" && !feedback.trim()) { setLocalError(T.review.feedbackRequired); return; }
              if (verdict === "good") {
                if (!goodReady) { setLocalError(T.review.goodReasonRequired); return; }
                // プリセットはその文言、「自分で入力」は入力した文を理由として送る。
                onSubmit(goodReasonIsCustom ? goodCustom.trim() : goodReason, "good");
                return;
              }
              onSubmit(feedback.trim(), verdict);
            }}
            className="rounded-full px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
            style={{ background: "var(--accent-bg)" }}
          >
            {busy ? T.review.sending : verdict === "bad" ? T.review.badSubmit : T.review.submit}
          </button>
        )}
        <button type="button" onClick={onOpenHistory} className="rounded-full px-3 py-2 text-xs font-bold" style={{ background: "var(--surface-alt)", color: "var(--dim)" }}>
          {T.review.openHistoryForChar}
        </button>
      </div>
      {verdict === "bad" && (
        <p className="mt-2 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.review.panelNote}
        </p>
      )}
      {verdict === "good" && (
        <p className="mt-2 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.review.goodNote}
        </p>
      )}
      {busy && <SendingOverlay label={T.review.sending} />}
    </div>
  );
}

/** 差分の変更前・変更後から、共通の前後を取り除いた「変わった部分」を抜き出す。
 *  背景本文のような長い値でも、実際に変わった箇所だけを前後の文脈つきで
 *  見せるためのもの（共通部分は先頭・末尾から最大50字だけ残す）。 */
function diffChangedSpans(before: string, after: string) {
  let p = 0;
  const maxP = Math.min(before.length, after.length);
  while (p < maxP && before[p] === after[p]) p++;
  let s = 0;
  const maxS = Math.min(before.length - p, after.length - p);
  while (s < maxS && before[before.length - 1 - s] === after[after.length - 1 - s]) s++;
  const CTX = 50;
  const span = (text: string, start: number, end: number) => {
    const preFrom = Math.max(0, start - CTX);
    const postTo = Math.min(text.length, end + CTX);
    return {
      pre: text.slice(preFrom, start),
      mid: text.slice(start, end),
      post: text.slice(end, postTo),
      preCut: preFrom > 0,
      postCut: postTo < text.length,
    };
  };
  return { before: span(before, p, before.length - s), after: span(after, p, after.length - s) };
}

/** 差分1件の変更前・変更後表示。短い値は全文、長い値は「変わった部分」の
 *  抜粋（変更箇所をハイライト）を主表示にし、全文は開閉式で残す。 */
function DiffValuePair({ before, after }: { before: string; after: string }) {
  const long = before.length > 200 || after.length > 200;
  if (!long) {
    return (
      <>
        <p className="mt-1 max-h-40 overflow-y-auto text-xs whitespace-pre-wrap break-words" style={{ color: "var(--dim)" }}>
          <span className="font-bold">{T.reviewHistory.diffBefore}</span>{before}
        </p>
        <p className="mt-1 max-h-40 overflow-y-auto text-xs whitespace-pre-wrap break-words" style={{ color: "var(--text)" }}>
          <span className="font-bold">{T.reviewHistory.diffAfter}</span>{after}
        </p>
      </>
    );
  }
  const spans = diffChangedSpans(before, after);
  const renderSpan = (sp: { pre: string; mid: string; post: string; preCut: boolean; postCut: boolean }, markBg: string, emptyLabel: string) => (
    <>
      {sp.preCut ? "…" : ""}{sp.pre}
      <span style={{ background: markBg, borderRadius: 4, padding: "0 2px" }}>{sp.mid || emptyLabel}</span>
      {sp.post}{sp.postCut ? "…" : ""}
    </>
  );
  return (
    <>
      <p className="mt-1 text-xs font-bold" style={{ color: "var(--dim)" }}>{T.reviewHistory.diffChangedPart}</p>
      <p className="mt-0.5 text-xs whitespace-pre-wrap break-words" style={{ color: "var(--dim)" }}>
        <span className="font-bold">{T.reviewHistory.diffBefore}</span>
        {renderSpan(spans.before, "color-mix(in srgb, var(--danger) 22%, transparent)", T.reviewHistory.diffEmpty)}
      </p>
      <p className="mt-0.5 text-xs whitespace-pre-wrap break-words" style={{ color: "var(--text)" }}>
        <span className="font-bold">{T.reviewHistory.diffAfter}</span>
        {renderSpan(spans.after, "var(--accent-soft)", T.reviewHistory.diffDeleted)}
      </p>
      <details className="mt-1.5">
        <summary className="collapsible-header cursor-pointer text-xs font-bold" style={{ color: "var(--dim)" }}>{T.reviewHistory.diffFullSummary}</summary>
        <p className="mt-1 max-h-40 overflow-y-auto text-xs whitespace-pre-wrap break-words" style={{ color: "var(--dim)" }}>
          <span className="font-bold">{T.reviewHistory.diffBefore}</span>{before}
        </p>
        <p className="mt-1 max-h-40 overflow-y-auto text-xs whitespace-pre-wrap break-words" style={{ color: "var(--text)" }}>
          <span className="font-bold">{T.reviewHistory.diffAfter}</span>{after}
        </p>
      </details>
    </>
  );
}

/** 差分1件の変更前・変更後の型（レビュー結果の各表示で共用）。 */
type ReviewDiffEntry = { path: string; before: string; after: string };

/** レビューの状態バッジ（結果シート・レビュー履歴で共通の色付け:
 * 失敗は赤、完了（変更あり）は金、それ以外は淡色）。 */
export function ReviewStatusBadge({ status, labels }: { status: string; labels: Record<string, string> }) {
  return (
    <span
      className="rounded-full px-2 py-0.5 text-xs font-bold"
      style={{
        background: "var(--surface)",
        color: status === "failed" ? "var(--danger)" : status === "done" || status === "good" ? "var(--gold)" : "var(--dim)",
      }}
    >
      {labels[status] ?? status}
    </span>
  );
}

/** レビューの結果ブロック（失敗の理由・変更なしの注記・改訂の意図）。
 * 自動レビューの結果シートとレビュー履歴で同じ文言・見た目を使う。 */
export function ReviewOutcome({
  status,
  failReason,
  failDetail,
  intent,
}: {
  status: string;
  failReason: string;
  failDetail: string;
  intent: string;
}) {
  return (
    <>
      {status === "failed" && (
        <>
          <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{reviewFailLabel(failReason)}{T.reviewHistory.failedNoteSuffix}</p>
          {failDetail ? (
            <p className="mt-1 text-xs whitespace-pre-wrap break-words" style={{ color: "var(--dim)" }}>{T.reviewHistory.failDetailLabel(failDetail)}</p>
          ) : null}
        </>
      )}
      {status === "no_change" && (
        <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.reviewHistory.noChangeNote}</p>
      )}
      {status === "good" && (
        <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.reviewHistory.goodNote}</p>
      )}
      {intent.trim() && (
        <>
          <p className="mt-3 text-xs font-bold" style={{ color: "var(--dim)" }}>{T.reviewHistory.intentHeading}</p>
          <p className="mt-0.5 text-sm whitespace-pre-wrap" style={{ color: "var(--text)" }}>{intent}</p>
        </>
      )}
    </>
  );
}

/** 差分のJSONパス（character_relations[0].attitude 等）を、設定フォームの
 * 項目名で読める表記にする。生成プロンプトに入る項目の変更が、承認画面で
 * どの欄の変更か分かるようにするため（他キャラとの関係・特徴の出やすさ等）。
 * 未知のパスは null（生パスだけを出す）。 */
function diffPathLabel(path: string): string | null {
  const E = T.settingsEdit;
  const exact: Record<string, string> = {
    name: E.labelName,
    summary: E.labelSummary,
    greeting: E.labelGreeting,
    avatar_memory: E.labelAvatarMemory,
    theme_color: E.labelThemeColor,
    "background.text": E.labelBackgroundText,
    "background.portrayal_focus": E.labelPortrayalFocus,
    "background.links": E.labelLinks,
    "background.link_summary": E.labelLinkSummary,
    "background.video_urls": E.labelVideoUrls,
    "background.video_notes": E.labelVideoNotes,
    "speech.style": E.labelSpeechStyle,
    "speech.structured.first_person": E.labelFirstPerson,
    "speech.structured.second_person": E.labelSecondPerson,
    "speech.structured.memo": E.labelSpeechMemo,
    "flavor.level": E.labelFlavorLevel,
    image: "画像",
    categories: "カテゴリ",
    voice_profile: "音声設定",
    settings_text: "設定本文",
  };
  if (exact[path]) return exact[path];
  const relation = path.match(/^character_relations\[(\d+)\](?:\.(.+))?$/);
  if (relation) {
    const head = `${E.sectionRelations}${Number(relation[1]) + 1}`;
    const sub: Record<string, string> = {
      target_name: E.relationsTargetLabel,
      attitude: E.relationsAttitudeLabel,
      always_include: E.relationsAlwaysIncludeShort,
    };
    return relation[2] && sub[relation[2]] ? `${head}・${sub[relation[2]]}` : head;
  }
  const trait = path.match(/^flavor\.traits\[(\d+)\](?:\.(.+))?$/);
  if (trait) {
    const head = `${E.sectionFlavor}${Number(trait[1]) + 1}`;
    const sub: Record<string, string> = {
      label: "特徴名",
      examples: "発話例",
      scenes: E.traitScenesLabel,
      frequency: E.traitFrequencyLabel,
      enabled: E.traitEnabled,
    };
    return trait[2] && sub[trait[2]] ? `${head}・${sub[trait[2]]}` : head;
  }
  const element = path.match(/^image_base\.elements\.(.+)$/);
  if (element) return `${E.sectionAppearance}「${element[1]}」`;
  if (path === "image_base.elements") return E.sectionAppearance;
  if (path === "character_relations") return E.sectionRelations;
  if (path === "flavor.traits") return E.sectionFlavor;
  return null;
}

/** 真偽値の差分は項目に合わせて読める表記にする（それ以外はそのまま）。 */
function diffDisplayText(path: string, value: string): string {
  if (path.endsWith(".always_include")) {
    if (value === "true") return T.settingsEdit.relationsAlwaysIncludeShort;
    if (value === "false") return T.settingsEdit.relationsSameSeatOnly;
  }
  if (path.endsWith(".enabled")) {
    if (value === "true") return "有効";
    if (value === "false") return T.settingsEdit.traitDisabled;
  }
  return value;
}

/** 設定の差分一覧（見出し＋各差分の項目名と変更前後）。差分が無ければ何も出さない。
 * レビュー・再レビュー・指示書に沿って整理の承認画面と履歴で共用し、
 * 生成対象項目（他キャラとの関係を含む）の変更は項目名で表示する。 */
export function DiffList({ diff }: { diff: ReviewDiffEntry[] }) {
  if (diff.length === 0) return null;
  return (
    <>
      <p className="mt-3 text-xs font-bold" style={{ color: "var(--dim)" }}>{T.reviewHistory.diffHeading(diff.length)}</p>
      <div className="mt-1 flex flex-col gap-2">
        {diff.map((d, i) => {
          const label = diffPathLabel(d.path);
          return (
            <div key={i} className="rounded-xl p-2.5" style={{ background: "var(--surface)" }}>
              <p className="text-xs font-bold break-all" style={{ color: "var(--gold)" }}>
                {label ?? d.path}
                {label && (
                  <span className="ml-1.5 font-normal" style={{ color: "var(--dim)" }}>{d.path}</span>
                )}
              </p>
              <DiffValuePair
                before={diffDisplayText(d.path, d.before)}
                after={diffDisplayText(d.path, d.after)}
              />
            </div>
          );
        })}
      </div>
    </>
  );
}

/** 改訂前・改訂後の設定JSON全文の開閉表示。変更後の details の末尾には
 * children（JSONコピーボタンなど）を差し込める。 */
export function RevisionJsonDetails({
  beforeJson,
  afterJson,
  children,
}: {
  beforeJson: string;
  afterJson: string;
  children?: ReactNode;
}) {
  return (
    <>
      <details className="mt-3">
        <summary className="collapsible-header cursor-pointer text-xs font-bold" style={{ color: "var(--dim)" }}>{T.reviewHistory.beforeJsonSummary}</summary>
        <pre className="mt-2 max-h-64 overflow-auto rounded-xl p-3 text-xs whitespace-pre-wrap break-all" style={{ background: "var(--surface)", color: "var(--text)" }}>{beforeJson}</pre>
      </details>
      <details className="mt-3">
        <summary className="collapsible-header cursor-pointer text-xs font-bold" style={{ color: "var(--dim)" }}>{T.reviewHistory.fullJsonSummary}</summary>
        <pre className="mt-2 max-h-64 overflow-auto rounded-xl p-3 text-xs whitespace-pre-wrap break-all" style={{ background: "var(--surface)", color: "var(--text)" }}>{afterJson}</pre>
        {children}
      </details>
    </>
  );
}

/** 承認待ちの「詳細」節。キャラ自動作成の確認画面と同じ並びで、
 * 完了後の設定（差分）を一番上に出し、対象の発言・指摘・改訂の意図
 * などはこの見出しの下に折りたたみ（初期状態は閉）で置く。
 * レビュー履歴の承認待ちエントリと、確認待ちセルの差分ウィンドウで共用。 */
function ApprovalDetailSection({ children }: { children: ReactNode }) {
  return (
    <>
      <h3 className="mt-5 text-sm font-bold" style={{ color: "var(--text)" }}>
        {T.reviewHistory.detailSectionHeading}
      </h3>
      <div className="mt-2 flex flex-col gap-2">{children}</div>
    </>
  );
}

/** 「詳細」節の折りたたみ1件（見出し＋本文全文）。 */
function ApprovalDetailItem({ title, body }: { title: string; body: string }) {
  return (
    <CollapsibleFrame title={title} className="bg-[var(--surface)]">
      <p className="mt-3 text-sm whitespace-pre-wrap" style={{ color: "var(--text)" }}>{body}</p>
    </CollapsibleFrame>
  );
}

type ReviewHistoryEntryData = ReviewHistoryData["reviews"][number];

/** 再レビュー・取り消し後に、履歴・会話・全体ログの表示をまとめて更新する。 */
function invalidateReviewQueries(queryClient: ReturnType<typeof useQueryClient>) {
  queryClient.invalidateQueries({ queryKey: ["pendingReviewApprovals"] });
  queryClient.invalidateQueries({ queryKey: ["reviewHistory"] });
  queryClient.invalidateQueries({ queryKey: ["conversationReviews"] });
  queryClient.invalidateQueries({ queryKey: ["home"] });
  queryClient.invalidateQueries({ queryKey: ["chat"] });
  queryClient.invalidateQueries({ queryKey: ["group"] });
  queryClient.invalidateQueries({ queryKey: ["app-log"] });
  queryClient.invalidateQueries({ queryKey: ["app-logs"] });
}

/** 再レビュー欄: 終了したレビューに対して、要望を書いて再見直しを求める欄。
 * 欄内には「変更前に戻す」ボタンも置き、そのレビューの改訂が未取り消しなら
 * レビュー前の設定へ戻せる（確認つき）。レビュー履歴の各エントリと、
 * 全体ログのレビューエントリで共用する（動作・材料は同一で、材料の
 * 組み立てはサーバ側の submitReReview / getReviewWorkItems が担う）。
 * 送信中はキャラ作成時と同じ送信中表示を出す。送信が終わったら
 * onSubmitted（レビュー履歴ウィンドウを閉じる等）を呼び、渡されていない
 * 場合は欄内に登録済みの文言を出す。送信に失敗した場合は閉じず、
 * 入力を残したままエラーを出す。 */
export function RereviewPanel({
  reviewId,
  revision,
  onSubmitted,
}: {
  reviewId: number;
  revision: { id: number; reverted_at: string | null } | null;
  onSubmitted?: () => void;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [confirmRevert, setConfirmRevert] = useState(false);
  const [revertError, setRevertError] = useState("");
  const revert = useMutation({
    mutationFn: async (revisionId: number) => await api.revertRevision({ revision_id: revisionId }),
    onSuccess: () => {
      setConfirmRevert(false);
      setRevertError("");
      invalidateReviewQueries(queryClient);
    },
    onError: (e) => setRevertError(errMsg(e, T.reviewHistory.revertFailed)),
  });
  const submit = useMutation({
    mutationFn: async (feedback: string) => await api.submitReReview({ review_id: reviewId, feedback }),
    onSuccess: () => {
      setText("");
      setError("");
      invalidateReviewQueries(queryClient);
      if (onSubmitted) onSubmitted();
      else setDone(true);
    },
    onError: (e) => {
      setDone(false);
      setError(errMsg(e, T.reviewHistory.rereviewFailed));
    },
  });
  const canRevert = !!revision && !revision.reverted_at;
  return (
    <div className="mt-3 border-t pt-3" style={{ borderColor: "var(--border)" }}>
      {!open ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-expanded={false}
          className="rounded-full px-3 py-1.5 text-xs font-bold"
          style={{ background: "var(--surface)", color: "var(--accent)" }}
        >
          {T.reviewHistory.rereviewOpen}
        </button>
      ) : (
        <div role="form" aria-label={T.reviewHistory.rereviewHeading}>
          <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.reviewHistory.rereviewHeading}</p>
          <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.reviewHistory.rereviewDesc}</p>
          <label className="mt-2 block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor={`rereview-feedback-${reviewId}`}>
            {T.reviewHistory.rereviewFeedbackLabel}
          </label>
          <textarea
            id={`rereview-feedback-${reviewId}`}
            {...FIELDS.submitReReview.feedback}
            value={text}
            onChange={(e) => { setText(e.target.value); setError(""); setDone(false); }}
            rows={3}
            placeholder={T.reviewHistory.rereviewPlaceholder}
            className="mt-1 w-full rounded-2xl px-3 py-2 text-sm"
            style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
          />
          {error && <p className="mt-1 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
          {done && (
            <p className="mt-1 text-sm" style={{ color: "var(--text)" }} role="status">{T.reviewHistory.rereviewRegistered}</p>
          )}
          {revertError && <p className="mt-1 text-sm" style={{ color: "var(--danger)" }}>{revertError}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={submit.isPending}
              onClick={() => {
                if (!text.trim()) { setError(T.reviewHistory.rereviewRequired); return; }
                submit.mutate(text.trim());
              }}
              className="rounded-full px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
              style={{ background: "var(--accent-bg)" }}
            >
              {submit.isPending ? T.reviewHistory.rereviewSending : T.reviewHistory.rereviewSubmit}
            </button>
            {canRevert && (
              <button
                type="button"
                onClick={() => { setConfirmRevert(true); setRevertError(""); }}
                className="rounded-full px-4 py-2 text-sm font-bold"
                style={{ background: "var(--surface)", color: "var(--danger)" }}
              >
                {T.reviewHistory.revertBeforeButton}
              </button>
            )}
          </div>
          {confirmRevert && revision && (
            <div className="mt-3 rounded-xl p-3" style={{ background: "var(--surface)" }}>
              <p className="text-sm" style={{ color: "var(--text)" }}>{T.reviewHistory.revertBeforeConfirm}</p>
              <div className="mt-2 flex gap-2">
                <button type="button" onClick={() => setConfirmRevert(false)} className="flex-1 rounded-full px-3 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
                  {T.reviewHistory.revertCancel}
                </button>
                <button
                  type="button"
                  disabled={revert.isPending}
                  onClick={() => revert.mutate(revision.id)}
                  className="flex-1 rounded-full px-3 py-2 text-sm font-bold text-white disabled:opacity-50"
                  style={{ background: "var(--danger)" }}
                >
                  {T.reviewHistory.revertDo}
                </button>
              </div>
            </div>
          )}
          {submit.isPending && <SendingOverlay label={T.reviewHistory.rereviewSending} />}
        </div>
      )}
    </div>
  );
}

/** レビュー履歴の1件分。状態・対象・指摘・結果・差分・取り消しに加えて、
 * 終了したレビューには再レビュー欄（要望の送信と「変更前に戻す」）を持つ。
 * キャラ別履歴シートと会話別履歴シートで共用する。 */
function ReviewHistoryEntry({
  r,
  showCharacterName = false,
  onRereviewSubmitted,
}: {
  r: ReviewHistoryEntryData;
  showCharacterName?: boolean;
  onRereviewSubmitted?: () => void;
}) {
  const queryClient = useQueryClient();
  const [confirmRevert, setConfirmRevert] = useState(false);
  const [copied, setCopied] = useState(false);
  const [revertError, setRevertError] = useState("");
  // レビュー結果の承認・却下: 確認を挟んで
  // から実行する。メインページの確認待ちセルからも同じ操作ができる。
  const [confirmApproval, setConfirmApproval] = useState<"approve" | "reject" | null>(null);
  const [approvalError, setApprovalError] = useState("");
  const approveReview = useMutation({
    mutationFn: async (reviewId: number) => await api.approveReview({ review_id: reviewId }),
    onSuccess: () => {
      setConfirmApproval(null);
      setApprovalError("");
      invalidateReviewQueries(queryClient);
    },
    onError: (e) => setApprovalError(errMsg(e, T.reviewHistory.approveFailed)),
  });
  const rejectReview = useMutation({
    mutationFn: async (reviewId: number) => await api.rejectReview({ review_id: reviewId }),
    onSuccess: () => {
      setConfirmApproval(null);
      setApprovalError("");
      invalidateReviewQueries(queryClient);
    },
    onError: (e) => setApprovalError(errMsg(e, T.reviewHistory.rejectFailed)),
  });
  const revert = useMutation({
    mutationFn: async (revisionId: number) => await api.revertRevision({ revision_id: revisionId }),
    onSuccess: () => {
      setConfirmRevert(false);
      setRevertError("");
      invalidateReviewQueries(queryClient);
    },
    onError: (e) => setRevertError(errMsg(e, T.reviewHistory.revertFailed)),
  });
  const copyJson = async (json: string) => {
    try {
      await navigator.clipboard.writeText(json);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  const finished = r.status === "done" || r.status === "no_change";
  const canRevert = r.status === "done" && !!r.revision && !r.revision.reverted_at;
  const isTidy = r.review_kind === "tidy";
  const awaiting = r.status === "awaiting_approval";
  const targetHeading = r.target_kind === "novel" ? T.novel.workReviewTargetHeading : r.batch_text.trim() && r.target_kind !== "settings" ? T.reviewHistory.autoTargetHeading : T.reviewHistory.targetHeading;
  const targetBody = r.target_kind === "settings" ? T.reviewHistory.settingsTargetBody : r.target_kind === "novel" ? T.reviewHistory.novelTargetBody(r.message_body) : r.batch_text.trim() ? r.batch_text : r.message_body;
  const feedbackHeading = r.verdict === "good" ? T.reviewHistory.goodFeedbackHeading : r.review_kind === "auto" ? T.reviewHistory.autoFeedbackHeading : r.review_kind === "rereview" ? T.reviewHistory.rereviewFeedbackHeading : r.review_kind === "auto_create" ? T.reviewHistory.autoCreateFeedbackHeading : isTidy ? T.reviewHistory.tidyFeedbackHeading : T.reviewHistory.feedbackHeading;
  const feedbackBody = r.verdict === "good" && !r.feedback.trim() ? T.reviewHistory.goodNoReason : r.feedback;
  const hasPromptResponse =
    (r.review_kind === "auto" || r.review_kind === "rereview" || r.review_kind === "auto_create" || isTidy) &&
    !!(r.prompt_text || r.response_text);
  const revertConfirmBox = (message: string) => (
    <div className="mt-3 rounded-xl p-3" style={{ background: "var(--surface)" }}>
      <p className="text-sm" style={{ color: "var(--text)" }}>{message}</p>
      <div className="mt-2 flex gap-2">
        <button type="button" onClick={() => setConfirmRevert(false)} className="flex-1 rounded-full px-3 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
          {T.reviewHistory.revertCancel}
        </button>
        <button
          type="button"
          disabled={revert.isPending}
          onClick={() => revert.mutate(r.revision!.id)}
          className="flex-1 rounded-full px-3 py-2 text-sm font-bold text-white disabled:opacity-50"
          style={{ background: "var(--danger)" }}
        >
          {T.reviewHistory.revertDo}
        </button>
      </div>
    </div>
  );
  return (
    <article className="rounded-2xl p-3" style={{ background: "var(--surface-alt)" }} aria-label={T.reviewHistory.articleAria(formatDateTime(r.created_at))}>
      <div className="flex flex-wrap items-center gap-2">
        <ReviewStatusBadge status={r.status} labels={T.review.statusLabels} />
        <span className="text-xs" style={{ color: "var(--dim)" }}>{formatDateTime(r.created_at)}・{r.target_kind === "group" ? T.reviewHistory.groupMessage : r.target_kind === "settings" ? T.reviewHistory.settingsMessage : r.target_kind === "novel" ? T.reviewHistory.novelMessage : T.reviewHistory.chatMessage}</span>
        {showCharacterName && (
          <span className="text-xs font-bold" style={{ color: "var(--text)" }}>{r.character_name}</span>
        )}
        {r.verdict === "good" && (
          <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface)", color: "var(--gold)" }}>{T.reviewHistory.goodBadge}</span>
        )}
        {r.verdict === "bad" && (
          <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface)", color: "var(--danger)" }}>{T.reviewHistory.badBadge}</span>
        )}
        {r.review_kind === "auto" && (
          <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface)", color: "var(--gold)" }}>{T.reviewHistory.autoBadge}</span>
        )}
        {r.review_kind === "rereview" && (
          <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface)", color: "var(--gold)" }}>{T.reviewHistory.rereviewBadge}</span>
        )}
        {isTidy && (
          <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface)", color: "var(--gold)" }}>{T.reviewHistory.tidyBadge}</span>
        )}
        {r.review_kind === "auto_create" && (
          <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface)", color: "var(--gold)" }}>{T.reviewHistory.autoCreateBadge}</span>
        )}
        {r.revision?.reverted_at && (
          <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface)", color: "var(--danger)" }}>{T.reviewHistory.revertedBadge}</span>
        )}
      </div>
      {awaiting ? (
        <>
          {/* 承認待ちはキャラ自動作成の確認画面と同じ並びにする:
              完了後の設定（差分）を一番上に出し、対象・指摘・改訂の
              意図・生成記録は下の「詳細」に折りたたみで閉じておく。
              承認・却下ボタンは詳細の下に置き、却下は承認の下に
              別置きにする（差分ウィンドウ・キャラ自動作成と同じ形）。 */}
          <p className="mt-2 text-sm font-bold" style={{ color: "var(--gold)" }}>{T.reviewHistory.awaitingNote}</p>
          {approvalError && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{approvalError}</p>}
          {revertError && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{revertError}</p>}
          {r.revision && (
            <>
              <DiffList diff={r.revision.diff} />
              <RevisionJsonDetails beforeJson={r.revision.before_json} afterJson={r.revision.after_json}>
                <button
                  type="button"
                  onClick={() => copyJson(r.revision!.after_json)}
                  className="mt-2 rounded-full px-3 py-1.5 text-xs font-bold"
                  style={{ background: "var(--surface)", color: "var(--text)" }}
                >
                  {copied ? T.reviewHistory.copied : T.reviewHistory.copyJson}
                </button>
              </RevisionJsonDetails>
            </>
          )}
          <ApprovalDetailSection>
            {targetBody.trim() && <ApprovalDetailItem title={targetHeading} body={targetBody} />}
            {feedbackBody.trim() && <ApprovalDetailItem title={feedbackHeading} body={feedbackBody} />}
            {r.intent.trim() && (
              <ApprovalDetailItem title={T.reviewHistory.intentHeading} body={r.intent} />
            )}
            {hasPromptResponse && (
              <CollapsibleFrame title={T.reviewHistory.promptResponseHeading} className="bg-[var(--surface)]">
                <ReviewPromptResponse prompt={r.prompt_text} response={r.response_text} />
              </CollapsibleFrame>
            )}
          </ApprovalDetailSection>
          {r.revision && (
            confirmApproval ? (
              <div className="mt-4 rounded-xl p-3" style={{ background: "var(--surface)" }}>
                <p className="text-sm" style={{ color: "var(--text)" }}>
                  {confirmApproval === "approve" ? T.reviewHistory.approveConfirm : T.reviewHistory.rejectConfirm}
                </p>
                <div className="mt-2 flex gap-2">
                  <button type="button" onClick={() => setConfirmApproval(null)} className="flex-1 rounded-full px-3 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
                    {T.reviewHistory.approvalCancel}
                  </button>
                  <button
                    type="button"
                    disabled={approveReview.isPending || rejectReview.isPending}
                    onClick={() => (confirmApproval === "approve" ? approveReview.mutate(r.id) : rejectReview.mutate(r.id))}
                    className="flex-1 rounded-full px-3 py-2 text-sm font-bold text-white disabled:opacity-50"
                    style={{ background: confirmApproval === "approve" ? "var(--accent-bg)" : "var(--danger)" }}
                  >
                    {confirmApproval === "approve" ? T.reviewHistory.approveDo : T.reviewHistory.rejectDo}
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-4">
                <button
                  type="button"
                  onClick={() => { setConfirmApproval("approve"); setApprovalError(""); }}
                  className="w-full rounded-full px-4 py-2.5 text-sm font-bold text-white"
                  style={{ background: "var(--accent-bg)" }}
                >
                  {T.reviewHistory.approveButton}
                </button>
                <button
                  type="button"
                  onClick={() => { setConfirmApproval("reject"); setApprovalError(""); }}
                  className="mt-2 w-full rounded-full px-4 py-2.5 text-sm font-bold"
                  style={{ background: "var(--surface)", color: "var(--danger)" }}
                >
                  {T.reviewHistory.rejectButton}
                </button>
              </div>
            )
          )}
        </>
      ) : (
        <>
          <p className="mt-2 text-xs font-bold" style={{ color: "var(--dim)" }}>{targetHeading}</p>
          <p className="mt-0.5 line-clamp-4 text-sm whitespace-pre-wrap" style={{ color: "var(--text)" }}>{targetBody}</p>
          <p className="mt-2 text-xs font-bold" style={{ color: "var(--dim)" }}>{feedbackHeading}</p>
          <p className="mt-0.5 text-sm whitespace-pre-wrap" style={{ color: "var(--text)" }}>{feedbackBody}</p>
          <ReviewOutcome status={r.status} failReason={r.fail_reason} failDetail={r.fail_detail} intent={r.intent} />
          {r.status === "rejected" && (
            <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.reviewHistory.rejectedNote}</p>
          )}
          {approvalError && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{approvalError}</p>}
          {revertError && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{revertError}</p>}
          {r.revision && (
            <>
              <DiffList diff={r.revision.diff} />
              <RevisionJsonDetails beforeJson={r.revision.before_json} afterJson={r.revision.after_json}>
                <button
                  type="button"
                  onClick={() => copyJson(r.revision!.after_json)}
                  className="mt-2 rounded-full px-3 py-1.5 text-xs font-bold"
                  style={{ background: "var(--surface)", color: "var(--text)" }}
                >
                  {copied ? T.reviewHistory.copied : T.reviewHistory.copyJson}
                </button>
              </RevisionJsonDetails>
              {canRevert && (
                confirmRevert ? revertConfirmBox(T.reviewHistory.revertConfirm) : (
                  <button
                    type="button"
                    onClick={() => { setConfirmRevert(true); setRevertError(""); }}
                    className="mt-3 rounded-full px-3 py-1.5 text-xs font-bold"
                    style={{ background: "var(--surface)", color: "var(--danger)" }}
                  >
                    {T.reviewHistory.revertButton}
                  </button>
                )
              )}
              {r.revision.reverted_at && (
                <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>{T.reviewHistory.revertedNote(formatDateTime(r.revision.reverted_at))}</p>
              )}
            </>
          )}
          {hasPromptResponse && (
            <ReviewPromptResponse prompt={r.prompt_text} response={r.response_text} />
          )}
        </>
      )}
      {finished && <RereviewPanel reviewId={r.id} revision={r.revision} onSubmitted={onRereviewSubmitted} />}
    </article>
  );
}

/** キャラごとのレビュー履歴シート。差分・再出力JSON・取り消し・再レビューを含む。 */
export function ReviewHistorySheet({ characterId, characterName, onClose }: { characterId: number; characterName: string; onClose: () => void }) {
  const history = useQuery({
    queryKey: ["reviewHistory", characterId],
    queryFn: () => api.getReviewHistory({ character_id: characterId }),
    refetchInterval: 10000,
  });
  // 履歴シートは開くたびにパネルの一番上から表示する。
  const panelRef = useTopScrollRef<HTMLDivElement>();

  const reviews: ReviewHistoryData["reviews"] = history.data?.reviews ?? [];
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.reviewHistory.title(characterName)}>
      <div ref={panelRef} className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.reviewHistory.title(characterName)} closeAria={T.reviewHistory.closeAria} onClose={onClose} size="sm" />
        <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.reviewHistory.description}
        </p>
        {history.isPending && <p className="mt-4 text-sm" style={{ color: "var(--dim)" }}>{T.common.loading}</p>}
        {history.error && <p className="mt-4 text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>}
        {history.data && reviews.length === 0 && (
          <p className="mt-4 text-sm" style={{ color: "var(--dim)" }}>{T.reviewHistory.empty}</p>
        )}
        <div className="mt-4 flex flex-col gap-4">
          {reviews.map((r) => (
            <ReviewHistoryEntry key={r.id} r={r} onRereviewSubmitted={onClose} />
          ))}
        </div>
      </div>
    </div>
  );
}

/** 1つの発言に対するレビュー履歴シート。その発言を対象にしたレビュー
 * （再レビューは親の対象を引き継ぐため同じ発言に付く）だけを、キャラを
 * またいで表示する。対象の発言の吹き出しの下の「レビュー履歴」ボタンから開く。
 * 対象の発言が無いレビュー（設定全体・自動）はここには出ず、従来通り
 * キャラ別レビュー履歴から見る。 */
export function ConversationReviewHistorySheet({ targetKind, targetId, messageId, onClose }: { targetKind: "chat" | "group"; targetId: number; messageId: number; onClose: () => void }) {
  const history = useQuery({
    queryKey: ["conversationReviews", targetKind, targetId],
    queryFn: () => api.getConversationReviewHistory({ target_kind: targetKind, target_id: targetId }),
    refetchInterval: 10000,
  });

  const reviews = (history.data?.reviews ?? []).filter((r) => r.message_id === messageId);
  // 履歴シートは開くたびにパネルの一番上から表示する。
  const panelRef = useTopScrollRef<HTMLDivElement>();
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.conversationReviews.messageTitle}>
      <div ref={panelRef} className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.conversationReviews.messageTitle} closeAria={T.conversationReviews.messageCloseAria} onClose={onClose} size="sm" />
        <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.conversationReviews.messageDescription}
        </p>
        {history.isPending && <p className="mt-4 text-sm" style={{ color: "var(--dim)" }}>{T.common.loading}</p>}
        {history.error && <p className="mt-4 text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>}
        {history.data && reviews.length === 0 && (
          <p className="mt-4 text-sm" style={{ color: "var(--dim)" }}>{T.conversationReviews.messageEmpty}</p>
        )}
        <div className="mt-4 flex flex-col gap-4">
          {reviews.map((r) => (
            <ReviewHistoryEntry key={r.id} r={r} showCharacterName onRereviewSubmitted={onClose} />
          ))}
        </div>
      </div>
    </div>
  );
}

type PendingApprovalData = ApiResponse<typeof api, "listPendingReviewApprovals">;
type PendingApprovalEntry = PendingApprovalData["reviews"][number];

/** 承認待ちレビューの差分ウィンドウ。メインページの
 * 確認待ちセルから開き、差分と改訂の意図を見て承認・却下する。
 * 並びはキャラ自動作成の確認画面と同じで、完了後の設定（差分）を
 * 一番上に出し、対象の発言・指摘・改訂の意図は下の「詳細」に
 * 折りたたみ（初期状態は閉）で置く。
 * 承認ボタンはウィンドウの上と下に2つ置く（差分が長くても、読み
 * 終えた位置と開いた直後のどちらからでも押せるように）。却下は
 * キャラ自動作成の確認画面と同じく上部には出さず、下部の承認
 * ボタンの下にだけ置く。承認すると設定へ適用されてセルごと消える。
 * 下余白はキャラ設定・レビュー画面と同じく Muse のフッター分を
 * 避ける（theme.css の sheet-overlay 参照）。 */
function ReviewApprovalSheet({ entry, onClose }: { entry: PendingApprovalEntry; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const panelRef = useTopScrollRef<HTMLDivElement>();
  const approve = useMutation({
    mutationFn: async () => await api.approveReview({ review_id: entry.id }),
    onSuccess: () => {
      invalidateReviewQueries(queryClient);
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.reviewApproval.approveFailed)),
  });
  const reject = useMutation({
    mutationFn: async () => await api.rejectReview({ review_id: entry.id }),
    onSuccess: () => {
      invalidateReviewQueries(queryClient);
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.reviewApproval.rejectFailed)),
  });
  const busy = approve.isPending || reject.isPending;
  // 承認ボタンは上下2か所に置くため、読み上げ名（aria-label）で区別する。
  // 却下はキャラ自動作成の破棄ボタンと同じく下部にだけ置く。
  const approveButton = (position: "top" | "bottom") => (
    <button
      type="button"
      aria-label={position === "top" ? T.reviewApproval.approveButtonTopAria : T.reviewApproval.approveButtonBottomAria}
      disabled={busy}
      onClick={() => { setError(""); approve.mutate(); }}
      className="w-full rounded-full px-4 py-3 font-bold text-white disabled:opacity-50"
      style={{ background: "var(--accent-bg)" }}
    >
      {approve.isPending ? T.reviewApproval.approving : T.reviewApproval.approveButton}
    </button>
  );
  const isTidy = entry.review_kind === "tidy";
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.reviewApproval.sheetAria(entry.character_name)}>
      <div ref={panelRef} className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.reviewApproval.sheetTitle(entry.character_name)} closeAria={T.reviewApproval.closeAria} onClose={onClose} size="sm" />
        <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.reviewApproval.note}
        </p>
        <div className="mt-3">{approveButton("top")}</div>
        {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }} role="alert">{error}</p>}
        <div className="mt-4 rounded-2xl p-3" style={{ background: "var(--surface-alt)" }}>
          <div className="flex flex-wrap items-center gap-2">
            <ReviewStatusBadge status={entry.status} labels={T.review.statusLabels} />
            <span className="text-xs" style={{ color: "var(--dim)" }}>{formatDateTime(entry.created_at)}</span>
            {isTidy && (
              <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface)", color: "var(--gold)" }}>{T.reviewHistory.tidyBadge}</span>
            )}
            {entry.review_kind === "rereview" && (
              <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface)", color: "var(--gold)" }}>{T.reviewHistory.rereviewBadge}</span>
            )}
          </div>
          {entry.revision && (
            <>
              <DiffList diff={entry.revision.diff} />
              <RevisionJsonDetails beforeJson={entry.revision.before_json} afterJson={entry.revision.after_json} />
            </>
          )}
          <ApprovalDetailSection>
            {entry.target_kind !== "settings" && (entry.target_kind === "novel" || entry.batch_text.trim() || entry.message_body.trim()) && (
              <ApprovalDetailItem
                title={T.reviewApproval.targetHeading}
                body={entry.target_kind === "novel" ? T.reviewApproval.novelTargetBody(entry.message_body) : entry.batch_text.trim() ? entry.batch_text : entry.message_body}
              />
            )}
            {entry.feedback.trim() && (
              <ApprovalDetailItem
                title={
                  isTidy
                    ? T.reviewApproval.tidyFeedbackHeading
                    : entry.review_kind === "rereview"
                      ? T.reviewHistory.rereviewFeedbackHeading
                      : entry.review_kind === "auto"
                        ? T.reviewHistory.autoFeedbackHeading
                        : entry.review_kind === "auto_create"
                          ? T.reviewHistory.autoCreateFeedbackHeading
                          : T.reviewApproval.feedbackHeading
                }
                body={entry.feedback}
              />
            )}
            {entry.intent.trim() && (
              <ApprovalDetailItem title={T.reviewHistory.intentHeading} body={entry.intent} />
            )}
          </ApprovalDetailSection>
        </div>
        {error && <p className="mt-3 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
        <div className="mt-4">{approveButton("bottom")}</div>
        <button
          type="button"
          aria-label={T.reviewApproval.rejectButtonBottomAria}
          disabled={busy}
          onClick={() => { setError(""); reject.mutate(); }}
          className="mt-3 w-full rounded-full px-4 py-2.5 font-bold disabled:opacity-50"
          style={{ background: "var(--surface-alt)", color: "var(--danger)" }}
        >
          {reject.isPending ? T.reviewApproval.rejecting : T.reviewApproval.rejectButton}
        </button>
      </div>
    </div>
  );
}

/** 進行中レビューのセル文面。種別ごとに何をしているかを示し、
 * ログイン待ち・制限待ちは理由を添える。 */
function processingReviewText(r: ProcessingReview): string {
  const A = T.reviewApproval;
  const name = r.character_name;
  const wait = r.status === "auth_wait" ? "auth" : r.status === "rate_wait" ? "rate" : null;
  switch (processingReviewCategory(r)) {
    case "tidy":
      return wait === "auth" ? A.tidyingCellAuthWait(name) : wait === "rate" ? A.tidyingCellRateWait(name) : A.tidyingCell(name);
    case "rereview":
      return wait === "auth" ? A.rereviewingCellAuthWait(name) : wait === "rate" ? A.rereviewingCellRateWait(name) : A.rereviewingCell(name);
    case "settings":
      return wait === "auth" ? A.settingsReviewingCellAuthWait(name) : wait === "rate" ? A.settingsReviewingCellRateWait(name) : A.settingsReviewingCell(name);
    case "novel":
      return wait === "auth" ? A.novelReviewingCellAuthWait(name) : wait === "rate" ? A.novelReviewingCellRateWait(name) : A.novelReviewingCell(name);
    default:
      return wait === "auth" ? A.reviewingCellAuthWait(name) : wait === "rate" ? A.reviewingCellRateWait(name) : A.reviewingCell(name);
  }
}

/** メインページのタブ下に出す、承認待ちレビュー結果の確認待ちセルと
 * 進行中レビューのセル。
 * 承認待ちごとに「〇〇のレビュー結果の確認待ちです」
 * と赤字で表示し、押すと差分ウィンドウが開く。セルだけではタップ
 * できるか分かりにくいため、右端に「確認」ボタンも表示する
 * （本文側のタップも従来通り有効）。承認・却下するとセルは消える。
 * 進行中（発言・設定全体・小説へのレビュー、再レビュー、指示書に
 * 沿って整理。見直しが終わるまで）は、自動作成の作成中セルと同じ
 * 青地で種別ごとの文面を表示する（ログイン待ち・制限待ちは理由添え）。
 * 終わって差分が出れば上の確認待ちセルに切り替わる。同じキャラ・
 * 同じ種別で重なっている時は、同じ文面のセルが並ばないよう1つだけ
 * 出す（ログイン待ち・制限待ちがあればそちらを優先する）。
 * 承認待ちも進行中も無ければ何も表示しない。 */
export function ReviewApprovalCells() {
  const approvals = useQuery({
    queryKey: ["pendingReviewApprovals"],
    queryFn: () => api.listPendingReviewApprovals({}),
    refetchInterval: 10000,
    refetchOnWindowFocus: false,
    // 一覧へ戻った時に前回の承認セルを即表示し、裏で取り直す。
    ...listSnapshotInitialData<PendingReviewApprovals>(
      "pending-review-approvals",
      (v) =>
        !!v &&
        typeof v === "object" &&
        Array.isArray((v as PendingReviewApprovals).reviews) &&
        Array.isArray((v as PendingReviewApprovals).in_progress),
    ),
  });
  usePersistListSnapshot("pending-review-approvals", approvals.data);
  const [openId, setOpenId] = useState<number | null>(null);
  const entries = approvals.data?.reviews ?? [];
  const openEntry = entries.find((e) => e.id === openId) ?? null;
  const inProgress = dedupeProcessingReviews(approvals.data?.in_progress ?? []);
  if (entries.length === 0 && inProgress.length === 0) return null;
  return (
    <>
      <div className="mt-3 flex flex-col gap-2">
        {entries.map((e) => (
          <div
            key={e.id}
            className="flex w-full items-center gap-3 rounded-2xl px-4 py-3"
            style={{ background: "var(--danger-soft)", border: "1px solid var(--danger)" }}
          >
            <button
              type="button"
              aria-label={T.reviewApproval.cellAria(e.character_name)}
              onClick={() => setOpenId(e.id)}
              className="min-w-0 flex-1 text-left text-sm font-bold"
              style={{ color: "var(--danger)" }}
            >
              {T.reviewApproval.cellText(e.character_name)}
            </button>
            {/* 「確認」ボタンはキャラ自動作成の確認待ちセルと同じ
                赤地・白文字にする。 */}
            <button
              type="button"
              onClick={() => setOpenId(e.id)}
              className="shrink-0 rounded-full px-4 py-1.5 text-sm font-bold text-white"
              style={{ background: "var(--danger)" }}
            >
              {T.reviewApproval.cellButton}
            </button>
          </div>
        ))}
        {inProgress.map((r) => (
          <div
            key={`${r.character_id}:${processingReviewCategory(r)}`}
            className="flex w-full items-center gap-3 rounded-2xl px-4 py-3"
            style={{ background: "var(--accent-soft)", border: "1px solid var(--accent)" }}
            role="status"
          >
            <p className="min-w-0 flex-1 text-sm font-bold" style={{ color: "var(--accent)" }}>
              {processingReviewText(r)}
            </p>
          </div>
        ))}
      </div>
      {openEntry && <ReviewApprovalSheet entry={openEntry} onClose={() => setOpenId(null)} />}
    </>
  );
}

/** 生成記録をリクエスト／レスポンスのブロック列で見せる共用部品。
 * 全体ログ（生成・再生成・小説の各工程・レビューのJSON形式修正）と
 * レビュー履歴の生記録で同じ分け方・見出し・見た目を使う。
 * JSON形式の修正指示の往復は見出しで区別する。 */
export function PromptResponseBlocks({ split, wrapperClassName = "mt-3" }: { split: SplitLogBody; wrapperClassName?: string }) {
  const heading = (side: "request" | "response", jsonFix: boolean) =>
    side === "request"
      ? jsonFix
        ? T.logs.requestHeadingJsonFix
        : T.logs.requestHeading
      : jsonFix
        ? T.logs.responseHeadingJsonFix
        : T.logs.responseHeading;
  const preClassName =
    "mt-1 max-h-80 overflow-auto rounded-xl p-3 text-xs leading-relaxed whitespace-pre-wrap break-words";
  const preStyle = { background: "var(--surface)", color: "var(--text)" };
  return (
    <div className={`${wrapperClassName} flex flex-col gap-3`}>
      {split.preface && (
        <pre className={preClassName} style={preStyle}>
          {split.preface}
        </pre>
      )}
      {split.blocks.map((b, i) => (
        <div key={i}>
          <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{heading(b.side, b.jsonFix)}</p>
          <pre className={preClassName} style={preStyle}>
            {b.text}
          </pre>
        </div>
      ))}
    </div>
  );
}

/** 自動レビューの生記録（送ったプロンプト全文と返ってきたレスポンス全文）。
 * 全体ログの生成記録と同じ分け方・見出し・見た目で分けて見せる。
 * JSON形式の修正指示が入った記録は、元のリクエスト→修正指示の
 * リクエスト→その返信の順に並ぶ。記録が無い自動レビュー（この記録が
 * 始まる前に実行された分など）では何も表示しない。 */
export function ReviewPromptResponse({ prompt, response, wrapperClassName = "mt-3" }: { prompt: string; response: string; wrapperClassName?: string }) {
  if (!prompt && !response) return null;
  // プロンプトが節形式（システム／ユーザープロンプト、修正指示の印）の
  // 時だけ共通の分割へ通す。それ以外は従来通り2ブロックで見せる。
  if (prompt.includes("--- システムプロンプト ---") || prompt.includes("--- JSON形式の修正指示 ---")) {
    const body = [prompt, response ? `--- 生レスポンス ---\n${response}` : ""].filter(Boolean).join("\n\n");
    const split = splitPromptResponseLog(body);
    if (split) return <PromptResponseBlocks split={split} wrapperClassName={wrapperClassName} />;
  }
  return (
    <div className={`${wrapperClassName} flex flex-col gap-3`}>
      {prompt && (
        <div>
          <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.logs.requestHeading}</p>
          <pre className="mt-1 max-h-80 overflow-auto rounded-xl p-3 text-xs leading-relaxed whitespace-pre-wrap break-words" style={{ background: "var(--surface)", color: "var(--text)" }}>
            {prompt}
          </pre>
        </div>
      )}
      {response && (
        <div>
          <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.logs.responseHeading}</p>
          <pre className="mt-1 max-h-80 overflow-auto rounded-xl p-3 text-xs leading-relaxed whitespace-pre-wrap break-words" style={{ background: "var(--surface)", color: "var(--text)" }}>
            {response}
          </pre>
        </div>
      )}
    </div>
  );
}
