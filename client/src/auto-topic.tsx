import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { deviceKey, errMsg, FIELDS } from "./shared";
import { SheetHeader } from "./sheets";


/** ゲスト・モブ・ナレーション・Web検索の許可チェック（スケジュール作成・
 * グループ設定で共用）。variant は行の見た目:
 * "simple" はラベルだけの行、"described" は説明つきの行。
 * グループのオプション設定では Web検索を取り出して設定吹き出しの
 * 単体項目にしたため（2026-12-17、利用者要望）、showSearch=false で
 * Web検索の行を出さない（スケジュール作成では従来通り出す）。 */
type GuestMobFlags = { guests: boolean; mobs: boolean; narration: boolean; search?: boolean };

export function GuestMobToggles({
  value,
  onChange,
  labels,
  variant,
  containerClassName,
  showSearch = true,
}: {
  value: GuestMobFlags;
  onChange: (next: GuestMobFlags) => void;
  labels: {
    guests: string;
    mobs: string;
    narration: string;
    search?: string;
    guestsDesc?: string;
    mobsDesc?: string;
    narrationDesc?: string;
    searchDesc?: string;
  };
  variant: "simple" | "described";
  containerClassName: string;
  showSearch?: boolean;
}) {
  const rows = [
    { key: "guests" as const, checked: value.guests, aria: T.guestMob.allowGuestsAria, label: labels.guests, desc: labels.guestsDesc },
    { key: "mobs" as const, checked: value.mobs, aria: T.guestMob.allowMobsAria, label: labels.mobs, desc: labels.mobsDesc },
    { key: "narration" as const, checked: value.narration, aria: T.guestMob.allowNarrationAria, label: labels.narration, desc: labels.narrationDesc },
    { key: "search" as const, checked: value.search ?? false, aria: T.guestMob.allowWebSearchAria, label: labels.search ?? "", desc: labels.searchDesc },
  ].filter((r) => showSearch || r.key !== "search");
  return (
    <div className={containerClassName}>
      {rows.map((r) =>
        variant === "described" ? (
          <label key={r.key} className="flex cursor-pointer items-start gap-3 rounded-2xl px-3 py-3" style={{ background: r.checked ? "var(--accent-soft)" : "var(--surface-alt)" }}>
            <input
              type="checkbox"
              checked={r.checked}
              onChange={(e) => onChange({ ...value, [r.key]: e.target.checked })}
              aria-label={r.aria}
              className="mt-0.5 h-5 w-5 shrink-0"
            />
            <span>
              <span className="block font-bold" style={{ color: "var(--text)" }}>{r.label}</span>
              <span className="mt-0.5 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
                {r.desc}
              </span>
            </span>
          </label>
        ) : (
          <label key={r.key} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-2xl px-2 py-1.5" style={{ background: r.checked ? "var(--accent-soft)" : "transparent" }}>
            <input
              type="checkbox"
              checked={r.checked}
              onChange={(e) => onChange({ ...value, [r.key]: e.target.checked })}
              aria-label={r.aria}
              className="h-5 w-5 shrink-0"
            />
            <span className="font-bold" style={{ color: "var(--text)" }}>{r.label}</span>
          </label>
        ),
      )}
    </div>
  );
}

/** 関係ない話題の頻度（2026-11-29）: スライダーの位置（0〜3）と保存値の対応。
 *  1（時々）が従来の挙動と同等で、既定値でもある。 */
export const UNRELATED_LEVELS = ["none", "sometimes", "often", "always"] as const;
export type UnrelatedFrequency = (typeof UNRELATED_LEVELS)[number];

/** 頻度スライダーとリクエスト欄（「自動設定」とスケジュールの
 *  「自動化の設定」で共用）。値は親が保持し、ここは表示と入力だけを担う。 */
export function AutoTopicFrequencyAndRequest({
  unrelatedIdx,
  onUnrelatedChange,
  requestText,
  onRequestChange,
  requestFieldProps,
}: {
  unrelatedIdx: number;
  onUnrelatedChange: (idx: number) => void;
  requestText: string;
  onRequestChange: (v: string) => void;
  requestFieldProps?: Record<string, unknown>;
}) {
  return (
    <>
      <div className="mt-4 px-1">
        <span className="block font-bold" style={{ color: "var(--text)" }}>{T.autoTopic.unrelatedLabel}</span>
        <input
          type="range"
          min={0}
          max={3}
          step={1}
          value={unrelatedIdx}
          onChange={(e) => onUnrelatedChange(Number(e.target.value))}
          aria-label={T.autoTopic.unrelatedAria}
          className="mt-2 w-full"
          style={{ accentColor: "var(--accent)" }}
        />
        <div className="mt-1 flex justify-between text-xs" aria-hidden="true">
          {T.autoTopic.unrelatedLevels.map((label, i) => (
            <span
              key={label}
              className="w-10 text-center first:text-left last:text-right"
              style={{ color: i === unrelatedIdx ? "var(--text)" : "var(--dim)", fontWeight: i === unrelatedIdx ? 700 : 400 }}
            >
              {label}
            </span>
          ))}
        </div>
      </div>
      <div className="mt-4 px-1">
        <label className="block font-bold" style={{ color: "var(--text)" }} htmlFor="auto-topic-request">
          {T.autoTopic.requestLabel}
        </label>
        <p className="mt-0.5 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.autoTopic.requestDesc}
        </p>
        <textarea
          id="auto-topic-request"
          {...(requestFieldProps ?? {})}
          value={requestText}
          onChange={(e) => onRequestChange(e.target.value)}
          placeholder={T.autoTopic.requestPlaceholder}
          aria-label={T.autoTopic.requestAria}
          rows={3}
          className="mt-2 w-full rounded-2xl px-3 py-2.5"
          style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
        />
      </div>
    </>
  );
}

/** 「自動」の設定シート。各チャットの設定メニューから開く。
 *  オンにすると、会話が一区切りして入力待ちのまま30分動きが無い時に、
 *  議題が1つ自動で投稿されてキャラが反応する。関係ない話題の頻度と
 *  リクエストもここで選ぶ（議題生成へ効く）。頻度とリクエストの項目は
 *  自動投稿がオンの時だけ表示する（オフの間は隠す。値は保持される）。 */
export function AutoTopicSheet({
  targetKind,
  targetId,
  targetName,
  currentEnabled,
  currentUnrelated,
  currentRequest,
  onClose,
}: {
  targetKind: "chat" | "group";
  targetId: number;
  targetName: string;
  currentEnabled: boolean;
  currentUnrelated: UnrelatedFrequency;
  currentRequest: string;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [enabled, setEnabled] = useState(currentEnabled);
  const [unrelatedIdx, setUnrelatedIdx] = useState(() => Math.max(0, UNRELATED_LEVELS.indexOf(currentUnrelated)));
  const [requestText, setRequestText] = useState(currentRequest);
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: async () =>
      await api.setAutoTopic({
        target_kind: targetKind,
        target_id: targetId,
        enabled,
        unrelated_frequency: UNRELATED_LEVELS[unrelatedIdx] ?? "sometimes",
        auto_topic_request: requestText,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["home"] });
      queryClient.invalidateQueries({ queryKey: [targetKind === "chat" ? "chat" : "group", targetId] });
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.common.saveFailed)),
  });
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.autoTopic.sheetAria}>
      <div className="max-h-full w-full max-w-md overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.autoTopic.sheetTitle} closeAria={T.common.close} onClose={onClose} />
        <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>{targetName}</p>
        <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.autoTopic.sheetIntro(T.autoTopic.hint)}
        </p>
        <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.autoTopic.sheetAutoPostDesc}
        </p>
        <div className="mt-4 flex flex-col gap-2">
          <label className="flex cursor-pointer items-start gap-3 rounded-2xl px-3 py-3" style={{ background: enabled ? "var(--accent-soft)" : "var(--surface-alt)" }}>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              aria-label={T.autoTopic.autoPostToggleAria}
              className="mt-0.5 h-5 w-5 shrink-0"
            />
            <span>
              <span className="block font-bold" style={{ color: "var(--text)" }}>{T.autoTopic.autoPostLabel}</span>
              <span className="mt-0.5 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
                {T.autoTopic.autoPostDesc}
              </span>
            </span>
          </label>
        </div>
        {enabled && (
          <AutoTopicFrequencyAndRequest
            unrelatedIdx={unrelatedIdx}
            onUnrelatedChange={setUnrelatedIdx}
            requestText={requestText}
            onRequestChange={setRequestText}
            requestFieldProps={FIELDS.setAutoTopic.auto_topic_request}
          />
        )}
        {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
        <div className="mt-4 flex gap-3">
          <button type="button" onClick={onClose} className="flex-1 rounded-full px-4 py-2.5 font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
            {T.common.cancel}
          </button>
          <button
            type="button"
            onClick={() => save.mutate()}
            disabled={save.isPending}
            className="flex-1 rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
            style={{ background: "var(--accent)" }}
          >
            {save.isPending ? T.common.saving : T.common.save}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 発言欄のWeb検索表示（2026-12-13、利用者要望）。検索が有効な
 *  チャット／グループの入力欄の上に出す。現在の生成AIが
 *  GitHub Copilot の時は検索できないため、代わりに使えない旨を
 *  赤系で出す。生成AIは全体設定（App・ホームと同じ
 *  ["global-settings"] クエリ）から読むため、全体設定で切り替えると
 *  保存時の無効化でこの表示も追随する。無効時は表示しない。 */
export function WebSearchInputNote({ enabled }: { enabled: boolean }) {
  const globalSettings = useQuery({
    queryKey: ["global-settings"],
    queryFn: () => api.getGlobalSettings({ device_key: deviceKey() }),
    staleTime: 60000,
    refetchOnWindowFocus: false,
    enabled,
  });
  if (!enabled) return null;
  const copilot = globalSettings.data?.reply_engine === "copilot";
  return (
    <div className="mb-2">
      <span
        role="status"
        className="inline-block rounded-full px-2.5 py-1 text-xs font-bold"
        style={
          copilot
            ? { background: "var(--danger-soft)", color: "var(--danger)" }
            : { background: "var(--accent-soft)", color: "var(--text)" }
        }
      >
        {copilot ? T.webSearch.inputNoteCopilot : T.webSearch.inputNoteEnabled}
      </span>
    </div>
  );
}
