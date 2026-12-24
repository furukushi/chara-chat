import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import type { ApiResponse } from "./api";
import { TEXTS as T } from "./display-texts";
import { EngineWarning, ModelPicker, isValidModelName } from "./engine-picker";
import { formatDateTime } from "./review";
import { errMsg, useTopScrollRef } from "./shared";
import type { ChatState } from "./shared";
import { SheetHeader } from "./sheets";


// ------------------------------------------------------------------ 再生成

export type RegenBatch = ChatState["regen_batches"][number];
type RegenHistoryData = ApiResponse<typeof api, "getRegenerationHistory">;
type RegenTarget = { kind: "chat" | "group"; id: number; requestId: number };
type RegenSlot = {
  engine: "antigravity" | "claude" | "muse" | "copilot" | "codex" | "gemini";
  // モデルは選択肢の値に加え自由入力の文字列も入る。
  model: string;
};

/** レビューモード中に生成バッチの先頭へ出す「再生成」「再生成履歴」「削除」ボタン。
 * 「再生成履歴」は、そのバッチで実際に再生成した記録（連番1以上）がある時だけ出す。 */
export function RegenBatchBar({ batch, onRegen, onHistory, onDelete }: { batch: RegenBatch; onRegen: () => void; onHistory: () => void; onDelete: () => void }) {
  return (
    <div className="flex items-center justify-center gap-2">
      {batch.can_regenerate && (
        <button
          type="button"
          onClick={onRegen}
          disabled={batch.running}
          aria-label={T.regen.buttonAria(batch.has_history)}
          className="rounded-full px-3.5 py-1.5 text-xs font-bold disabled:opacity-50"
          style={{ background: "var(--surface)", color: "var(--accent)", border: "1.5px solid var(--accent)" }}
        >
          {T.regen.button}
        </button>
      )}
      {batch.has_regen && (
        <button
          type="button"
          onClick={onHistory}
          className="rounded-full px-3.5 py-1.5 text-xs font-bold"
          style={{ background: "var(--surface)", color: "var(--dim)", border: "1px solid var(--border)" }}
        >
          {T.regen.historyButton}
        </button>
      )}
      <button
        type="button"
        onClick={onDelete}
        disabled={batch.running}
        aria-label={T.regen.deleteAria}
        className="rounded-full px-3.5 py-1.5 text-xs font-bold text-white disabled:opacity-50"
        style={{ background: "var(--danger)" }}
      >
        {T.regen.deleteButton}
      </button>
      {batch.running && (
        <span className="text-xs font-bold" style={{ color: "var(--info)" }} role="status">{T.regen.runningLabel}</span>
      )}
    </div>
  );
}

/** バッチ削除の確認ダイアログ: 対象バッチとその後の会話をすべて削除する。 */
export function DeleteBatchSheet({ target, messageCount, batchCount, hasActive, onClose }: {
  target: RegenTarget;
  messageCount: number;
  batchCount: number;
  hasActive: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const del = useMutation({
    mutationFn: async () =>
      await api.deleteBatchAndFollowing({ target_kind: target.kind, target_id: target.id, request_id: target.requestId }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [target.kind === "chat" ? "chat" : "group", target.id] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.regen.deleteFailed)),
  });
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.regen.deleteTitle}>
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.regen.deleteTitle} closeAria={T.common.close} onClose={onClose} size="sm" />
        <p className="mt-3 text-sm leading-relaxed" style={{ color: "var(--text)" }}>
          {T.regen.deleteBody(messageCount, batchCount)}
        </p>
        {hasActive && (
          <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--text)" }}>{T.regen.deleteActiveNote}</p>
        )}
        {error && <p className="mt-3 text-sm" style={{ color: "var(--danger)" }} role="alert">{error}</p>}
        <div className="mt-4 flex gap-2">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 rounded-full px-4 py-2.5 font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {T.regen.confirmCancel}
          </button>
          <button
            type="button"
            disabled={del.isPending}
            onClick={() => { setError(""); del.mutate(); }}
            className="flex-1 rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
            style={{ background: "var(--danger)" }}
          >
            {del.isPending ? T.regen.deleting : T.regen.deleteDo}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 再生成ウィンドウ: 回数（1〜10）を選ぶと段が増え、段ごとにモデルを選べる。 */
export function RegenSheet({ target, onClose }: { target: RegenTarget; onClose: () => void }) {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ["globalSettings"], queryFn: () => api.getGlobalSettings({}) });
  const [count, setCount] = useState(1);
  const [slots, setSlots] = useState<RegenSlot[]>([]);
  const [error, setError] = useState("");
  // 自由入力モデルの段ごとの有効性（ModelPicker から通知される）。
  const [modelValid, setModelValid] = useState<Record<number, boolean>>({});
  // 段の初期値は全体設定「返信を考えるAI」の現在の選択。
  useEffect(() => {
    if (settings.data && slots.length === 0) {
      setSlots([
        {
          engine: settings.data.reply_engine,
          model:
            settings.data.reply_engine === "copilot"
              ? settings.data.copilot_model
              : settings.data.reply_engine === "codex"
                ? settings.data.codex_model
                : settings.data.reply_engine === "gemini"
                  ? settings.data.gemini_model
                  : settings.data.reply_engine === "antigravity"
                    ? settings.data.antigravity_model
                  : settings.data.claude_model,
        },
      ]);
    }
  }, [settings.data, slots.length]);
  // エンジンを切り替えた段は、そのエンジンの全体設定モデルへ合わせる
  // （あるエンジンのモデル文字列を別のエンジンへ持ち越さない）。
  const setSlotEngine = (i: number, engine: RegenSlot["engine"]) => {
    const model =
      engine === "copilot"
        ? (settings.data?.copilot_model ?? "auto")
        : engine === "codex"
          ? (settings.data?.codex_model ?? "auto")
          : engine === "gemini"
            ? (settings.data?.gemini_model ?? "auto")
            : engine === "antigravity"
              ? (settings.data?.antigravity_model ?? "auto")
            : (settings.data?.claude_model ?? "sonnet");
    setSlot(i, { engine, model });
  };
  const slotAt = (i: number): RegenSlot =>
    slots[i] ?? slots[slots.length - 1] ?? { engine: "muse", model: "sonnet" };
  const setSlot = (i: number, patch: Partial<RegenSlot>) => {
    setSlots((prev) => {
      const next: RegenSlot[] = [];
      for (let k = 0; k < Math.max(count, i + 1); k++) next.push({ ...(prev[k] ?? prev[prev.length - 1] ?? { engine: "muse" as const, model: "sonnet" }) });
      next[i] = { ...next[i]!, ...patch };
      return next;
    });
  };
  const start = useMutation({
    mutationFn: async () =>
      await api.startRegeneration({
        target_kind: target.kind,
        target_id: target.id,
        request_id: target.requestId,
        slots: Array.from({ length: count }, (_, i) => slotAt(i)),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [target.kind === "chat" ? "chat" : "group", target.id] });
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.regen.startFailed)),
  });
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.regen.sheetAria}>
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.regen.sheetTitle} closeAria={T.common.close} onClose={onClose} size="sm" />
        <p className="mt-3 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{T.regen.sheetDesc}</p>
        <div className="mt-4">
          <label className="text-sm font-bold" htmlFor="regen-count" style={{ color: "var(--text)" }}>{T.regen.countLabel}</label>
          <select
            id="regen-count"
            aria-label={T.regen.countAria}
            value={count}
            onChange={(e) => setCount(Number(e.target.value))}
            className="mt-1.5 w-full rounded-xl px-3 py-2 text-base"
            style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
          >
            {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>{T.regen.countSuffix(n)}</option>
            ))}
          </select>
        </div>
        <div className="mt-4 flex flex-col gap-3">
          {Array.from({ length: count }, (_, i) => {
            const slot = slotAt(i);
            return (
              <div key={i} className="rounded-2xl p-3" style={{ background: "var(--surface-alt)" }}>
                <p className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.regen.slotHeading(i)}</p>
                <div className="mt-2 flex items-end gap-2">
                  <div className="flex-1">
                    <label className="text-xs font-bold" htmlFor={`regen-engine-${i}`} style={{ color: "var(--dim)" }}>{T.regen.engineLabel}</label>
                    <select
                      id={`regen-engine-${i}`}
                      aria-label={T.regen.engineAria(i)}
                      value={slot.engine}
                      onChange={(e) => setSlotEngine(i, e.target.value as RegenSlot["engine"])}
                      className="mt-1 w-full rounded-xl px-3 py-2 text-base"
                      style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                    >
                      <option value="muse">{T.regen.engineMuse}</option>
                      <option value="antigravity">{T.regen.engineAntigravity}</option>
                      <option value="claude">{T.regen.engineClaude}</option>
                      <option value="codex">{T.regen.engineCodex}</option>
                      <option value="gemini">{T.regen.engineGemini}</option>
                      <option value="copilot">{T.regen.engineCopilot}</option>
                    </select>
                  </div>
                  {slot.engine !== "muse" && (
                    <div className="flex-1">
                      <label className="text-xs font-bold" htmlFor={`regen-model-${i}`} style={{ color: "var(--dim)" }}>{T.regen.modelLabel}</label>
                      <div className="mt-1 flex flex-col gap-2">
                        <ModelPicker
                          engine={slot.engine}
                          value={slot.model}
                          selectId={`regen-model-${i}`}
                          ariaLabel={T.regen.modelAria(i)}
                          onChange={(model) => setSlot(i, { model })}
                          onValidityChange={(valid) =>
                            setModelValid((prev) => (prev[i] === valid ? prev : { ...prev, [i]: valid }))
                          }
                          selectClassName="w-full rounded-xl px-3 py-2 text-base"
                          selectStyle={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                        />
                      </div>
                    </div>
                  )}
                </div>
                <EngineWarning status={settings.data?.engine_status} engine={slot.engine} />
              </div>
            );
          })}
        </div>
        {error && <p className="mt-3 text-sm" style={{ color: "var(--danger)" }} role="alert">{error}</p>}
        <button
          type="button"
          disabled={start.isPending}
          onClick={() => {
            // 自由入力モデルの段は、空・不正な文字列のまま始めない。
            const invalid = Array.from({ length: count }, (_, i) => slotAt(i)).some(
              (slot, i) => slot.engine !== "muse" && (modelValid[i] === false || !isValidModelName(slot.model)),
            );
            if (invalid) { setError(T.enginePicker.customRequired); return; }
            setError("");
            start.mutate();
          }}
          className="mt-4 w-full rounded-full px-4 py-3 font-bold text-white disabled:opacity-50"
          style={{ background: "var(--accent-bg)" }}
        >
          {start.isPending ? T.regen.starting : T.regen.start}
        </button>
      </div>
    </div>
  );
}

/** 再生成履歴シート: 1回目の生成と各再生成を日時・モデル名つきで比べ、選び直せる。 */
export function RegenHistorySheet({ target, onClose }: { target: RegenTarget; onClose: () => void }) {
  const queryClient = useQueryClient();
  const history = useQuery({
    queryKey: ["regenHistory", target.kind, target.id, target.requestId],
    queryFn: () => api.getRegenerationHistory({ target_kind: target.kind, target_id: target.id, request_id: target.requestId }),
    refetchInterval: 5000,
  });
  const [confirmId, setConfirmId] = useState<number | null>(null);
  const [error, setError] = useState("");
  // 履歴シートは開くたびにパネルの一番上から表示する。
  const panelRef = useTopScrollRef<HTMLDivElement>();
  const adopt = useMutation({
    mutationFn: async (id: number) => await api.adoptRegeneration({ regeneration_id: id }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [target.kind === "chat" ? "chat" : "group", target.id] });
      // 音声自動生成の対象では選び直しで新しい音声仕事が作られ、
      // 音声生成待ちに戻るため、音声状態も取り直す。
      queryClient.invalidateQueries({ queryKey: ["voice-state", target.kind, target.id] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
      onClose();
    },
    onError: (e) => { setConfirmId(null); setError(errMsg(e, T.regen.adoptFailed)); },
  });
  const data: RegenHistoryData | undefined = history.data;
  const tryAdopt = (id: number) => {
    setError("");
    // 続きがある時だけ、破棄の確認ウィンドウを挟む。
    if (data?.has_following) setConfirmId(id);
    else adopt.mutate(id);
  };
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.regen.historyAria}>
      <div ref={panelRef} className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.regen.historyTitle} closeAria={T.common.close} onClose={onClose} size="sm" />
        {confirmId != null && data ? (
          <div className="mt-4">
            <p className="font-display text-base font-black" style={{ color: "var(--danger)" }}>{T.regen.confirmTitle}</p>
            <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--text)" }}>
              {T.regen.confirmBody(data.following_message_count, data.following_batch_count)}
            </p>
            {data.has_active_following_requests && (
              <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--text)" }}>{T.regen.confirmActiveNote}</p>
            )}
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => setConfirmId(null)}
                className="flex-1 rounded-full px-4 py-2.5 font-bold"
                style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              >
                {T.regen.confirmCancel}
              </button>
              <button
                type="button"
                disabled={adopt.isPending}
                onClick={() => adopt.mutate(confirmId)}
                className="flex-1 rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
                style={{ background: "var(--danger)" }}
              >
                {adopt.isPending ? T.regen.adopting : T.regen.confirmDo}
              </button>
            </div>
          </div>
        ) : (
          <>
            <p className="mt-3 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{T.regen.historyDesc}</p>
            {history.isPending && <p className="mt-4 text-sm" style={{ color: "var(--dim)" }}>{T.common.loading}</p>}
            {history.error && <p className="mt-4 text-sm" style={{ color: "var(--danger)" }}>{T.regen.loadFailed}</p>}
            {error && <p className="mt-3 text-sm" style={{ color: "var(--danger)" }} role="alert">{error}</p>}
            {data && data.candidates.length === 0 && (
              <p className="mt-4 text-sm" style={{ color: "var(--dim)" }}>{T.regen.empty}</p>
            )}
            <div className="mt-4 flex flex-col gap-4">
              {(data?.candidates ?? []).map((cand) => (
                <article key={cand.id} className="rounded-2xl p-3" style={{ background: "var(--surface-alt)" }} aria-label={cand.seq_no === 0 ? T.regen.originalLabel : T.regen.regenLabel(cand.seq_no)}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-bold" style={{ color: "var(--text)" }}>
                      {cand.seq_no === 0 ? T.regen.originalLabel : T.regen.regenLabel(cand.seq_no)}
                    </span>
                    {cand.adopted && (
                      <span className="rounded-full px-2 py-0.5 text-xs font-bold text-white" style={{ background: "var(--accent-bg)" }}>{T.regen.adoptedBadge}</span>
                    )}
                    {cand.orphaned && (
                      <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface)", color: "var(--danger)", border: "1px solid var(--danger)" }}>{T.regen.orphanedBadge}</span>
                    )}
                  </div>
                  <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
                    {formatDateTime(cand.created_at)} ・ {cand.model_label}
                    {cand.non_isolated ? T.regen.nonIsolatedNote : ""}
                  </p>
                  <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>
                    {cand.context_source === "snapshot" ? T.regen.contextSnapshot : cand.context_source === "log" ? T.regen.contextLog : ""}
                  </p>
                  {cand.status === "failed" && (
                    <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{T.regen.failedLabel}{cand.error ? `: ${cand.error}` : ""}</p>
                  )}
                  {cand.status === "pending" && (
                    <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.regen.pendingLabel}</p>
                  )}
                  {cand.status === "processing" && (
                    <p className="mt-2 text-sm" style={{ color: "var(--info)" }}>{T.regen.processingLabel}</p>
                  )}
                  {cand.status === "auth_wait" && (
                    <p className="mt-2 text-sm" style={{ color: "var(--accent)" }}>{T.regen.authWaitLabel}</p>
                  )}
                  {cand.status === "rate_wait" && (
                    <p className="mt-2 text-sm" style={{ color: "var(--gold)" }}>{T.regen.rateWaitLabel}</p>
                  )}
                  {cand.status === "cancelled" && (
                    <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.regen.cancelledLabel}</p>
                  )}
                  {cand.status === "done" && (
                    <div className="mt-2 flex flex-col gap-1.5">
                      {cand.messages.map((l, li) => (
                        l.kind === "narration" ? (
                          <p key={li} className="text-center text-sm leading-relaxed whitespace-pre-wrap" style={{ color: "var(--dim)" }}>{l.body}</p>
                        ) : (
                          <p key={li} className="text-sm leading-relaxed whitespace-pre-wrap" style={{ color: "var(--text)" }}>
                            {target.kind === "group" && l.speaker_name ? <span className="font-bold">{l.speaker_name}: </span> : null}
                            {l.body}
                          </p>
                        )
                      ))}
                      {cand.choices.length > 0 && (
                        <div className="mt-1">
                          <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.regen.choicesHeading}</p>
                          {cand.choices.map((ch, ci) => (
                            <p key={ci} className="text-sm" style={{ color: "var(--text)" }}>・{ch}</p>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  {cand.status === "done" && !cand.adopted && !cand.orphaned && (
                    <button
                      type="button"
                      disabled={!!data?.running || adopt.isPending}
                      onClick={() => tryAdopt(cand.id)}
                      className="mt-3 w-full rounded-full px-4 py-2 font-bold text-white disabled:opacity-50"
                      style={{ background: "var(--accent-bg)" }}
                    >
                      {T.regen.adopt}
                    </button>
                  )}
                </article>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
